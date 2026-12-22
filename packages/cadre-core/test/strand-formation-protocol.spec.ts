import { describe, it, expect } from 'vitest';
import type { Libp2p } from '@libp2p/interface';
import {
  FormationListener,
  dialFormation,
  isValidResponderCreatesResult,
  sanitizeStrandAddrs,
  type FormationContactMessage,
  type FormationResultMessage,
  type FormationListenerOptions,
  type FormationProvisionResult,
  type ResponderProvisionOutcome
} from '../src/strand-formation-protocol.js';
import {
  FORMATION_REJECTION_RETRYABLE,
  FormationRejectedError,
  FormationUnreachableError,
  type FormationRejectionCode
} from '../src/strand-formation-rejection.js';
import type { StrandFormationDisclosure } from '../src/types.js';
import { mintContactJoiner, mintContactConsent, invalidConsentContacts } from './formation-consent-helper.js';
import { MockConnection, MockStream, captureHandler, streamDialer } from './formation-stream-helpers.js';
import { strandAddrsForAudience } from '../src/strand-addr-audience.js';
import { allRecordsHeld, holdHarness, settle } from './formation-hold-helpers.js';

// ── Frame helpers (mirror the on-wire 4-byte big-endian length prefix) ─────────

function encodeFrame(obj: unknown): Uint8Array {
  const body = new TextEncoder().encode(JSON.stringify(obj));
  const out = new Uint8Array(4 + body.length);
  new DataView(out.buffer).setUint32(0, body.length, false);
  out.set(body, 4);
  return out;
}

/** Decode the first length-prefixed frame from concatenated sent chunks. */
function decodeFirstFrame<T>(chunks: Uint8Array[]): T {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { all.set(c, off); off += c.length; }
  const length = new DataView(all.buffer, all.byteOffset, all.byteLength).getUint32(0, false);
  return JSON.parse(new TextDecoder().decode(all.subarray(4, 4 + length))) as T;
}

const realDisclosure: StrandFormationDisclosure = { partyId: 'initiator-key', purpose: 'real' };
const joiner = await mintContactJoiner();
const contact: FormationContactMessage = {
  token: 'invite-real',
  partyId: joiner.partyId,
  ...mintContactConsent(joiner, 'invite-real', realDisclosure),
  disclosure: realDisclosure,
  cadrePeerAddrs: ['/ip4/127.0.0.1/tcp/1/p2p/initiator']
};

const RESPONDER_IDENTITY = {
  partyId: 'responder-secret-id',
  cadrePeerAddrs: ['/ip4/10.0.0.1/tcp/2/p2p/responder']
};

/** A real Ed25519 peer id, so the sanitizer's multiaddr parse actually has to pass. */
const STRAND_PEER = '12D3KooWDpJ7As7BWAwRMfu1VU2WCqNjvq387JEYKDBj4kx6nXTN';

/** One dialable strand-network addr of {@link STRAND_PEER}, distinct per port. */
function strandAddr(port: number): string {
  return `/ip4/10.0.0.1/tcp/${port}/ws/p2p/${STRAND_PEER}`;
}

/** The responder's live strand-network addrs — the cross-party seed under test. */
const RESPONDER_STRAND_ADDRS = [strandAddr(9)];

/** A second real Ed25519 peer id, for the relay hop in a circuit address. */
const RELAY_PEER = '12D3KooWK99VoVxNE7XzyBwXEzW7xhK7Gpv85r9F3V3fyKSUKPH5';

/**
 * One strand node's advertised addresses, one of every kind libp2p hands back on a machine with
 * a relay reservation — relayed first, as `CadreNode.getStrandMultiaddrs` orders them. Two
 * relayed ones, because a circuit is only as dialable as the relay it names: `relayedLocally`
 * runs through this machine's own relay, which is every local scenario in this repo.
 */
const ADVERTISED = {
  relayed: `/ip4/198.18.7.9/tcp/4001/ws/p2p/${RELAY_PEER}/p2p-circuit/p2p/${STRAND_PEER}`,
  relayedLocally: `/ip4/127.0.0.1/tcp/4002/ws/p2p/${RELAY_PEER}/p2p-circuit/p2p/${STRAND_PEER}`,
  public: `/ip4/198.18.7.4/tcp/4001/ws/p2p/${STRAND_PEER}`,
  private: strandAddr(9),
  loopback: `/ip4/127.0.0.1/tcp/4001/ws/p2p/${STRAND_PEER}`
};
const ALL_ADVERTISED = [
  ADVERTISED.relayed, ADVERTISED.relayedLocally, ADVERTISED.public, ADVERTISED.private, ADVERTISED.loopback
];

/** Where a joiner reached the responder from, as libp2p reports an inbound connection. */
const JOINER_FROM = {
  publicInternet: `/ip4/203.0.113.7/tcp/51234/p2p/${RELAY_PEER}`,
  loopback: `/ip4/127.0.0.1/tcp/51234/p2p/${RELAY_PEER}`,
  publicRelay: `/ip4/198.18.7.9/tcp/4001/ws/p2p/${RELAY_PEER}/p2p-circuit/p2p/${STRAND_PEER}`,
  loopbackRelay: `/ip4/127.0.0.1/tcp/4001/ws/p2p/${RELAY_PEER}/p2p-circuit/p2p/${STRAND_PEER}`
};

function baseOptions(overrides: Partial<FormationListenerOptions>): {
  options: FormationListenerOptions;
  identityDisclosed: () => boolean;
  strandAddrsRead: () => string[];
} {
  let disclosed = false;
  const strandAddrLookups: string[] = [];
  const options: FormationListenerOptions = {
    validateToken: async () => ({ valid: true }),
    validateDisclosure: async () => true,
    provisionStrand: async (): Promise<ResponderProvisionOutcome> => ({
      approved: true,
      result: {
        strand: { strandId: 'strand-ok', createdBy: 'responder' },
        dbConnectionInfo: { endpoint: 'local', credentialsRef: '' }
      }
    }),
    getResponderIdentity: () => { disclosed = true; return RESPONDER_IDENTITY; },
    // Wired by DEFAULT so every `strandAddrs === undefined` assertion below is a real
    // claim about disclosure timing rather than a vacuous one about an unwired hook.
    resolveStrandAddrs: (strandId) => { strandAddrLookups.push(strandId); return RESPONDER_STRAND_ADDRS; },
    ...overrides
  };
  return { options, identityDisclosed: () => disclosed, strandAddrsRead: () => strandAddrLookups };
}

