/**
 * Control-network formation-readiness probe: "could you answer a redemption of this
 * invitation right now?"
 *
 * A formation invitation names several machines of the inviting party so a joiner can form
 * through an always-on machine while the inviting phone is offline
 * (`docs/strands/formation.md` → "Which machines an invitation names"). Nothing told the
 * inviting app when that is actually true, so apps inferred it from a commit of the strand
 * being held elsewhere — an inference that is wrong in both directions. A commit held
 * elsewhere says one machine stored one commit; answering a join needs the invitation's row,
 * the strand's row, an enrolled approval key where the invitation demands an approval, this
 * party's membership key for the strand, a runtime for it, a built database, and the starting
 * blocks of the control database, without which it cannot record the guest's consent. This
 * protocol asks the machine that would answer, which is the only place all seven are known.
 *
 * Modeled on `strand-addr-protocol.ts` and deliberately not a second framing: a dedicated
 * protocol id, 4-byte big-endian length-prefixed JSON frames, `node.handle` on the receiver,
 * the shared `ControlStream` primitives from `control-stream.ts`, and {@link readJsonFrame}
 * for the prefix and length guards. One request, one response, each side reading to EOF under
 * a read timeout, a tight frame cap and a cap on concurrent inbound streams.
 *
 * ## Authorization
 *
 * Classed `members` in `control-protocol-guard.ts`, beside wake and strand-addr: the exchange
 * is party-internal, it answers only about this party's own state to this party's own
 * machines, and the guard's voucher-anchored live read is what keeps a stranger out.
 *
 * The request carries the invitation's token, which is safe only because of who may ask:
 * `CadreControl.FormationInvite.Token` is that table's primary key, stored in the clear and
 * replicated to every machine of the party, so a machine authorized to answer already holds
 * every token it could be asked about. The rule that no log line or error message contains a
 * token is unchanged — every line here names the short non-reversible {@link secretTag}.
 *
 * ## What the answer is not
 *
 * It is a live probe, not replicated state: a machine's readiness changes faster than control
 * replication carries it, and the per-invitation half (has *that* row reached *that* machine)
 * cannot be published at all. It also says nothing about whether the joiner's network can
 * reach the machine — only that this party's own machine could.
 */

import debug from 'debug';
import type { Libp2p, Connection } from '@libp2p/interface';
import type { Multiaddr } from '@multiformats/multiaddr';
import type {
  FormationReadinessGap,
  FormationReadyRequest,
  FormationReadyResponse,
  FormationReadyStatus
} from './types.js';
import type { ResolvedHostStrand } from './strand-solicitation.js';
import { classifyTokenRead, type FormationTokenRead } from './formation-token.js';
import { readJsonFrame } from './seed-bootstrap.js';
import { dialTargetsFor, describeDialTarget } from './peer-addr-book.js';
import { type ControlStream, withDeadline, exchangeFrame, replyAndClose } from './control-stream.js';
import { relayedRequestBudgetMs } from './link-budget.js';
import { secretTag } from './secret-tag.js';
import { toError } from './describe-thrown.js';

const log = debug('sereus:cadre:formation-ready');

/** Protocol id for the control-network formation-readiness probe. */
export const FORMATION_READY_PROTOCOL = '/sereus/formation-ready/1.0.0';

/**
 * Maximum formation-readiness frame size. A request is one token and a response one status
 * plus at most seven gap names, so this is a defensive cap — far below the 1MB seed ceiling —
 * that bounds the bytes a peer can make the receiver buffer per stream.
 */
const MAX_READY_SIZE = 4 * 1024;

/** Default time the receiver waits for an inbound request frame before aborting (ms). */
// eslint-disable-next-line no-restricted-syntax -- link-independent: a receiver cap on one small request frame on a stream the peer already opened; it bounds a peer that opens a stream and never sends, not the dial
const DEFAULT_READY_READ_TIMEOUT_MS = 10_000;

/**
 * Default cap on concurrent inbound readiness streams. The handler is reachable by every
 * authorized member of the party and holds a timer and a buffer per stream; over the cap a
 * peer is answered `unavailable` rather than queued, as the admission exchange does.
 */
