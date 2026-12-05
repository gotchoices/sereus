import { describe, it, expect, vi } from 'vitest';
import type { ConnectionGater, MultiaddrConnection, PeerId } from '@libp2p/interface';
import type { Database } from '@quereus/quereus';
import {
  StrandRevocationEnforcer,
  createRevocationConnectionGater,
  readStrandRevocationRows,
  deriveAdmissionSets,
  REVOCATION_REFRESH_RETRY_MS,
  REVOCATION_WIDE_STRAND_REFRESH_MS,
  type StrandRevocationRows,
  type StrandRevocationNetwork,
  type StrandRevocationEnforcerDeps
} from '../src/strand-revocation-enforcer.js';
import { signAdmissionProof } from '../src/strand-admission-proof.js';
import type { StrandPartyMachineRefusal } from '../src/strand-refusal-report.js';
import type { TableChangeWatch, TableChangeWatchOptions } from '../src/table-change-watch.js';
import type { TimeoutScheduler } from '../src/timeout-scheduler.js';
import {
  addMemberByManager,
  revokeMember,
  leaveStrand,
  registerMemberPeer,
  issueInvite,
  cancelInvite
} from '../src/strand-membership-writer.js';
import { freshKeyPair, openStrand } from './strand-spec-helpers.js';

/**
 * Component coverage for the closed-strand membership snapshot: both halves of
 * the derivation (the deny set, and the admitted/revoked split with its
 * disjointness), the admission verdict over the launch window and the in-band
 * proof grants, the refresh contract (serialized; a failed read keeps the
 * previous snapshot; the schedule driven through an injected change
 * subscription), the
 * synchronous stream predicate with the refusal report it is the only gate to carry, and
 * the connection-gater composition.
 *
 * The proof format itself and the grant store's caps and expiry are
 * `strand-admission-proof.spec.ts`; here a proof only appears as the thing that
 * moves `isAdmitted`.
 *
 * The pure sections drive an injected `readRows` — no database, no libp2p. The
 * final section derives the deny set from a REAL closed strand DB via the
 * production `readStrandRevocationRows`, exercising the actual writer flows
 * (manager revocation, self-departure, re-admission) end to end at the row
 * level; the real-network proof is the e2e ticket.
 */

function rows(
  memberKeys: string[],
  bindings: Array<[memberKey: string, peerId: string]>,
  redeemableInviteKeys: string[] = []
): StrandRevocationRows {
  return {
    memberKeys: new Set(memberKeys),
    bindings: bindings.map(([memberKey, peerId]) => ({ memberKey, peerId })),
    redeemableInviteKeys: new Set(redeemableInviteKeys)
  };
}

/** The strand id an admission proof here is minted for and placed against. */
const STRAND_UNDER_TEST = 'strand-under-test';

function enforcerOver(source: StrandRevocationRows | (() => Promise<StrandRevocationRows>)): StrandRevocationEnforcer {
  const readRows = typeof source === 'function' ? source : async () => source;
  return new StrandRevocationEnforcer({ label: 'test-strand', readRows });
}

/** A minimal PeerId double — the gater only ever calls toString(). */
function pid(id: string): PeerId {
  return { toString: () => id } as PeerId;
}

const maConn = {} as MultiaddrConnection;

describe('deny-set derivation', () => {
  it('denies a peer whose member key has no live Member row (orphaned binding)', async () => {
    const enforcer = enforcerOver(rows(['live-key'], [['gone-key', 'orphan-peer'], ['live-key', 'live-peer']]));
    await enforcer.refresh();

    expect(enforcer.isRevoked('orphan-peer')).toBe(true);
    expect(enforcer.isRevoked('live-peer')).toBe(false);
  });

  it('admits everyone on empty tables (open strand / nothing revoked — same code path)', async () => {
    const enforcer = enforcerOver(rows([], []));
    await enforcer.refresh();

    expect(enforcer.revokedCount).toBe(0);
    expect(enforcer.isRevoked('anyone')).toBe(false);
  });

  it('denies EVERY binding of a multi-machine removed party (per-binding, not per-member)', async () => {
    // On a two-party strand where both sides revoke each other from divergent
    // views, each side's set gains the other's peers this same way — a permanent
    // mutual cut, which is converged enough: both wanted out. No special handling.
    const enforcer = enforcerOver(rows([], [['gone-key', 'machine-1'], ['gone-key', 'machine-2']]));
    await enforcer.refresh();

    expect(enforcer.isRevoked('machine-1')).toBe(true);
    expect(enforcer.isRevoked('machine-2')).toBe(true);
  });

  it('admits a peer bound to TWO member keys when one is still live (the live binding wins)', async () => {
    const enforcer = enforcerOver(rows(['live-key'], [['live-key', 'shared-peer'], ['gone-key', 'shared-peer']]));
    await enforcer.refresh();

    expect(enforcer.isRevoked('shared-peer')).toBe(false);
  });

  it('clears a peer from the set once its member key is re-admitted (deny, re-add, admit)', async () => {
    let current = rows([], [['party-key', 'party-peer']]);
    const enforcer = enforcerOver(() => Promise.resolve(current));

    await enforcer.refresh();
    expect(enforcer.isRevoked('party-peer')).toBe(true);

    // Re-admission mints a fresh Member row for the same key → the old binding
    // stops being an orphan on the next refresh.
    current = rows(['party-key'], [['party-key', 'party-peer']]);
    await enforcer.refresh();
    expect(enforcer.isRevoked('party-peer')).toBe(false);
  });
});