/** An approving `provisionStrand` that spends `delayMs` of real work before answering. */
function slowProvision(delayMs: number, strandId: string): () => Promise<ResponderProvisionOutcome> {
  return async () => {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    return {
      approved: true,
      result: {
        strand: { strandId, createdBy: 'responder' },
        dbConnectionInfo: { endpoint: 'local', credentialsRef: '' }
      }
    };
  };
}

// ── Disclosure-timing: the responder cadre must NEVER leak on a rejection ──────

describe('FormationListener disclosure timing (no responder cadre on rejection)', () => {
  it('rejects an invalid token without disclosing responder identity/cadre', async () => {
    let disclosureChecks = 0;
    const { options, identityDisclosed } = baseOptions({
      validateToken: async () => ({ valid: false, code: 'token-unknown' }),
      validateDisclosure: async () => { disclosureChecks++; return true; }
    });
    const listener = new FormationListener(options);
    const { node, invoke } = captureHandler();
    await listener.register(node);

    const stream = new MockStream([encodeFrame(contact)]);
    await invoke(stream);

    const result = decodeFirstFrame<FormationResultMessage>(stream.sent);
    expect(result.approved).toBe(false);
    expect(result.code).toBe('token-unknown');
    expect(result.partyId).toBeUndefined();
    expect(result.cadrePeerAddrs).toBeUndefined();
    expect(result.strandAddrs).toBeUndefined();
    // The responder identity must not even be read before a token passes.
    expect(identityDisclosed()).toBe(false);
    // Nor may a spent/forged token still drive the disclosure hook: the token gate comes first.
    expect(disclosureChecks).toBe(0);
  });

  it('rejects an invalid disclosure without disclosing responder cadre', async () => {
    let disclosureChecks = 0;
    const { options, identityDisclosed } = baseOptions({
      validateDisclosure: async () => { disclosureChecks++; return false; }
    });
    const listener = new FormationListener(options);
    const { node, invoke } = captureHandler();
    await listener.register(node);

    const stream = new MockStream([encodeFrame(contact)]);
    await invoke(stream);

    const result = decodeFirstFrame<FormationResultMessage>(stream.sent);
    expect(result.approved).toBe(false);
    expect(result.reason).toBe('Invalid disclosure');
    expect(result.cadrePeerAddrs).toBeUndefined();
    expect(result.strandAddrs).toBeUndefined();
    expect(identityDisclosed()).toBe(false);
    // The positive control for every `disclosureChecks === 0` assertion elsewhere: a contact
    // that clears consent + token DOES reach the hook, exactly once.
    expect(disclosureChecks).toBe(1);
  });

  it('rejects over the concurrency cap without disclosing responder cadre', async () => {
    const { options, identityDisclosed } = baseOptions({});
    const listener = new FormationListener({ ...options, maxConcurrentSessions: 0 });
    const { node, invoke } = captureHandler();
    await listener.register(node);

    const stream = new MockStream([encodeFrame(contact)]);
    await invoke(stream);

    const result = decodeFirstFrame<FormationResultMessage>(stream.sent);
    expect(result.approved).toBe(false);
    expect(result.reason).toBe('Too many concurrent formation sessions');
    expect(result.cadrePeerAddrs).toBeUndefined();
    expect(result.strandAddrs).toBeUndefined();
    expect(identityDisclosed()).toBe(false);
    expect(stream.closed).toBe(true);
  });

  it('discloses responder identity + provision result only after both validations pass', async () => {
    const { options, identityDisclosed, strandAddrsRead } = baseOptions({});
    const listener = new FormationListener(options);
    const { node, invoke } = captureHandler();
    await listener.register(node);

    const stream = new MockStream([encodeFrame(contact)]);
    await invoke(stream);

    const result = decodeFirstFrame<FormationResultMessage>(stream.sent);
    expect(result.approved).toBe(true);
    expect(result.partyId).toBe(RESPONDER_IDENTITY.partyId);
    expect(result.cadrePeerAddrs).toEqual(RESPONDER_IDENTITY.cadrePeerAddrs);
    expect(result.provisionResult?.strand.strandId).toBe('strand-ok');
    expect(result.provisionResult?.strand.createdBy).toBe('responder');
    expect(identityDisclosed()).toBe(true);
    // The cross-party seed rides the SAME disclosure gate, and is looked up for the
    // strand that was actually provisioned — never some other strand of this responder.
    expect(result.strandAddrs).toEqual(RESPONDER_STRAND_ADDRS);
    expect(strandAddrsRead()).toEqual(['strand-ok']);
  });

  it('never looks up strand addrs on a rejection, so a stranger cannot probe them', async () => {
    // The positive control for every `strandAddrs === undefined` assertion in this file:
    // the hook is wired, the token is not, and the hook is never even CALLED.
    const { options, strandAddrsRead } = baseOptions({ validateToken: async () => ({ valid: false, code: 'token-unknown' }) });
    const listener = new FormationListener(options);
    const { node, invoke } = captureHandler();
    await listener.register(node);

    const stream = new MockStream([encodeFrame(contact)]);
    await invoke(stream);

    expect(decodeFirstFrame<FormationResultMessage>(stream.sent).strandAddrs).toBeUndefined();
    expect(strandAddrsRead()).toEqual([]);
  });

  it('rejects a post-validation provisioning outcome without disclosing responder cadre', async () => {
    // The hook validated token + disclosure but then REJECTS (e.g. an unconverged host
    // strand). The listener must reply with a clean, non-disclosing approved:false.
    const { options, identityDisclosed } = baseOptions({
      provisionStrand: async (): Promise<ResponderProvisionOutcome> =>
        ({ approved: false, code: 'host-strand-unknown', reason: 'Host strand not yet available on this responder' })
    });
    const listener = new FormationListener(options);
    const { node, invoke } = captureHandler();
    await listener.register(node);

    const stream = new MockStream([encodeFrame(contact)]);
    await invoke(stream);

    const result = decodeFirstFrame<FormationResultMessage>(stream.sent);
    expect(result.approved).toBe(false);
    expect(result.reason).toBe('Host strand not yet available on this responder');
    expect(result.partyId).toBeUndefined();
    expect(result.cadrePeerAddrs).toBeUndefined();
    expect(result.strandAddrs).toBeUndefined();
    expect(result.provisionResult).toBeUndefined();
    // Identity is read only on the approval path — a rejection discloses nothing.
    expect(identityDisclosed()).toBe(false);
  });

  it('completes when provisionStrand is slower than stepTimeoutMs but within provisionTimeoutMs', async () => {
    // Regression: the responder used to run provisioning under the tiny per-wire-step
    // budget, so real work (a DB write, a hook call) could time out a join that would
    // otherwise have succeeded. provisionTimeoutMs is a separate, larger budget.
    const { options, identityDisclosed } = baseOptions({
      provisionStrand: slowProvision(30, 'strand-slow-but-ok')
    });
    const listener = new FormationListener({ ...options, stepTimeoutMs: 10, provisionTimeoutMs: 200 });
    const { node, invoke } = captureHandler();
    await listener.register(node);

    const stream = new MockStream([encodeFrame(contact)]);
    await invoke(stream);

    const result = decodeFirstFrame<FormationResultMessage>(stream.sent);
    expect(result.approved).toBe(true);
    expect(result.provisionResult?.strand.strandId).toBe('strand-slow-but-ok');
    expect(identityDisclosed()).toBe(true);
  });

  it('reports a timed-out provisionStrand as a retryable rejection, not a dropped stream', async () => {
    let capturedSignal: AbortSignal | undefined;
    const { options, identityDisclosed } = baseOptions({
      provisionStrand: (_contact: FormationContactMessage, signal?: AbortSignal): Promise<ResponderProvisionOutcome> => {
        capturedSignal = signal;
        return new Promise(() => { /* never settles */ });
      }
    });
    const listener = new FormationListener({ ...options, provisionTimeoutMs: 20 });
    const { node, invoke } = captureHandler();
    await listener.register(node);

    const stream = new MockStream([encodeFrame(contact)]);
    await invoke(stream);

    const result = decodeFirstFrame<FormationResultMessage>(stream.sent);
    expect(result.approved).toBe(false);
    expect(result.reason).toBe('Formation provisioning timed out');
    expect(result.partyId).toBeUndefined();
    expect(result.cadrePeerAddrs).toBeUndefined();
    expect(result.strandAddrs).toBeUndefined();
    expect(identityDisclosed()).toBe(false);
    expect(stream.closed).toBe(true);
    // The abandoned hook must have been CANCELLED, not merely left running.
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('clamps provisionTimeoutMs when it would outlive the session, so a slow hook still gets a reply', async () => {
    // provisionTimeoutMs (5000) >= sessionTimeoutMs (1000) must clamp to the responder
    // ceiling. At a 100 ms link the two validation reads are budgeted at 400, so the room is
    // session - (step 100 + validation 400) = 500, minus the reserve held back for the
    // initiator (capped at half the room) = 250. A provisioning hook that takes longer than
    // the clamped budget but would fit under the UNCLAMPED one must still see a clean
    // rejection frame — not silence from the outer session timeout firing first.
    const { options } = baseOptions({
      provisionStrand: slowProvision(950, 'strand-too-slow')
    });
    const listener = new FormationListener({
      ...options,
      linkRoundTripMs: 100,
      sessionTimeoutMs: 1000,
      stepTimeoutMs: 100,
      provisionTimeoutMs: 5000
    });
    const { node, invoke } = captureHandler();
    await listener.register(node);

    const stream = new MockStream([encodeFrame(contact)]);
    await invoke(stream);

    const result = decodeFirstFrame<FormationResultMessage>(stream.sent);
    expect(result.approved).toBe(false);
    expect(result.reason).toBe('Formation provisioning timed out');
  });

  it('clamps a provisionTimeoutMs that leaves no room for the preceding wire step', async () => {
    // 800ms fits under the 1000ms session on its own, but the session budget also has to
    // cover the contact read (stepTimeoutMs 400) and the two validation reads (400 at a
    // 100 ms link), so it clamps to session - 800 = 200ms, less the reserve held back for
    // the initiator (half of 200) = 100ms. A 700ms hook therefore gets a rejection frame;
    // without the headroom in the guard it would have run to 800ms and raced the session
    // timeout instead.
    const { options } = baseOptions({
      provisionStrand: slowProvision(700, 'strand-no-headroom')
    });
    const listener = new FormationListener({
      ...options,
      linkRoundTripMs: 100,
      sessionTimeoutMs: 1000,
      stepTimeoutMs: 400,
      provisionTimeoutMs: 800
    });
    const { node, invoke } = captureHandler();
    await listener.register(node);

    const stream = new MockStream([encodeFrame(contact)]);
    await invoke(stream);

    const result = decodeFirstFrame<FormationResultMessage>(stream.sent);
    expect(result.approved).toBe(false);
    expect(result.reason).toBe('Formation provisioning timed out');
  });

  it('treats provisionTimeoutMs 0 as unset — the default budget, not an instant timeout', async () => {
    // A 0/negative budget must not mean "fail immediately"; it means "no value supplied".
    const { options } = baseOptions({
      provisionStrand: slowProvision(30, 'strand-default-budget')
    });
    const listener = new FormationListener({ ...options, stepTimeoutMs: 10, provisionTimeoutMs: 0 });
    const { node, invoke } = captureHandler();
    await listener.register(node);

    const stream = new MockStream([encodeFrame(contact)]);
    await invoke(stream);

    const result = decodeFirstFrame<FormationResultMessage>(stream.sent);
    expect(result.approved).toBe(true);
    expect(result.provisionResult?.strand.strandId).toBe('strand-default-budget');
  });

  it('adopts a provisioning that lands inside the settle grace instead of replying "timed out"', async () => {
    // Regression: the work budget expiring must NOT report a timeout over an invite the hook
    // has in fact spent. provisionTimeoutMs 400 → work 200 + grace 200; the hook writes at
    // 300ms — after the abort but inside the grace — so its approval is adopted.
    let uses = 0;
    const { options, identityDisclosed } = baseOptions({
      validateToken: async () => (uses < 1 ? { valid: true } : { valid: false, code: 'token-spent' }),
      provisionStrand: async (): Promise<ResponderProvisionOutcome> => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        uses++; // stands in for the append-only FormationUsage insert: ignores the abort
        return {
          approved: true,
          result: {
            strand: { strandId: 'strand-late-but-landed', createdBy: 'responder' },
            dbConnectionInfo: { endpoint: 'local', credentialsRef: '' }
          }
        };
      }
    });
    const listener = new FormationListener({ ...options, provisionTimeoutMs: 400 });
    const { node, invoke } = captureHandler();
    await listener.register(node);

    const first = new MockStream([encodeFrame(contact)]);
    await invoke(first);

    const firstResult = decodeFirstFrame<FormationResultMessage>(first.sent);
    expect(firstResult.approved).toBe(true);
    expect(firstResult.reason).toBeUndefined();
    expect(firstResult.provisionResult?.strand.strandId).toBe('strand-late-but-landed');
    expect(firstResult.partyId).toBe(RESPONDER_IDENTITY.partyId);
    expect(identityDisclosed()).toBe(true);
    expect(uses).toBe(1);

    // The spend now belongs to a join the joiner was TOLD succeeded, so refusing a second
    // presentation of the same token is honest — not a silently lost invitation.
    const second = new MockStream([encodeFrame(contact)]);
    await invoke(second);
    expect(decodeFirstFrame<FormationResultMessage>(second.sent).code).toBe('token-spent');
  });

  it('adopts a REJECTION that lands inside the settle grace, reporting its reason non-disclosingly', async () => {
    // The other adoption branch: a hook that answers `approved: false` after the abort has its
    // own reason relayed — not overwritten with the generic 'Formation provisioning timed out',
    // which would tell the joiner to retry a formation the responder deliberately refused.
    const { options, identityDisclosed } = baseOptions({
      provisionStrand: async (): Promise<ResponderProvisionOutcome> => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return { approved: false, code: 'host-strand-unknown', reason: 'Host strand not yet available on this responder' };
      }
    });
    const listener = new FormationListener({ ...options, provisionTimeoutMs: 400 });
    const { node, invoke } = captureHandler();
    await listener.register(node);

    const stream = new MockStream([encodeFrame(contact)]);
    await invoke(stream);

    const result = decodeFirstFrame<FormationResultMessage>(stream.sent);
    expect(result.approved).toBe(false);
    expect(result.reason).toBe('Host strand not yet available on this responder');
    // A post-validation rejection still discloses nothing, adopted or not.
    expect(result.partyId).toBeUndefined();
    expect(result.cadrePeerAddrs).toBeUndefined();
    expect(result.strandAddrs).toBeUndefined();
    expect(identityDisclosed()).toBe(false);
  });

  it('does not abort provisioning that finishes inside its work budget', async () => {
    // The abort must fire only on overrun; a listener that aborted unconditionally would
    // still pass every timeout test above while cancelling healthy redemptions.
    let capturedSignal: AbortSignal | undefined;
    const { options } = baseOptions({
      provisionStrand: (_contact: FormationContactMessage, signal?: AbortSignal): Promise<ResponderProvisionOutcome> => {
        capturedSignal = signal;
        return slowProvision(20, 'strand-in-budget')();
      }
    });
    const listener = new FormationListener({ ...options, provisionTimeoutMs: 400 });
    const { node, invoke } = captureHandler();
    await listener.register(node);

    const stream = new MockStream([encodeFrame(contact)]);
    await invoke(stream);

    expect(decodeFirstFrame<FormationResultMessage>(stream.sent).approved).toBe(true);
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);
  });

  it('leaves the invite unspent when the hook observes its abort, so the same token retries', async () => {
    // The other half of the fix: a hook that honours the signal BEFORE writing abandons the
    // redemption. Session 1 gets a timeout with nothing spent; session 2 re-presents the SAME
    // contact frame and forms the strand.
    let uses = 0;
    let calls = 0;
    const { options } = baseOptions({
      validateToken: async () => (uses < 1 ? { valid: true } : { valid: false, code: 'token-spent' }),
      provisionStrand: (_contact: FormationContactMessage, signal?: AbortSignal): Promise<ResponderProvisionOutcome> => {
        if (++calls === 1) {
          // Writes nothing and rejects the moment the work budget aborts it — what
          // ControlFormationUsageRecorder does via FormationAbortedError.
          return new Promise((_resolve, reject) => {
            signal?.addEventListener(
              'abort',
              () => reject(new Error('Formation aborted before usage recording')),
              { once: true }
            );
          });
        }
        uses++;
        return Promise.resolve({
          approved: true,
          result: {
            strand: { strandId: 'strand-retry-ok', createdBy: 'responder' },
            dbConnectionInfo: { endpoint: 'local', credentialsRef: '' }
          }
        });
      }
    });
    const listener = new FormationListener({ ...options, provisionTimeoutMs: 100 });
    const { node, invoke } = captureHandler();
    await listener.register(node);

    const first = new MockStream([encodeFrame(contact)]);
    await invoke(first);
    const firstResult = decodeFirstFrame<FormationResultMessage>(first.sent);
    expect(firstResult.approved).toBe(false);
    expect(firstResult.reason).toBe('Formation provisioning timed out');
    expect(uses).toBe(0);

    const second = new MockStream([encodeFrame(contact)]);
    await invoke(second);
    const secondResult = decodeFirstFrame<FormationResultMessage>(second.sent);
    expect(secondResult.approved).toBe(true);
    expect(secondResult.provisionResult?.strand.strandId).toBe('strand-retry-ok');
    expect(uses).toBe(1);
  });

  it('carves the settle grace OUT of provisionTimeoutMs rather than adding it on top', async () => {
    // provisionTimeoutMs 500 → work 250 + grace 250, so a signal-ignoring never-settling hook
    // must be answered by ~500ms, not ~750ms. Adding the grace on top would push provisioning
    // past the initiator's await-response budget and break the nested timeout ladder.
    const { options } = baseOptions({
      provisionStrand: (): Promise<ResponderProvisionOutcome> => new Promise(() => { /* ignores the signal */ })
    });
    const listener = new FormationListener({ ...options, provisionTimeoutMs: 500 });
    const { node, invoke } = captureHandler();
    await listener.register(node);

    const started = Date.now();
    const stream = new MockStream([encodeFrame(contact)]);
    await invoke(stream);
    const elapsed = Date.now() - started;

    expect(decodeFirstFrame<FormationResultMessage>(stream.sent).reason).toBe('Formation provisioning timed out');
    expect(elapsed).toBeLessThanOrEqual(700);
  });

  it('converts an unexpected provisioning throw into a non-disclosing internal-error frame', async () => {
    // A future hook bug that THROWS must not reproduce the silent-drop symptom: a
    // best-effort approved:false frame is written before the stream closes.
    const { options, identityDisclosed } = baseOptions({
      provisionStrand: async (): Promise<ResponderProvisionOutcome> => { throw new Error('boom'); }
    });
    const listener = new FormationListener(options);
    const { node, invoke } = captureHandler();
    await listener.register(node);

    const stream = new MockStream([encodeFrame(contact)]);
    await invoke(stream);

    const result = decodeFirstFrame<FormationResultMessage>(stream.sent);
    expect(result.approved).toBe(false);
    expect(result.reason).toBe('Internal formation error');
    expect(result.partyId).toBeUndefined();
    expect(result.cadrePeerAddrs).toBeUndefined();
    expect(result.strandAddrs).toBeUndefined();
    expect(identityDisclosed()).toBe(false);
    expect(stream.closed).toBe(true);
  });
});

