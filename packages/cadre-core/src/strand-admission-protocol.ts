/**
 * The in-band exchange that carries a closed-strand admission proof: a machine
 * presents the signed claim `strand-admission-proof.ts` mints, and the machine
 * it dialed records a short-lived grant for it.
 *
 * ## Why the proof travels in-band
 *
 * A closed strand's durable statement of who belongs is its membership rows, and
 * a machine is named there by a `Strand.MemberPeer` binding. The very first
 * machine of a joining party has no binding anywhere yet, and the machine that
 * ends up starting a joined strand is often not the machine that performed the
 * formation (`docs/strands/formation.md` → "The membership invitation on other
 * machines") — so nothing decided at formation time can name the machine that
 * will actually dial, because one machine cannot compute a sibling's strand peer
 * id. Presenting the claim live, over a stream, is what covers that gap at every
 * serving machine and across restarts of both sides.
 *
 * ## The shape of the exchange
 *
 * Modeled on `strand-addr-protocol.ts` and deliberately not a second framing: a
 * dedicated protocol id, 4-byte big-endian length-prefixed JSON frames,
 * `node.handle` on the receiver, `node.dialProtocol` on the client, the shared
 * `ControlStream` primitives from `control-stream.ts`, and
 * {@link decodeLengthPrefixedFrame} for the prefix and length guards. One
 * request, one response, each side reading to EOF under a read timeout.
 *
 * ## Authorization
 *
 * **This protocol is deliberately NOT behind `authorizeInboundStream`.** That
 * option gates only the Optimystic database and blob protocols
 * (`../optimystic/packages/db-p2p/src/inbound-authorization.ts`); a protocol
 * registered through `node.handle` is outside it. That is what makes the proof
 * reachable by a machine the allowlist has not placed yet — the same shape the
 * control network uses for `/sereus/cadre-invite/1.0.0`, where a device that is
 * not yet a member must be able to reach the exchange that makes it one.
 *
 * The receiver's one check that the pure verifier cannot make is here: the proof
 * must name the peer that presented it. libp2p's encrypted handshake already
 * established that the dialer holds that peer id's private key, so a proof
 * naming peer id P is useless to anyone but P — which is why the proof carries
 * no challenge and no nonce.
 *
 * **What a placed grant buys.** `isAdmitted` honours it, and that is the verdict
 * a closed strand's per-stream gate answers with, so a grant is what gets a
 * machine with no binding yet served on the strand's database protocols — for the
 * grant's life (`STRAND_ADMISSION_GRANT_TTL_MS`), after which a durable binding
 * has to have replaced it.
 */

import debug from 'debug';
import type { Connection, DialTarget, IdentifyResult, Libp2p } from '@libp2p/interface';
import type { Ed25519KeyPair } from './ed25519-key.js';
import {
  signAdmissionProof,
  STRAND_ADMISSION_GRANT_TTL_MS,
  type StrandAdmissionProof,
  type StrandAdmissionProofKind
} from './strand-admission-proof.js';
import { decodeLengthPrefixedFrame } from './seed-bootstrap.js';
import { groupAddrsByPeerId } from './peer-addr-book.js';
import { type ControlStream, withDeadline, exchangeFrame, readStreamToEnd, replyAndClose } from './control-stream.js';
import { relayedRequestBudgetMs } from './link-budget.js';
import { defaultTimeoutScheduler, type TimeoutScheduler } from './timeout-scheduler.js';
import { describeThrown, toError } from './describe-thrown.js';

const log = debug('sereus:cadre:strand-admit');

/** Protocol id for the closed-strand admission exchange. */
export const STRAND_ADMIT_PROTOCOL = '/sereus/strand-admit/1.0.0';

/** What the prover sends: the proof from `strand-admission-proof.ts`, unchanged. */
export type StrandAdmitRequest = StrandAdmissionProof;

export type StrandAdmitStatus =
  /** The proof was placed; a grant stands for this peer id. */
  | 'granted'
  /** The proof names a key this machine cannot place, or does not verify. */
  | 'refused'
  /** This machine cannot answer right now: no snapshot read has succeeded yet, or the stream cap is spent. */
  | 'unavailable';

/**
 * The reply, which carries no detail beyond the status. A refusal must not tell
 * the prover anything about the strand's membership — and it cannot, since the
 * prover had to hold the private key of whatever it signed with, so there is no
 * oracle here to narrow. Kept that way anyway; it costs nothing.
 */
export interface StrandAdmitResponse {
  status: StrandAdmitStatus;
}

/**
 * Maximum admission frame size. A proof is four short strings — a strand id, a
 * peer id and two base64url 32/64-byte values — so 8 KiB is already generous.
 * Far below `strand-addr`'s 64 KiB, deliberately: this protocol answers peers
 * the allowlist has not placed, so the bytes one stream can make the receiver
 * buffer are worth bounding tightly.
 */
const MAX_ADMIT_SIZE = 8 * 1024;

/** Default time the receiver waits for an inbound request frame before aborting (ms). */
// eslint-disable-next-line no-restricted-syntax -- link-independent: a receiver cap on one small request frame on a stream the peer already opened; it bounds a peer that opens a stream and never sends, not the dial
const DEFAULT_ADMIT_READ_TIMEOUT_MS = 10_000;