const DEFAULT_MAX_CONCURRENT_READY = 32;

/** A response carrying no gaps, for every path but a decided answer. */
function gapless(status: FormationReadyStatus): FormationReadyResponse {
  return { status, gaps: [] };
}

/**
 * How a machine's runtime for a bound host strand stands, as both the membership-invitation
 * issuer (`CadreNode.issueStrandMembershipInvite`) and this probe read it:
 *
 * - `live` — running with its database published, the one state an invitation can be written in.
 * - `waking` — hibernating or quiescing, so its database is closed by design.
 * - `building` — launched, with its database still being built (a joiner's first sync, a seat
 *   not yet decided).
 * - `absent` — no runtime at all: never launched, stopped, or stopped by a launch failure.
 */
export type HostStrandRuntimeKind = 'live' | 'waking' | 'building' | 'absent';

/**
 * The six reads {@link decideFormationReadiness} takes, each but {@link holdsControlGenesis} the same
 * read a real redemption makes. `CadreNode` supplies them from its own control database, control
 * storage and strand manager, which is what makes the answer this node's rather than an installed
 * responder's.
 */
export interface FormationReadinessReads {
  /** The invitation's row and its recorded uses (`FormationUsageRecorder.readToken`). */
  readToken(token: string): Promise<FormationTokenRead>;
  /**
   * Whether this machine's own storage has every block of the control database's starting
   * collections (`ControlGenesisHoldings`). The other reads can be served by another machine;
   * a redemption writes to the control database, and this machine cannot while one of these is missing.
   */
  holdsControlGenesis(): Promise<boolean>;
  /** The host strand the invitation binds (`FormationUsageRecorder.resolveStrand`). */
  resolveStrand(read: FormationTokenRead): Promise<ResolvedHostStrand>;
  /**
   * Whether ANY approval key is enrolled here (`ControlDatabase.queryValidationKeys`). Asked
   * only of an invitation that carries a `ValidationUrl`, and deliberately not "is the key the
   * hook will sign with here": nothing knows which enrolled key a hook will choose until it
   * answers.
   *
   * NOTE: so this closes the window where NO key has reached the machine, not the one where the
   * key the hook actually signs with has not. A party that enrolls a second approver, or rotates
   * its key, leaves a machine holding the old row answering `answerable` and then refusing
   * `approval-invalid` finally — the same shape as the defect this gap closes, keyed on which row
   * (`bug-approval-key-the-hook-signs-with-is-not-held`).
   *
   * Read RAW, without dropping a row whose stamp is retired in `Revocation` — unlike
   * `queryCadrePeers` and the other membership reads — because the redemption this mirrors is
   * raw too: `ControlFormationUsageRecorder.obtainApproval` reads through
   * `queryValidationKeyStampId`, which is raw by design, and the schema's
   * `FormationUsage.Authorized` CHECK selects `ValidationKey` with no `Revocation` exclusion.
   * Removing a key deletes its row, so a retired stamp with a live row is only the convergence
   * race `ControlDatabase.queryRevokedStamps` describes, and in that race a redemption accepts
   * the key. Filtering here would report a gap for a redemption that succeeds, which is the one
   * disagreement this walk exists to prevent.
   */
  holdsApprovalKey(): Promise<boolean>;
  /** Whether this party's membership key for a closed host strand is here. */
  holdsMembershipKey(strandId: string): Promise<boolean>;
  /** How this machine's runtime for the host strand stands, as it stands now. */
  hostStrandRuntime(strandId: string): HostStrandRuntimeKind;
}

