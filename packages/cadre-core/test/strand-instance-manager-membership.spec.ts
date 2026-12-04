import { describe, it, expect, vi, beforeEach } from 'vitest';
import { generatePrivateKey, getPublicKey } from '@optimystic/quereus-plugin-crypto';
import type { Database } from '@quereus/quereus';
import { StrandInstanceManager } from '../src/strand-instance-manager.js';
import { StrandAwaitingFirstSyncError } from '../src/strand-first-sync-gate.js';
import { StrandSeatUnobtainableError, type StrandSeat } from '../src/strand-seat-outcome.js';
import { signSchema } from '../src/schema-verification.js';
import { generateStrandMemberKey, strandMemberKeyPair } from '../src/strand-member-key.js';
import type { StrandRow, SAppConfig } from '../src/types.js';
import type { StartStrandConfig } from '../src/strand-instance-manager.js';
import type {
  StrandMembershipReconcilerDeps,
  StrandMembershipReconciliationConfig,
  PendingMembershipInviteSource,
} from '../src/strand-membership-reconciler.js';
import { NODE_ROLE_PRESETS } from '../src/node-roles.js';

/**
 * **What this protects: the ARMING GATE and lifecycle of the membership
 * reconciler, plus `clearOwnMemberPeerBinding`.**
 *
 * The reconciler itself (the join ladder, burn arm, failure classification) is
 * covered by `strand-membership-reconciler.spec.ts` against a real strand DB.
 * What is NOT covered there is the decision `buildStrandRuntime` makes about
 * it: a CLOSED strand launched WITH a party key must arm it (launch and
 * hibernation resume alike), an OPEN strand or a keyless joiner must not, its
 * lifecycle must match the enforcer's (stopped on quiesce/stop, rebuilt on
 * resume), its deps must be the lazy per-pass reads of the instance's live
 * handles, and a launch held back by the first-sync write gate must get ONE
 * extra pass the moment its database is published. The PUBLISH HOLD is here for the same
 * reason: it is the manager's decision, keyed on a reconciler report the mock can fire by hand.
 * Same doubles as `strand-instance-manager-revocation.spec.ts` — no
 * real libp2p node, database, or reconciler is needed to observe the wiring.
 */
const mocks = vi.hoisted(() => {
  const stop = vi.fn(async () => {});
  // `eval` answers the first-sync gate's `Strand.Header` probe from `gateState`: held by
  // default, so every launch here is a machine that has synced before and comes up
  // writable at once. A test that wants the GATED path flips it before `startStrand`.
  const gateState = { headerHeld: true };
  const fakeDb = {
    fake: 'db',
    eval: async function* () { if (gateState.headerHeld) yield { 1: 1 }; },
    schemaManager: { getSchema: () => undefined },
  } as unknown as Database;
  const createLibp2pNode = vi.fn(async () => ({
    coordinatedRepo: {},
    stop,
    keyNetwork: {},
    peerId: { toString: () => 'own-transport-peer' },
    getConnections: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
    // The strand's admission-proof handler is registered on the node as soon as it
    // exists (`strand-admission-protocol.ts`), so a node double has to accept one.
    handle: async () => {},
    unhandle: async () => {},
  }));
  const StrandDatabase = vi.fn(function StrandDatabaseMock() {
    return {
      initialize: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      getDatabase: vi.fn(() => fakeDb),
      reportPublished: () => {},
      queuedTransactionIds: () => undefined,
    };
  });
  const reconcilerStart = vi.fn();
  const reconcilerStop = vi.fn();
  const reconcilerSettle = vi.fn(async () => {});
  const reconcilerReconcile = vi.fn(async () => {});
  const StrandMembershipReconciler = vi.fn(function StrandMembershipReconcilerMock() {
    return {
      start: reconcilerStart,
      stop: reconcilerStop,
      settle: reconcilerSettle,
      reconcile: reconcilerReconcile,
    };
  });
  const enforcerIsRevoked = vi.fn(() => false);
  const StrandRevocationEnforcer = vi.fn(function StrandRevocationEnforcerMock() {
    return {
      start: vi.fn(),
      stop: vi.fn(),
      refresh: vi.fn(async () => {}),
      authorizeStream: vi.fn(() => true),
      isRevoked: enforcerIsRevoked,
    };
  });
  const createRevocationConnectionGater = vi.fn(() => ({ composed: true }));
  const readStrandRevocationRows = vi.fn(async () => ({
    memberKeys: new Set<string>(), bindings: [], redeemableInviteKeys: new Set<string>()
  }));
  const removeMemberPeer = vi.fn(async () => {});
  return {
    stop, fakeDb, gateState, createLibp2pNode, StrandDatabase,
    StrandMembershipReconciler, reconcilerStart, reconcilerStop, reconcilerSettle, reconcilerReconcile,
    StrandRevocationEnforcer, enforcerIsRevoked, createRevocationConnectionGater, readStrandRevocationRows,
    removeMemberPeer,
  };
});