// ── The record-arrival hold: a redemption that is only early waits for its records ──

describe('FormationListener record-arrival hold', () => {
  it('holds a redemption whose host-strand row is missing, and approves once it lands', async () => {
    // The behaviour the hold exists for. The always-on machine that answers a members-only
    // redemption needs the host strand's control row, written seconds earlier on the inviting
    // phone; before this it refused `host-strand-unknown` and the joiner's retry landed well
    // after the row did. So: nothing is validated while the row is missing, the record landing
    // in the control store wakes the session, and the SAME contact is then approved — on the
    // first request, with no retry.
    const records = { ...allRecordsHeld(), strand: false };
    const harness = holdHarness(records);
    let tokenChecks = 0;
    const { options } = baseOptions({
      validateToken: async () => { tokenChecks++; return { valid: true }; },
      holdForRecordArrival: (request) => harness.hold.hold(request)
    });
    const listener = new FormationListener(options);
    const { node, invoke } = captureHandler();
    await listener.register(node);

    const stream = new MockStream([encodeFrame(contact)]);
    const session = invoke(stream);
    await settle();
    // The hold sits AFTER the consent check and BEFORE the token check, so the session is
    // parked with nothing read from the invitation tables yet.
    expect(tokenChecks).toBe(0);
    expect(harness.hold.heldCount).toBe(1);

    records.strand = true;
    harness.landRecord();
    // Past the feed's debounce window but far short of the allowance: this proves the wake,
    // not the bound.
    await harness.clock.advance(1_000);
    await session;

    expect(harness.hold.heldCount).toBe(0);
    expect(tokenChecks).toBe(1);
    const result = decodeFirstFrame<FormationResultMessage>(stream.sent);
    expect(result.approved).toBe(true);
    expect(result.provisionResult?.strand.strandId).toBe('strand-ok');
  });
});