/**
 * Whether a machine could answer a redemption of `token` right now: a dry run of the
 * pre-checks `StrandFormationManager.provisionAsResponder`,
 * `ControlFormationUsageRecorder.authorize` and `CadreNode.issueStrandMembershipInvite` make, in
 * their order, writing nothing, spending no budget and — unlike a redemption — waking nothing.
 *
 * Each step stops the walk, so a machine missing an earlier thing is not asked about a later
 * one: that is the order a redemption would fail in, and reporting "no strand record AND no
 * runtime" would read as two problems where a redemption meets one.
 *
 * - No invitation row here → the `invitation-record` gap. Retryable in a redemption
 *   (`token-unknown`), and the gap an inviting app waits out.
 * - An expired or used-up invitation → `spent`, its own answer rather than a gap: no amount
 *   of waiting makes it redeemable, and folding it into the record gap would leave an app
 *   showing "waiting for replication" forever.
 * - A machine missing any of the control database's starting blocks → the `control-database` gap.
 *   A redemption's first write is there, and it fails (`control-data-unreachable`) on a machine that
 *   reads everything it needs from others. Asked after the invitation's own state, so that a dead
 *   invitation reads `spent` whatever this machine holds.
 * - A bound invitation whose `Strand` row is not here → the `strand-record` gap
 *   (`host-strand-unknown` in a redemption).
 * - An invitation carrying a `ValidationUrl` with no `ValidationKey` row here → the
 *   `approval-key` gap. Asked of every binding and both strand types, because both write paths
 *   obtain the approval (`ControlFormationUsageRecorder.authorize`) before any issuance, and
 *   asked here because that is where a redemption reaches it: after the host strand resolves
 *   and before the membership invitation is issued. A redemption on such a machine refuses
 *   `approval-invalid`, which is FINAL, so leaving this out of the walk let a machine report
 *   itself answerable and then turn the joiner away for good over a row that was arriving.
 * - An unbound invitation → answerable. It binds no strand, so its own row and any approval
 *   key it demands are all a redemption needs.
 * - An OPEN bound host strand → answerable. It issues no membership invitation, so neither
 *   this party's key nor the strand's runtime stands in a redemption's way.
 * - A CLOSED bound host strand → the key and runtime gaps below, both or neither.
 *
 * A `waking` runtime counts as answerable and is NOT woken: a real redemption wakes it, so
 * reporting it as a gap would say "not ready" about a machine that would in fact admit the
 * joiner, and waking a strand to answer a probe would make a diagnostic cause work.
 *
 * ## What the walk cannot test
 *
 * It reports what is readable here and, for the control database, what is held here. A redemption
 * additionally needs an outside answer and two commits, and no local read predicts any of the three
 * (`docs/strands/formation.md` → "Limits and accepted tradeoffs"):
 *
 * - **The approval hook's own answer.** The service behind a `ValidationUrl` signs over a nonce
 *   the JOINER mints for one redemption, so a dry-run call would either spend an approval
 *   nobody consented to or send a nonce no joiner agreed to. The walk checks only that an
 *   approval could be accepted here, never that one would be given.
 * - **The two writes.** Issuing the joiner's membership invitation writes a row into the host
 *   strand's database, and recording consent writes a row into the control database. Whether a
 *   write will commit is not a readable precondition — the control database commits across the
 *   whole party, so a machine whose cohort is not yet answering fails the write with every
 *   local read still looking fine. A probe that writes is excluded by this protocol's design.
 */
export async function decideFormationReadiness(
  reads: FormationReadinessReads,
  token: string,
  nowMs: number
): Promise<FormationReadyResponse> {
  const read = await reads.readToken(token);
  const check = classifyTokenRead(read, nowMs);
  if (!check.valid) {
    return check.code === 'token-unknown' ? { status: 'gaps', gaps: ['invitation-record'] } : gapless('spent');
  }
  if (!await reads.holdsControlGenesis()) {
    return { status: 'gaps', gaps: ['control-database'] };
  }
  const host = await reads.resolveStrand(read);
  if (host.kind === 'missing') {
    return { status: 'gaps', gaps: ['strand-record'] };
  }
  // `readToken` already carries the `ValidationUrl`, so an invitation demanding no approval —
  // the great majority — reads nothing extra here.
  if (read.invite?.validationUrl != null && !await reads.holdsApprovalKey()) {
    return { status: 'gaps', gaps: ['approval-key'] };
  }
  if (host.kind === 'unbound') {
    return gapless('answerable');
  }
  if (host.strandType !== 'c') {
    return gapless('answerable');
  }
  const gaps: FormationReadinessGap[] = [];
  if (!await reads.holdsMembershipKey(host.strandId)) {
    gaps.push('membership-key');
  }
  const runtime = reads.hostStrandRuntime(host.strandId);
  if (runtime === 'absent') {
    gaps.push('strand-runtime');
  } else if (runtime === 'building') {
    gaps.push('strand-database');
  }
  return gaps.length === 0 ? gapless('answerable') : { status: 'gaps', gaps };
}