vi.mock(import('@optimystic/db-p2p'), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, createLibp2pNode: mocks.createLibp2pNode as unknown as typeof actual.createLibp2pNode };
});
vi.mock('../src/strand-database.js', () => ({ StrandDatabase: mocks.StrandDatabase }));
vi.mock('../src/strand-membership-reconciler.js', () => ({
  StrandMembershipReconciler: mocks.StrandMembershipReconciler,
}));
vi.mock('../src/strand-revocation-enforcer.js', () => ({
  StrandRevocationEnforcer: mocks.StrandRevocationEnforcer,
  createRevocationConnectionGater: mocks.createRevocationConnectionGater,
  readStrandRevocationRows: mocks.readStrandRevocationRows,
}));
// Partial mock: only the binding-removal writer is stubbed — the manager calls it
// with the retained party key, and nothing here should hit a real database.
vi.mock(import('../src/strand-membership-writer.js'), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, removeMemberPeer: mocks.removeMemberPeer as unknown as typeof actual.removeMemberPeer };
});

const testSchema = 'table Test (id text primary key);';
const testVersion = '1.0.0';
const testSchemaVersion = 1;

let authorPrivateKey: string;
let authorPublicKey: string;
let partyKey: string;

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.gateState.headerHeld = true;
  authorPrivateKey = generatePrivateKey('ed25519', 'base64url') as string;
  authorPublicKey = getPublicKey(authorPrivateKey, 'ed25519', 'base64url', 'base64url') as string;
  partyKey = await generateStrandMemberKey();
});

function createStartConfig(strandId: string, type: 'o' | 'c', overrides?: Partial<StartStrandConfig>): StartStrandConfig {
  const strandRow: StrandRow = { Id: strandId, MemberPrivateKey: null, Type: type, FounderOwnerKey: null, FounderPeerId: null };
  const sAppConfig: SAppConfig = {
    id: authorPublicKey,
    version: testVersion,
    schemaVersion: testSchemaVersion,
    schema: testSchema,
    signature: signSchema({ schema: testSchema, version: testVersion, schemaVersion: testSchemaVersion }, authorPrivateKey),
  };
  return {
    strandRow,
    sAppConfig,
    roles: NODE_ROLE_PRESETS.device,
    defaultLatencyHint: 'interactive',
    ...overrides,
  };
}

/** The StrandDatabase the most recent launch built — what a publish hands over. */
function lastStrandDatabase(): unknown {
  const results = mocks.StrandDatabase.mock.results;
  return results[results.length - 1]!.value;
}

/** The (deps, config) pair the most recent reconciler construction received. */
function lastReconcilerArgs(): [StrandMembershipReconcilerDeps, StrandMembershipReconciliationConfig | undefined] {
  const calls = mocks.StrandMembershipReconciler.mock.calls as unknown[][];
  return calls[calls.length - 1] as [StrandMembershipReconcilerDeps, StrandMembershipReconciliationConfig | undefined];
}