/**
 * Default cap on concurrent inbound admission streams — a cap on the node, not
 * per peer, so a single peer can indeed spend it. That is the bound that matters:
 * the exchange is open to unplaced peers, and what is being protected is the
 * memory and timers in-flight streams hold, whoever opened them. An exchange is
 * ~1 KiB and sub-second, so 32 is generous for legitimate use (a strand's whole
 * membership presenting at once) while keeping a flood's footprint small. Over
 * the cap the reply is `unavailable`, which tells the prover to come back.
 */
const DEFAULT_MAX_CONCURRENT_ADMITS = 32;

/**
 * Read a libp2p stream to EOF and decode the single length-prefixed JSON frame
 * it carries. Bounded by `timeoutMs` (a never-half-closing peer is aborted, not
 * awaited forever) and capped at {@link MAX_ADMIT_SIZE}.
 */
async function readFrame<T>(stream: ControlStream, timeoutMs: number): Promise<T> {
  const data = await readStreamToEnd(stream, { maxBytes: MAX_ADMIT_SIZE, timeoutMs, label: 'Strand-admit' });
  const body = decodeLengthPrefixedFrame(data, MAX_ADMIT_SIZE);
  return JSON.parse(new TextDecoder().decode(body)) as T;
}

/**
 * Shape check on a decoded request. The frame is untrusted wire input, so a body
 * that is not an object of four strings — `null` included — is a malformed frame
 * and never reaches the verifier, whose parameter is typed and would throw on
 * property access instead of refusing.
 */
function isStrandAdmitRequest(value: unknown): value is StrandAdmitRequest {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { strandId, peerId, publicKey, signature } = value as Record<string, unknown>;
  return typeof strandId === 'string' && typeof peerId === 'string'
    && typeof publicKey === 'string' && typeof signature === 'string';
}

/**
 * What the receiver needs from the membership snapshot: whether any read of it
 * has succeeded, and the placement itself. `StrandRevocationEnforcer` satisfies
 * it structurally, which is what `StrandInstanceManager` passes — narrow, so the
 * handler unit-tests against a two-member stub and takes no dependency on the
 * strand database. The placement reads nothing but memory, so an unproven peer
 * cannot make this machine do a database read.
 */
export interface StrandAdmissionJudge {
  /** False until the first successful membership read; a proof cannot place before it. */
  readonly ready: boolean;
  /** Verify `proof` against the current snapshot and record a grant when it holds. */
  placeAdmissionProof(proof: StrandAdmissionProof, strandId: string): StrandAdmissionProofKind | false;
}

/** Dependencies the {@link StrandAdmissionService} receiver needs from its host. */
export interface StrandAdmissionServiceOptions {
  /** The strand this handler answers for; a proof naming another strand is refused. */
  strandId: string;
  /** The snapshot a proof is placed against. */
  judge: StrandAdmissionJudge;
  /**
   * Time to wait for the inbound request frame before aborting the read (ms).
   * Defaults to {@link DEFAULT_ADMIT_READ_TIMEOUT_MS}.
   */
  readTimeoutMs?: number;
  /**
   * Cap on concurrent inbound admission streams (defaults to
   * {@link DEFAULT_MAX_CONCURRENT_ADMITS}). Over the cap an `unavailable` reply
   * is returned with no frame read and no proof verified.
   */
  maxConcurrent?: number;
  /**
   * Called with the proving peer's id each time a proof PLACES a grant — the one moment a
   * closed strand's admission verdict for a peer changes from no to yes.
   *
   * It exists because a proof can only arrive AFTER the prover connects (the connection is what
   * carries it), so everything this machine gates on `isAdmitted` has already judged that peer
   * once, and refused it. Without a signal here, nothing re-judges until the next connection —
   * which for a joiner is the end of its join, not a moment inside it. `StrandInstanceManager`
   * uses it to re-offer the strand's blocks to the newly admitted peer
   * (`peer-join-backfill.ts`); see `docs/strands/formation.md` -> "Joining: no writes before the
   * first sync".
   *
   * Synchronous and best-effort, and a throw out of it is contained: the grant is already
   * recorded by the time this runs, so a failing listener must not turn a `granted` reply into a
   * reset stream.
   */
  onGranted?: (peerId: string) => void;
}

/**
 * Receiver side: registers a {@link STRAND_ADMIT_PROTOCOL} handler on the
 * strand's libp2p node and records a grant for each proof it can place.
 * Constructed for closed strands only.
 */
export class StrandAdmissionService {
  private readonly readTimeoutMs: number;
  private readonly maxConcurrent: number;
  private node: Libp2p | null = null;
  /** In-flight inbound streams, used to enforce {@link maxConcurrent}. */
  private activeStreams = 0;

  constructor(private readonly options: StrandAdmissionServiceOptions) {
    this.readTimeoutMs = options.readTimeoutMs ?? DEFAULT_ADMIT_READ_TIMEOUT_MS;
    this.maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT_ADMITS;
  }

  /** Number of in-flight inbound admission streams. */
  get activeCount(): number {
    return this.activeStreams;
  }