/**
 * One frame of this protocol, read through the shared {@link readJsonFrame} guard: capped at
 * {@link MAX_READY_SIZE} and bounded by `timeoutMs`.
 */
function readFrame<T>(stream: ControlStream, timeoutMs: number): Promise<T> {
  return readJsonFrame<T>(stream, { maxBytes: MAX_READY_SIZE, timeoutMs, label: 'Formation-ready' });
}

/**
 * Dependencies the {@link FormationReadinessService} receiver needs from its host
 * (`CadreNode`), injected so the service is testable without a full node.
 */
export interface FormationReadinessServiceOptions {
  /**
   * The local dry run of the pre-checks a redemption of `token` would make here, in the same
   * order, writing nothing and waking nothing. A throw is answered `unavailable`.
   */
  answer(token: string): Promise<FormationReadyResponse>;
  /**
   * Time to wait for the inbound request frame before aborting the read (ms). Defaults to
   * {@link DEFAULT_READY_READ_TIMEOUT_MS}. Bounds a buggy/compromised own-cadre node that
   * opens a stream and never half-closes its write end.
   */
  readTimeoutMs?: number;
  /**
   * Cap on concurrent inbound readiness streams (defaults to
   * {@link DEFAULT_MAX_CONCURRENT_READY}). Over the cap an `unavailable` reply is returned
   * without reading anything.
   */
  maxConcurrent?: number;
}

/**
 * Receiver side of the readiness probe. Registers a {@link FORMATION_READY_PROTOCOL} handler
 * on the control node and, for each inbound {@link FormationReadyRequest} from a peer the
 * protocol guard has already admitted as an authorized member, replies with what the local
 * dry run decided.
 */
export class FormationReadinessService {
  private readonly options: FormationReadinessServiceOptions;
  private readonly readTimeoutMs: number;
  private readonly maxConcurrent: number;
  private node: Libp2p | null = null;
  /** In-flight inbound readiness streams, used to enforce {@link maxConcurrent}. */
  private activeStreams = 0;

  constructor(options: FormationReadinessServiceOptions) {
    this.options = options;
    this.readTimeoutMs = options.readTimeoutMs ?? DEFAULT_READY_READ_TIMEOUT_MS;
    this.maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT_READY;
  }

  /** Number of in-flight inbound readiness streams. */
  get activeCount(): number {
    return this.activeStreams;
  }

  /**
   * Register the readiness handler on the control node. Rejects when libp2p refuses the
   * registration (a duplicate handler, a peer-store write failure); the node reference is
   * kept only once the handler is in place.
   */
  async initialize(node: Libp2p): Promise<void> {
    // `runOnLimitedConnection: true` for the same reason as wake and strand-addr: a NAT'd
    // sibling is reached over a circuit-relay connection, which libp2p marks "limited", and
    // that is exactly the connection this probe is meant to use.
    await node.handle(FORMATION_READY_PROTOCOL, async (rawStream: unknown, rawConnection: unknown) => {
      const remotePeerId = (rawConnection as Connection).remotePeer.toString();
      await this.handleStream(rawStream as ControlStream, remotePeerId);
    }, { runOnLimitedConnection: true });
    this.node = node;
    log('FormationReadinessService registered handler: %s', FORMATION_READY_PROTOCOL);
  }

  /** Unregister the handler and release the node reference. */
  async shutdown(): Promise<void> {
    if (this.node) {
      await this.node.unhandle(FORMATION_READY_PROTOCOL);
      this.node = null;
      log('FormationReadinessService shutdown');
    }
  }