describe('membership reconciler arming', () => {
  it('arms it for a closed strand launched with a party key, and bring-up does not await the loop', async () => {
    const manager = new StrandInstanceManager();
    const instance = await manager.startStrand(createStartConfig('mem-closed', 'c', {
      partyMemberPrivateKey: partyKey,
    }));

    // startStrand resolved active with the (mocked, never-completing) loop merely started.
    expect(instance.status).toBe('active');
    expect(mocks.StrandMembershipReconciler).toHaveBeenCalledTimes(1);
    expect(mocks.reconcilerStart).toHaveBeenCalledTimes(1);
    const [deps] = lastReconcilerArgs();
    expect(deps.label).toBe('mem-closed');
    expect(deps.partyMemberPrivateKey).toBe(partyKey);
  });

  it('does NOT arm it for an open strand, even with a party key threaded by mistake', async () => {
    const manager = new StrandInstanceManager();
    await manager.startStrand(createStartConfig('mem-open', 'o'));

    expect(mocks.StrandMembershipReconciler).not.toHaveBeenCalled();
  });

  it('does NOT arm it for a closed strand with no party key (a joiner whose control row has not replicated)', async () => {
    const manager = new StrandInstanceManager();
    await manager.startStrand(createStartConfig('mem-keyless', 'c'));

    expect(mocks.StrandMembershipReconciler).not.toHaveBeenCalled();
  });

  it('reads the live database and transport peer id LAZILY, per pass', async () => {
    const manager = new StrandInstanceManager();
    await manager.startStrand(createStartConfig('mem-lazy', 'c', { partyMemberPrivateKey: partyKey }));

    const [deps] = lastReconcilerArgs();
    expect(deps.getDatabase()).toBe(mocks.fakeDb);
    expect(deps.getOwnPeerId()).toBe('own-transport-peer');

    await manager.quiesceStrand('mem-lazy');
    expect(deps.getDatabase()).toBeUndefined();
    expect(deps.getOwnPeerId()).toBeUndefined();
  });

  it('threads the pending-invitation source through untouched', async () => {
    const source: PendingMembershipInviteSource = { get: () => undefined, clear: () => {} };
    const manager = new StrandInstanceManager();
    await manager.startStrand(createStartConfig('mem-invite', 'c', {
      partyMemberPrivateKey: partyKey,
      pendingMembershipInvite: source,
    }));

    const [deps] = lastReconcilerArgs();
    expect(deps.pendingInvite).toBe(source);
  });

  it('does NOT arm when the embedder disabled it — fixtures that hand-drive the writers', async () => {
    const manager = new StrandInstanceManager();
    await manager.startStrand(createStartConfig('mem-off', 'c', {
      partyMemberPrivateKey: partyKey,
      membershipReconciliation: { enabled: false },
    }));

    expect(mocks.StrandMembershipReconciler).not.toHaveBeenCalled();
  });

  it('wires isSelfRevoked to the enforcer view of THIS node\'s own transport peer id', async () => {
    const manager = new StrandInstanceManager();
    await manager.startStrand(createStartConfig('mem-selfrev', 'c', { partyMemberPrivateKey: partyKey }));

    const [deps] = lastReconcilerArgs();
    mocks.enforcerIsRevoked.mockReturnValue(false);
    expect(deps.isSelfRevoked?.()).toBe(false);
    mocks.enforcerIsRevoked.mockReturnValue(true);
    expect(deps.isSelfRevoked?.()).toBe(true);
    expect(mocks.enforcerIsRevoked).toHaveBeenLastCalledWith('own-transport-peer');
  });

  it('leaves isSelfRevoked absent when the revocation gate is disarmed (fail-open: the loop just runs)', async () => {
    const manager = new StrandInstanceManager();
    await manager.startStrand(createStartConfig('mem-nogate', 'c', {
      partyMemberPrivateKey: partyKey,
      revocationEnforcement: { enabled: false },
    }));

    expect(mocks.StrandMembershipReconciler).toHaveBeenCalledTimes(1);
    const [deps] = lastReconcilerArgs();
    expect(deps.isSelfRevoked).toBeUndefined();
  });

  it('stops it on quiesce and rebuilds it on resume — the idempotent ladder re-runs', async () => {
    const manager = new StrandInstanceManager();
    await manager.startStrand(createStartConfig('mem-cycle', 'c', { partyMemberPrivateKey: partyKey }));
    expect(mocks.StrandMembershipReconciler).toHaveBeenCalledTimes(1);

    await manager.quiesceStrand('mem-cycle');
    expect(mocks.reconcilerStop).toHaveBeenCalledTimes(1);

    await manager.resumeStrand('mem-cycle', { bootstrapNodes: [] });
    expect(mocks.StrandMembershipReconciler).toHaveBeenCalledTimes(2);
    expect(mocks.reconcilerStart).toHaveBeenCalledTimes(2);
  });

  it('stops it on stopStrand too', async () => {
    const manager = new StrandInstanceManager();
    await manager.startStrand(createStartConfig('mem-stop', 'c', { partyMemberPrivateKey: partyKey }));

    await manager.stopStrand('mem-stop');

    expect(mocks.reconcilerStop).toHaveBeenCalledTimes(1);
  });

  it('adds NO extra pass on a launch that was never gated — the loop\'s own first pass sees the database', async () => {
    const manager = new StrandInstanceManager();
    const instance = await manager.startStrand(createStartConfig('mem-ungated', 'c', {
      partyMemberPrivateKey: partyKey,
    }));

    // publishDatabase ran BEFORE the reconciler was constructed, so there was nothing
    // registered to kick — and nothing to kick it for.
    expect(instance.status).toBe('active');
    expect(mocks.reconcilerStart).toHaveBeenCalledTimes(1);
    expect(mocks.reconcilerReconcile).not.toHaveBeenCalled();
  });

  it('kicks it EXACTLY once when a gated launch finally publishes its database', async () => {
    // The joiner shape this whole ticket is about: the first-sync write gate withholds
    // `instance.database`, so the loop's own immediate pass finds none. Without the kick
    // the next attempt is a full retry interval away.
    mocks.gateState.headerHeld = false;
    const manager = new StrandInstanceManager();
    const instance = await manager.startStrand(createStartConfig('mem-gated', 'c', {
      partyMemberPrivateKey: partyKey,
      firstSync: { backstopMs: 10 },
    }));

    expect(instance.status).toBe('syncing');
    expect(mocks.reconcilerStart).toHaveBeenCalledTimes(1);
    expect(mocks.reconcilerReconcile).not.toHaveBeenCalled();

    // The Header arrives from a peer; the gate's next probe publishes the database.
    mocks.gateState.headerHeld = true;
    await vi.waitFor(() => { expect(instance.status).toBe('active'); });

    expect(mocks.reconcilerReconcile).toHaveBeenCalledTimes(1);
  });
});