  /**
   * Register the handler on the strand node. Rejects when libp2p refuses the
   * registration; the node reference is kept only once the handler is in place,
   * so {@link shutdown} has nothing to unhandle after a failed registration.
   */
  async initialize(node: Libp2p): Promise<void> {
    // `runOnLimitedConnection: true` is REQUIRED: a prover behind NAT reaches this
    // machine over a circuit-relay connection, which libp2p marks "limited", and
    // that is exactly the connection a joiner has before any direct path exists.
    // Refusing the stream there would refuse the proof on the only connection the
    // prover has (same reasoning as strand-addr).
    await node.handle(STRAND_ADMIT_PROTOCOL, async (rawStream: unknown, rawConnection: unknown) => {
      await this.handleStream(rawStream as ControlStream, (rawConnection as Connection).remotePeer.toString());
    }, { runOnLimitedConnection: true });
    this.node = node;
    log('[%s] admission handler registered: %s', this.options.strandId, STRAND_ADMIT_PROTOCOL);
  }

  /**
   * Unregister the handler and release the node reference. Contains its own
   * failure: this runs inside `releaseRuntime`, where a throw would abandon the
   * rest of a runtime's teardown — the database close and the node stop.
   */
  async shutdown(): Promise<void> {
    const node = this.node;
    if (!node) {
      return;
    }
    this.node = null;
    try {
      await node.unhandle(STRAND_ADMIT_PROTOCOL);
    } catch (error) {
      log('[%s] unregistering the admission handler failed: %s', this.options.strandId, describeThrown(error));
    }
    log('[%s] admission handler shut down', this.options.strandId);
  }

  /**
   * Read one request, decide it, and reply.
   *
   * A frame that cannot be read — malformed, truncated, oversized, or never
   * half-closed — resets the stream with nothing recorded and nothing replied,
   * rather than answering a status: there is no request to answer, and a peer
   * sending garbage is told nothing. Everything else gets a status, so a prover
   * can tell "come back later" from "refused".
   *
   * A throw out of {@link decide} lands here too and resets the stream the same
   * way. That is a bug rather than a peer's doing — the judge contains the
   * crypto plugin's own throws — so it is logged and never escapes the handler.
   */
  private async handleStream(stream: ControlStream, remotePeerId: string): Promise<void> {
    if (this.activeStreams >= this.maxConcurrent) {
      log('[%s] admission from %s over the stream cap (%d) — unavailable',
        this.options.strandId, remotePeerId, this.maxConcurrent);
      await replyAndClose(stream, { status: 'unavailable' } satisfies StrandAdmitResponse, 'Strand-admit');
      return;
    }

    this.activeStreams++;
    try {
      const request = await readFrame<unknown>(stream, this.readTimeoutMs);
      if (!isStrandAdmitRequest(request)) {
        throw new Error('Strand-admit request is not a proof');
      }
      await replyAndClose(stream, { status: this.decide(request, remotePeerId) } satisfies StrandAdmitResponse, 'Strand-admit');
    } catch (error) {
      log('[%s] admission stream from %s reset: %s', this.options.strandId, remotePeerId, describeThrown(error));
      abortQuietly(stream, toError(error));
    } finally {
      this.activeStreams--;
    }
  }

  /**
   * Decide one well-formed request, recording a grant when it places. Exposed
   * (not private) so the decision matrix unit-tests directly, as strand-addr's
   * `processAddrRequest` is.
   *
   * In order:
   *
   *  - **The proof names the presenting peer.** The check the pure verifier
   *    cannot make, and what binds a captured proof to the one peer that can use
   *    it (see the module doc).
   *  - **The proof names this strand.** Cheap, and it keeps a proof minted for
   *    one strand from being presented to another. (The verifier checks this too,
   *    against the same value — here it is a refusal that costs no signature
   *    check.)
   *  - **The snapshot has been read at least once.** Before that the key sets are
   *    empty and every proof would refuse, so the honest answer is `unavailable`:
   *    the prover should come back, not give up.
   *  - **The proof places.** A grant is recorded, {@link StrandAdmissionServiceOptions.onGranted}
   *    is told, and the reply is `granted`.
   */
  decide(proof: StrandAdmitRequest, remotePeerId: string): StrandAdmitStatus {
    if (proof.peerId !== remotePeerId) {
      log('[%s] admission proof from %s names peer %s — refusing',
        this.options.strandId, remotePeerId, proof.peerId);
      return 'refused';
    }
    if (proof.strandId !== this.options.strandId) {
      log('[%s] admission proof from %s names strand %s — refusing',
        this.options.strandId, remotePeerId, proof.strandId);
      return 'refused';
    }
    if (!this.options.judge.ready) {
      log('[%s] admission proof from %s cannot be judged yet (no membership read has succeeded) — unavailable',
        this.options.strandId, remotePeerId);
      return 'unavailable';
    }
    const kind = this.options.judge.placeAdmissionProof(proof, this.options.strandId);
    if (!kind) {
      return 'refused';
    }
    this.notifyGranted(remotePeerId);
    return 'granted';
  }

  /** Report a placed grant to the host, containing a listener's throw (see {@link StrandAdmissionServiceOptions.onGranted}). */
  private notifyGranted(peerId: string): void {
    try {
      this.options.onGranted?.(peerId);
    } catch (error) {
      log('[%s] onGranted listener for %s threw: %s', this.options.strandId, peerId, describeThrown(error));
    }
  }
}

/** Reset a stream without letting the reset itself throw out of a handler. */
function abortQuietly(stream: ControlStream, error: Error): void {
  try {
    stream.abort(error);
  } catch (abortError) {
    log('aborting an admission stream failed: %s', describeThrown(abortError));
  }
}

/** How presenting one proof to one peer ended; `unreachable` folds every failure. */
export type StrandAdmitOutcome = StrandAdmitStatus | 'unreachable';