  /**
   * Read the inbound request, decide the response, and write it back.
   *
   * Every failure path answers `unavailable` rather than dropping or hanging the stream: a
   * concurrency cap, a read timeout, the malformed/oversized-frame guard, and a dry run that
   * threw. An asker reads `unavailable` as "this machine could not say", which is a different
   * thing from "this machine is not ready" and must not be confused with it.
   */
  private async handleStream(stream: ControlStream, remotePeerId: string): Promise<void> {
    if (this.activeStreams >= this.maxConcurrent) {
      log('Rejecting formation-ready from %s: %d concurrent streams at cap %d', remotePeerId, this.activeStreams, this.maxConcurrent);
      await replyAndClose(stream, gapless('unavailable'), 'Formation-ready');
      return;
    }

    this.activeStreams++;
    try {
      await replyAndClose(stream, await this.answerStream(stream, remotePeerId), 'Formation-ready');
    } finally {
      this.activeStreams--;
    }
  }

  /** Read and decide one inbound request; any failure becomes an `unavailable` response. */
  private async answerStream(stream: ControlStream, remotePeerId: string): Promise<FormationReadyResponse> {
    let tag = 'unread';
    try {
      const request = await readFrame<FormationReadyRequest>(stream, this.readTimeoutMs);
      if (typeof request.token !== 'string' || request.token.length === 0) {
        log('Formation-ready request from %s carries no token', remotePeerId);
        return gapless('unavailable');
      }
      tag = secretTag(request.token);
      const response = await this.options.answer(request.token);
      log('Formation-ready for %s (tag=%s): %s%s', remotePeerId, tag, response.status,
        response.gaps.length > 0 ? ` (${response.gaps.join(', ')})` : '');
      return response;
    } catch (err) {
      log('Error handling formation-ready request from %s (tag=%s): %o', remotePeerId, tag, err);
      return gapless('unavailable');
    }
  }
}

/** A machine of this party to ask, as an invitation's bootstrap list names it. */
export interface FormationReadinessPeer {
  /** The machine's control-network peer id — the `/p2p/` value its addresses end in. */
  peerId: string;
  /**
   * The invitation's own addresses for the machine, used as a fallback when no control
   * connection is already open. Dialing by {@link peerId} is preferred (it reuses an existing
   * connection); these are tried only if that fails, and they are the addresses the joiner
   * will use.
   */
  addrs?: Multiaddr[];
}

/** Options for {@link askFormationReadiness}. */
export interface AskFormationReadinessOptions {
  /**
   * The asker's declared link round trip (`NetworkConfig.linkRoundTripMs`), from which the
   * per-dial timeout is derived when {@link timeoutMs} is not given. Unset means the declared
   * default.
   */
  linkRoundTripMs?: number;
  /** Per-attempt timeout in ms (default: `relayedRequestBudgetMs` at the declared link). */
  timeoutMs?: number;
  /** Override the protocol id (defaults to {@link FORMATION_READY_PROTOCOL}). */
  protocolId?: string;
}

/**
 * What asking one machine produced: the four statuses a responder can send, plus the one only
 * the asker can observe.
 *
 * - `answerable` — it could answer a redemption of the invitation now.
 * - `gaps` — it was reached and could not; `gaps` names what it is missing.
 * - `spent` — it holds the invitation's row and the invitation is dead (expired, or no uses
 *   left). Not a readiness gap: no amount of waiting fixes it.
 * - `unavailable` — it was reached and did not say (over its concurrency cap, an unreadable
 *   request, a read that threw), or said something this build cannot read.
 * - `unreachable` — no usable reply: every dial target failed or timed out, the machine does
 *   not serve this protocol (an older build, a dedicated relay), or
 *   its protocol guard reset the stream because it does not count the asker as a member.
 */
export type FormationReadinessOutcome = FormationReadyStatus | 'unreachable';

/** One machine's share of a {@link FormationReadinessReport}. */
export interface MachineFormationReadiness {
  /** The machine's control-network peer id. */
  peerId: string;
  /** True for the machine the call was made on, which is answered locally rather than dialed. */
  self: boolean;
  outcome: FormationReadinessOutcome;
  /** What the machine is missing; empty unless `outcome` is `'gaps'`. */
  gaps: readonly FormationReadinessGap[];
}