describe('withholding the database until the party\'s seat is decided', () => {
  /** A launch whose party still holds a staged formation invitation for the strand. */
  function joinerWithStagedInvite(strandId: string, overrides?: Partial<StartStrandConfig>): StartStrandConfig {
    return createStartConfig(strandId, 'c', {
      partyMemberPrivateKey: partyKey,
      pendingMembershipInvite: { get: () => ({ inviteKey: 'ik', invitePrivateKey: 'ipk' }), clear: () => {} },
      firstSync: { backstopMs: 10 },
      ...overrides,
    });
  }

  it('keeps a synced joiner \'syncing\' until the loop reports the seat, then hands the database over', async () => {
    // The race this withholding closes: the app was told it could write in the same turn the
    // redemption of its own invitation was merely STARTED, so its first transaction competed
    // with that redemption for the strand's one serialized Database.
    mocks.gateState.headerHeld = false;
    const manager = new StrandInstanceManager();
    const instance = await manager.startStrand(joinerWithStagedInvite('mem-race'));

    expect(instance.status).toBe('syncing');

    // The Header arrives; the gate opens — and hands the database to the LOOP, not the app.
    mocks.gateState.headerHeld = true;
    await vi.waitFor(() => { expect(mocks.reconcilerReconcile).toHaveBeenCalledTimes(1); });
    expect(instance.database).toBeUndefined();
    expect(instance.status).toBe('syncing');
    expect(manager.isAwaitingFirstSync('mem-race')).toBe(true);

    // A waiter whose budget runs out while nothing is decided gets the retryable rejection,
    // not a database its party is not seated on.
    await expect(manager.whenWritable('mem-race', { timeoutMs: 100 }))
      .rejects.toThrow(StrandAwaitingFirstSyncError);
    expect(instance.database).toBeUndefined();

    // The loop reports the seat: the database goes to the app and the waiters resolve.
    const writable = manager.whenWritable('mem-race', { timeoutMs: 5_000 });
    lastReconcilerArgs()[0].onMembershipDecided!('seated');
    await expect(writable).resolves.toBe(instance);
    expect(instance.status).toBe('active');
    expect(instance.database).toBe(lastStrandDatabase());
  });

  it('hands an UNOBTAINABLE seat\'s database over too, and rejects the waiters with the reason', async () => {
    // The lie this ticket removes. The database still goes out, because the strand is perfectly
    // readable and the party is a member under its current key or it is not; what must not
    // happen is `addStrand` resolving as though the app may write, leaving it to find out at
    // its first write, which the remaining members refuse.
    mocks.gateState.headerHeld = false;
    const onWritable = vi.fn();
    const manager = new StrandInstanceManager();
    const instance = await manager.startStrand(joinerWithStagedInvite('mem-dead', { onWritable }));
    mocks.gateState.headerHeld = true;
    await vi.waitFor(() => { expect(mocks.reconcilerReconcile).toHaveBeenCalledTimes(1); });
    expect(instance.database).toBeUndefined();

    const waiting = manager.whenWritable('mem-dead', { timeoutMs: 5_000 });
    lastReconcilerArgs()[0].onMembershipDecided!('unobtainable', 'invitation-dead');

    const rejection = await waiting.then(() => null, (error: unknown) => error);
    expect(rejection).toBeInstanceOf(StrandSeatUnobtainableError);
    expect((rejection as StrandSeatUnobtainableError).reason).toBe('invitation-dead');
    expect(instance.database).toBe(lastStrandDatabase());
    expect(instance.seat).toEqual({ outcome: 'unobtainable', reason: 'invitation-dead' });
    expect(onWritable).toHaveBeenCalledWith('mem-dead', { outcome: 'unobtainable', reason: 'invitation-dead' });

    // A later waiter reads the recorded seat rather than the published database, so the two
    // orderings of a waiter and the decision reach the same answer.
    await expect(manager.whenWritable('mem-dead')).rejects.toThrow(StrandSeatUnobtainableError);
  });

  it('announces a seat that becomes obtainable later, and nothing while the same answer stands', async () => {
    // The loop reports once per pass and an idle pass re-arms on the flat poll interval, so
    // without the change test an app would get the same event every interval for as long as the
    // strand runs. What IS news is a manager admitting this party's key by hand: the strand
    // becomes writable in the app's eyes for the first time, and nothing else would say so.
    mocks.gateState.headerHeld = false;
    const announced: Array<StrandSeat | undefined> = [];
    const manager = new StrandInstanceManager();
    const instance = await manager.startStrand(joinerWithStagedInvite('mem-later', {
      onWritable: (_strandId, seat) => { announced.push(seat); },
    }));
    mocks.gateState.headerHeld = true;
    await vi.waitFor(() => { expect(mocks.reconcilerReconcile).toHaveBeenCalledTimes(1); });

    const decide = lastReconcilerArgs()[0].onMembershipDecided!;
    decide('unobtainable', 'not-admitted');
    decide('unobtainable', 'not-admitted');
    decide('seated');
    decide('seated');

    expect(announced).toEqual([
      { outcome: 'unobtainable', reason: 'not-admitted' },
      { outcome: 'seated' },
    ]);
    expect(instance.seat).toEqual({ outcome: 'seated' });
    await expect(manager.whenWritable('mem-later')).resolves.toBe(instance);
  });

  it('leaves a launch with no seat decision writable — the open strand, founder and nothing-staged path', async () => {
    // The overwhelmingly common launch, and the one a regression here would break: no hold is
    // taken, no seat is ever decided, and the waiters must resolve exactly as they did before
    // the seat existed.
    mocks.gateState.headerHeld = false;
    const manager = new StrandInstanceManager();
    const instance = await manager.startStrand(createStartConfig('mem-no-seat', 'c', {
      partyMemberPrivateKey: partyKey,
      firstSync: { backstopMs: 10 },
    }));

    expect(instance.status).toBe('syncing');
    const waiting = manager.whenWritable('mem-no-seat', { timeoutMs: 5_000 });
    mocks.gateState.headerHeld = true;

    await expect(waiting).resolves.toBe(instance);
    expect(instance.seat).toBeUndefined();
    expect(instance.database).toBe(lastStrandDatabase());
  });
});