// ── Cross-party strand addrs on the result (the joiner's only discovery seed) ──

describe('FormationListener strandAddrs disclosure', () => {
  /** Read one approved result out of a listener built from `overrides`. */
  async function approvedResult(
    overrides: Partial<FormationListenerOptions>
  ): Promise<FormationResultMessage> {
    const { options } = baseOptions(overrides);
    const listener = new FormationListener(options);
    const { node, invoke } = captureHandler();
    await listener.register(node);
    const stream = new MockStream([encodeFrame(contact)]);
    await invoke(stream);
    return decodeFirstFrame<FormationResultMessage>(stream.sent);
  }

  it('approves with NO strandAddrs when the responder holds no live strand node', async () => {
    // The responder-provisions path mints a strand that has not launched yet, so an empty
    // answer is the NORMAL case — it must never turn a valid redemption into a failure.
    const result = await approvedResult({ resolveStrandAddrs: () => [] });
    expect(result.approved).toBe(true);
    expect(result.provisionResult?.strand.strandId).toBe('strand-ok');
    expect(result.strandAddrs).toBeUndefined();
  });

  it('approves with NO strandAddrs when no resolver is wired at all', async () => {
    const result = await approvedResult({ resolveStrandAddrs: undefined });
    expect(result.approved).toBe(true);
    expect(result.strandAddrs).toBeUndefined();
  });

  it('approves with NO strandAddrs when the resolver throws', async () => {
    // The seed is an optimization; the consent row is the commitment. A strand runtime
    // torn down mid-session must cost the joiner its seed, never its join.
    const result = await approvedResult({
      resolveStrandAddrs: () => { throw new Error('strand runtime gone'); }
    });
    expect(result.approved).toBe(true);
    expect(result.provisionResult?.strand.strandId).toBe('strand-ok');
    expect(result.strandAddrs).toBeUndefined();
  });

  it('caps the disclosed list so the result frame stays bounded', async () => {
    const many = Array.from({ length: 40 }, (_v, i) => strandAddr(1000 + i));
    const result = await approvedResult({ resolveStrandAddrs: () => many });
    expect(result.strandAddrs).toHaveLength(16);
    expect(result.strandAddrs).toEqual(many.slice(0, 16));
  });

  it('skips a malformed entry rather than failing the formation over it', async () => {
    const good = strandAddr(9);
    const alsoGood = strandAddr(10);
    const result = await approvedResult({
      resolveStrandAddrs: () => [good, 'not-a-multiaddr', alsoGood, good]
    });
    expect(result.approved).toBe(true);
    expect(result.strandAddrs).toEqual([good, alsoGood]);
  });

  it('discloses only what the joiner could dial, judged by where it dialed in from', async () => {
    // The responder's own list is dominated by addresses only its own network can reach, and
    // `/ip4/127.0.0.1/…` across a party boundary names the JOINER's loopback. The listener
    // derives the audience from the connection; `strandAddrsForAudience` applies it, wired here
    // exactly as `CadreNode.getStrandMultiaddrs` wires it.
    const disclosedTo = async (remoteAddr: string): Promise<string[] | undefined> => {
      const { options } = baseOptions({
        resolveStrandAddrs: (_strandId, audience) => strandAddrsForAudience(ALL_ADVERTISED, audience).addrs
      });
      const listener = new FormationListener(options);
      const { node, invoke } = captureHandler();
      await listener.register(node);
      const stream = new MockStream([encodeFrame(contact)]);
      await invoke(stream, remoteAddr);
      return decodeFirstFrame<FormationResultMessage>(stream.sent).strandAddrs;
    };

    // A joiner out on the internet: only the two addresses that name something it can reach. The
    // circuit through this machine's own relay is not one of them — `127.0.0.1` is no more
    // dialable as a relay hop than it is as a destination.
    expect(await disclosedTo(JOINER_FROM.publicInternet)).toEqual([ADVERTISED.relayed, ADVERTISED.public]);
    // A joiner on this very machine — every local scenario in this repo, and any joiner whose
    // connection a proxy here forwards — still gets the lot, with the two addresses that work from
    // anywhere moved to the front, where the cap on the list cannot cut them.
    const allWidestFirst = [
      ADVERTISED.relayed, ADVERTISED.public, ADVERTISED.relayedLocally, ADVERTISED.private, ADVERTISED.loopback
    ];
    expect(await disclosedTo(JOINER_FROM.loopback)).toEqual(allWidestFirst);
    // Relayed: the remote address names the RELAY's host, not the joiner's, so it is evidence
    // only when the relay itself is unreachable from off this machine's network.
    expect(await disclosedTo(JOINER_FROM.publicRelay)).toEqual([ADVERTISED.relayed, ADVERTISED.public]);
    expect(await disclosedTo(JOINER_FROM.loopbackRelay)).toEqual(allWidestFirst);
  });
});