describe('admission-set derivation (deriveAdmissionSets)', () => {
  it('sorts every peer class into admitted, revoked, or neither — and never into both', () => {
    const { admitted, revoked } = deriveAdmissionSets(rows(
      ['live-key'],
      [
        ['live-key', 'claimed-peer'],
        ['gone-key', 'orphan-peer'],
        // Bound under one live and one dead member key: the live binding wins, so
        // this peer must be admitted and must NOT also appear as revoked — the
        // disjointness the allowlist flip relies on, since a judge holding both
        // verdicts would need a precedence rule.
        ['live-key', 'shared-peer'],
        ['gone-key', 'shared-peer']
      ]
    ));

    expect([...admitted].sort()).toEqual(['claimed-peer', 'shared-peer']);
    expect([...revoked]).toEqual(['orphan-peer']);
    // A peer with no binding at all is UNCLAIMED: in neither set, which is what
    // lets `isAdmitted` decide its fate from the launch window and the grants.
    expect(admitted.has('unbound-peer')).toBe(false);
    expect(revoked.has('unbound-peer')).toBe(false);
  });
});

describe('admission verdict (isAdmitted)', () => {
  it('admits everyone until a read lands, then only the claimed — and never un-readies', async () => {
    let fail = false;
    const enforcer = enforcerOver(() => fail
      ? Promise.reject(new Error('cohort unreachable'))
      : Promise.resolve(rows(['live'], [['live', 'claimed-peer'], ['gone', 'orphan-peer']])));

    // The launch window: the snapshot cannot be read before the strand's database
    // is published, and that needs the strand's other machines, so there is an
    // interval per launch with no evidence held at all.
    expect(enforcer.ready).toBe(false);
    expect(enforcer.isAdmitted('unclaimed-peer')).toBe(true);

    await enforcer.refresh();
    expect(enforcer.ready).toBe(true);
    expect(enforcer.isAdmitted('claimed-peer')).toBe(true);
    expect(enforcer.isAdmitted('unclaimed-peer')).toBe(false);
    expect(enforcer.isAdmitted('orphan-peer')).toBe(false);

    // A later failed read keeps the snapshot it had, so it also keeps `ready`:
    // that snapshot is still the best evidence this machine holds, and dropping
    // back into the launch window would re-admit everyone on a transient error.
    fail = true;
    await enforcer.refresh();
    expect(enforcer.ready).toBe(true);
    expect(enforcer.isAdmitted('unclaimed-peer')).toBe(false);
  });

  it('admits a peer with no binding once it has proved a claim in-band', async () => {
    const member = freshKeyPair();
    const enforcer = enforcerOver(rows([member.publicKeyB64], []));
    await enforcer.refresh();
    expect(enforcer.isAdmitted('proving-peer')).toBe(false);

    const kind = enforcer.placeAdmissionProof(
      signAdmissionProof(STRAND_UNDER_TEST, 'proving-peer', member),
      STRAND_UNDER_TEST
    );

    expect(kind).toBe('member');
    expect(enforcer.isAdmitted('proving-peer')).toBe(true);
  });

  it('refuses a REVOKED peer that holds a grant — positive evidence against wins', async () => {
    // The member key proves fine; the peer id it names is one a removal already
    // cut. A grant must not buy that back, or a removed party could hand its own
    // machines access with any still-live member key it had captured.
    const member = freshKeyPair();
    const enforcer = enforcerOver(rows([member.publicKeyB64], [['gone-key', 'orphan-peer']]));
    await enforcer.refresh();

    expect(enforcer.placeAdmissionProof(
      signAdmissionProof(STRAND_UNDER_TEST, 'orphan-peer', member),
      STRAND_UNDER_TEST
    )).toBe('member');
    expect(enforcer.grantCount).toBe(1);
    expect(enforcer.isAdmitted('orphan-peer')).toBe(false);
  });
});