/** Options for {@link presentAdmissionProof}. */
export interface PresentAdmissionProofOptions {
  /**
   * The presenter's declared link round trip (`NetworkConfig.linkRoundTripMs`),
   * from which the dial deadline is derived when {@link timeoutMs} is not given.
   */
  linkRoundTripMs?: number;
  /** Deadline for the whole attempt — dial, request, response — in ms. */
  timeoutMs?: number;
  /** Override the protocol id (defaults to {@link STRAND_ADMIT_PROTOCOL}). */
  protocolId?: string;
}

/**
 * Client side: present `proof` to one peer and report what it answered. Never
 * throws — a failed dial, a peer that serves no admission handler, a timeout or a
 * malformed reply all read as `'unreachable'`, because the presenter's response
 * to each of them is the same (present again at the next sweep).
 *
 * The attempt's deadline is `relayedRequestBudgetMs` at the declared link, the
 * same budget strand-addr gives one small request over a possibly relayed dial.
 */
export async function presentAdmissionProof(
  node: Libp2p,
  target: DialTarget,
  proof: StrandAdmissionProof,
  options: PresentAdmissionProofOptions = {}
): Promise<StrandAdmitOutcome> {
  const timeoutMs = options.timeoutMs ?? relayedRequestBudgetMs(options.linkRoundTripMs);
  try {
    // One deadline for the attempt: its signal aborts an in-flight dial and resets
    // a live stream, so neither the connect nor the response-read leaks.
    return await withDeadline(
      timeoutMs,
      `Strand-admit present to ${describeTarget(target)}`,
      (signal) => sendAdmitRequest(node, target, options.protocolId ?? STRAND_ADMIT_PROTOCOL, proof, timeoutMs, signal)
    );
  } catch (error) {
    log('presenting an admission proof to %s failed: %s', describeTarget(target), describeThrown(error));
    return 'unreachable';
  }
}

/** Open one stream, send the proof, half-close, and read the status back. */
async function sendAdmitRequest(
  node: Libp2p,
  target: DialTarget,
  protocolId: string,
  proof: StrandAdmissionProof,
  timeoutMs: number,
  signal: AbortSignal
): Promise<StrandAdmitStatus> {
  // `runOnLimitedConnection: true`: the receiver is often reachable only over a
  // circuit-relay connection, and this exchange is one tiny request→response well
  // within a relay's data and duration cap.
  const rawStream = await node.dialProtocol(target, protocolId, { runOnLimitedConnection: true, signal });
  const response = await exchangeFrame(
    rawStream as unknown as ControlStream,
    signal,
    proof,
    (stream) => readFrame<unknown>(stream, timeoutMs),
    'Strand-admit dial aborted by timeout'
  );
  if (!isStrandAdmitResponse(response)) {
    throw new Error('Malformed strand-admit response');
  }
  return response.status;
}

const STRAND_ADMIT_STATUSES: ReadonlySet<string> = new Set<StrandAdmitStatus>(['granted', 'refused', 'unavailable']);

/** Shape check on a decoded reply: the responder is another machine, so a reply without a known status is a failed exchange. */
function isStrandAdmitResponse(value: unknown): value is StrandAdmitResponse {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { status } = value as Record<string, unknown>;
  return typeof status === 'string' && STRAND_ADMIT_STATUSES.has(status);
}

/** Short label for a dial target, which may be a peer id, one address, or a group of them. */
function describeTarget(target: DialTarget): string {
  return Array.isArray(target) ? target.map((addr) => addr.toString()).join(', ') : target.toString();
}

/**
 * How long between two sweeps of the presenter: half the grant TTL, so a grant
 * never lapses while this machine is still unplaced, and a machine that proved
 * before the receiver's first snapshot read gets a second chance well inside the
 * life of the first grant.
 */
export const STRAND_ADMISSION_PRESENT_INTERVAL_MS = STRAND_ADMISSION_GRANT_TTL_MS / 2;

/**
 * Bottom rung of the per-peer retry ladder: how long after a peer answered anything
 * other than `granted` before it is presented to again. Doubles per non-granted
 * outcome up to {@link STRAND_ADMISSION_MAX_RETRY_INTERVAL_MS}.
 *
 * Deliberately the same value and the same shape as the membership reconciler's
 * unfinished-join ladder (`strand-membership-reconciler.ts` →
 * `INITIAL_JOIN_RETRY_INTERVAL_MS`), and sized for the same reason: what it retries
 * resolves in about a second — a receiver finishing its first membership read, an
 * invitation row replicating to it, a relayed dial that timed out once.
 */
export const STRAND_ADMISSION_RETRY_INTERVAL_MS = 1_000;

/**
 * Cap of the per-peer retry ladder. Sized against the window the ladder has to land
 * inside: the first-sync gate gives a joiner `DEFAULT_STRAND_FIRST_SYNC_TIMEOUT_MS`
 * (`strand-first-sync-gate.ts`) to be served at all, so the ladder must keep covering
 * that whole window rather than exhausting itself a couple of minutes in. A minute
 * between attempts on a peer that has refused many times in a row is cheap — one
 * ~1 KiB request→response — and still prompt relative to that window.
 */
export const STRAND_ADMISSION_MAX_RETRY_INTERVAL_MS = 60_000;

/** One peer to present to, and how to reach it. */
interface AdmitTarget {
  /** The peer's id — a sweep presents at most once per peer id. */
  peerId: string;
  /** What `dialProtocol` is given: the peer id itself, or the addresses that reach it. */
  dial: DialTarget;
}