// ── sanitizeStrandAddrs: the shared wire-boundary normalizer ───────────────

describe('sanitizeStrandAddrs', () => {
  it('returns [] for anything that is not an array', () => {
    expect(sanitizeStrandAddrs(undefined)).toEqual([]);
    expect(sanitizeStrandAddrs(null)).toEqual([]);
    expect(sanitizeStrandAddrs(strandAddr(9))).toEqual([]);
    expect(sanitizeStrandAddrs({ 0: strandAddr(9) })).toEqual([]);
  });

  it('drops non-strings, empties, unparsables and duplicates, preserving order', () => {
    const a = strandAddr(9);
    const b = strandAddr(10);
    expect(sanitizeStrandAddrs([a, 42, '', 'nonsense', a, b])).toEqual([a, b]);
  });

  it('caps at 16 entries', () => {
    const many = Array.from({ length: 25 }, (_v, i) => strandAddr(2000 + i));
    expect(sanitizeStrandAddrs(many)).toEqual(many.slice(0, 16));
  });
});

// ── Joiner-consent pre-check: pure crypto, before any hook runs ────────────────

describe('FormationListener joiner-consent pre-check', () => {
  it('rejects tampered/mismatched/malformed consent before validating the token', async () => {
    for (const [label, bad] of await invalidConsentContacts(contact)) {
      let tokenChecks = 0;
      let disclosureChecks = 0;
      let provisions = 0;
      const { options, identityDisclosed } = baseOptions({
        validateToken: async () => { tokenChecks++; return { valid: true }; },
        validateDisclosure: async () => { disclosureChecks++; return true; },
        provisionStrand: async () => {
          provisions++;
          return {
            approved: true,
            result: {
              strand: { strandId: 'strand-should-not-exist', createdBy: 'responder' },
              dbConnectionInfo: { endpoint: 'local', credentialsRef: '' }
            }
          };
        }
      });
      const listener = new FormationListener(options);
      const { node, invoke } = captureHandler();
      await listener.register(node);

      const stream = new MockStream([encodeFrame(bad)]);
      await invoke(stream);

      const result = decodeFirstFrame<FormationResultMessage>(stream.sent);
      expect(result.approved, label).toBe(false);
      expect(result.reason, label).toBe('Invalid joiner consent');
      expect(result.partyId, label).toBeUndefined();
      expect(result.cadrePeerAddrs, label).toBeUndefined();
      expect(result.strandAddrs, label).toBeUndefined();
      expect(identityDisclosed(), label).toBe(false);
      expect(tokenChecks, label).toBe(0);
      // validateDisclosure is a host-supplied hook that may do arbitrary work (an allowlist
      // read, an approval call) over attacker-chosen text, so an unsigned contact must not
      // reach it either.
      expect(disclosureChecks, label).toBe(0);
      // Nothing downstream of the pre-check runs either: a bad consent must never reach the
      // side-effecting hook that mints or seats a strand, so a refused contact cannot leave a
      // half-formed strand behind for the writer to trip over.
      expect(provisions, label).toBe(0);
    }
  });

  it('accepts a disclosure whose keys arrive in another order — the CANONICAL form is signed', async () => {
    // Nothing on the wire preserves key order, so the joiner signs canonicalJson(disclosure)
    // and the responder recomputes it. A responder comparing raw JSON text would reject this.
    const reordered: FormationContactMessage = {
      ...contact,
      disclosure: { purpose: realDisclosure.purpose, partyId: realDisclosure.partyId }
    };
    let tokenChecks = 0;
    const { options } = baseOptions({
      validateToken: async () => { tokenChecks++; return { valid: true }; }
    });
    const listener = new FormationListener(options);
    const { node, invoke } = captureHandler();
    await listener.register(node);

    const stream = new MockStream([encodeFrame(reordered)]);
    await invoke(stream);

    expect(decodeFirstFrame<FormationResultMessage>(stream.sent).approved).toBe(true);
    expect(tokenChecks).toBe(1);
  });
});

