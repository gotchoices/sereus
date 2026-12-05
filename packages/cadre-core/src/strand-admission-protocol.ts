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
 * `node.handle` on the receiver, the shared `ControlStream` primitives from
 * `control-stream.ts`, and {@link readJsonFrame} for the prefix and
 * length guards. One request, one response, each side reading to EOF under a read
 * timeout. It diverges from strand-addr in one place, the client's dial: two steps
 * rather than one `dialProtocol`, for the connection id ({@link sendAdmitRequest}).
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
 *
 * ## Holding a proof that is only early
 *
 * Two of the receiver's three answers are "not yet" rather than "no": `unavailable`
 * before this machine's first membership read, and `refused` for a proof that verifies
 * and names a key the snapshot does not hold — the joiner's `Strand.Invite` row, or its
 * party's `Strand.Member` row, still on its way here. Both are held open for
 * {@link recordArrivalHoldMs} instead of answered at once, and answered the moment a
 * membership refresh changes the verdict. A proof that names another peer or another
 * strand is a real "no" and stays immediate, as does every answer over the hold cap.
 *
 * The principle this is one half of is `docs/architecture.md` → "Trust and admission";
 * the mechanism is `docs/strands/admission.md` → "Who the strand's machines will talk
 * to". The asker needs no change: `presentAdmissionProof` gives one attempt
 * {@link relayedRequestBudgetMs}, and the receiver's clock starts only once the stream
 * is open, so a hold of two round trips stays inside any correctly declared asker's
 * budget with the whole relayed-dial allowance to spare.
 *
 * Every unplaceable proof is held the same way, a key that will never place included: an
 * absent key looks identical either way, and answering the two differently would be an
 * oracle a guesser could read. The cost is bounded twice over — by the hold's own length
 * and by {@link DEFAULT_MAX_CONCURRENT_HOLDS}.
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
import { readJsonFrame } from './seed-bootstrap.js';
import { groupAddrsByPeerId } from './peer-addr-book.js';
import { withoutWebrtcAddrs } from './peer-dial.js';
import { type ControlStream, withDeadline, exchangeFrame, replyAndClose } from './control-stream.js';
import { recordArrivalHoldMs, relayedRequestBudgetMs } from './link-budget.js';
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
 * Default cap on admission requests HELD open at once (see the module doc's "Holding a
 * proof that is only early"). Half {@link DEFAULT_MAX_CONCURRENT_ADMITS}, and clamped
 * never to exceed it: a held request still occupies a stream, so the stream cap already
 * bounds the total, and a separate smaller counter is what keeps a flood of unplaceable
 * proofs from filling the whole stream pool with holds while proofs that can be answered
 * at once still need slots.
 *
 * It also bounds how often an unplaced peer can make this machine read its membership
 * tables: a hold asks for at most one refresh, holds coalesce onto one read at a time
 * ({@link StrandAdmissionService.requestRefresh}), and an undecided hold lasts its whole
 * bound — so a flood costs at most this many reads per hold bound, about two a second at
 * the default declaration.
 *
 * Over the cap the answer is the immediate one, with no hold, no subscription and no
 * refresh. That is the only timing a peer can observe that the hold introduces, and what
 * it reports is this node's load rather than anything about the key the proof names.
 */
const DEFAULT_MAX_CONCURRENT_HOLDS = DEFAULT_MAX_CONCURRENT_ADMITS / 2;

/**
 * One frame of this protocol, read through the shared {@link readJsonFrame} guard: capped at
 * {@link MAX_ADMIT_SIZE} and bounded by `timeoutMs`.
 */
function readFrame<T>(stream: ControlStream, timeoutMs: number): Promise<T> {
  return readJsonFrame<T>(stream, { maxBytes: MAX_ADMIT_SIZE, timeoutMs, label: 'Strand-admit' });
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
 * has succeeded, the placement itself, and the two members a hold needs — one
 * refresh, and the signal that a refresh settled.
 * `StrandRevocationEnforcer` satisfies it structurally, which is what
 * `StrandInstanceManager` passes — narrow, so the handler unit-tests against a
 * two-member stub and takes no dependency on the strand database.
 *
 * The placement reads nothing but memory. The refresh a hold asks for is the one
 * database read an unplaced peer can cause here, which is what
 * {@link DEFAULT_MAX_CONCURRENT_HOLDS} and the coalescing in
 * {@link StrandAdmissionService} bound.
 */
export interface StrandAdmissionJudge {
  /** False until the first successful membership read; a proof cannot place before it. */
  readonly ready: boolean;
  /** Verify `proof` against the current snapshot and record a grant when it holds. */
  placeAdmissionProof(proof: StrandAdmissionProof, strandId: string): StrandAdmissionProofKind | false;
  /**
   * Refresh the snapshot now; resolves once that read has settled, and never rejects. What a
   * hold asks for once, so a record already in this machine's storage but behind the snapshot
   * is picked up rather than waited out.
   */
  refresh(): Promise<void>;
  /**
   * Be told after each refresh settles, whatever it found; returns an unsubscribe. The event
   * that ends a hold early — a hold waits for a new snapshot, never for a timer that re-reads.
   */
  onSnapshotRefreshed(listener: () => void): () => void;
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
   * How long one request is held open while this machine waits for the record that would
   * make its answer `granted` (ms). Defaults to {@link recordArrivalHoldMs} at the default
   * link declaration; `StrandInstanceManager` derives it from the node's own declaration.
   */
  holdMs?: number;
  /**
   * Cap on requests held at once; defaults to {@link DEFAULT_MAX_CONCURRENT_HOLDS} and is
   * clamped to {@link StrandAdmissionServiceOptions.maxConcurrent}, since a held request
   * occupies a stream of that cap.
   */
  maxHolds?: number;
  /** Timer seam for a hold's bound; omit for real (unref'd) timeouts. */
  scheduler?: TimeoutScheduler;
  /**
   * Called with the proving peer's id each time a proof PLACES a grant — the one moment a
   * closed strand's admission verdict for a peer changes from no to yes.
   *
   * It exists because a proof can only arrive AFTER the prover connects (the connection is what
   * carries it), so everything this machine gates on `isAdmitted` has already judged that peer
   * once, and refused it. Without a signal here, nothing re-judges until the next connection —
   * which for a joiner is the end of its join, not a moment inside it. `StrandInstanceManager`
   * uses it to re-offer the strand's blocks to the newly admitted peer
   * (`peer-join-backfill.ts`); see `docs/strands/first-sync.md`.
   *
   * Synchronous and best-effort, and a throw out of it is contained: the grant is already
   * recorded by the time this runs, so a failing listener must not turn a `granted` reply into a
   * reset stream.
   */
  onGranted?: (peerId: string) => void;
}

/**
 * One pass of the decision ladder: the status, and whether that status is a "not yet" —
 * reached because this machine does not hold a record, rather than because of anything the
 * proof itself says. Only a "not yet" is held open (see the module doc's "Holding a proof
 * that is only early"); everything else is sent as it is.
 */
interface AdmitVerdict {
  status: StrandAdmitStatus;
  notYet: boolean;
}

/** The proof placed; a grant stands. */
const GRANTED: AdmitVerdict = { status: 'granted', notYet: false };
/** A real "no": the proof names another peer or another strand. No snapshot can change it. */
const SETTLED_REFUSAL: AdmitVerdict = { status: 'refused', notYet: false };
/** "Not yet": no membership read has succeeded, so this machine holds no evidence about anyone. */
const NOT_READ_YET: AdmitVerdict = { status: 'unavailable', notYet: true };
/** "Not yet": a snapshot has been read and does not hold the key the proof names. */
const RECORD_NOT_HERE_YET: AdmitVerdict = { status: 'refused', notYet: true };

/**
 * Receiver side: registers a {@link STRAND_ADMIT_PROTOCOL} handler on the
 * strand's libp2p node and records a grant for each proof it can place.
 * Constructed for closed strands only.
 */
export class StrandAdmissionService {
  private readonly readTimeoutMs: number;
  private readonly maxConcurrent: number;
  private readonly holdMs: number;
  private readonly maxHolds: number;
  private readonly scheduler: TimeoutScheduler;
  private node: Libp2p | null = null;
  /** In-flight inbound streams, used to enforce {@link maxConcurrent}. */
  private activeStreams = 0;
  /**
   * One entry per held request: how to end it with the answer it would have got unheld.
   * Both the live-hold count the hold cap is judged on and what {@link shutdown} releases.
   */
  private readonly holds = new Set<() => void>();
  /**
   * Latched by {@link shutdown}, so a request already past its frame read when teardown ran
   * answers at once instead of opening a hold behind {@link releaseHolds} — a timer and a
   * subscription on a judge this runtime has stopped.
   */
  private stopped = false;
  /** A hold-driven refresh is in flight — see {@link requestRefresh}. */
  private refreshing = false;
  /** A hold has asked for a refresh since the in-flight one started. */
  private refreshQueued = false;

  constructor(private readonly options: StrandAdmissionServiceOptions) {
    this.readTimeoutMs = options.readTimeoutMs ?? DEFAULT_ADMIT_READ_TIMEOUT_MS;
    this.maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT_ADMITS;
    this.holdMs = options.holdMs ?? recordArrivalHoldMs();
    this.maxHolds = Math.min(options.maxHolds ?? DEFAULT_MAX_CONCURRENT_HOLDS, this.maxConcurrent);
    this.scheduler = options.scheduler ?? defaultTimeoutScheduler;
  }

  /** Number of in-flight inbound admission streams. */
  get activeCount(): number {
    return this.activeStreams;
  }

  /** Number of requests held open waiting for a record — test/diagnostic surface. */
  get heldCount(): number {
    return this.holds.size;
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
    // Before the node check, and before the unhandle: a hold is a promise awaiting a
    // refresh this service is about to stop asking for, and teardown runs inside
    // `releaseRuntime`, which must not wait on one.
    this.stopped = true;
    this.releaseHolds();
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
   *
   * A request whose answer is only "not yet" is held open by {@link settle} before it is
   * answered, so this method's own lifetime — and with it the stream slot its `finally`
   * releases — spans the hold. That is deliberate: a held request IS an open stream, so
   * {@link maxConcurrent} bounds held and unheld requests together.
   *
   * NOTE: nothing shortens a hold when the asker gives up and drops the stream — this interface
   * carries no close signal, and the reply to a stream that has gone away is already
   * best-effort ({@link replyAndClose}), so the hold runs to its bound and releases both slots
   * then. Harmless while the bound is seconds and both caps hold. If abandoned holds are ever
   * seen crowding the stream cap, give {@link ControlStream} a closed signal and end the hold on
   * it, rather than shortening the bound.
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
      const status = await this.settle(request, remotePeerId);
      await replyAndClose(stream, { status } satisfies StrandAdmitResponse, 'Strand-admit');
    } catch (error) {
      log('[%s] admission stream from %s reset: %s', this.options.strandId, remotePeerId, describeThrown(error));
      abortQuietly(stream, toError(error));
    } finally {
      this.activeStreams--;
    }
  }

  /**
   * Decide one well-formed request against the CURRENT snapshot, recording a grant when it
   * places. Exposed (not private) so the decision matrix unit-tests directly, as
   * strand-addr's `processAddrRequest` is.
   *
   * This is the answer with no hold behind it: what a request gets over the hold cap, and
   * what a held one is answered with when its bound expires. {@link settle} is the answer
   * the protocol actually sends.
   */
  decide(proof: StrandAdmitRequest, remotePeerId: string): StrandAdmitStatus {
    return this.judgeProof(proof, remotePeerId).status;
  }

  /**
   * One pass of the decision ladder, carrying whether its verdict is a "not yet".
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
   *
   * The middle two verdicts are "not yet" — this machine has read no snapshot, or has read
   * one that does not hold the key the proof names — and are what {@link settle} holds open
   * rather than sends. The first two are a real "no", whatever any later snapshot says.
   */
  private judgeProof(proof: StrandAdmitRequest, remotePeerId: string): AdmitVerdict {
    if (proof.peerId !== remotePeerId) {
      log('[%s] admission proof from %s names peer %s — refusing',
        this.options.strandId, remotePeerId, proof.peerId);
      return SETTLED_REFUSAL;
    }
    if (proof.strandId !== this.options.strandId) {
      log('[%s] admission proof from %s names strand %s — refusing',
        this.options.strandId, remotePeerId, proof.strandId);
      return SETTLED_REFUSAL;
    }
    if (!this.options.judge.ready) {
      log('[%s] admission proof from %s cannot be judged yet (no membership read has succeeded) — unavailable',
        this.options.strandId, remotePeerId);
      return NOT_READ_YET;
    }
    const kind = this.options.judge.placeAdmissionProof(proof, this.options.strandId);
    if (!kind) {
      // The one refusal that used to be silent, and the common one: a joiner whose
      // invitation row has not replicated to this machine yet presents a proof that
      // verifies and cannot be placed. It is the line that diagnoses a join stuck on
      // this side (issue #75).
      //
      // NOTE: accepted tradeoff — this stays a log line and gets no event, against the
      // reporter's suggestion. A refused foreign proof is the normal state during every
      // join, so an event here would fire on the happy path, and suppressing that would
      // need the same report-once latch `strand-refusal-report.ts` holds for the
      // party-machine case. The joiner's own `strand:admission-stalled` reports the
      // refusal that persists, from the end that can tell. Revisit only if an operator
      // needs the responder's view in an app rather than in the log.
      log('[%s] admission proof from %s names a key this machine cannot place — refusing',
        this.options.strandId, remotePeerId);
      return RECORD_NOT_HERE_YET;
    }
    this.notifyGranted(remotePeerId);
    return GRANTED;
  }

  /**
   * The answer this machine actually sends for one well-formed request: today's verdict when
   * it is decided, and otherwise the verdict a bounded hold reaches.
   */
  private async settle(proof: StrandAdmitRequest, remotePeerId: string): Promise<StrandAdmitStatus> {
    const verdict = this.judgeProof(proof, remotePeerId);
    return verdict.notYet ? await this.holdForRecord(proof, remotePeerId, verdict.status) : verdict.status;
  }

  /**
   * Hold one request open until a membership refresh decides it or {@link holdMs} expires,
   * answering `fallback` — the answer it would have got unheld — in the second case.
   *
   * Over {@link maxHolds}, and once {@link shutdown} has run, the request is answered at once
   * with `fallback`, with nothing subscribed and no refresh asked for
   * ({@link DEFAULT_MAX_CONCURRENT_HOLDS} says why that is the right overflow).
   */
  private async holdForRecord(
    proof: StrandAdmitRequest,
    remotePeerId: string,
    fallback: StrandAdmitStatus
  ): Promise<StrandAdmitStatus> {
    if (this.stopped) {
      log('[%s] admission from %s arrived as this service shut down — answering %s at once',
        this.options.strandId, remotePeerId, fallback);
      return fallback;
    }
    if (this.holds.size >= this.maxHolds) {
      log('[%s] admission from %s over the hold cap (%d) — answering %s at once',
        this.options.strandId, remotePeerId, this.maxHolds, fallback);
      return fallback;
    }
    log('[%s] holding admission from %s for up to %dms (would answer %s now)',
      this.options.strandId, remotePeerId, this.holdMs, fallback);
    const status = await this.awaitRecord(proof, remotePeerId, fallback);
    log('[%s] held admission from %s answered %s', this.options.strandId, remotePeerId, status);
    return status;
  }

  /**
   * One hold: subscribe to the snapshot, re-judge on every refresh that settles, and answer
   * the first decided verdict — or, at the bound, whatever the ladder says then.
   *
   * Nothing is re-judged on entry. {@link settle} judged this proof in the same synchronous
   * run — the snapshot changes only inside a refresh, which cannot interleave with it — so a
   * second pass here could not reach a different verdict, and would only repeat its signature
   * check and the log line that diagnoses a stuck join. Subscribing is still the first thing
   * done, so no refresh can settle unseen between that judgement and this subscription.
   *
   * A refresh re-judges the WHOLE ladder rather than the placement alone, which keeps one
   * description of what an answer is. It does NOT consult the deny set — no rung ever has — so
   * a refresh that revokes the proving peer can still answer `granted`. That grant is inert:
   * `isAdmitted` checks the deny set first, and a revoked party's member key has left the keys
   * the proof would place against. A refresh that FAILED fires this too
   * (`StrandRevocationEnforcer.onSnapshotRefreshed`), and re-judging against the snapshot it
   * kept finds nothing changed and waits on — a failed read is not a decision.
   */
  private awaitRecord(
    proof: StrandAdmitRequest,
    remotePeerId: string,
    fallback: StrandAdmitStatus
  ): Promise<StrandAdmitStatus> {
    return new Promise<StrandAdmitStatus>((resolve) => {
      let answered = false;
      let timer: unknown;
      let unsubscribe: (() => void) | undefined;
      const answerWith = (status: StrandAdmitStatus): void => {
        if (answered) {
          return;
        }
        answered = true;
        this.scheduler.clearTimeout(timer);
        unsubscribe?.();
        this.holds.delete(release);
        resolve(status);
      };
      // This hold's entry in `holds`, which is both the live-hold count and what `shutdown()`
      // calls. Declared after `answerWith` and referenced by it: neither runs before both exist.
      const release = (): void => answerWith(fallback);
      this.holds.add(release);
      try {
        unsubscribe = this.options.judge.onSnapshotRefreshed(() => {
          const refreshed = this.judgeProof(proof, remotePeerId);
          if (!refreshed.notYet) {
            answerWith(refreshed.status);
          }
        });
        timer = this.scheduler.setTimeout(() => {
          // Guarded rather than relying on the clear: a re-judge here can RECORD a grant, and
          // one recorded for a hold already answered would never be reported to the prover.
          if (!answered) {
            answerWith(this.judgeProof(proof, remotePeerId).status);
          }
        }, this.holdMs);
        this.requestRefresh();
      } catch (error) {
        // A judge that throws out of its subscription or its ladder is a bug here, not a peer's
        // doing; the prover still gets today's answer rather than a reset stream.
        log('[%s] holding admission from %s failed — answering %s: %s',
          this.options.strandId, remotePeerId, fallback, describeThrown(error));
        answerWith(fallback);
      }
    });
  }

  /**
   * Ask the judge for one refresh on a hold's behalf, so a record already in this machine's
   * storage but behind the snapshot is picked up rather than waited out.
   *
   * Coalesced: one read at a time, and one more after it for every hold that arrived while it
   * ran. So a hold costs at most one read, concurrent holds collapse onto far fewer, and no
   * hold ever waits on a read that started before it did.
   *
   * NOTE: this is the one read an UNPLACED peer can cause on this machine. Bounded two ways —
   * one read in flight, and at most {@link maxHolds} reads per hold bound, which is about two a
   * second at the default declaration. If a strand is ever seen reading its membership tables
   * continuously, gate a hold's refresh on how recently the snapshot was read rather than
   * lowering the cap, which would cost legitimate joiners their holds.
   */
  private requestRefresh(): void {
    if (this.refreshQueued) {
      return;
    }
    if (this.refreshing) {
      this.refreshQueued = true;
      return;
    }
    void this.driveRefreshes();
  }

  /** Refresh until no hold has asked for one since the last read started; never rejects. */
  private async driveRefreshes(): Promise<void> {
    this.refreshing = true;
    try {
      do {
        this.refreshQueued = false;
        await this.refreshSnapshot();
      } while (this.refreshQueued);
    } finally {
      this.refreshing = false;
      this.refreshQueued = false;
    }
  }

  /** One refresh, containing a judge that rejects despite its contract not to. */
  private async refreshSnapshot(): Promise<void> {
    try {
      await this.options.judge.refresh();
    } catch (error) {
      log('[%s] refreshing the membership snapshot for a held request failed: %s',
        this.options.strandId, describeThrown(error));
    }
  }

  /**
   * End every held request with the answer it would have got unheld. Called by
   * {@link shutdown}: nothing may be left awaiting a refresh that will never come, or a
   * runtime's teardown waits on a stream this service has stopped answering.
   */
  private releaseHolds(): void {
    if (this.holds.size === 0) {
      return;
    }
    const held = [...this.holds];
    this.holds.clear();
    log('[%s] releasing %d held admission request(s)', this.options.strandId, held.length);
    held.forEach((release) => release());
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

/**
 * How a presentation that a retry ladder survives ended — every outcome but `'granted'`,
 * which clears the ladder instead. The type a stalled ladder reports
 * ({@link StrandAdmissionStall}), narrowed here rather than widened to
 * {@link StrandAdmitOutcome} so no caller has to handle a `'granted'` stall.
 */
export type StrandAdmitRefusal = Exclude<StrandAdmitOutcome, 'granted'>;

/** How one presentation ended, and the connection it ran over. */
export interface StrandAdmitAttempt {
  /** What the peer answered; `'unreachable'` folds every failure, as before. */
  outcome: StrandAdmitOutcome;
  /**
   * The connection the attempt ran over, or undefined when the dial never produced
   * one. Carried out of the attempt rather than looked up after it, so a peer holding
   * several connections reports the one the proof actually travelled on.
   */
  connectionId: string | undefined;
}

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
 * Client side: present `proof` to one peer and report what it answered and which
 * connection carried it. Never throws — a failed dial, a peer that serves no
 * admission handler, a timeout or a malformed reply all read as `'unreachable'`,
 * because the presenter's response to each of them is the same (present again at the
 * next sweep).
 *
 * The attempt's deadline is `relayedRequestBudgetMs` at the declared link, the
 * same budget strand-addr gives one small request over a possibly relayed dial.
 */
export async function presentAdmissionProof(
  node: Libp2p,
  target: DialTarget,
  proof: StrandAdmissionProof,
  options: PresentAdmissionProofOptions = {}
): Promise<StrandAdmitAttempt> {
  const timeoutMs = options.timeoutMs ?? relayedRequestBudgetMs(options.linkRoundTripMs);
  // Set from inside the attempt rather than returned by it, so a failure AFTER the
  // connection opened still reports which connection it was on.
  let connectionId: string | undefined;
  try {
    // One deadline for the attempt: its signal aborts an in-flight dial and resets
    // a live stream, so neither the connect nor the response-read leaks.
    const outcome = await withDeadline(
      timeoutMs,
      `Strand-admit present to ${describeTarget(target)}`,
      (signal) => sendAdmitRequest(node, target, options.protocolId ?? STRAND_ADMIT_PROTOCOL, proof, timeoutMs, signal,
        (id) => { connectionId = id; })
    );
    return { outcome, connectionId };
  } catch (error) {
    log('presenting an admission proof to %s failed: %s', describeTarget(target), describeThrown(error));
    return { outcome: 'unreachable', connectionId };
  }
}

/**
 * Open one stream, send the proof, half-close, and read the status back.
 *
 * The dial is in two steps rather than one `dialProtocol`, which is itself an
 * `openConnection` followed by `connection.newStream`: what the split buys is the
 * connection's id, reported through `onConnection` the moment it exists so a failure
 * later in the exchange is still attributed to the right connection.
 * `strand-formation-protocol.ts` dials the same way, `node.dial` then `newStream`, and
 * so at the same priority; `strand-wake-protocol.ts` and `member-redemption.ts` split
 * the two steps as well but dial through `peer-dial.ts`'s `dialAddr`, which is outside
 * the dial queue altogether and so has no priority to compare.
 *
 * One behavioural difference goes with it: `Libp2p.dial` stamps the dial-queue
 * priority 75 that it gives every userland dial, where `dialProtocol` left the
 * manager's default of 50. It changes nothing but the order a saturated dial queue
 * starts its pending dials in, and ordering a joiner's proof — one small exchange
 * that everything it reads afterwards waits on — ahead of ordinary dials is the right
 * way round. There is no way to ask for the old priority without hardcoding libp2p's
 * internal default.
 */
async function sendAdmitRequest(
  node: Libp2p,
  target: DialTarget,
  protocolId: string,
  proof: StrandAdmissionProof,
  timeoutMs: number,
  signal: AbortSignal,
  onConnection: (connectionId: string) => void
): Promise<StrandAdmitStatus> {
  const connection = await node.dial(target, { signal });
  onConnection(connection.id);
  // `runOnLimitedConnection: true`: the receiver is often reachable only over a
  // circuit-relay connection, and this exchange is one tiny request→response well
  // within a relay's data and duration cap. It belongs on the `newStream` call alone:
  // nothing in the dial path reads it, only `isDialable` and `Connection.newStream` do.
  const rawStream = await connection.newStream(protocolId, { runOnLimitedConnection: true, signal });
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
  /** What the dial is given: the peer id itself, or the addresses that reach it. */
  dial: DialTarget;
}

/**
 * What one ladder has learned about the peer it retries, which is what a stall report
 * names. Carried from rung to rung rather than held per peer, so every way a ladder is
 * REPLACED — a grant, a sweep, a reconnect — starts the count again.
 */
interface AdmitLadderProgress {
  /** Presentations made on this ladder that did not grant. */
  attempts: number;
  /** What the last of them answered; undefined on a ladder that has presented nothing yet. */
  outcome: StrandAdmitRefusal | undefined;
}

/**
 * One peer's retry ladder — see {@link StrandAdmissionPresenter}'s "The retry ladder".
 * Per peer, so one peer refusing never slows another's retries.
 */
interface AdmitLadder extends AdmitLadderProgress {
  /** The delay the armed rung used, ms; the next rung is this doubled, capped. */
  delayMs: number;
  /** The armed retry timer, or undefined while its retry is in flight. */
  timer: unknown;
  /** How to reach the peer on the retry — the target the last attempt used. */
  dial: DialTarget;
}

/**
 * A peer that is not admitting this machine: its retry ladder has climbed to its cap
 * with the proof still not granted. What {@link StrandAdmissionPresenterDeps.onStalled}
 * reports.
 */
export interface StrandAdmissionStall {
  /** The peer that has not granted — the machine refusing, not the one refused. */
  peerId: string;
  /** What its last answer to this machine's proof was. */
  outcome: StrandAdmitRefusal;
  /** How many presentations on this ladder it did not grant. */
  attempts: number;
}

/** {@link StrandAdmissionStall} with the strand it happened on, as `CadreNode` emits it. */
export interface StrandAdmissionStalledEvent extends StrandAdmissionStall {
  strandId: string;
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
  /**
   * Called when one peer's retry ladder reaches its cap with the proof still not
   * granted — this machine is not being admitted by that peer, which looks like a slow
   * link from every other vantage point. Once per ladder, and the ladder goes on
   * retrying afterwards: `CadreNode` emits it as `strand:admission-stalled` and nothing
   * is retried or torn down on its account.
   *
   * Synchronous and best-effort; a throw is contained, since this runs inside the
   * presentation chain where an escape would abandon the pass arming the rung.
   */
  onStalled?: (stall: StrandAdmissionStall) => void;
  /** Timer seam; omit for real (unref'd) timeouts. */
  scheduler?: TimeoutScheduler;
}

/**
 * Presents this machine's admission proof to the strand's other machines, so a
 * machine with no binding they can see yet is still served while its binding
 * replicates. Closed strands only. A machine holding no key it can prove with runs
 * one anyway and presents nothing until it holds one — see {@link start}.
 *
 * Never throws and never delays bring-up: `StrandInstanceManager` starts it right
 * after the strand's libp2p node exists and does not await it, which is the point
 * — a joiner's proof has to reach the machines it is about to read from before it
 * reads from them.
 *
 * The strand's membership reconciler latching its done state stops the periodic
 * SWEEP ({@link stopSweeping}) and nothing else. Done is read off this machine's
 * own database, so it is evidence that the binding is in place HERE, not that any
 * other machine can see it — and the offer a new connection prompts is the only
 * thing that gets this machine served by one whose own copy of the binding is
 * behind. {@link stop} belongs to the runtime being torn down.
 *
 * ## What a presentation is recorded against
 *
 * What a presented proof buys is a grant held in the memory of the machine that took
 * it, for that machine's current process. So the fact worth remembering is not "this
 * peer has been presented to" but "this proof went over this connection, and the
 * machine on the far end still holds the grant" — which is how {@link presentedOver}
 * is keyed. That is what gets a machine that granted and then RESTARTED presented to
 * again: its grants went with its process, the connection carrying them ended with
 * it, and the connection the redial loop puts in its place is one this machine has
 * presented nothing over.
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
 * A rung that finds no key to prove with arms the next one rather than dropping the
 * ladder: what it is waiting for is a credential arriving HERE, and a rung is at most a
 * minute where a sweep is fifteen.
 *
 * Four things move a ladder:
 *
 *  - **A grant clears it.** The sweep is what refreshes a standing grant; the
 *    ladder exists only to reach a peer that has not granted yet.
 *  - **A sweep supersedes every ladder**, {@link sweepNow}'s included. It presents to
 *    everyone anyway, so it cancels the pending rungs and each of its own non-granted
 *    outcomes starts a fresh ladder at the bottom.
 *  - **A new connection restarts one at the bottom rung** — the strongest evidence
 *    available that whatever made the last attempt fail has changed. What tells that
 *    from an identify-push is {@link presentedOver}: an identify naming the connection
 *    this peer's last presentation ran over is a push, and leaves the rung alone.
 *  - **{@link StrandAdmissionPresenter.stop} drops them all.**
 *
 * ## What a stalled ladder reports
 *
 * A ladder that climbs all the way to its cap is the evidence that this machine is not
 * being admitted by that peer rather than merely waiting on it, and from every other
 * vantage point that is indistinguishable from a slow link. So reaching the cap reports
 * {@link StrandAdmissionPresenterDeps.onStalled} once (`CadreNode`'s
 * `strand:admission-stalled`). The cap is the threshold the doubling sizes for us: the
 * rungs from one second to a minute sum to about a minute, so a ladder reaches it
 * roughly a minute in — on its seventh refusal when every rung found a key to prove
 * with, on fewer when some did not — well inside the window the first-sync gate gives a
 * joiner. Because every way a ladder is replaced starts the count again, a
 * refusal that persists is reported again by the next ladder that runs out, not once per
 * outage.
 *
 * It points the OPPOSITE way to `strand:refusing-party-machine`, which is this machine
 * refusing someone else. A removed party's machine legitimately reaches the cap on every
 * peer and reports each once, which is the same situation `strand:rejoin-blocked` reports
 * from the other end.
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
 * count, negligible at the handful a device or host runs. {@link stopSweeping} drops
 * the timer and the per-sweep streams once the join finishes; the listener stays for
 * the life of the runtime, because that is what the fix below turns on. The same shape
 * `PeerJoinBackfill`'s own NOTE bounds: if a node ever hosts strands by the hundred,
 * move to one shared listener that dispatches by strand id rather than shortening the
 * sweep.
 *
 * NOTE: the ladder's steady-state cost is a peer that keeps answering `refused`
 * being presented to about once a minute, rather than once per sweep, for as long
 * as the presenter runs — and it outlives {@link stopSweeping}, so every strand pays
 * it for as long as some peer keeps refusing, not only one whose reconciler is never
 * armed (a storage replica, a machine holding no membership key). Accepted: one
 * ~1 KiB request→response a minute per unplaced peer, and a peer still refusing a
 * bound machine is the thing worth retrying. If that ever shows up as
 * traffic, stop each ladder after a rung count rather than lengthening the sweep —
 * lengthening it is what put issue #72's joiner on a fifteen-minute wait.
 *
 * NOTE: the sweep is also the only thing that PRUNES {@link ladders} and
 * {@link presentedOver} — it clears both at the top of each pass and re-arms only the
 * peers reachable now — so after {@link stopSweeping} a ladder for a peer that has gone
 * away for good retries it, by bare peer id and so unreachably, once a minute for the
 * life of the runtime, and the claim map keeps an entry per peer ever presented to.
 * Both are small (one failed dial a minute, a two-string entry) and both are bounded by
 * peers this strand has actually connected to, which is why nothing prunes them here.
 * The rung cap above is the same fix for both: a capped ladder deletes itself, and the
 * claim entry can go with it.
 */
export class StrandAdmissionPresenter {
  private readonly onIdentify: (evt: CustomEvent<IdentifyResult>) => void;
  /**
   * Peers presented to since the current sweep began, each against the connection it
   * was presented over — see {@link claim} and {@link sweep}.
   */
  private readonly presentedOver = new Map<string, string | undefined>();
  /** Retry ladder per peer that has not granted yet, keyed by peer id. */
  private readonly ladders = new Map<string, AdmitLadder>();
  private readonly repeatMs: number;
  private readonly scheduler: TimeoutScheduler;
  private timer: unknown;
  private listening = false;
  private stopped = false;
  /** False once {@link stopSweeping} has run: no periodic pass, only what a connection prompts. */
  private sweeping = true;
  /** Tail of the presentation chain, so two sweeps (or a sweep and an identify) never overlap. */
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly deps: StrandAdmissionPresenterDeps) {
    this.repeatMs = deps.repeatMs ?? STRAND_ADMISSION_PRESENT_INTERVAL_MS;
    this.scheduler = deps.scheduler ?? defaultTimeoutScheduler;
    this.onIdentify = (evt) => this.presentToPeer(evt.detail);
  }

  /** Peers presented to in the current sweep — test/diagnostic surface. */
  get presentedCount(): number {
    return this.presentedOver.size;
  }

  /**
   * Subscribe to `peer:identify` and start the first sweep (not awaited).
   *
   * `peer:identify` rather than `connection:open` for the reason
   * `WebrtcUpgradeService` and `PeerJoinBackfill` use it: libp2p dispatches it per
   * new connection and on every identify-push, and by then the peer is ready to
   * negotiate a protocol. A second call, or one after {@link stop}, is a no-op.
   *
   * Started whatever this machine holds, a machine holding no provable key included.
   * Every sweep and every ladder rung reads
   * {@link StrandAdmissionPresenterDeps.provingKeys} again and an empty list opens no
   * stream, so such a machine is quiet rather than inert — and the moment a key does
   * arrive, whether the invitation staged by a join another machine of the party
   * performed or the party's own membership key replicating here, {@link sweepNow}
   * presents it. Deciding inertness from the keys held at launch instead is what left
   * exactly that machine presenting nothing until its next launch (issue #75): the
   * normal shape when a closed strand is joined on one machine of a party and started
   * on another.
   *
   * NOTE: starting a presenter that can never prove — a storage replica, a machine
   * holding no membership key — costs one `peer:identify` listener and one sweep timer
   * per such closed strand, both idle: each sweep mints an empty list and returns.
   * Accepted over deciding it once, and a sweep that presented an empty proof list to
   * every peer would be the regression rather than the fix. The listener is the part to
   * share if a node ever hosts closed strands by the hundred (see the class's own NOTE).
   */
  start(): void {
    if (this.listening || this.stopped) return;
    this.listening = true;
    this.deps.node.addEventListener('peer:identify', this.onIdentify);
    this.sweep('launch');
    log('[%s] admission presenter started (sweeping every %dms)', this.deps.strandId, this.repeatMs);
  }

  /**
   * Present to every peer NOW, as the interval sweep does: this machine has just
   * acquired a key it can prove with, and the peers worth presenting the new proof to
   * are all of them, not only the ones holding a retry ladder. `cause` names the
   * caller in the log.
   *
   * It is the interval sweep's own path, so it supersedes every pending rung exactly as
   * that sweep does and runs on the presentation chain rather than beside it — a kick
   * arriving while a sweep is in flight queues behind that sweep instead of racing it.
   *
   * A no-op after {@link stop}, which is the runtime being torn down. It is NOT a no-op
   * after {@link stopSweeping}: a credential arriving is worth presenting to everyone
   * whether or not this machine's own join is finished, and the pass arms no interval
   * behind it. A no-op before {@link start} too, which arms the listener the sweep's own
   * dials depend on being there.
   */
  sweepNow(cause: string): void {
    if (this.stopped || !this.listening) return;
    this.sweep(cause);
  }

  /**
   * Stop presenting on the interval — this machine's binding is in place HERE, so
   * nothing needs re-presenting on a timer — while keeping the offer a NEW connection
   * prompts and whatever retry ladder a peer already holds.
   *
   * What the join being done is evidence of is this machine's own database. A machine
   * that missed the binding's commit — it was asleep, or outside that block's cohort —
   * refuses this peer on the strand's database protocols AND leaves it out of its own
   * cohort, so it can never read the binding it is missing: the exit is this machine
   * offering its proof over the connection that reaches it, which is what
   * `docs/strands/admission.md` → "Who the strand's machines will talk to" promises for
   * a grant that died with a process. Stopping outright instead left a machine that had
   * not managed one offer before done latched never offering again
   * (`a-woken-closed-strand-machine-refuses-on-evidence-it-does-not-have`).
   *
   * Cost after this: nothing at all until a connection is established or replaced, then
   * one ~1 KiB request→response per peer, and the ladder when that is not granted.
   * {@link sweepNow} still runs one pass — a credential arriving is worth presenting to
   * everyone — and arms no interval behind it. Idempotent; a no-op after {@link stop},
   * which is the teardown and still drops everything.
   */
  stopSweeping(): void {
    if (this.stopped || !this.sweeping) return;
    this.sweeping = false;
    this.scheduler.clearTimeout(this.timer);
    this.timer = undefined;
    log('[%s] admission presenter stopped sweeping — offering only over a new connection', this.deps.strandId);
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
   * sweeps must be presented to again, and clearing the map is what lets the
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
      this.presentedOver.clear();
      this.clearLadders();
      const proofs = this.mintProofs();
      log('[%s] admission sweep (%s): %d proof(s) to present', this.deps.strandId, cause, proofs.length);
      if (proofs.length > 0) {
        await this.presentTo([...this.bootstrapTargets(), ...this.connectedTargets()], proofs);
      }
      this.armNextSweep();
    });
  }

  /**
   * Arm the next sweep, unless stopped or no longer sweeping. A sweep is armed only once
   * the previous one settles, so passes cannot stack — and whatever sweep timer is already
   * pending is dropped first, because {@link sweepNow} runs a sweep with the interval's
   * timer still armed and two live timers would double the cadence from then on.
   */
  private armNextSweep(): void {
    if (this.stopped || !this.sweeping) return;
    this.scheduler.clearTimeout(this.timer);
    this.timer = this.scheduler.setTimeout(() => this.sweep('interval'), this.repeatMs);
  }

  /**
   * Present to one peer this sweep has not reached over this connection yet, as its
   * identify arrives. Dialed by the `PeerId` the event carried, so libp2p reuses the
   * connection that just identified.
   *
   * A peer that is mid-ladder is the other case this handles: when the identify ran
   * over a connection other than the one that peer's last presentation used, this is a
   * NEW connection rather than an identify-push on the old one, and the ladder
   * restarts at the bottom rung.
   *
   * Both checks run inside the queued work rather than here, because both read state
   * an attempt in flight is about to write — and the presenter's own dial of a peer
   * makes libp2p identify the connection it just opened. Read in the event handler,
   * that identify would arrive before the attempt had recorded its connection and read
   * as a second, new one: two presentations per sweep to every seed machine, which is
   * a joiner's normal case, and silent. On the tail, every read and write of
   * {@link presentedOver} and {@link ladders} happens on one serialized chain, so the
   * identify observes what the settled attempt wrote.
   *
   * It calls {@link presentToTarget} directly: the claim is already made here, and
   * {@link presentTo} would make it again and drop the presentation.
   */
  private presentToPeer(result: IdentifyResult): void {
    const peerId = result.peerId.toString();
    const connectionId = result.connection.id;
    if (this.stopped || this.deps.excluded?.has(peerId)) return;
    this.enqueue(async () => {
      // Re-checked because this runs later than the event that queued it: a `stop` in
      // between must present nothing.
      if (this.stopped) return;
      if (this.restartLadderOnReconnect(peerId, connectionId)) return;
      if (this.claim(peerId, connectionId)) return;
      const proofs = this.mintProofs();
      if (proofs.length > 0) {
        await this.presentToTarget({ peerId, dial: result.peerId }, proofs);
      }
    });
  }

  /**
   * A peer mid-ladder has reconnected: restart its ladder at the bottom rung and
   * report that this identify was handled. False when the peer has no ladder (it
   * granted, or has not been presented to) or when `connectionId` is the connection
   * its last presentation already ran over — an identify-push, which is no evidence of
   * anything having changed.
   *
   * A peer holding a ladder always has a {@link presentedOver} record, so the
   * comparison needs making only when a ladder exists: {@link sweep} clears both in
   * one breath, and every path that arms a rung runs through {@link presentToTarget},
   * which writes one.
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
   *
   * NOTE: a restart records nothing, so each identify-push arriving on the new
   * connection before the armed rung comes due restarts that rung again — a peer
   * pushing identify oftener than once a second would defer its own retry. Accepted:
   * libp2p pushes identify when a peer's addresses or protocols change, not on a timer,
   * and the rung being deferred is one second. If a peer is ever seen starving its own
   * retry, track the connection a restart was armed on alongside the rung.
   */
  private restartLadderOnReconnect(peerId: string, connectionId: string): boolean {
    const ladder = this.ladders.get(peerId);
    if (ladder === undefined || this.presentedOver.get(peerId) === connectionId) {
      return false;
    }
    log('[%s] %s reconnected (connection %s) — restarting its admission retry ladder',
      this.deps.strandId, peerId, connectionId);
    this.armRung(peerId, ladder.dial, STRAND_ADMISSION_RETRY_INTERVAL_MS, { attempts: 0, outcome: undefined });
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

  /**
   * Present to several peers at once; each peer's own attempts stay sequential. This
   * is the sweep's path, which holds no connection for any of them, so each claim
   * reserves the peer with no connection — {@link presentToTarget} then overwrites the
   * reservation with the connection its attempt ran over.
   */
  private async presentTo(targets: readonly AdmitTarget[], proofs: readonly StrandAdmissionProof[]): Promise<void> {
    const fresh = targets.filter((target) => !this.claim(target.peerId, undefined));
    await Promise.all(fresh.map((target) => this.presentToTarget(target, proofs)));
  }

  /**
   * Record that `peerId` is being presented to over `connectionId` in this sweep;
   * true when it already was over that same connection, or is excluded, which is the
   * caller's signal to present nothing.
   *
   * `has` as well as `get`, because a sweep's own pass claims with no connection in
   * hand: a second sweep target naming the same peer — a bootstrap address and an open
   * connection, a joiner's seed machine every time — must read as claimed rather than
   * as a different connection, so that one peer still gets one presentation.
   *
   * NOTE: a peer holding SEVERAL connections at once is presented to once per
   * connection an identify arrives on, and ping-pongs between two if pushes alternate,
   * because the record holds only the connection the last attempt ran over. Accepted:
   * each costs one ~1 KiB request→response, and a strand peer normally holds one
   * connection because libp2p hands an open one back to the next dial of that peer —
   * every kind but a LIMITED connection, which only a relay applying a default limit
   * produces and which `relay-server.ts` turns off for every relay this project runs.
   * Tracking every connection open to a peer instead means a set per peer and a
   * `connection:close` listener to prune it. If a peer reached through a FOREIGN relay
   * ever shows up presenting once per connection, do that.
   */
  private claim(peerId: string, connectionId: string | undefined): boolean {
    if (this.deps.excluded?.has(peerId)) {
      return true;
    }
    if (this.presentedOver.has(peerId) && this.presentedOver.get(peerId) === connectionId) {
      return true;
    }
    this.presentedOver.set(peerId, connectionId);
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
    let outcome: StrandAdmitRefusal | undefined;
    for (const proof of proofs) {
      if (this.stopped) return;
      const attempt = await presentAdmissionProof(this.deps.node, target.dial, proof, {
        linkRoundTripMs: this.deps.linkRoundTripMs
      });
      // Recorded after EVERY attempt, whatever it answered. An attempt that opened no
      // connection records undefined, which makes any later connection to that peer a
      // new one.
      this.presentedOver.set(target.peerId, attempt.connectionId);
      log('[%s] admission proof under %s presented to %s over connection %s: %s',
        this.deps.strandId, proof.publicKey, target.peerId, attempt.connectionId ?? '-', attempt.outcome);
      if (attempt.outcome === 'granted') {
        this.clearLadder(target.peerId);
        return;
      }
      // Recorded AFTER the grant check, so the type carries what the ladder can hold.
      outcome = attempt.outcome;
    }
    this.armNextRung(target, outcome);
  }

  /**
   * Arm this peer's next rung after a presentation that did not grant: the last rung
   * doubled, capped at {@link STRAND_ADMISSION_MAX_RETRY_INTERVAL_MS}, or the bottom
   * rung when the peer had no ladder.
   *
   * `outcome` is what that presentation answered, or undefined when there was no
   * presentation to answer — the rung that found no key to prove with
   * ({@link retryLadder}), which advances the ladder without counting as an attempt.
   */
  private armNextRung(target: AdmitTarget, outcome: StrandAdmitRefusal | undefined): void {
    if (this.stopped) return;
    const previous = this.ladders.get(target.peerId);
    const delayMs = previous === undefined
      ? STRAND_ADMISSION_RETRY_INTERVAL_MS
      : Math.min(previous.delayMs * 2, STRAND_ADMISSION_MAX_RETRY_INTERVAL_MS);
    const progress: AdmitLadderProgress = {
      attempts: (previous?.attempts ?? 0) + (outcome === undefined ? 0 : 1),
      outcome: outcome ?? previous?.outcome
    };
    this.armRung(target.peerId, target.dial, delayMs, progress);
    log('[%s] %s has not granted (%s) — presenting again in %dms',
      this.deps.strandId, target.peerId, outcome ?? 'no key to prove with yet', delayMs);
    this.reportStallAtCap(target.peerId, previous?.delayMs, delayMs, progress);
  }

  /**
   * Report that this machine's proof is not getting past `peerId`, ONCE per ladder: at
   * the rung that first reaches the cap, which from the bottom rung is the seventh
   * refusal and about a minute's worth of rungs (see "What a stalled ladder reports").
   * Nothing changes here; the ladder goes on retrying at the cap, and the next ladder
   * reports again if it too runs out.
   *
   * Silent on a ladder that has presented nothing, which a rung finding no key can walk
   * to the cap on its own: there is no outcome to name and no peer has refused anything.
   * A ladder that presented once and then climbed on no-key rungs DOES report, carrying
   * the attempts it made rather than seven — a minute in and not admitted is the thing
   * worth reporting however few offers this machine managed in it.
   * A listener's throw is contained for the reason on
   * {@link StrandAdmissionPresenterDeps.onStalled}.
   *
   * NOTE: a ladder REPLACED oftener than it can climb never reports at all — a peer
   * whose connection flaps, or whose identify pushes arrive faster than the rungs come
   * due, restarts at the bottom with the count reset
   * ({@link restartLadderOnReconnect}'s own NOTE). Accepted: a flapping peer is visible
   * as connection churn, which is the more useful signal, and the alternative is a
   * per-peer "first refused at" clock that no other ladder state keeps. If a stuck join
   * is ever seen reporting nothing while its peer reconnects, count attempts per peer
   * rather than per ladder and report on elapsed time instead of on the cap.
   */
  private reportStallAtCap(
    peerId: string,
    previousMs: number | undefined,
    delayMs: number,
    progress: AdmitLadderProgress
  ): void {
    const { attempts, outcome } = progress;
    if (delayMs !== STRAND_ADMISSION_MAX_RETRY_INTERVAL_MS || previousMs === delayMs || outcome === undefined) {
      return;
    }
    log('[%s] %s has not admitted this machine after %d attempt(s), last %s — reporting the stall',
      this.deps.strandId, peerId, attempts, outcome);
    try {
      this.deps.onStalled?.({ peerId, outcome, attempts });
    } catch (error) {
      log('[%s] onStalled listener for %s threw: %s', this.deps.strandId, peerId, describeThrown(error));
    }
  }

  /** Replace whatever rung this peer has armed with one `delayMs` away, carrying `progress`. */
  private armRung(peerId: string, dial: DialTarget, delayMs: number, progress: AdmitLadderProgress): void {
    this.scheduler.clearTimeout(this.ladders.get(peerId)?.timer);
    const ladder: AdmitLadder = { delayMs, timer: undefined, dial, ...progress };
    this.ladders.set(peerId, ladder);
    ladder.timer = this.scheduler.setTimeout(() => {
      ladder.timer = undefined;
      this.retryLadder(peerId);
    }, delayMs);
  }

  /**
   * One ladder rung has come due. Straight to {@link presentToTarget}, deliberately
   * NOT through {@link presentTo}: the rung IS this peer's decision to present again,
   * so routing it through {@link claim} would make whether it presents at all depend
   * on whether the attempt that armed it happened to open a connection. Still through
   * {@link enqueue}, so a retry and a sweep cannot present at the same time.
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
        // The next rung rather than a return: what this rung waits for is a key
        // appearing HERE, and while `sweepNow` covers the two ways one normally does,
        // neither is guaranteed to be the way it arrives. A rung is at most a minute,
        // where the sweep this used to wait for is fifteen.
        this.armNextRung({ peerId, dial: ladder.dial }, undefined);
        return;
      }
      await this.presentToTarget({ peerId, dial: ladder.dial }, proofs);
    });
  }

  /**
   * A grant stands for this peer: it needs no retry. What refreshes the grant before its TTL
   * is the sweep while one is running, and after {@link stopSweeping} the next connection to
   * this peer — so a grant that lapses under a connection that stays up is not renewed (the
   * NOTE on `strandNetworkMember` in `strand-instance-manager.ts` is where that matters).
   */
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
   * The configured seed machines, each dialed by the whole group of addresses that reach it,
   * minus the WebRTC ones unless a machine has nothing else (`peer-dial.ts` →
   * {@link withoutWebrtcAddrs}).
   *
   * This dial is one the joiner waits on: until the proof is placed, a closed strand's machines
   * refuse it on the database protocols, so it cannot read a block. Two separate costs follow
   * from a `/p2p-circuit/webrtc` address in the list, both on the 23 s ICE failure takes:
   * {@link sendAdmitRequest} hands the whole group to libp2p as ONE dial, which tries them in
   * libp2p's order rather than this one; and libp2p's `findExistingConnection` treats such an
   * address as a possible upgrade of a relayed connection, so an OPEN relayed connection to the
   * machine is not handed back while it is in the list and the attempt dials afresh instead.
   * `docs/network/relay.md` → "Direct connections over WebRTC" is the rule.
   */
  private bootstrapTargets(): AdmitTarget[] {
    const groups = groupAddrsByPeerId([...(this.deps.bootstrapAddrs ?? [])]);
    return [...groups].map(([peerId, addrs]) => ({ peerId, dial: withoutWebrtcAddrs(addrs, `strand-admit bootstrap dial of ${peerId}`) }));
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