/**
 * One peer's retry ladder — see {@link StrandAdmissionPresenter}'s "The retry ladder".
 * Per peer, so one peer refusing never slows another's retries.
 */
interface AdmitLadder {
  /** The delay the armed rung used, ms; the next rung is this doubled, capped. */
  delayMs: number;
  /** The armed retry timer, or undefined while its retry is in flight. */
  timer: unknown;
  /** How to reach the peer on the retry — the target the last attempt used. */
  dial: DialTarget;
  /**
   * The connection the last attempt ran over, or undefined when none was open (a dial
   * that failed). What tells a reconnect from an identify-push on the same connection.
   */
  connectionId: string | undefined;
}

/** Dependencies the {@link StrandAdmissionPresenter} needs. */
export interface StrandAdmissionPresenterDeps {
  /** The strand being proved, and the log tag. */
  strandId: string;
  /** The strand's libp2p node: what dials, and whose `peer:identify` drives the listener. */
  node: Libp2p;
  /**
   * The keys this machine can prove with, read LAZILY per sweep — a staged
   * invitation is spent between sweeps, and re-presenting a consumed credential
   * would only earn a refusal. A staged invitation comes FIRST — see "Which proof
   * goes first" in {@link StrandAdmissionPresenter}'s own doc. A throw is
   * contained: a malformed key means this machine presents nothing, never that
   * bring-up fails.
   */
  provingKeys: () => readonly Ed25519KeyPair[];
  /**
   * The strand's configured bootstrap addresses — the machines a joiner was handed
   * by its formation result, which is exactly the set it must reach to sync. An
   * address naming no peer id is skipped, since the per-peer dedupe needs one;
   * a strand's seed addresses always carry theirs.
   */
  bootstrapAddrs?: readonly string[];
  /**
   * Peer ids never to present to — this strand's relays. They serve no admission
   * handler, so presenting to one costs a refused protocol negotiation per sweep
   * and gains nothing. Same exclusion the strand's redial loop makes.
   */
  excluded?: ReadonlySet<string>;
  /** Declared link round trip, for each attempt's deadline. */
  linkRoundTripMs?: number;
  /** Wait between sweeps; defaults to {@link STRAND_ADMISSION_PRESENT_INTERVAL_MS}. */
  repeatMs?: number;
  /** Timer seam; omit for real (unref'd) timeouts. */
  scheduler?: TimeoutScheduler;
}

/**
 * Presents this machine's admission proof to the strand's other machines, so a
 * machine with no binding they can see yet is still served while its binding
 * replicates. Closed strands only, and only on a machine that holds a provable
 * key.
 *
 * Never throws and never delays bring-up: `StrandInstanceManager` starts it right
 * after the strand's libp2p node exists and does not await it, which is the point
 * — a joiner's proof has to reach the machines it is about to read from before it
 * reads from them.
 *
 * Stopped once the strand's membership reconciler latches its done state: this
 * machine's own binding is then in place and replicating, and the allowlist is
 * the durable answer. A presenter left running costs one small stream per peer
 * per sweep, so stopping it late is a cost rather than a fault — which is why
 * nothing here reads the database to ask whether it is still needed.
 *
 * ## The retry ladder
 *
 * The sweep alone is far too slow to get a joiner admitted: half the grant TTL is
 * fifteen minutes, and the first-sync gate gives up in six
 * (`DEFAULT_STRAND_FIRST_SYNC_TIMEOUT_MS`). The peer a joiner must reach is often
 * momentarily unable to admit it — it has not finished its first membership read
 * (`unavailable`), the invitation row has not replicated to it yet (`refused`), or
 * one relayed dial spent its budget (`unreachable`) — and every one of those
 * resolves in seconds. So every non-granted outcome arms a retry, per peer, on a
 * doubling ladder from {@link STRAND_ADMISSION_RETRY_INTERVAL_MS} capped at
 * {@link STRAND_ADMISSION_MAX_RETRY_INTERVAL_MS}. Same vocabulary and same shape as
 * the membership reconciler's unfinished-join ladder.
 *
 * Four things move a ladder:
 *
 *  - **A grant clears it.** The sweep is what refreshes a standing grant; the
 *    ladder exists only to reach a peer that has not granted yet.
 *  - **A sweep supersedes every ladder.** It presents to everyone anyway, so it
 *    cancels the pending rungs and each of its own non-granted outcomes starts a
 *    fresh ladder at the bottom.
 *  - **A new connection restarts one at the bottom rung** — the strongest evidence
 *    available that whatever made the last attempt fail has changed. An
 *    identify-push on the connection the last attempt already ran over is not a new
 *    connection and leaves the rung alone.
 *  - **{@link StrandAdmissionPresenter.stop} drops them all.**
 *
 * ## Which proof goes first
 *
 * A staged formation invitation is presented BEFORE the party's own membership key
 * (the order {@link StrandAdmissionPresenterDeps.provingKeys} returns). An
 * invitation is staged only while a join is outstanding, and during a join the
 * membership-key proof is CERTAIN to be refused — the party has no `Strand.Member`
 * row anywhere yet — so ordering by which proof can actually place beats ordering by
 * which party shape is more common. A seated party holding a stale staged invitation
 * pays one extra attempt for it, bounded by one request budget, in the window
 * between a join landing and its invitation being dropped.
 *
 * NOTE: cost while it runs is one `peer:identify` listener plus one timer per
 * running closed strand, and one stream per peer per sweep — linear in strand
 * count, negligible at the handful a device or host runs, and gone once the join
 * finishes. The same shape `PeerJoinBackfill`'s own NOTE bounds: if a node ever
 * hosts strands by the hundred, move to one shared listener that dispatches by
 * strand id rather than shortening the sweep.
 *
 * NOTE: the ladder's steady-state cost is a peer that keeps answering `refused`
 * being presented to about once a minute, rather than once per sweep, for as long
 * as the presenter runs — and the presenter is stopped only when the membership
 * reconciler latches done, so a strand whose reconciler is never armed (a storage
 * replica, a machine holding no membership key) keeps paying it. Accepted: one
 * ~1 KiB request→response a minute per unplaced peer. If that ever shows up as
 * traffic, stop each ladder after a rung count rather than lengthening the sweep —
 * lengthening it is what put issue #72's joiner on a fifteen-minute wait.
 */