// ── isValidResponderCreatesResult rejection matrix (the initiator's floor) ─────

describe('isValidResponderCreatesResult rejection matrix', () => {
  const good: FormationResultMessage = {
    approved: true,
    partyId: 'responder-id',
    cadrePeerAddrs: ['/ip4/10.0.0.1/tcp/2/p2p/responder'],
    provisionResult: {
      strand: { strandId: 'strand-1', createdBy: 'responder' },
      dbConnectionInfo: { endpoint: 'local', credentialsRef: '' }
    }
  };

  it('accepts a fully-formed responderCreates result', () => {
    expect(isValidResponderCreatesResult(good)).toBe(true);
  });

  it('rejects when not approved', () => {
    expect(isValidResponderCreatesResult({ ...good, approved: false })).toBe(false);
  });

  it('rejects a missing disclosed identity', () => {
    expect(isValidResponderCreatesResult({ ...good, partyId: undefined })).toBe(false);
  });

  it('rejects empty cadre addresses', () => {
    expect(isValidResponderCreatesResult({ ...good, cadrePeerAddrs: [] })).toBe(false);
  });

  it('rejects deprecated cadre-*.local placeholder addresses', () => {
    expect(isValidResponderCreatesResult({ ...good, cadrePeerAddrs: ['cadre-a-1.local'] })).toBe(false);
    expect(isValidResponderCreatesResult({ ...good, cadrePeerAddrs: ['cadre-b-2.local'] })).toBe(false);
  });

  it('rejects a missing or empty strand id', () => {
    expect(isValidResponderCreatesResult({ ...good, provisionResult: undefined })).toBe(false);
    expect(isValidResponderCreatesResult({
      ...good,
      provisionResult: { ...good.provisionResult!, strand: { strandId: '', createdBy: 'responder' } }
    })).toBe(false);
  });

  it('accepts a result with an absent or empty strandAddrs', () => {
    // An empty cross-party seed is the NORMAL responder-provisions outcome; a validator
    // that rejected it would make every unbound redemption fail.
    expect(isValidResponderCreatesResult(good)).toBe(true);
    expect(isValidResponderCreatesResult({ ...good, strandAddrs: [] })).toBe(true);
    expect(isValidResponderCreatesResult({ ...good, strandAddrs: [strandAddr(9)] })).toBe(true);
  });

  it('rejects a strand the responder did not create', () => {
    expect(isValidResponderCreatesResult({
      ...good,
      provisionResult: { ...good.provisionResult!, strand: { strandId: 'strand-1', createdBy: 'initiator' } }
    })).toBe(false);
  });
});