describe('stream predicate (authorizeStream) — the allowlist', () => {
  it('is synchronous — a live DB read inside the gate would deadlock', async () => {
    const enforcer = enforcerOver(rows([], [['gone', 'p1']]));
    await enforcer.refresh();

    const verdict = enforcer.authorizeStream('p1', '/optimystic/strand-x/repo/1.0.0');
    expect(typeof verdict).toBe('boolean');
  });

  it('serves a claimed peer and a peer that proved a claim, and refuses everyone else', async () => {
    // The gate the report's stranger reached: it holds the strand id and one machine's
    // address, so it can connect and negotiate, and this is the verdict that decides
    // whether it reads a row or commits a transaction.
    const member = freshKeyPair();
    const enforcer = enforcerOver(rows([member.publicKeyB64, 'live'], [['gone', 'revoked-peer'], ['live', 'member-peer']]));
    await enforcer.refresh();

    expect(enforcer.authorizeStream('member-peer', 'proto')).toBe(true);
    expect(enforcer.authorizeStream('total-stranger', 'proto')).toBe(false);
    expect(enforcer.authorizeStream('revoked-peer', 'proto')).toBe(false);

    // The carve-out a joiner's first sync depends on: no binding exists for it
    // anywhere yet, so the only thing that can get it served is its own proof.
    enforcer.placeAdmissionProof(signAdmissionProof(STRAND_UNDER_TEST, 'proving-peer', member), STRAND_UNDER_TEST);
    expect(enforcer.authorizeStream('proving-peer', 'proto')).toBe(true);
  });

  it('serves an unclaimed peer again under admitBoundPeersOnly: false, and still refuses a revoked one', async () => {
    // The operator escape hatch, and what the integration fixtures whose machines hold
    // no party identity key take. It moves the VERDICT only: the removal cut stands.
    const enforcer = new StrandRevocationEnforcer(
      { label: 'deny-list-only', readRows: async () => rows(['live'], [['gone', 'revoked-peer'], ['live', 'member-peer']]) },
      { admitBoundPeersOnly: false }
    );
    await enforcer.refresh();

    expect(enforcer.ready).toBe(true);
    expect(enforcer.authorizeStream('total-stranger', 'proto')).toBe(true);
    expect(enforcer.authorizeStream('member-peer', 'proto')).toBe(true);
    expect(enforcer.authorizeStream('revoked-peer', 'proto')).toBe(false);
  });

  it('reports a refused machine of its own party once, and does not report a stranger', async () => {
    // The diagnosis gap this exists to close: a refused stream is a peer that did not
    // answer, so without this an app can only say "offline" for a sibling it is itself
    // refusing. The party's machine list is the control database's, not the strand's, so
    // a stranger is refused just as firmly and reported to nobody.
    const refused: StrandPartyMachineRefusal[] = [];
    const enforcer = new StrandRevocationEnforcer({
      label: 'reporting-strand',
      readRows: async () => rows(['live'], [['live', 'bound-sibling']]),
      partyStrandPeerIds: () => new Set(['bound-sibling', 'unbound-sibling']),
      onPartyMachineRefused: (refusal) => refused.push(refusal)
    });
    await enforcer.refresh();

    expect(enforcer.authorizeStream('unbound-sibling', 'proto')).toBe(false);
    expect(refused).toEqual([{ peerId: 'unbound-sibling', verdict: 'unclaimed' }]);

    // Optimystic opens a stream per request, so the sibling is refused again within
    // seconds; the report must not follow it.
    expect(enforcer.authorizeStream('unbound-sibling', 'proto')).toBe(false);
    expect(enforcer.authorizeStream('total-stranger', 'proto')).toBe(false);
    expect(refused).toHaveLength(1);
  });

  it('reports the same machine again once the verdict changes', async () => {
    // What an app is told has to change with it: "waiting for a record that you belong" and
    // "holding a record that your key has left" are different things to say about the same
    // sibling, and the second is what a key replacement that missed a machine looks like.
    let current = rows(['live'], [['live', 'bound-sibling']]);
    const refused: StrandPartyMachineRefusal[] = [];
    const enforcer = new StrandRevocationEnforcer({
      label: 'reporting-strand',
      readRows: () => Promise.resolve(current),
      partyStrandPeerIds: () => new Set(['stale-sibling']),
      onPartyMachineRefused: (refusal) => refused.push(refusal)
    });
    await enforcer.refresh();
    expect(enforcer.authorizeStream('stale-sibling', 'proto')).toBe(false);

    // The party replaced its membership key and this machine's binding stayed under the old
    // one, which has no member row left: an orphaned binding is the deny set.
    current = rows(['live'], [['live', 'bound-sibling'], ['departed', 'stale-sibling']]);
    await enforcer.refresh();

    expect(enforcer.authorizeStream('stale-sibling', 'proto')).toBe(false);
    expect(refused).toEqual([
      { peerId: 'stale-sibling', verdict: 'unclaimed' },
      { peerId: 'stale-sibling', verdict: 'revoked' }
    ]);
  });
});