export class StrandAdmissionPresenter {
  private readonly onIdentify: (evt: CustomEvent<IdentifyResult>) => void;
  /** Peer ids presented to since the current sweep began — see {@link sweep}. */
  private readonly presentedTo = new Set<string>();
  /** Retry ladder per peer that has not granted yet, keyed by peer id. */
  private readonly ladders = new Map<string, AdmitLadder>();
  private readonly repeatMs: number;
  private readonly scheduler: TimeoutScheduler;
  private timer: unknown;
  private listening = false;
  private stopped = false;
  /** Tail of the presentation chain, so two sweeps (or a sweep and an identify) never overlap. */
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly deps: StrandAdmissionPresenterDeps) {
    this.repeatMs = deps.repeatMs ?? STRAND_ADMISSION_PRESENT_INTERVAL_MS;
    this.scheduler = deps.scheduler ?? defaultTimeoutScheduler;
    this.onIdentify = (evt) => this.presentToPeer(evt.detail);
  }

  /** Peer ids presented to in the current sweep — test/diagnostic surface. */
  get presentedCount(): number {
    return this.presentedTo.size;
  }

  /**
   * Subscribe to `peer:identify` and start the first sweep (not awaited).
   *
   * `peer:identify` rather than `connection:open` for the reason
   * `WebrtcUpgradeService` and `PeerJoinBackfill` use it: libp2p dispatches it per
   * new connection and on every identify-push, and by then the peer is ready to
   * negotiate a protocol. A second call, or one after {@link stop}, is a no-op.
   *
   * A machine holding neither the party's membership key nor a staged invitation
   * can prove nothing, so it stays inert — no listener, no timer, no streams. It
   * is bound by a sibling instead (`docs/strands/membership.md` → "Binding the
   * party's machines"), which is the fallback the design names for exactly this
   * machine. The proofs minted to answer the question are discarded, which costs
   * less than a second key-reading path beside {@link mintProofs}.
   *
   * NOTE: inertness is decided once, from the keys held at launch, while
   * {@link StrandAdmissionPresenterDeps.provingKeys} is read per sweep everywhere
   * else. A machine that launches with neither key and acquires one afterwards
   * therefore presents nothing until its next launch or wake — a closed strand
   * joined on another machine of the party stages its invitation here as soon as
   * the pending-join row replicates (`CadreNode.stageMembershipInvitesFromPendingJoins`),
   * on a machine whose `StrandPartyKey` row may not have arrived yet. Harmless
   * while a sibling binds it. If a joiner is ever seen waiting on that, start
   * unconditionally and let each sweep's empty key list keep the presenter quiet;
   * the cost is one listener and one timer per closed strand that can never prove.
   */
  start(): void {
    if (this.listening || this.stopped) return;
    if (this.mintProofs().length === 0) {
      log('[%s] admission presenter inert: this machine holds no key to prove a claim with', this.deps.strandId);
      return;
    }
    this.listening = true;
    this.deps.node.addEventListener('peer:identify', this.onIdentify);
    this.sweep('launch');
    log('[%s] admission presenter started (sweeping every %dms)', this.deps.strandId, this.repeatMs);
  }

  /**
   * Unsubscribe and schedule nothing further — the sweep timer and every pending
   * ladder rung. An attempt already in flight is not cancelled — it is bounded by
   * its own deadline and fails on its own once the node stops, which is the next
   * thing `releaseRuntime` does. Idempotent.
   */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.listening) {
      this.deps.node.removeEventListener('peer:identify', this.onIdentify);
      this.listening = false;
    }
    this.scheduler.clearTimeout(this.timer);
    this.timer = undefined;
    this.clearLadders();
    log('[%s] admission presenter stopped', this.deps.strandId);
  }

  /**
   * One pass over every peer reachable now — the configured bootstrap machines and
   * every open connection — followed by the next pass armed behind it.
   *
   * A sweep FORGETS who it presented to before it: a peer that reconnects between
   * sweeps must be presented to again, and clearing the set is what lets the
   * identify listener do that. A grant for a peer still connected is refreshed by
   * the sweep itself.
   *
   * It drops every pending ladder rung in the same breath, and for the same reason:
   * it is about to present to all of those peers anyway, so a rung left armed would
   * only race its pass. Each non-granted outcome of this pass arms a fresh ladder at
   * the bottom rung (see "The retry ladder" in the class doc).
   */
  private sweep(cause: string): void {
    this.enqueue(async () => {
      this.presentedTo.clear();
      this.clearLadders();
      const proofs = this.mintProofs();
      log('[%s] admission sweep (%s): %d proof(s) to present', this.deps.strandId, cause, proofs.length);
      if (proofs.length > 0) {
        await this.presentTo([...this.bootstrapTargets(), ...this.connectedTargets()], proofs);
      }
      this.armNextSweep();
    });
  }

  /** Arm the next sweep, unless stopped. A sweep is armed only once the previous one settles, so passes cannot stack. */
  private armNextSweep(): void {
    if (this.stopped) return;
    this.timer = this.scheduler.setTimeout(() => this.sweep('interval'), this.repeatMs);
  }

  /**
   * Present to one peer this sweep has not reached yet, as its identify arrives.
   * Dialed by the `PeerId` the event carried, so libp2p reuses the connection
   * that just identified.
   *
   * A peer that is mid-ladder is the other case this handles: when the identify ran
   * over a connection other than the one that peer's last attempt used, this is a
   * NEW connection rather than an identify-push on the old one, and the ladder
   * restarts at the bottom rung.
   */
  private presentToPeer(result: IdentifyResult): void {
    const id = result.peerId.toString();
    if (this.stopped || this.deps.excluded?.has(id)) return;
    if (this.restartLadderOnReconnect(id, result.connection.id)) return;
    if (this.presentedTo.has(id)) return;
    this.enqueue(async () => {
      const proofs = this.mintProofs();
      if (proofs.length > 0) {
        await this.presentTo([{ peerId: id, dial: result.peerId }], proofs);
      }
    });
  }

  /**
   * A peer mid-ladder has reconnected: restart its ladder at the bottom rung and
   * report that this identify was handled. False when the peer has no ladder (it
   * granted, or has not been presented to) or when `connectionId` is the connection
   * its last attempt already ran over — an identify-push, which is no evidence of
   * anything having changed.
   *
   * Arming the bottom rung rather than presenting immediately is what keeps a
   * flapping peer to one small stream per second. The ladder keeps its recorded dial
   * target: that is the target already known to reach this peer, and for a joiner's
   * seed machine it is the configured bootstrap addresses rather than a bare peer id.
   *
   * A reset here is a deliberate divergence from `PeerJoinBackfill`, which keeps its
   * backoff across reconnects on the grounds that clearing it re-dials an unreachable
   * peer on every reconnect. The two differ in what one attempt costs: a backfill
   * attempt pushes a whole store, an admission attempt is one ~1 KiB
   * request→response, so paying it per reconnect to admit a joiner seconds sooner is
   * the right trade here and the wrong one there.
   */
  private restartLadderOnReconnect(peerId: string, connectionId: string): boolean {
    const ladder = this.ladders.get(peerId);
    if (ladder === undefined || ladder.connectionId === connectionId) {
      return false;
    }
    log('[%s] %s reconnected (connection %s) — restarting its admission retry ladder',
      this.deps.strandId, peerId, connectionId);
    this.armRung(peerId, ladder.dial, connectionId, STRAND_ADMISSION_RETRY_INTERVAL_MS);
    return true;
  }

  /**
   * Sign one proof per key this machine holds, for its own strand peer id — the
   * proof is the same for every peer, so a sweep signs once rather than per peer.
   *
   * The one containment point for both ways a key can fail this machine: a throw
   * from the key source and a throw from the signing itself (a key that does not
   * decode). Either way it presents nothing, which is never a reason to fail
   * bring-up.
   */
  private mintProofs(): readonly StrandAdmissionProof[] {
    const ownPeerId = this.deps.node.peerId.toString();
    try {
      return this.deps.provingKeys().map((key) => signAdmissionProof(this.deps.strandId, ownPeerId, key));
    } catch (error) {
      log('[%s] minting an admission proof failed — presenting nothing: %s',
        this.deps.strandId, describeThrown(error));
      return [];
    }
  }

  /** Present to several peers at once; each peer's own attempts stay sequential. */
  private async presentTo(targets: readonly AdmitTarget[], proofs: readonly StrandAdmissionProof[]): Promise<void> {
    const fresh = targets.filter((target) => !this.claim(target.peerId));
    await Promise.all(fresh.map((target) => this.presentToTarget(target, proofs)));
  }

  /** Mark `peerId` as presented to in this sweep; true when it already was (or is excluded). */
  private claim(peerId: string): boolean {
    if (this.deps.excluded?.has(peerId) || this.presentedTo.has(peerId)) {
      return true;
    }
    this.presentedTo.add(peerId);
    return false;
  }

  /**
   * Present each key's proof to one peer in turn, stopping at the first that is
   * granted: a grant covers the peer id whichever key placed it, so a second
   * request would spend a stream for nothing. A staged formation invitation is
   * presented first — see "Which proof goes first" in the class doc.
   *
   * This is the one place an outcome becomes ladder state: a grant clears this
   * peer's ladder, and every other way the loop can end arms its next rung.
   */
  private async presentToTarget(target: AdmitTarget, proofs: readonly StrandAdmissionProof[]): Promise<void> {
    for (const proof of proofs) {
      if (this.stopped) return;
      const outcome = await presentAdmissionProof(this.deps.node, target.dial, proof, {
        linkRoundTripMs: this.deps.linkRoundTripMs
      });
      log('[%s] admission proof under %s presented to %s: %s',
        this.deps.strandId, proof.publicKey, target.peerId, outcome);
      if (outcome === 'granted') {
        this.clearLadder(target.peerId);
        return;
      }
    }
    this.armNextRung(target);
  }

  /**
   * Arm this peer's next rung after an attempt that did not grant: the last rung
   * doubled, capped at {@link STRAND_ADMISSION_MAX_RETRY_INTERVAL_MS}, or the bottom
   * rung when the peer had no ladder. The connection the attempt ran over is recorded
   * with it, so a later identify can be told apart from a push.
   */
  private armNextRung(target: AdmitTarget): void {
    if (this.stopped) return;
    const lastMs = this.ladders.get(target.peerId)?.delayMs;
    const delayMs = lastMs === undefined
      ? STRAND_ADMISSION_RETRY_INTERVAL_MS
      : Math.min(lastMs * 2, STRAND_ADMISSION_MAX_RETRY_INTERVAL_MS);
    this.armRung(target.peerId, target.dial, this.currentConnectionId(target.peerId), delayMs);
    log('[%s] %s did not grant — presenting again in %dms', this.deps.strandId, target.peerId, delayMs);
  }

  /** Replace whatever rung this peer has armed with one `delayMs` away. */
  private armRung(peerId: string, dial: DialTarget, connectionId: string | undefined, delayMs: number): void {
    this.scheduler.clearTimeout(this.ladders.get(peerId)?.timer);
    const ladder: AdmitLadder = { delayMs, timer: undefined, dial, connectionId };
    this.ladders.set(peerId, ladder);
    ladder.timer = this.scheduler.setTimeout(() => {
      ladder.timer = undefined;
      this.retryLadder(peerId);
    }, delayMs);
  }

  /**
   * One ladder rung has come due. Straight to {@link presentToTarget}, deliberately
   * NOT through {@link presentTo}: that filters on {@link claim}, and this peer is
   * already in the current sweep's {@link presentedTo} set, so a retry routed through
   * it would be dropped silently. Still through {@link enqueue}, so a retry and a
   * sweep cannot present at the same time.
   */
  private retryLadder(peerId: string): void {
    const ladder = this.ladders.get(peerId);
    if (this.stopped || ladder === undefined) return;
    this.enqueue(async () => {
      // Anything that REPLACED this peer's ladder since the rung was armed — a sweep,
      // or a reconnect — has already taken over presenting to it, so this rung is
      // stale. Identity rather than presence: {@link armRung} always stores a new
      // object, and a sweep that re-armed the peer at its own bottom rung must not
      // have a doubled rung arrive on top of it.
      if (this.stopped || this.ladders.get(peerId) !== ladder) return;
      const proofs = this.mintProofs();
      if (proofs.length === 0) {
        log('[%s] admission retry for %s has no key to prove with — ladder stalled until the next sweep',
          this.deps.strandId, peerId);
        return;
      }
      await this.presentToTarget({ peerId, dial: ladder.dial }, proofs);
    });
  }

  /** A grant stands for this peer: it needs no retry, and the sweep refreshes it from here. */
  private clearLadder(peerId: string): void {
    this.scheduler.clearTimeout(this.ladders.get(peerId)?.timer);
    this.ladders.delete(peerId);
  }

  /** Drop every ladder and its pending rung — what a sweep and {@link stop} both do. */
  private clearLadders(): void {
    for (const ladder of this.ladders.values()) {
      this.scheduler.clearTimeout(ladder.timer);
    }
    this.ladders.clear();
  }

  /**
   * The id of a connection open to `peerId` now, or undefined when none is. Recorded
   * on the ladder so a later `peer:identify` can be told apart: a different id is a
   * new connection, the same id is an identify-push on the one already presented over.
   *
   * NOTE: a peer holding SEVERAL connections at once has the first of them recorded,
   * which is not necessarily the one the attempt ran over — so an identify-push on one
   * of its others reads as a reconnect and costs that peer one bottom-rung retry.
   * Accepted: a strand peer normally holds one connection, and the cost of being wrong
   * is a single ~1 KiB exchange. If multi-connection peers ever show up as retry
   * traffic, carry the connection id out of the attempt itself rather than looking it
   * up after, which means threading it through `presentAdmissionProof`'s return.
   */
  private currentConnectionId(peerId: string): string | undefined {
    return this.deps.node.getConnections()
      .find((connection) => connection.remotePeer.toString() === peerId)?.id;
  }

  /** The configured seed machines, each dialed by the whole group of addresses that reach it. */
  private bootstrapTargets(): AdmitTarget[] {
    const groups = groupAddrsByPeerId([...(this.deps.bootstrapAddrs ?? [])]);
    return [...groups].map(([peerId, addrs]) => ({ peerId, dial: addrs }));
  }

  /** Every peer with an open connection, dialed by peer id so the open connection is reused. */
  private connectedTargets(): AdmitTarget[] {
    const targets = new Map<string, AdmitTarget>();
    for (const connection of this.deps.node.getConnections()) {
      const peerId = connection.remotePeer.toString();
      targets.set(peerId, { peerId, dial: connection.remotePeer });
    }
    return [...targets.values()];
  }

  /** Chain work onto the presentation tail; a rejection is logged and never breaks the chain. */
  private enqueue(work: () => Promise<void>): void {
    this.tail = this.tail.then(work).catch((error: unknown) => {
      log('[%s] an admission presentation pass threw: %s', this.deps.strandId, describeThrown(error));
    });
  }
}