// ── dialFormation: the sole provision-result guard on the initiator ────────────

/** A mock node whose formation dial returns a stream pre-loaded with one response frame. */
function dialNode(response: FormationResultMessage): { node: Libp2p; stream: MockStream } {
  const stream = new MockStream([encodeFrame(response)]);
  return { node: streamDialer(async () => stream), stream };
}

describe('dialFormation provision-result invariant', () => {
  const responderAddrs = ['/ip4/127.0.0.1/tcp/1'];

  it('returns the responder-provisioned strand on an approved result', async () => {
    const provisionResult: FormationProvisionResult = {
      strand: { strandId: 'strand-from-responder', createdBy: 'responder' },
      dbConnectionInfo: { endpoint: 'local', credentialsRef: '' }
    };
    const { node, stream } = dialNode({
      approved: true,
      partyId: RESPONDER_IDENTITY.partyId,
      cadrePeerAddrs: RESPONDER_IDENTITY.cadrePeerAddrs,
      provisionResult
    });

    const result = await dialFormation(node, { contact, responderAddrs, validateResponse: async () => true });
    expect(result.provision).toEqual(provisionResult);
    // A responder that disclosed no strand addrs yields an empty seed, never undefined —
    // callers above this boundary never have to null-check it.
    expect(result.strandAddrs).toEqual([]);
    expect(stream.closed).toBe(true);
  });

  it('returns the responder strand addrs, sanitized, so a padded or junk list cannot reach the seed', async () => {
    const provisionResult: FormationProvisionResult = {
      strand: { strandId: 'strand-with-addrs', createdBy: 'responder' },
      dbConnectionInfo: { endpoint: 'local', credentialsRef: '' }
    };
    const good = strandAddr(7);
    const alsoGood = strandAddr(8);
    const padded = Array.from({ length: 30 }, (_v, i) => strandAddr(3000 + i));
    const { node } = dialNode({
      approved: true,
      partyId: RESPONDER_IDENTITY.partyId,
      cadrePeerAddrs: RESPONDER_IDENTITY.cadrePeerAddrs,
      strandAddrs: [good, 'garbage', alsoGood, good, ...padded],
      provisionResult
    });

    const result = await dialFormation(node, { contact, responderAddrs, validateResponse: async () => true });
    expect(result.provision).toEqual(provisionResult);
    expect(result.strandAddrs).toHaveLength(16);
    expect(result.strandAddrs.slice(0, 2)).toEqual([good, alsoGood]);
    expect(result.strandAddrs).not.toContain('garbage');
  });

  it('throws when the responder approves but returns no provision result', async () => {
    // This is the lone guard carrying the provision-result invariant after the mode
    // discriminator was removed — an approved-but-resultless reply must abort, not
    // resolve undefined.
    const { node } = dialNode({
      approved: true,
      partyId: RESPONDER_IDENTITY.partyId,
      cadrePeerAddrs: RESPONDER_IDENTITY.cadrePeerAddrs
    });

    await expect(
      dialFormation(node, { contact, responderAddrs, validateResponse: async () => true })
    ).rejects.toThrow(/Missing provision result/);
  });

  it('bounds await-response by provisionTimeoutMs, not the tiny dial-connect dialTimeoutMs', async () => {
    // Regression for the initiator side: the result read used to share one step budget with
    // dial-connect, so a responder doing real provisioning work could blow a 5s budget even
    // though the join would have succeeded. Delay the response frame past dialTimeoutMs but
    // within provisionTimeoutMs and confirm the dial still resolves.
    const provisionResult: FormationProvisionResult = {
      strand: { strandId: 'strand-delayed', createdBy: 'responder' },
      dbConnectionInfo: { endpoint: 'local', credentialsRef: '' }
    };
    const response: FormationResultMessage = {
      approved: true,
      partyId: RESPONDER_IDENTITY.partyId,
      cadrePeerAddrs: RESPONDER_IDENTITY.cadrePeerAddrs,
      provisionResult
    };
    class DelayedResponseStream extends MockStream {
      async *[Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
        await new Promise((resolve) => setTimeout(resolve, 30));
        yield encodeFrame(response);
      }
    }
    const stream = new DelayedResponseStream([]);
    const node = streamDialer(async () => stream);

    const result = await dialFormation(node, {
      contact,
      responderAddrs,
      validateResponse: async () => true,
      dialTimeoutMs: 10,
      provisionTimeoutMs: 200
    });
    expect(result.provision).toEqual(provisionResult);
  });

  it('fails the await-response read with its own timeout when the responder never answers', async () => {
    // The initiator must surface the await-response budget, not hang until the whole-session
    // timeout — and must still close the stream on the way out.
    class SilentStream extends MockStream {
      [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
        return { next: () => new Promise<IteratorResult<Uint8Array>>(() => { /* never delivers a frame */ }) };
      }
    }
    const stream = new SilentStream([]);
    const node = streamDialer(async () => stream);

    await expect(dialFormation(node, {
      contact,
      responderAddrs,
      validateResponse: async () => true,
      sessionTimeoutMs: 500,
      dialTimeoutMs: 10,
      provisionTimeoutMs: 50
    })).rejects.toThrow(/Formation await-response timed out after 50ms/);
    expect(stream.closed).toBe(true);
  });
});