describe('refresh contract', () => {
  it('a failed read keeps the previous snapshot — never clears it', async () => {
    let fail = false;
    const enforcer = enforcerOver(() => {
      if (fail) return Promise.reject(new Error('db unreadable'));
      return Promise.resolve(rows([], [['gone', 'p1']]));
    });

    await enforcer.refresh();
    expect(enforcer.isRevoked('p1')).toBe(true);

    fail = true;
    await enforcer.refresh();
    expect(enforcer.isRevoked('p1')).toBe(true);
  });

  it('refresh() never rejects, even when the read does', async () => {
    const enforcer = enforcerOver(() => Promise.reject(new Error('boom')));
    await expect(enforcer.refresh()).resolves.toBeUndefined();
  });

  it('serializes refreshes — no two reads in flight, and a queued call still gets its own read', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let reads = 0;
    const release: Array<() => void> = [];
    const enforcer = enforcerOver(() => {
      reads += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise<StrandRevocationRows>((resolve) => {
        release.push(() => {
          inFlight -= 1;
          resolve(rows([], []));
        });
      });
    });

    const first = enforcer.refresh();
    const second = enforcer.refresh();
    // Only the first read starts (on a microtask); the second is chained behind it.
    await vi.waitFor(() => expect(reads).toBe(1));

    release[0]!();
    await first;
    // The second call runs its OWN read after the first completes — an
    // on-demand refresh after a revocation commit must observe that commit,
    // not share a read that started before it.
    await vi.waitFor(() => expect(reads).toBe(2));
    release[1]!();
    await second;

    expect(maxInFlight).toBe(1);
  });

  it('start() refreshes at once on the change subscription, then schedules the failure retry and the wide-strand follow-up', async () => {
    const triggers: number[] = [];
    const dispose = vi.fn();
    let subscribed: { onChange: () => Promise<void>; options: TableChangeWatchOptions } | undefined;
    const watchChanges = (onChange: () => Promise<void>, options: TableChangeWatchOptions): TableChangeWatch => {
      subscribed = { onChange, options };
      return { trigger: (delayMs = 0) => { triggers.push(delayMs); }, dispose };
    };
    const reads: Array<StrandRevocationRows | Error> = [
      new Error('cohort unreachable'),
      // Three distinct bound peers on a cluster of two: this node may be outside a block's cohort.
      rows(['k'], [['k', 'p1'], ['k', 'p2'], ['gone', 'p3']]),
      // Two distinct peers (one bound twice): at the breadth, no follow-up.
      rows(['k'], [['k', 'p1'], ['k', 'p2'], ['gone', 'p2']])
    ];
    const enforcer = new StrandRevocationEnforcer({
      label: 't',
      readRows: async () => {
        const next = reads.shift()!;
        if (next instanceof Error) throw next;
        return next;
      },
      watchChanges,
      cohortBreadth: 2
    }, { backstopMs: 1234 });

    enforcer.start();
    expect(subscribed!.options.backstopMs).toBe(1234);
    expect(triggers).toEqual([0]);

    // The fake watch never fires on its own; each run is driven here, as the watch would.
    await subscribed!.onChange();
    expect(triggers).toEqual([0, REVOCATION_REFRESH_RETRY_MS]);
    await subscribed!.onChange();
    expect(triggers).toEqual([0, REVOCATION_REFRESH_RETRY_MS, REVOCATION_WIDE_STRAND_REFRESH_MS]);
    await subscribed!.onChange();
    expect(triggers).toHaveLength(3);

    enforcer.stop();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('a refusal prompts one more read, and further refusals inside the minimum interval do not', async () => {
    // A closed strand is dialed by peers that belong to it, so a refusal is evidence that
    // the snapshot behind it may be the thing that is stale — and the peer refused is the
    // one whose record would change the answer. What bounds the re-read has to be ONE
    // interval for the enforcer: Optimystic opens a stream per request, and the refusal
    // report's own latch is per peer and five minutes wide, which is the backstop this
    // exists to beat.
    const triggers: number[] = [];
    let onChange: (() => Promise<void>) | undefined;
    const watchChanges = (change: () => Promise<void>): TableChangeWatch => {
      onChange = change;
      return { trigger: (delayMs = 0) => { triggers.push(delayMs); }, dispose: () => {} };
    };
    const enforcer = new StrandRevocationEnforcer({
      label: 't',
      readRows: async () => rows(['live'], [['live', 'bound-peer']]),
      watchChanges
    });

    enforcer.start();
    expect(triggers).toEqual([0]);
    // The fake watch never fires on its own: this is the read the start trigger stands for.
    await onChange!();
    expect(enforcer.ready).toBe(true);
    expect(triggers).toEqual([0]);

    expect(enforcer.authorizeStream('unclaimed-peer', 'proto')).toBe(false);
    expect(triggers).toEqual([0, 0]);

    // The same peer retrying, and a second peer refused for the first time, both land
    // inside the interval the first refusal started.
    expect(enforcer.authorizeStream('unclaimed-peer', 'proto')).toBe(false);
    expect(enforcer.authorizeStream('another-unclaimed-peer', 'proto')).toBe(false);
    expect(triggers).toEqual([0, 0]);

    enforcer.stop();
  });

  it('autoRefresh: false takes no subscription and schedules no retry or wide-strand follow-up — only start and the backstop', async () => {
    const armed: Array<{ fn: () => void; ms: number }> = [];
    const scheduler: TimeoutScheduler = {
      setTimeout: (fn, ms) => { const wake = { fn, ms }; armed.push(wake); return wake; },
      clearTimeout: () => {}
    };
    const watchChanges = vi.fn();
    const reads: Array<StrandRevocationRows | Error> = [
      new Error('cohort unreachable'),
      rows(['k'], [['k', 'p1'], ['k', 'p2'], ['gone', 'p3']])
    ];
    const enforcer = new StrandRevocationEnforcer({
      label: 't',
      readRows: async () => {
        const next = reads.shift()!;
        if (next instanceof Error) throw next;
        return next;
      },
      watchChanges,
      cohortBreadth: 2,
      scheduler
    }, { backstopMs: 1234, autoRefresh: false });

    enforcer.start();
    expect(watchChanges).not.toHaveBeenCalled();
    expect(armed.map((wake) => wake.ms)).toEqual([1234, 0]);

    // The start run (a failed read), then the backstop's run (a wide strand): each re-arms the backstop only.
    armed[1]!.fn();
    await vi.waitFor(() => expect(armed).toHaveLength(3));
    armed[2]!.fn();
    await vi.waitFor(() => expect(armed).toHaveLength(4));
    expect(armed.map((wake) => wake.ms)).toEqual([1234, 0, 1234, 1234]);
    expect(reads).toHaveLength(0);
    enforcer.stop();
  });

  it('discards a read that lands after stop() — a torn-down enforcer never repopulates', async () => {
    let release: (rows: StrandRevocationRows) => void = () => {};
    const enforcer = enforcerOver(() => new Promise<StrandRevocationRows>((resolve) => { release = resolve; }));

    const inFlight = enforcer.refresh();
    enforcer.stop();
    release(rows([], [['gone', 'peer-x']]));
    await inFlight;

    expect(enforcer.revokedCount).toBe(0);
    expect(enforcer.isRevoked('peer-x')).toBe(false);
  });
});

/**
 * The TEARDOWN half of enforcement: what happens to sessions that are already
 * OPEN when a revocation lands. The enforcer takes `{ peerId, getConnections,
 * hangUp }` rather than a whole libp2p node precisely so this needs no
 * transport — a stub proves the sweep's decisions; that `hangUp` really closes
 * a RELAYED connection (and the relay reservation riding it) is libp2p's
 * contract, proven on a real relay by the e2e ticket.
 */
describe('teardown sweep', () => {
  const SELF = 'self-peer';

  function fakeNetwork(connected: string[] = []) {
    const connections = connected.map((peerId) => ({ remotePeer: pid(peerId) }));
    const hangUp = vi.fn(async (_peer: PeerId) => {});
    const network: StrandRevocationNetwork = {
      peerId: pid(SELF),
      getConnections: () => connections,
      hangUp
    };
    return { network, hangUp, connections };
  }

  /** The peer ids handed to hangUp, in call order. */
  function hungUp(hangUp: { mock: { calls: unknown[][] } }): string[] {
    return hangUp.mock.calls.map((call) => String(call[0]));
  }

  function enforcerWith(
    source: StrandRevocationRows,
    deps: Partial<StrandRevocationEnforcerDeps> = {}
  ): StrandRevocationEnforcer {
    return new StrandRevocationEnforcer({ label: 'teardown', readRows: async () => source, ...deps });
  }

  it('hangs up a newly revoked peer that is connected, and leaves a live member alone', async () => {
    const { network, hangUp } = fakeNetwork(['bad-peer', 'good-peer']);
    const enforcer = enforcerWith(
      rows(['live'], [['gone', 'bad-peer'], ['live', 'good-peer']]),
      { getNetwork: () => network }
    );

    // refresh() resolves only after the sweep — that is what makes "revoke, then
    // refreshRevocationEnforcement()" an immediate cut for the caller.
    await enforcer.refresh();

    expect(hungUp(hangUp)).toEqual(['bad-peer']);
  });

  it('does not call hangUp for a revoked peer with no open connection', async () => {
    const { network, hangUp } = fakeNetwork(['good-peer']);
    const enforcer = enforcerWith(rows(['live'], [['gone', 'bad-peer'], ['live', 'good-peer']]), {
      getNetwork: () => network
    });

    await enforcer.refresh();

    expect(hangUp).not.toHaveBeenCalled();
  });

  it('sweeps by MEMBERSHIP, not by an entered-the-set diff', async () => {
    // The peer is revoked while disconnected, so no diff pass would ever fire
    // for it again — a later connection (a resume, a missed refresh, a
    // reconnection between ticks) must still be cut.
    const { network, hangUp, connections } = fakeNetwork([]);
    const enforcer = enforcerWith(rows([], [['gone', 'bad-peer']]), { getNetwork: () => network });

    await enforcer.refresh();
    expect(hangUp).not.toHaveBeenCalled();

    connections.push({ remotePeer: pid('bad-peer') });
    await enforcer.refresh();

    expect(hungUp(hangUp)).toEqual(['bad-peer']);
  });

  it('hangs up every machine of a multi-machine removed party', async () => {
    const { network, hangUp } = fakeNetwork(['machine-1', 'machine-2', 'good-peer']);
    const enforcer = enforcerWith(
      rows(['live'], [['gone', 'machine-1'], ['gone', 'machine-2'], ['live', 'good-peer']]),
      { getNetwork: () => network }
    );

    await enforcer.refresh();

    expect(hungUp(hangUp).sort()).toEqual(['machine-1', 'machine-2']);
  });

  it('issues ONE hangUp for a peer holding two connections (direct + relayed)', async () => {
    // libp2p's hangUp closes every connection to the peer, relayed included —
    // hence one call, not one per connection.
    const { network, hangUp } = fakeNetwork(['bad-peer', 'bad-peer']);
    const enforcer = enforcerWith(rows([], [['gone', 'bad-peer']]), { getNetwork: () => network });

    await enforcer.refresh();

    expect(hungUp(hangUp)).toEqual(['bad-peer']);
  });

  it('survives a rejected hangUp and retries it on the next refresh', async () => {
    const { network, hangUp } = fakeNetwork(['bad-peer']);
    hangUp.mockRejectedValue(new Error('connection already closing'));
    const enforcer = enforcerWith(rows([], [['gone', 'bad-peer']]), { getNetwork: () => network });

    await expect(enforcer.refresh()).resolves.toBeUndefined();
    await enforcer.refresh();

    expect(hangUp).toHaveBeenCalledTimes(2);
  });

  it('survives a getConnections that throws — that pass tears nothing down', async () => {
    const hangUp = vi.fn(async (_peer: PeerId) => {});
    const network: StrandRevocationNetwork = {
      peerId: pid(SELF),
      getConnections: () => { throw new Error('node stopping'); },
      hangUp
    };
    const enforcer = enforcerWith(rows([], [['gone', 'bad-peer']]), { getNetwork: () => network });

    await expect(enforcer.refresh()).resolves.toBeUndefined();

    expect(hangUp).not.toHaveBeenCalled();
    expect(enforcer.isRevoked('bad-peer')).toBe(true);
  });

  it('is inert while the strand is quiesced (no live node to sweep)', async () => {
    const enforcer = enforcerWith(rows([], [['gone', 'bad-peer']]), { getNetwork: () => undefined });

    await expect(enforcer.refresh()).resolves.toBeUndefined();
    expect(enforcer.isRevoked('bad-peer')).toBe(true);
  });

  it('a getNetwork accessor that throws costs only that pass', async () => {
    const enforcer = enforcerWith(rows([], [['gone', 'bad-peer']]), {
      getNetwork: () => { throw new Error('no database'); }
    });

    await expect(enforcer.refresh()).resolves.toBeUndefined();
  });

  it('does not sweep when stop() lands before the read completes', async () => {
    const { network, hangUp } = fakeNetwork(['bad-peer']);
    let release: (result: StrandRevocationRows) => void = () => {};
    const enforcer = new StrandRevocationEnforcer({
      label: 'teardown',
      readRows: () => new Promise<StrandRevocationRows>((resolve) => { release = resolve; }),
      getNetwork: () => network
    });

    const inFlight = enforcer.refresh();
    enforcer.stop();
    release(rows([], [['gone', 'bad-peer']]));
    await inFlight;

    expect(hangUp).not.toHaveBeenCalled();
  });

  it('sweeps the connection list enumerated at the start of the pass', async () => {
    // A connection that opens mid-sweep belongs to the NEXT pass: the list is
    // taken once, from the same snapshot the refresh produced, so a peer
    // re-admitted between the read and the hangUp is at worst cut once.
    const { network, hangUp, connections } = fakeNetwork(['bad-peer-1']);
    hangUp.mockImplementation(async () => {
      connections.push({ remotePeer: pid('bad-peer-2') });
    });
    const enforcer = enforcerWith(
      rows([], [['gone', 'bad-peer-1'], ['gone', 'bad-peer-2']]),
      { getNetwork: () => network }
    );

    await enforcer.refresh();
    expect(hungUp(hangUp)).toEqual(['bad-peer-1']);

    await enforcer.refresh();
    expect(hungUp(hangUp)).toEqual(['bad-peer-1', 'bad-peer-1', 'bad-peer-2']);
  });

  describe('self-revocation', () => {
    it('signals ONCE however many refreshes find this node revoked, and tears nothing down', async () => {
      const onSelfRevoked = vi.fn();
      const { network, hangUp } = fakeNetwork([]);
      const enforcer = enforcerWith(rows([], [['gone', SELF]]), { getNetwork: () => network, onSelfRevoked });

      await enforcer.refresh();
      await enforcer.refresh();

      expect(onSelfRevoked).toHaveBeenCalledTimes(1);
      expect(hangUp).not.toHaveBeenCalled();
    });

    it('never hangs up its own peer id even if a self-connection is reported', async () => {
      const { network, hangUp } = fakeNetwork([SELF]);
      const enforcer = enforcerWith(rows([], [['gone', SELF]]), { getNetwork: () => network });

      await enforcer.refresh();

      expect(hangUp).not.toHaveBeenCalled();
    });

    it('still sweeps OTHER revoked peers in the pass that finds itself revoked', async () => {
      const onSelfRevoked = vi.fn();
      const { network, hangUp } = fakeNetwork(['bad-peer']);
      const enforcer = enforcerWith(rows([], [['gone', SELF], ['gone', 'bad-peer']]), {
        getNetwork: () => network,
        onSelfRevoked
      });

      await enforcer.refresh();

      expect(onSelfRevoked).toHaveBeenCalledTimes(1);
      expect(hungUp(hangUp)).toEqual(['bad-peer']);
    });

    it('a throwing handler does not derail the sweep', async () => {
      const { network, hangUp } = fakeNetwork(['bad-peer']);
      const enforcer = enforcerWith(rows([], [['gone', SELF], ['gone', 'bad-peer']]), {
        getNetwork: () => network,
        onSelfRevoked: () => { throw new Error('app handler broke'); }
      });

      await expect(enforcer.refresh()).resolves.toBeUndefined();
      expect(hungUp(hangUp)).toEqual(['bad-peer']);
    });

    it('re-arms on re-admission, so a SECOND removal signals again', async () => {
      // A manager can re-admit a party it removed (a fresh Member row makes the
      // orphaned bindings live again); the latch tracks the transition INTO the
      // set, not the enforcer's lifetime, so the second removal is reported too.
      const onSelfRevoked = vi.fn();
      const { network } = fakeNetwork([]);
      let source = rows([], [['gone', SELF]]);
      const enforcer = new StrandRevocationEnforcer({
        label: 'teardown',
        readRows: async () => source,
        getNetwork: () => network,
        onSelfRevoked
      });

      await enforcer.refresh();
      source = rows(['gone'], [['gone', SELF]]);
      await enforcer.refresh();
      source = rows([], [['gone', SELF]]);
      await enforcer.refresh();

      expect(onSelfRevoked).toHaveBeenCalledTimes(2);
    });

    it('does not fire for a node that is merely not a member of anything', async () => {
      const onSelfRevoked = vi.fn();
      const { network } = fakeNetwork([]);
      const enforcer = enforcerWith(rows(['live'], [['live', 'good-peer']]), {
        getNetwork: () => network,
        onSelfRevoked
      });

      await enforcer.refresh();

      expect(onSelfRevoked).not.toHaveBeenCalled();
    });

    it('signals onSelfRestored ONCE when this node leaves the set after a revocation, never on a first clean pass', async () => {
      // A sibling binding this node under the party's current key (or a re-admission) takes
      // it out of the set; the membership reconciler that stopped on the revocation restarts
      // on this edge, so it must fire once per exit and not for a node that was never in.
      const onSelfRevoked = vi.fn();
      const onSelfRestored = vi.fn();
      const { network } = fakeNetwork([]);
      let source = rows(['live'], [['live', SELF]]);
      const enforcer = new StrandRevocationEnforcer({
        label: 'teardown',
        readRows: async () => source,
        getNetwork: () => network,
        onSelfRevoked,
        onSelfRestored
      });

      await enforcer.refresh();
      expect(onSelfRestored).not.toHaveBeenCalled();

      source = rows([], [['live', SELF]]);
      await enforcer.refresh();
      expect(onSelfRevoked).toHaveBeenCalledTimes(1);
      expect(onSelfRestored).not.toHaveBeenCalled();

      source = rows(['live'], [['live', SELF]]);
      await enforcer.refresh();
      await enforcer.refresh();
      expect(onSelfRestored).toHaveBeenCalledTimes(1);
      expect(onSelfRevoked).toHaveBeenCalledTimes(1);
    });
  });
});

describe('connection gater composition', () => {
  async function revokedEnforcer(...revoked: string[]): Promise<StrandRevocationEnforcer> {
    const enforcer = enforcerOver(rows([], revoked.map((peerId) => ['gone', peerId])));
    await enforcer.refresh();
    return enforcer;
  }

  it('denies a revoked peer on all three composed hooks', async () => {
    const gater = createRevocationConnectionGater(await revokedEnforcer('bad-peer'));

    expect(await gater.denyDialPeer?.(pid('bad-peer'))).toBe(true);
    expect(await gater.denyInboundEncryptedConnection?.(pid('bad-peer'), maConn)).toBe(true);
    expect(await gater.denyInboundRelayReservation?.(pid('bad-peer'))).toBe(true);
  });

  it('admits an unrevoked peer on all three composed hooks', async () => {
    const gater = createRevocationConnectionGater(await revokedEnforcer('bad-peer'));

    expect(await gater.denyDialPeer?.(pid('good-peer'))).toBe(false);
    expect(await gater.denyInboundEncryptedConnection?.(pid('good-peer'), maConn)).toBe(false);
    expect(await gater.denyInboundRelayReservation?.(pid('good-peer'))).toBe(false);
  });

  it('honors a base-gater deny even for an unrevoked peer (deny from either denies)', async () => {
    const base: ConnectionGater = {
      denyDialPeer: () => true,
      denyInboundEncryptedConnection: () => true,
      denyInboundRelayReservation: () => true
    };
    const gater = createRevocationConnectionGater(await revokedEnforcer(), base);

    expect(await gater.denyDialPeer?.(pid('anyone'))).toBe(true);
    expect(await gater.denyInboundEncryptedConnection?.(pid('anyone'), maConn)).toBe(true);
    expect(await gater.denyInboundRelayReservation?.(pid('anyone'))).toBe(true);
  });

  it('a base-gater error is fail-open for the base, and the revocation check still runs', async () => {
    const base: ConnectionGater = {
      denyDialPeer: () => { throw new Error('base broke'); }
    };
    const gater = createRevocationConnectionGater(await revokedEnforcer('bad-peer'), base);

    // Base error + unrevoked peer → admitted (fail-open).
    expect(await gater.denyDialPeer?.(pid('good-peer'))).toBe(false);
    // Base error + revoked peer → the revocation layer still denies.
    expect(await gater.denyDialPeer?.(pid('bad-peer'))).toBe(true);
  });

  it('a revocation-check error is fail-open — the stream gate stands behind it', async () => {
    const gater = createRevocationConnectionGater({ isRevoked: () => { throw new Error('judge broke'); } });

    expect(await gater.denyDialPeer?.(pid('anyone'))).toBe(false);
    expect(await gater.denyInboundEncryptedConnection?.(pid('anyone'), maConn)).toBe(false);
    expect(await gater.denyInboundRelayReservation?.(pid('anyone'))).toBe(false);
  });

  it('preserves every base hook it does not compose (the RN/web permissive gater keeps working)', async () => {
    let called = false;
    const base: ConnectionGater = { denyDialMultiaddr: () => { called = true; return false; } };
    const gater = createRevocationConnectionGater(await revokedEnforcer(), base);

    const denied = await gater.denyDialMultiaddr?.(
      {} as Parameters<NonNullable<ConnectionGater['denyDialMultiaddr']>>[0]
    );

    expect(called).toBe(true);
    expect(denied).toBe(false);
  });
});

/**
 * A `Database` double whose membership tables gain a newly joined member
 * (`M2` + its binding `P2`) the moment the FIRST of the two MEMBERSHIP scans
 * has been issued — so one table is read pre-join and the other post-join.
 * Nothing holds the two scans to a single snapshot in production either, which
 * is why `readStrandRevocationRows` fixes their order. The invitation reads it
 * also answers are empty: they come after both membership scans precisely so
 * they cannot disturb this skew.
 */
function joinBetweenScansDb(): Database {
  let membershipScansIssued = 0;
  const joined = (): boolean => membershipScansIssued > 1;
  return {
    eval: (sql: string) => {
      if (sql.includes('Strand.MemberPeer')) {
        membershipScansIssued++;
        return rowsOf(joined()
          ? [{ MemberKey: 'M1', PeerId: 'P1' }, { MemberKey: 'M2', PeerId: 'P2' }]
          : [{ MemberKey: 'M1', PeerId: 'P1' }]);
      }
      if (sql.includes('Strand.Member')) {
        membershipScansIssued++;
        return rowsOf(joined() ? [{ Key: 'M1' }, { Key: 'M2' }] : [{ Key: 'M1' }]);
      }
      // `listOutstandingInvites`: its canonical-datetime round trip, then the
      // three invitation tables, none of which this fixture populates.
      return rowsOf(sql.includes('datetime') ? [{ Canonical: '2026-01-01T00:00:00' }] : []);
    }
  } as unknown as Database;
}

/** An async-iterable row sequence, as `Database.eval` returns one. */
function rowsOf(values: Array<Record<string, unknown>>): AsyncIterable<Record<string, unknown>> {
  return (async function* () { yield* values; })();
}

describe('read skew between the two scans (readStrandRevocationRows ordering)', () => {
  it('admits a member that joins mid-read — the skew window must never fail CLOSED', async () => {
    // Bindings are scanned FIRST, so the joiner's binding is simply absent from
    // the older snapshot. Scanning Member first would instead pair the newer
    // binding with the older key set and revoke a brand-new member.
    const rows = await readStrandRevocationRows(joinBetweenScansDb());
    const enforcer = enforcerOver(rows);
    await enforcer.refresh();

    expect(enforcer.isRevoked('P2')).toBe(false);
    expect(enforcer.revokedCount).toBe(0);
  });
});

describe('snapshot derivation from a REAL closed strand DB (readStrandRevocationRows)', () => {
  it('manager revocation denies every peer of the removed party; re-admission clears them', async () => {
    const { db, founder } = await openStrand('c');
    await registerMemberPeer(db, { memberKeyPair: founder, peerId: 'founder-peer' });

    const partyB = freshKeyPair();
    await addMemberByManager(db, { managerKeyPair: founder, memberKey: partyB.publicKeyB64 });
    // Two machines under one member key — the multi-machine removed party.
    await registerMemberPeer(db, { memberKeyPair: partyB, peerId: 'b-peer-1' });
    await registerMemberPeer(db, { memberKeyPair: partyB, peerId: 'b-peer-2' });

    const enforcer = new StrandRevocationEnforcer({
      label: 'real-db',
      readRows: () => readStrandRevocationRows(db)
    });
    await enforcer.refresh();
    expect(enforcer.revokedCount).toBe(0);

    await revokeMember(db, { managerKeyPair: founder, memberKey: partyB.publicKeyB64 });
    await enforcer.refresh();
    expect(enforcer.isRevoked('b-peer-1')).toBe(true);
    expect(enforcer.isRevoked('b-peer-2')).toBe(true);
    expect(enforcer.isRevoked('founder-peer')).toBe(false);

    // Re-admission: a fresh Member row for the same key → the old bindings stop
    // being orphans on the next refresh.
    await addMemberByManager(db, { managerKeyPair: founder, memberKey: partyB.publicKeyB64 });
    await enforcer.refresh();
    expect(enforcer.revokedCount).toBe(0);
  }, 30_000);

  it('self-departure (leaveStrand) produces the SAME enforcement as manager revocation', async () => {
    // Deliberately identical to the revocation path: remaining members' behavior
    // must not differ by exit path — both leave the same orphaned bindings.
    const { db, founder } = await openStrand('c');
    const partyC = freshKeyPair();
    await addMemberByManager(db, { managerKeyPair: founder, memberKey: partyC.publicKeyB64 });
    await registerMemberPeer(db, { memberKeyPair: partyC, peerId: 'c-peer' });

    await leaveStrand(db, { memberKeyPair: partyC });

    const enforcer = new StrandRevocationEnforcer({
      label: 'real-db-leave',
      readRows: () => readStrandRevocationRows(db)
    });
    await enforcer.refresh();
    expect(enforcer.isRevoked('c-peer')).toBe(true);
  }, 30_000);

  it('an open strand yields an empty deny set (no membership rows exist at all)', async () => {
    const { db } = await openStrand('o');

    const enforcer = new StrandRevocationEnforcer({
      label: 'real-db-open',
      readRows: () => readStrandRevocationRows(db)
    });
    await enforcer.refresh();
    expect(enforcer.revokedCount).toBe(0);
  }, 30_000);

  it('surfaces a live invitation as a placeable proof key, and stops once it is cancelled', async () => {
    // The production read is the only place the three redeemability rules reach the
    // proof verifier, and `listOutstandingInvites` compares expiry against the engine's
    // own canonical datetime — neither of those survives an injected-rows double.
    const { db, founder, strandId } = await openStrand('c');
    const enforcer = new StrandRevocationEnforcer({
      label: 'real-db-invite',
      readRows: () => readStrandRevocationRows(db)
    });

    // A joining party's first machine: no `Member` row for it exists anywhere yet, so
    // the invitation's own keypair is the only thing it can prove a claim with.
    const { inviteKey, invitePrivateKey } = await issueInvite(db, { managerKeyPair: founder });
    const proof = signAdmissionProof(strandId, 'joiner-peer', {
      publicKeyB64: inviteKey, privateKeyB64: invitePrivateKey
    });
    await enforcer.refresh();

    expect(enforcer.placeAdmissionProof(proof, strandId)).toBe('invite');

    await cancelInvite(db, { managerKeyPair: founder, inviteKey });
    await enforcer.refresh();

    expect(enforcer.placeAdmissionProof(proof, strandId)).toBe(false);
  }, 30_000);
});