/** What asking every machine an invitation names produced. */
export interface FormationReadinessReport {
  /**
   * True when at least one machine OTHER than this one could answer a redemption now. This
   * machine is excluded deliberately: the question an inviting app is asking is what happens
   * once it closes, so a party whose only answerable machine is this one is not ready.
   */
  answerable: boolean;
  /** One entry per machine the invitation names, in the order the invitation names them. */
  machines: readonly MachineFormationReadiness[];
}

/**
 * The report over per-machine answers. Pure, so the summary rule is testable on its own: an
 * empty machine list (a party of one) reports `answerable: false`, which is the honest answer
 * rather than "ready".
 *
 * Machines that answered differently are not averaged — one may hold the invitation's row and
 * not the strand, another the reverse, and the per-machine list is the point.
 */
export function formationReadinessReport(
  machines: readonly MachineFormationReadiness[]
): FormationReadinessReport {
  return {
    answerable: machines.some((machine) => !machine.self && machine.outcome === 'answerable'),
    machines
  };
}

/**
 * One machine's readiness in words, for an error message or a log line. Names no token and no
 * address — only the peer id, the outcome and the gaps, all of which the caller already holds.
 */
function describeMachine(machine: MachineFormationReadiness): string {
  const where = machine.self ? `${machine.peerId} (this machine)` : machine.peerId;
  return machine.gaps.length > 0 ? `${where} — ${machine.outcome}: ${machine.gaps.join(', ')}` : `${where} — ${machine.outcome}`;
}

/** Every machine's readiness in words, in report order; `'no machine'` for an empty report. */
export function describeFormationReadiness(report: FormationReadinessReport): string {
  return report.machines.length === 0
    ? 'no machine'
    : report.machines.map(describeMachine).join('; ');
}

/**
 * The first wait between readiness asks ({@link nextFormationReadyPoll}), doubling per
 * further ask. Short enough that a party whose always-on machine is already running is
 * reported in one step.
 */
const FORMATION_READY_POLL_FIRST_MS = 2_000;

/**
 * The longest wait between readiness asks. Reached after three doublings, so a party that
 * takes minutes to settle costs a handful of requests a minute rather than one per second.
 */
export const FORMATION_READY_POLL_MAX_MS = 15_000;

/**
 * How long to wait before the next readiness ask, given how many asks have already been made:
 * {@link FORMATION_READY_POLL_FIRST_MS} doubling to {@link FORMATION_READY_POLL_MAX_MS}.
 */
export function nextFormationReadyPoll(priorAsks: number): number {
  return Math.min(FORMATION_READY_POLL_FIRST_MS * 2 ** priorAsks, FORMATION_READY_POLL_MAX_MS);
}

/**
 * Ask one machine whether it could answer a redemption of `token` now.
 *
 * Tries each dial target in order (peer id first, so libp2p reuses the control connection the
 * party already holds; then the invitation's own addresses) until one produces a
 * reply. A reply of any status ends the loop, a malformed one included: every target reaches the
 * same responder, so asking again by another address would get the same answer.
 *
 * Never throws. A total failure — including a machine that serves no handler for this
 * protocol, which is how an older build answers — is `'unreachable'`, so one dead machine
 * never aborts a report over the rest. The failure logs ONE line naming every target and its
 * cause, because per-target lines scattered through a concurrent fan-out do not reassemble
 * into "this machine was unreachable". A refused protocol negotiation is the one failure that
 * ends the loop early: the machine was reached, and every other target reaches the same
 * machine, which refuses the same way.
 *
 * NOTE: an offline machine costs (targets × `timeoutMs`, 28.5 s each at the declared link)
 * with no whole-machine budget, the same shape `collectStrandAddrs` carries, and an
 * invitation names up to four addresses of a machine besides its peer id. Machines are asked
 * concurrently, so a report costs its slowest machine, not the sum. If a readiness screen is ever seen
 * sitting on an offline machine, give the whole machine one budget.
 */