// ── dialFormation: the joiner closes the connection its own dial opened ──────────

describe('dialFormation connection lifetime', () => {
  const responderAddrs = ['/ip4/127.0.0.1/tcp/1'];
  const refusal = encodeFrame({ approved: false, code: 'busy', reason: 'busy' });
  const dial = (node: Libp2p): Promise<unknown> =>
    dialFormation(node, { contact, responderAddrs, validateResponse: async () => true }).catch((error: unknown) => error);

  it('closes the connection its dial opened once the last formation using it is done', async () => {
    // Two formations to one responder share the connection the first dial opened. The second
    // sees it as already held, but formation opened it, so the second counts as a user too.
    let answerFirst!: () => void;
    const firstAnswered = new Promise<void>((resolve) => { answerFirst = resolve; });
    class HeldStream extends MockStream {
      async *[Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
        await firstAnswered;
        yield refusal;
      }
    }
    const streams: MockStream[] = [new HeldStream([]), new MockStream([refusal])];
    const shared = new MockConnection(async () => streams.shift()!);
    let held: MockConnection[] = [];
    const node = {
      getConnections: () => held,
      dial: async () => { held = [shared]; return shared; }
    } as unknown as Libp2p;

    const first = dial(node);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await dial(node)).toBeInstanceOf(FormationRejectedError);
    expect(shared.closed).toBe(false);

    answerFirst();
    expect(await first).toBeInstanceOf(FormationRejectedError);
    expect(shared.closed).toBe(true);
  });

  it('leaves open a connection the node held before it dialed', async () => {
    // A same-party responder is normally reached over the cadre mesh's existing connection.
    const held = new MockConnection(async () => new MockStream([refusal]));
    const node = { getConnections: () => [held], dial: async () => held } as unknown as Libp2p;

    expect(await dial(node)).toBeInstanceOf(FormationRejectedError);
    expect(held.closed).toBe(false);
  });
});

// ── dialFormation failure classification (what a joiner branches on to retry or stop) ──

describe('dialFormation failure classification', () => {
  const dial = (node: Libp2p, responderAddrs = ['/ip4/127.0.0.1/tcp/1']): Promise<unknown> =>
    dialFormation(node, { contact, responderAddrs, validateResponse: async () => true }).then(
      () => { throw new Error('expected the dial to fail'); },
      (error: unknown) => error
    );

  /** The specified retryable set, written out so a change to the table has to change this too. */
  const RETRYABLE: FormationRejectionCode[] = [
    'token-unknown', 'approval-unavailable',
    'host-strand-unknown', 'host-strand-not-running', 'host-party-key-missing', 'host-strand-invite-refused',
    'host-strand-unavailable',
    'busy', 'provisioning-timeout', 'consent-already-recorded', 'conflict', 'control-data-unreachable', 'internal'
  ];

  it('throws FormationRejectedError carrying each code, retryable exactly for the retryable set', async () => {
    for (const code of Object.keys(FORMATION_REJECTION_RETRYABLE) as FormationRejectionCode[]) {
      const error = await dial(dialNode({ approved: false, code, reason: `refused: ${code}` }).node);
      expect(error, code).toBeInstanceOf(FormationRejectedError);
      expect(error, code).toMatchObject({ code, reason: `refused: ${code}`, retryable: RETRYABLE.includes(code) });
    }
  });

  it('reads an absent or unknown code as unrecognized and retryable', async () => {
    // A responder on another version may send no code or one this build lacks; `constructor`
    // checks the lookup does not reach the table's prototype.
    for (const code of [undefined, 'from-a-newer-build', 'constructor']) {
      const frame = { approved: false, code, reason: 'refused' } as unknown as FormationResultMessage;
      const error = await dial(dialNode(frame).node);
      expect(error, String(code)).toBeInstanceOf(FormationRejectedError);
      expect(error, String(code)).toMatchObject({ code: 'unrecognized', retryable: true });
    }
  });

  it('throws FormationUnreachableError when no address parses or every address refuses the dial', async () => {
    const unparsable = await dial(dialNode({ approved: true }).node, ['not-a-multiaddr']);
    expect(unparsable).toBeInstanceOf(FormationUnreachableError);
    expect(unparsable).toMatchObject({ message: 'No responder addresses available for formation', retryable: true });

    const refusal = new AggregateError([new Error('connect ECONNREFUSED 10.0.0.1:1')], 'All multiaddr dials failed');
    const node = { getConnections: () => [], dial: async () => { throw refusal; } } as unknown as Libp2p;
    const refused = await dial(node);
    expect(refused).toBeInstanceOf(FormationUnreachableError);
    expect((refused as Error).message).toContain('ECONNREFUSED 10.0.0.1:1');
    expect((refused as Error).cause).toBe(refusal);
  });
});