describe('clearOwnMemberPeerBinding', () => {
  it('removes this machine\'s own binding, signed with the retained party key, after stopping the reconciler', async () => {
    const manager = new StrandInstanceManager();
    await manager.startStrand(createStartConfig('clear-live', 'c', { partyMemberPrivateKey: partyKey }));

    await manager.clearOwnMemberPeerBinding('clear-live');

    // The reconciler is silenced FIRST — and its in-flight pass awaited, since
    // stop() only disarms the poll — so no racing pass can re-register the binding.
    expect(mocks.reconcilerStop).toHaveBeenCalledTimes(1);
    expect(mocks.reconcilerSettle).toHaveBeenCalledTimes(1);
    expect(mocks.reconcilerSettle.mock.invocationCallOrder[0]!)
      .toBeLessThan(mocks.removeMemberPeer.mock.invocationCallOrder[0]!);
    expect(mocks.removeMemberPeer).toHaveBeenCalledTimes(1);
    const [db, params] = mocks.removeMemberPeer.mock.calls[0] as unknown as [
      Database, { memberKeyPair: { publicKeyB64: string }; peerId: string }
    ];
    expect(db).toBe(mocks.fakeDb);
    expect(params.memberKeyPair.publicKeyB64).toBe(strandMemberKeyPair(partyKey).publicKeyB64);
    expect(params.peerId).toBe('own-transport-peer');
  });

  it('ignores the parting report of the loop it retired — a teardown is not the party\'s seat', async () => {
    // `stop()` does not wait out the pass in flight, and a pass cut short that way reports
    // `'unobtainable'` on its way out with no reason of its own. Recorded as the seat it would
    // report a strand unseated as it is being torn down, and across a quiesce it would leave the
    // next resume's publish rejecting its waiters with a reason nothing decided. Every stop of a
    // registered loop drops it from the registry first, which is what the report seam checks.
    const onWritable = vi.fn();
    const manager = new StrandInstanceManager();
    const instance = await manager.startStrand(createStartConfig('clear-report', 'c', {
      partyMemberPrivateKey: partyKey,
      onWritable,
    }));
    const decide = lastReconcilerArgs()[0].onMembershipDecided!;

    await manager.clearOwnMemberPeerBinding('clear-report');
    decide('unobtainable');

    expect(instance.seat).toBeUndefined();
    expect(onWritable).not.toHaveBeenCalled();
  });

  it('never throws — a rejected removal (strand already unreachable) is logged and swallowed', async () => {
    mocks.removeMemberPeer.mockRejectedValueOnce(new Error('no write quorum'));
    const manager = new StrandInstanceManager();
    await manager.startStrand(createStartConfig('clear-fail', 'c', { partyMemberPrivateKey: partyKey }));

    await expect(manager.clearOwnMemberPeerBinding('clear-fail')).resolves.toBeUndefined();
  });

  it('is a quiet no-op for an open strand, a keyless launch, and an untracked id', async () => {
    const manager = new StrandInstanceManager();
    await manager.startStrand(createStartConfig('clear-open', 'o'));
    await manager.startStrand(createStartConfig('clear-keyless', 'c'));

    await expect(manager.clearOwnMemberPeerBinding('clear-open')).resolves.toBeUndefined();
    await expect(manager.clearOwnMemberPeerBinding('clear-keyless')).resolves.toBeUndefined();
    await expect(manager.clearOwnMemberPeerBinding('never-heard-of-it')).resolves.toBeUndefined();

    expect(mocks.removeMemberPeer).not.toHaveBeenCalled();
  });

  it('leaves the binding in place (with a log) when the strand is quiesced — best-effort, never a wake', async () => {
    const manager = new StrandInstanceManager();
    await manager.startStrand(createStartConfig('clear-quiesced', 'c', { partyMemberPrivateKey: partyKey }));
    await manager.quiesceStrand('clear-quiesced');
    mocks.reconcilerStop.mockClear();

    await expect(manager.clearOwnMemberPeerBinding('clear-quiesced')).resolves.toBeUndefined();

    expect(mocks.removeMemberPeer).not.toHaveBeenCalled();
  });
});