export async function askFormationReadiness(
  node: Libp2p,
  peer: FormationReadinessPeer,
  token: string,
  options: AskFormationReadinessOptions = {}
): Promise<{ outcome: FormationReadinessOutcome; gaps: readonly FormationReadinessGap[] }> {
  const protocolId = options.protocolId ?? FORMATION_READY_PROTOCOL;
  const timeoutMs = options.timeoutMs ?? relayedRequestBudgetMs(options.linkRoundTripMs);
  const targets = dialTargetsFor(peer);
  const tag = secretTag(token);

  if (targets.length === 0) {
    log('No dial target for machine %s (tag=%s)', peer.peerId, tag);
    return { outcome: 'unreachable', gaps: [] };
  }

  const failures: string[] = [];
  for (const target of targets) {
    try {
      // One deadline per attempt: its signal aborts the in-flight dialProtocol and resets the
      // live stream, so neither the connect nor the response-read leaks.
      const response = await withDeadline(
        timeoutMs,
        `Formation-ready dial ${peer.peerId}`,
        (signal) => sendFormationReady(node, target, protocolId, { token }, timeoutMs, signal),
      );
      return { outcome: response.status, gaps: response.status === 'gaps' ? response.gaps : [] };
    } catch (err) {
      const error = toError(err);
      // Matched by name, as libp2p's own error classes are compared across package copies.
      if (error.name === 'UnsupportedProtocolError') {
        log('Formation-ready refused by %s via %s (tag=%s): it does not serve %s',
          peer.peerId, describeDialTarget(target), tag, protocolId);
        return { outcome: 'unreachable', gaps: [] };
      }
      failures.push(`${describeDialTarget(target)} — ${error.message}`);
      log('Formation-ready dial to %s via %s failed (tag=%s): %o', peer.peerId, describeDialTarget(target), tag, err);
    }
  }
  log('Formation-ready dial to %s failed on all %d target(s) (tag=%s): %s',
    peer.peerId, failures.length, tag, failures.join('; '));
  return { outcome: 'unreachable', gaps: [] };
}

/**
 * Open one stream to a target, send the request, half-close, and read the response.
 *
 * `signal` is the per-attempt deadline from {@link askFormationReadiness}: it goes to
 * `dialProtocol` so a timeout during connect aborts the dial, and into {@link exchangeFrame}
 * so a timeout after the stream is open resets it.
 */
async function sendFormationReady(
  node: Libp2p,
  target: Parameters<Libp2p['dialProtocol']>[0],
  protocolId: string,
  request: FormationReadyRequest,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<FormationReadyResponse> {
  // `runOnLimitedConnection: true`: the machine may be reachable only over a circuit-relay
  // connection, which libp2p marks "limited". The exchange is a single tiny
  // request→response well within the relay's data/duration cap.
  const rawStream = await node.dialProtocol(target, protocolId, { runOnLimitedConnection: true, signal });

  const response = parseFormationReadyResponse(await exchangeFrame(
    rawStream as unknown as ControlStream,
    signal,
    request,
    (stream) => readFrame<unknown>(stream, timeoutMs),
    'Formation-ready dial aborted by timeout',
  ));
  if (!response) {
    log('Malformed formation-ready reply (tag=%s)', secretTag(request.token));
    return gapless('unavailable');
  }
  return response;
}

const FORMATION_READY_STATUSES: ReadonlySet<string> =
  new Set<FormationReadyStatus>(['answerable', 'gaps', 'spent', 'unavailable']);

const FORMATION_READINESS_GAPS: ReadonlySet<string> = new Set<FormationReadinessGap>([
  'invitation-record', 'control-database', 'strand-record', 'approval-key', 'membership-key', 'strand-runtime', 'strand-database'
]);

/**
 * A decoded reply as this build reads it, or null when it is not one. The responder is another
 * machine, so a reply missing its status — an older responder, or a buggy one — is a failed
 * exchange rather than an answer, and so is one naming a gap this build does not know.
 */
function parseFormationReadyResponse(value: unknown): FormationReadyResponse | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const { status, gaps } = value as { status?: unknown; gaps?: unknown };
  if (typeof status !== 'string' || !FORMATION_READY_STATUSES.has(status)
    || !Array.isArray(gaps) || !gaps.every(isFormationReadinessGap)) {
    return null;
  }
  return { status: status as FormationReadyStatus, gaps };
}

function isFormationReadinessGap(value: unknown): value is FormationReadinessGap {
  return typeof value === 'string' && FORMATION_READINESS_GAPS.has(value);
}
