/**
 * Closed-strand admission: the in-memory membership snapshot a strand node
 * keeps, the allowlist it drives — so a peer is served only if this machine has
 * evidence it belongs — and the deny gate on top of it, so removal means "we
 * stop talking to you" rather than only deleting a row.
 *
 * ## The snapshot has two halves
 *
 * One refresh reads the strand's membership rows and derives two DISJOINT
 * peer-id sets ({@link deriveAdmissionSets}):
 *
 * - **revoked** — peer ids this machine has positive evidence against. The three
 *   connection-level hooks read this half and nothing else.
 * - **admitted** — peer ids this machine has positive evidence for: a
 *   `MemberPeer` binding under a live `Member` key, which is that key's own
 *   signed statement that the peer id is one of its machines.
 *
 * A peer id in neither half is UNCLAIMED. {@link
 * StrandRevocationEnforcer.isAdmitted} is the allowlist verdict over all three
 * cases, plus the launch window ({@link StrandRevocationEnforcer.ready}) and the
 * in-band proof grants below. It is what the per-stream gate ({@link
 * StrandRevocationEnforcer.authorizeStream}) answers with, and what
 * `StrandInstanceManager` composes into the strand's cohort-membership predicate
 * and its `PeerJoinBackfill` push gate. The connection-level hooks are
 * deliberately NOT on it — {@link createRevocationConnectionGater} says why for
 * each of the three.
 *
 * The refresh also reads the strand's redeemable invitation keys, which no
 * peer-id set is derived from — an invitation names no machine. They are read so
 * that a machine with no binding yet can PROVE its claim in-band
 * (`strand-admission-proof.ts`): a signature by a live member key or a
 * redeemable invitation key, placed by
 * {@link StrandRevocationEnforcer.placeAdmissionProof}, records a short-lived
 * grant that `isAdmitted` honours. That is what keeps the allowlist from closing
 * the door on a joiner whose first sync must travel through the machines judging
 * it.
 *
 * ## A refusal is reported, and only at the per-stream gate
 *
 * A refused stream is indistinguishable from a machine that is offline: the peer does not
 * answer, so a commit fails for want of approvals exactly as it would in an outage. The
 * per-stream gate is therefore the one gate that says what it refused — a de-duplicated
 * log line per (peer id, verdict), plus
 * {@link StrandRevocationEnforcerDeps.onPartyMachineRefused} when the refused peer is one
 * this party's own control database names for the strand, which is the case an app must
 * not show its user as an outage. `strand-refusal-report.ts` holds the de-duplication.
 *
 * It belongs at THAT gate and nowhere else. {@link
 * StrandRevocationEnforcer.isAdmitted} is also the cohort-membership predicate and the
 * block catch-up's push gate, both called per peer inside assembly loops, where a report
 * would fire for peers nothing was refused to; the three connection-level hooks judge on
 * the deny set alone and already log their own denials.
 *
 * ## Why the deny half is revocation-keyed, never membership-keyed
 *
 * A strand node maintains a materialized in-memory set of revoked peer ids:
 * every `Strand.MemberPeer.PeerId` whose `MemberKey` has no live `Strand.Member`
 * row. `MemberPeer.MemberExists` runs on insert, so an orphaned binding can only
 * mean "this member existed and was removed" — it is exactly the durable,
 * replicated record of a removed party's machines. That holds on the network
 * only because every writer commits a party's `Member` row before its
 * `MemberPeer` row, as separate commits (the membership reconciler does, and
 * `registerMemberPeer` requires an existing member): Optimystic can save a
 * multi-collection transaction's tables separately, and remaining members can
 * apply them in either order. The one exception is the founder's bootstrap,
 * which writes its own `Member` and `MemberPeer` in one transaction; that is
 * acceptable because it commits before any other party has joined, so no other
 * party's enforcer is reading yet. Everything NOT in the set is admitted.
 * Deliberate consequences:
 *
 * - **Open strands are untouched.** `Member`/`MemberPeer` carry `OnlyClosed`
 *   checks, so an open strand has no rows and the set is empty — and
 *   `StrandInstanceManager` additionally skips arming this enforcer entirely for
 *   `Type !== 'c'`, so an open strand neither subscribes nor reads.
 * - **A joining party mid-admission is not denied by this half** (it has no
 *   orphaned binding), which is what keeps the deny gate out of the way of the
 *   allowlist's own carve-outs. A BARE allowlist — "only peers bound to live
 *   members", with nothing else — was considered and rejected: a joiner's first
 *   membership writes must travel through the very cohort it would close to
 *   them, the same mutual-denial trap the control network's gater doc describes
 *   (`membership-connection-gater.ts`). What resolves the trap is the in-band
 *   admission proof this file derives the key sets for, which gives a joiner
 *   something to present at every machine it dials, plus the launch window.
 * - **Stale-view failure direction: fail-open.** A remaining member that has not
 *   yet replicated the revocation keeps serving the removed party until the
 *   tombstoned state arrives — bounded by replication, consistent with
 *   "revocation is forward-looking". The opposite error (denying a legitimate
 *   member) is only reachable for a revoked-then-re-admitted party at a node
 *   that saw the revoke but not the re-add; the re-add gives the member key a
 *   live `Member` row again, which removes its peers from the deny set as the
 *   row replicates — self-healing, and the re-adding manager's own node updates
 *   first, so the heal never depends on talking to the peer being wrongly denied.
 * - **Orphaned `MemberPeer` rows are load-bearing**: they ARE the deny record —
 *   the `Strand.Revocation` tombstone keeps only the stamp, not the peer id — so
 *   nothing here (or anywhere) tombstones or auto-cleans them at revocation.
 *   The manager-cleanup path (`removeMemberPeer`'s manager branch) stays as the
 *   only way to clear a wrongly-registered binding, and clearing an orphan
 *   forgets the denial (the NOTE at that branch says so).
 *
 * ## Removal cuts LIVE sessions too — the refresh IS the teardown seam
 *
 * Refusing NEW connections only half-honors "no longer be answered to or
 * communicated with": a long-lived strand connection may never re-dial, so
 * without teardown a removed party keeps whatever session it already holds.
 * Teardown rides the snapshot refresh itself, which runs when the membership
 * tables change (see "When the snapshot is refreshed"). `refresh()` is public
 * for a caller that wants to await the cut
 * (`StrandInstanceManager.refreshRevocationEnforcement` →
 * `CadreNode.refreshRevocationEnforcement`): it resolves only after the sweep.
 *
 * The sweep is driven by MEMBERSHIP in the deny set, never by an
 * entered-the-set diff: every refresh hangs up every currently-connected
 * revoked peer, so a resume, a crashed refresh, or a connection established
 * between two refreshes cannot leave a session standing (a diff would be a
 * strict subset of this, so none is kept). A peer with no open connection is
 * simply not swept, and a failed `hangUp` is logged, never thrown, and retried
 * by a refresh {@link REVOCATION_REFRESH_RETRY_MS} later. `hangUp` closes DIRECT and RELAYED connections alike, and
 * on a strand node running the relay server it also drops any reservation the
 * revoked peer holds there (a reservation dies with its connection — see the
 * relay-seam doc in `membership-connection-gater.ts`).
 *
 * Teardown is also what stops OUTBOUND traffic. The per-stream gate is
 * one-directional — `authorizeStream` judges streams the peer opens to US — so
 * it alone would not prevent this node from pushing over an already-open
 * connection. Closing the connection stops both directions at once, which is why
 * no separate outbound gate on this hook exists. The allowlist gives the two
 * outbound paths a predicate of their own anyway (`isAdmitted` refuses a revoked
 * peer as firmly as an unclaimed one), so the push stops on a stale view too;
 * teardown remains the thing that stops a push already in flight.
 *
 * If this node's OWN peer id is in the set, it was itself removed (or it left —
 * a voluntary departure files the same tombstone). Nothing is torn down for
 * that: the other side's gate already refuses us, and every other revoked peer
 * is still swept. Instead `onSelfRevoked` fires ONCE per entry into the set
 * (re-armed if the party is re-admitted, so a second removal signals again),
 * which `CadreNode` surfaces as `strand:revoked` so the embedding app decides
 * what to do — this module never stops or leaves a strand on its own.
 * Best-effort by nature: a removed party learns only if the tombstone
 * replicated to it before the cut.
 *
 * ## When the snapshot is refreshed
 *
 * Every refresh runs on one table change subscription (`table-change-watch.ts`),
 * single-flight, so no two scheduled refreshes overlap:
 *
 * - **On a change** to any of the five tables the snapshot reads —
 *   `Strand.Member` and `Strand.MemberPeer` for the two peer-id sets,
 *   `Strand.Invite`, `Strand.ConsumedInvite` and `Strand.CancelledInvite` for
 *   the redeemable invitation keys. App writes (`revokeMember`, `leaveStrand`,
 *   `issueInvite`, `cancelInvite`) commit on the same Quereus `Database` the
 *   subscription is on, so a local change is acted on within the coalescing
 *   window; a replicated one when this node's storage takes it in. The
 *   invitation tables matter because the machine that ISSUED an invitation is
 *   the one a joiner dials seconds later, and it must be able to place that
 *   joiner's proof without waiting for the backstop. A peer-join catch-up push
 *   landing blocks for these tables raises the same change through the plugin's
 *   storage bridge (`table-change-watch.ts`), so "the rows may have arrived"
 *   needs no trigger of its own.
 * - **Once at start**, when the strand's database is published.
 * - **After a refusal** at the per-stream gate, at most once per
 *   {@link REVOCATION_REFUSAL_REFRESH_MIN_MS} — the snapshot that refused a peer
 *   is as likely to be the stale thing as the peer is to be a stranger, and the
 *   peer refused is the one whose record would change the answer
 *   (`refreshAfterRefusal` below says what this cannot fix).
 * - **On a backstop** ({@link DEFAULT_REVOCATION_BACKSTOP_MS} after the last
 *   refresh settled), for a change that raised no event.
 * - **After a failed refresh**, {@link REVOCATION_REFRESH_RETRY_MS} later. The
 *   first successful read also arms the plugin's bridge for replicated changes
 *   (the NOTE on `watchTables`), so until one succeeds only local commits wake it.
 * - **After each successful refresh on a wide strand** — more distinct bound peer ids than
 *   the cluster size — {@link REVOCATION_WIDE_STRAND_REFRESH_MS} later, because
 *   this node may be outside a membership block's cohort and so hear no change.
 *
 * ## What transfers from the control gater (`membership-connection-gater.ts`)
 *
 * Transfers: the two-layer shape (fail-closed per-stream gate as PRIMARY, a
 * connection-level layer on top), the synchronous in-memory
 * snapshot judged by the stream gate (a live DB read inside a gate deadlocks —
 * the same argument as the control node's `authorizeInboundControlStream`), the
 * fail-open-on-error/timeout posture for the connection hooks
 * (`decideWithinDeadline`, reused as-is), and the "compose over the caller's
 * gater, every base hook preserved" mechanics.
 *
 * Does NOT transfer — provisional admission and the relay-reservation seam
 * (`'admit-provisionally'`, its deadline, the unauthorized budget). That
 * machinery exists because the control gate judges on ABSENCE of placement,
 * where a member whose row is in flight, or a device whose invitation row has
 * not arrived, is indistinguishable from an outsider, and a wrong reservation
 * deny is unrecoverable. The three connection-level hooks here are kept on
 * POSITIVE revocation evidence precisely so they never need that machinery: a
 * deny is never that kind of wrong answer, and the one stale-wrong case (a
 * missed re-add) heals via replication as above. Each is therefore a plain "deny
 * iff revoked" — no budget, no provisional verdict beyond the deadline
 * `decideWithinDeadline` already imposes. The ALLOWLIST lives one layer in, at
 * the per-stream gate, where a wrong deny costs a failed request the peer
 * retries rather than a reservation it cannot recover.
 *
 * Does NOT transfer — the bring-up quiet period. A strand node's DB bring-up
 * NEEDS its cross-party cohort connections; this enforcer simply starts with an
 * empty snapshot (admit everything) until its first successful read — the same
 * fail-open posture as everywhere else here.
 *
 * Does NOT transfer — the enrollment and formation windows. Neither protocol
 * exists on a strand node. The admission proof plays the equivalent role here,
 * and it is a presented claim rather than a window, so it needs no clock.
 * Delegate grants DO exist on the strand plane, and they admit a connection and
 * a relay slot on the granting party's own machine only
 * (`docs/network/strand-addressing.md` → "Delegate grants"); they are not read
 * by this file and do not reach the per-stream gate.
 *
 * Unlike the control stream gate, no empty-snapshot carve-out is needed for the
 * DENY half: an empty deny set means "nothing revoked", which correctly admits
 * everyone — the deny-list shape makes the cold-start case and the steady case
 * the same code path. The admitted half does need one, because an empty claim
 * set means "no evidence", not "nobody belongs"; that carve-out is the
 * {@link StrandRevocationEnforcer.ready} flag, read by {@link
 * StrandRevocationEnforcer.isAdmitted} and so by the per-stream gate. The
 * carve-out stops where the flag does: `doRefresh` below latches `ready` on any
 * read that did not throw, including one that returns no member keys at all,
 * which is the same "no evidence" arriving one step later (ticket
 * `debt-admission-snapshot-latches-ready-on-an-empty-membership-read`).
 */

import debug from 'debug';
import type { ConnectionGater, PeerId, MultiaddrConnection } from '@libp2p/interface';
import type { Database } from '@quereus/quereus';
import { decideWithinDeadline } from './membership-connection-gater.js';
import { ADMISSION_DECISION_TIMEOUT_MS } from './link-budget.js';
import { scheduleRuns, type TableChangeWatch, type TableChangeWatchOptions } from './table-change-watch.js';
import type { TimeoutScheduler } from './timeout-scheduler.js';
import { listOutstandingInvites } from './strand-membership-writer.js';
import {
  StrandAdmissionGrants,
  verifyAdmissionProof,
  type StrandAdmissionKeys,
  type StrandAdmissionProof,
  type StrandAdmissionProofKind
} from './strand-admission-proof.js';
import {
  StrandRefusalReports,
  type StrandPartyMachineRefusal,
  type StrandRefusalVerdict
} from './strand-refusal-report.js';

const log = debug('sereus:cadre:strand-revocation');

/**
 * Default longest wait between two snapshot refreshes when no membership change
 * is heard. Overridable via {@link StrandRevocationEnforcementConfig.backstopMs}.
 *
 * NOTE: the backstop covers two paths the change subscription does not: a
 * machine that was offline when the removal was committed (it normally takes
 * the blocks in by join backfill or read repair on reconnect, which raise the
 * change too), and any change that reaches storage without an event. The case
 * of a node outside a membership block's cohort is covered by
 * {@link REVOCATION_WIDE_STRAND_REFRESH_MS}, not by this.
 *
 * NOTE: this interval is also how long a LOST deny record goes unnoticed, which
 * makes the record load-bearing. The deny set is derived from the membership rows
 * and rebuilt only when they change, so a removed machine's orphaned binding being
 * deleted is itself a change — and the view it produces, with the machine merely
 * unclaimed, then stands until this backstop fires, since no further change comes.
 * Nothing deletes such a binding today (the self branch of `MemberPeer.Authorized`
 * refuses, and the membership reconciler's step 5 only clears under the party's
 * current key), so this is a consequence to know rather than a defect: if a new
 * path to clearing an orphan is ever added, the cost of getting it wrong is up to
 * this long with the removed machine admitted.
 */
export const DEFAULT_REVOCATION_BACKSTOP_MS = 5 * 60_000;

/**
 * How soon a failed refresh is retried. Also how soon a replicated removal is
 * heard after a first read that failed, since that read is what arms the
 * plugin's replicated-change bridge for the two tables.
 */
export const REVOCATION_REFRESH_RETRY_MS = 30_000;

/**
 * Shortest wait between two snapshot refreshes a REFUSAL prompts
 * ({@link StrandRevocationEnforcer.authorizeStream}). Optimystic opens a stream per
 * request, so a peer this machine will not serve is refused as often as it retries, and the
 * re-read a refusal asks for has to be bounded by something that does not grow with the
 * refusals: one interval for the whole enforcer, not one per peer.
 *
 * It is armed on a refusal of ANY verdict, revoked included, because a peer can read as
 * revoked transiently from a partial arrival: its `MemberPeer` row has landed here and the
 * `Member` row that makes it live has not, an order the two commits can be taken in (see
 * "Why the deny half is revocation-keyed" above, which is why they are separate commits at
 * all). A re-read is what separates that from the removal the same rows mean once both have
 * settled.
 *
 * NOTE: accepted tradeoff — this is the one path by which an UNPROVEN peer can make this
 * machine read its database, which `placeAdmissionProof` and the refusal report's own
 * party-machine lookup both refuse to do, and while refusals keep arriving it is the most
 * frequent refresh trigger there is: one read per 10 s against the 30 s of
 * {@link REVOCATION_WIDE_STRAND_REFRESH_MS} and the five minutes of
 * {@link DEFAULT_REVOCATION_BACKSTOP_MS}. Kept because the read is five scans of small tables
 * and the bound does not grow with the peers dialling. Revisit if a strand's membership tables
 * ever stop being small, which is the same condition `readStrandRevocationRows` states for its
 * scans.
 */
export const REVOCATION_REFUSAL_REFRESH_MIN_MS = 10_000;

/**
 * How soon a strand with more distinct bound peer ids than its cluster size is
 * refreshed again after a successful refresh. On such a strand this node may be
 * outside a membership block's cohort, so it takes in no storage event for a
 * removal (`docs/cadre/control-convergence.md` → "Table change subscriptions").
 */
export const REVOCATION_WIDE_STRAND_REFRESH_MS = 30_000;

/**
 * Embedder tuning for the strand revoked-peer gate, threaded from
 * `CadreNodeConfig.strandRevocationEnforcement` to
 * `StartStrandConfig.revocationEnforcement` the way the backfill knob is.
 */
export interface StrandRevocationEnforcementConfig {
  /**
   * Default true. False disarms the gate entirely for this node's strands —
   * the pre-existing behaviour (a removed party's peers keep being served).
   */
  enabled?: boolean;
  /** Longest wait between two refreshes with no change heard, ms. Default {@link DEFAULT_REVOCATION_BACKSTOP_MS}. */
  backstopMs?: number;
  /**
   * Default true: the enforcer schedules its own refreshes — on a change to any of
   * the five tables it reads, after a failed read or hang-up, and on a wide
   * strand's follow-up. False schedules none of those, so refreshes run only at
   * start, on the backstop, and on `refreshRevocationEnforcement`. For test
   * scenarios that need a machine's cuts to be the ones the test drove; a
   * production node leaves it on.
   *
   * NOTE: one refresh builds the deny set AND the key sets an admission proof
   * places against, so this does not freeze cut timing alone — it freezes the
   * ADMISSION EVIDENCE too. A machine with this off cannot admit a joiner whose
   * invitation was issued after its last refresh, because it has never read that
   * invitation's key: the joiner's only other provable key is its party's, which by
   * definition has no `Member` row until the join it is trying to perform. A test
   * that stands a joiner up on such a machine has to drive one
   * `refreshRevocationEnforcement` after the invitation is issued
   * (`strand-party-removal-via-formation-e2e.integration.ts` does, and says so at
   * the call).
   */
  autoRefresh?: boolean;
  /**
   * Default true: a closed strand serves only peers this machine has positive
   * evidence FOR — a `MemberPeer` binding under a live `Member` key, or a
   * presented admission proof. False keeps the deny-list-only posture (an
   * unclaimed peer is served), which is what every closed strand did before the
   * allowlist landed.
   *
   * It governs the VERDICT only: {@link StrandRevocationEnforcer.isAdmitted}
   * answers "not revoked" under it, and nothing else changes. The snapshot is
   * still derived, the admission exchange still runs, and proofs still place —
   * a machine that is turned back to the deny list must still be able to tell a
   * joiner it was admitted, because the joiner may be talking to an allowlisted
   * machine in the same breath.
   *
   * An operator escape hatch in the same spirit as {@link enabled}, and the
   * switch the integration fixtures whose machines deliberately hold no party
   * identity key take.
   *
   * NOT quite a return to the pre-allowlist code path, in one place: the strand's
   * cohort-membership predicate is now passed for every closed strand, so a
   * REVOKED peer is kept out of this node's cohorts even under this switch, where
   * before a strand with no offline queue configured passed no predicate at all.
   * Deliberate — this switch turns off the allowlist, not the removal cut, and
   * keeping a removed party's machine out of a cohort is what the cut means
   * (`StrandInstanceManager`'s `strandNetworkMember`).
   */
  admitBoundPeersOnly?: boolean;
}

/** One `Strand.MemberPeer` row, as the snapshot derivation consumes it. */
export interface StrandMemberPeerBinding {
  memberKey: string;
  peerId: string;
}

/** The membership rows one snapshot derivation reads. */
export interface StrandRevocationRows {
  /** Every live `Strand.Member.Key`. */
  memberKeys: ReadonlySet<string>;
  /** Every `Strand.MemberPeer` row (live-membered and orphaned alike). */
  bindings: readonly StrandMemberPeerBinding[];
  /**
   * The public key of every invitation that can still be redeemed here —
   * `listOutstandingInvites`' three rules (not consumed, not cancelled, not
   * expired). Read for admission PROOFS only: nothing derives a peer-id set
   * from it, because an invitation names no machine.
   */
  redeemableInviteKeys: ReadonlySet<string>;
}

/**
 * The two peer-id sets one snapshot derives: who this machine has positive
 * evidence FOR, and who it has positive evidence AGAINST. See
 * {@link deriveAdmissionSets} for the disjointness invariant, and
 * {@link StrandRevocationEnforcer.isAdmitted} for what a peer id in NEITHER set
 * means.
 */
export interface StrandAdmissionSets {
  /** Peer ids with at least one binding whose member key has a live `Member` row. */
  admitted: ReadonlySet<string>;
  /** Peer ids with at least one orphaned binding and no live-membered one. */
  revoked: ReadonlySet<string>;
}

/**
 * The minimum of a libp2p node the teardown sweep needs: who WE are, what is
 * open, and how to close it. Deliberately not the node itself, so the sweep
 * unit-tests against a three-property stub; `Libp2p` (hence
 * `Libp2pNodeWithRepo`) satisfies it structurally, which is what
 * `StrandInstanceManager` passes.
 */
export interface StrandRevocationNetwork {
  /** This node's own peer id — how the enforcer recognizes ITSELF in the deny set. */
  readonly peerId: PeerId;
  /** Every open connection. Only `remotePeer` is read — and reused as the hangUp target. */
  getConnections(): readonly { readonly remotePeer: PeerId }[];
  /** Close every connection to `peer`: direct, relayed, and any reservation riding one. */
  hangUp(peer: PeerId): Promise<void>;
}

export interface StrandRevocationEnforcerDeps {
  /** Log tag naming which strand this enforcer serves (the strand id). */
  label: string;
  /**
   * Read the membership rows the snapshot is derived from. Injectable so the
   * enforcer unit-tests without a strand database; production wires
   * {@link readStrandRevocationRows} over the strand's live DB. A throw or
   * rejection KEEPS the previous snapshot (never clears it) — the control
   * model, `refreshAuthorizedControlPeers`.
   */
  readRows: () => Promise<StrandRevocationRows>;
  /**
   * Handle on the strand's libp2p node for the teardown sweep, read LAZILY on
   * every sweep — never captured. It has to be: the enforcer is constructed
   * BEFORE the node (the node's options embed the enforcer's predicates), and
   * the node is dropped again on quiesce. Omit it, or return undefined, and the
   * gate still refuses new connections — only teardown of OPEN ones is skipped.
   */
  getNetwork?: () => StrandRevocationNetwork | undefined;
  /**
   * Called ONCE each time this node's own peer id ENTERS the deny set — i.e.
   * this node's party was removed from the strand, or left it. Not re-fired
   * while it stays there; re-armed if the party is re-admitted, so a second
   * removal signals again. Wired by `StrandInstanceManager` through to
   * `CadreNode`'s `strand:revoked` event. A resume rebuilds the enforcer, so a
   * still-revoked strand also legitimately re-fires once per resume. A throw is
   * logged and swallowed — an embedder's handler must not derail the sweep.
   */
  onSelfRevoked?: () => void;
  /**
   * Called ONCE each time this node's own peer id LEAVES the deny set after
   * {@link onSelfRevoked} reported it there — a manager re-admitted the party, or a
   * sibling machine bound this node under the party's current key after a key rotation
   * left its only binding orphaned (`strand-membership-reconciler.ts` → "Binding the
   * party's other machines"). Not fired by a first refresh that finds this node clear.
   * `StrandInstanceManager` wires it to the strand's membership reconciler, which stopped
   * on the revocation and restarts here. A throw is logged and swallowed, as for
   * {@link onSelfRevoked}.
   */
  onSelfRestored?: () => void;
  /**
   * This party's own machines for the strand, by strand peer id — the last read of the
   * party's control database (`StrandPartyMachines.liveStrandPeerIds`), clients included,
   * since a client needs its binding like any other machine. It is what turns a refusal
   * into {@link onPartyMachineRefused}.
   *
   * Read SYNCHRONOUSLY on a refusal, and in memory only: a peer this machine refuses must
   * never be able to make it read a database, the same rule
   * {@link StrandRevocationEnforcer.placeAdmissionProof} keeps.
   *
   * Absent, or its accessor throwing: {@link onPartyMachineRefused} never fires and a
   * refusal is a log line only. `StrandInstanceManager` holds this list only on a node
   * offering offline mode (`docs/strands/admission.md` → "Limits and accepted tradeoffs").
   */
  partyStrandPeerIds?: () => ReadonlySet<string>;
  /**
   * Called when the per-stream gate refuses a peer that {@link partyStrandPeerIds} names —
   * this party's OWN machine for the strand, which is the one refusal an app must not
   * report to its user as a network outage. De-duplicated with the log line
   * (`strand-refusal-report.ts`): once per refusal per peer, again when the verdict
   * changes, and again after the cool-off. A sibling refused BEFORE the party's machine
   * list first reads is reported as a stranger (log only) and then reported here when the
   * list arrives — the list is part of what a report is de-duplicated on, for that reason.
   * `StrandInstanceManager` wires it through to
   * `CadreNode`'s `strand:refusing-party-machine`. A throw is logged and swallowed, as for
   * {@link onSelfRevoked}.
   */
  onPartyMachineRefused?: (refusal: StrandPartyMachineRefusal) => void;
  /**
   * Subscribe `onChange` to changes in the five tables the snapshot reads —
   * `Strand.Member`, `Strand.MemberPeer`, `Strand.Invite`,
   * `Strand.ConsumedInvite` and `Strand.CancelledInvite`
   * (`StrandDatabase.watchTables`). Absent, or throwing: refreshes come from
   * start, the backstop, retries and wide-strand follow-ups only (unit tests).
   */
  watchChanges?(onChange: () => Promise<void>, options: TableChangeWatchOptions): TableChangeWatch;
  /**
   * The strand's cluster size. A snapshot with more distinct bound peer ids than
   * this schedules {@link REVOCATION_WIDE_STRAND_REFRESH_MS}; absent, never.
   */
  cohortBreadth?: number;
  /** Timer seam for the watch; omit for real (unref'd) timeouts. */
  scheduler?: TimeoutScheduler;
}

/**
 * How many peer ids one log line names per set before it falls back to a count. A party
 * runs a handful of machines and a strand a handful of parties, so this covers every
 * ordinary strand's whole set; a wider one is sampled rather than wrapped across the log.
 *
 * NOTE: `docs/strands/admission.md` → "Limits and accepted tradeoffs" has an operator
 * read absence from this set as proof a machine is bound nowhere, which the sample only
 * supports while the set fits. If strands of more than this many admitted peers become
 * ordinary, log the whole set at a second level, or say in the line that it was truncated.
 */
const MAX_LOGGED_PEER_IDS = 10;

/**
 * `peerIds` for a log line: up to {@link MAX_LOGGED_PEER_IDS} of them, then how many were
 * left out. Iterated to the cap rather than spread and sliced, because `debug` evaluates
 * its arguments whether or not the namespace is on: a wide strand refreshes every
 * {@link REVOCATION_WIDE_STRAND_REFRESH_MS} and copying its whole admitted set each time
 * would be work nobody reads.
 */
function samplePeerIds(peerIds: ReadonlySet<string>): string {
  const shown: string[] = [];
  for (const peerId of peerIds) {
    if (shown.length === MAX_LOGGED_PEER_IDS) break;
    shown.push(peerId);
  }
  const omitted = peerIds.size - shown.length;
  return `[${shown.join(' ')}${omitted > 0 ? ` +${omitted} more` : ''}]`;
}

/** Every `Strand.MemberPeer` binding — live-membered and orphaned alike. */
async function scanBindings(db: Database): Promise<StrandMemberPeerBinding[]> {
  const bindings: StrandMemberPeerBinding[] = [];
  for await (const row of db.eval('select MemberKey, PeerId from Strand.MemberPeer')) {
    bindings.push({ memberKey: row.MemberKey as string, peerId: row.PeerId as string });
  }
  return bindings;
}

/** Every live `Strand.Member.Key`. */
async function scanMemberKeys(db: Database): Promise<Set<string>> {
  const memberKeys = new Set<string>();
  for await (const row of db.eval('select Key from Strand.Member')) {
    memberKeys.add(row.Key as string);
  }
  return memberKeys;
}

/**
 * Read the snapshot inputs from a strand database: full-scan
 * `Strand.MemberPeer` and `Strand.Member`, to be joined in JavaScript by the
 * enforcer, then the redeemable invitations an admission proof can be placed
 * against. Scan-and-filter, never seek — the composite-PK point-lookup
 * unreliability documented at `scanMemberPeers` in `strand-membership-writer.ts`
 * applies, so correctness depends only on each scan returning a superset of the
 * live rows.
 *
 * **Scan order is load-bearing, and it is BINDINGS FIRST.** The two membership
 * scans are separate reads with nothing holding them to one snapshot, so a write
 * that lands between them is seen by the second scan and not the first. A member
 * joins as `Member` row then `MemberPeer` row (`MemberExists` forces that
 * order; the module doc says why it holds on the network), so reading `Member`
 * first would let a join that commits mid-read produce a binding whose member
 * key is absent from the key set — a brand-new member classified as REVOKED,
 * the one fail-CLOSED outcome this module exists to avoid. Reading bindings
 * first inverts the skew: the new binding is simply not in the older bindings
 * snapshot, so the joiner is unclassified and admitted, and a revocation that
 * lands mid-read is still seen (the key is missing from the NEWER key scan).
 * Every skew window then resolves fail-open, matching the module doc.
 *
 * The invitation read comes AFTER both, so that pair's skew is undisturbed, and
 * it is `listOutstandingInvites` rather than three hand-rolled scans: that
 * function already applies the three redeemability rules against the same
 * canonical datetime encoding the rows are stored in. A newly issued invitation
 * a refresh reads too early is simply absent from that snapshot; the next
 * refresh — which the `Strand.Invite` subscription raises for exactly that write
 * — picks it up.
 *
 * NOTE: five whole-table scans per refresh (on each membership or invitation
 * change and each backstop, per closed strand). Fine at strand scale (a handful
 * of members, bindings and invitations); if churn ever makes these tables large,
 * the fix is a reliable filtered read — which needs the networked point-lookup
 * gap closed (`debt-composite-pk-point-lookup-unreliable-untracked`) — not a
 * bigger scan.
 */
export async function readStrandRevocationRows(db: Database): Promise<StrandRevocationRows> {
  const bindings = await scanBindings(db);
  const memberKeys = await scanMemberKeys(db);
  const outstanding = await listOutstandingInvites(db);
  return { memberKeys, bindings, redeemableInviteKeys: new Set(outstanding.map((invite) => invite.inviteKey)) };
}

/**
 * The per-strand membership snapshot and the synchronous predicates over it.
 *
 * Lifecycle: created in `StrandInstanceManager.buildStrandRuntime` (closed
 * strands only), started when a publish makes the strand's database readable —
 * which is not always when the app gets it, since a joiner's may be withheld for
 * its party's seat — stopped and dropped in `releaseRuntime` — so quiesce → resume
 * rebuilds it with a fresh snapshot. The snapshot starts EMPTY and not
 * {@link StrandRevocationEnforcer.ready} (admit everything, every predicate)
 * and repopulates on the first successful read. That is the LAUNCH WINDOW, and
 * it cuts both ways: a revoked peer gets a short admit window per launch or
 * resume, and an unclaimed one does too — including at the per-stream gate,
 * which is the window's only consequence for app data. Accepted: fail-open
 * posture, and resume is never blocked on a refresh. Closing the window across
 * a restart is `debt-strand-admission-snapshot-survives-a-restart`.
 */
export class StrandRevocationEnforcer {
  /** The materialized deny set — peer ids with an orphaned binding and no live one. */
  private revokedPeerIds: ReadonlySet<string> = new Set();
  /** The materialized claim set — peer ids bound under a live member key. */
  private admittedPeerIds: ReadonlySet<string> = new Set();
  /** The keys an admission proof is placed against — the last read's, verbatim. */
  private proofKeys: StrandAdmissionKeys = { memberKeys: new Set(), redeemableInviteKeys: new Set() };
  /** Peer ids admitted by a proof they presented, rather than by a recorded binding. */
  private readonly grants = new StrandAdmissionGrants();
  /** Which refusals have already been reported — see {@link reportRefusal}. */
  private readonly refusals = new StrandRefusalReports();
  /** When a refusal last prompted a refresh — see {@link refreshAfterRefusal}. */
  private refusalRefreshedAt = 0;
  /** Whether {@link isOwnPartyMachine} has already said its accessor throws. */
  private partyMachinesUnavailable = false;
  /** True from the first successful {@link StrandRevocationEnforcerDeps.readRows}; never cleared. */
  private snapshotReady = false;
  private readonly backstopMs: number;
  private readonly autoRefresh: boolean;
  /** See {@link StrandRevocationEnforcementConfig.admitBoundPeersOnly}. */
  private readonly admitBoundPeersOnly: boolean;
  /** Tail of the refresh chain — what serializes refreshes (no two reads in flight). */
  private refreshTail: Promise<void> = Promise.resolve();
  /** Every scheduled refresh runs on it; present between {@link start} and {@link stop}. */
  private watch: TableChangeWatch | undefined;
  private started = false;
  private stopped = false;
  /** Latch for the one-shot self-revocation signal — see {@link StrandRevocationEnforcerDeps.onSelfRevoked}. */
  private selfRevokedSignaled = false;
  /** Who to tell when a refresh settles — see {@link onSnapshotRefreshed}. */
  private readonly snapshotListeners = new Set<() => void>();

  constructor(
    private readonly deps: StrandRevocationEnforcerDeps,
    config?: StrandRevocationEnforcementConfig
  ) {
    this.backstopMs = config?.backstopMs ?? DEFAULT_REVOCATION_BACKSTOP_MS;
    this.autoRefresh = config?.autoRefresh ?? true;
    this.admitBoundPeersOnly = config?.admitBoundPeersOnly ?? true;
  }

  /** Number of peers currently denied — test/diagnostic surface. */
  get revokedCount(): number {
    return this.revokedPeerIds.size;
  }

  /**
   * Has any read of the membership rows succeeded on this enforcer?
   *
   * It exists because the snapshot cannot be read before the strand's database
   * is published, and that database cannot be built without talking to the
   * strand's other machines. So every launch — and every resume, which rebuilds
   * this enforcer — has a window in which this machine holds no evidence at all,
   * and the only posture consistent with "deny only on evidence held locally" is
   * to admit during it ({@link isAdmitted}). Once true it never goes back: a
   * later failed read keeps the previous snapshot, which is still the best
   * evidence this machine holds.
   *
   * Also what tells a proof handler to answer "come back later" rather than
   * "refused" — a proof cannot place against key sets that have never been read.
   */
  get ready(): boolean {
    return this.snapshotReady;
  }

  /** Number of live admission grants — test/diagnostic surface. */
  get grantCount(): number {
    return this.grants.size;
  }

  /**
   * Subscribe to membership changes and run one refresh at once (not awaited —
   * bring-up never blocks on it); the module doc's "When the snapshot is
   * refreshed" has the full schedule. Call once the strand's database is
   * published. A second call, or one after {@link stop}, is a no-op.
   */
  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.watch = this.subscribe();
    this.watch.trigger(0);
    log('[%s] revocation enforcer started (backstop %dms)', this.deps.label, this.backstopMs);
  }

  /**
   * Stop scheduling refreshes; a read already in flight completes but its result
   * is discarded. Admission grants go with it: a grant is evidence shown over a
   * transport this runtime is dropping, so a quiesce → resume re-proves rather
   * than inheriting grants recorded against a transport that no longer exists.
   * Reported refusals go too, so a refusal that is still happening after a resume
   * is said again rather than suppressed by the last runtime's report.
   */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.watch?.dispose();
    this.watch = undefined;
    this.grants.clear();
    this.refusals.clear();
    log('[%s] revocation enforcer stopped', this.deps.label);
  }

  /**
   * Refresh the snapshot now. Never rejects. Serialized: concurrent calls chain,
   * so no two reads overlap, and each explicit call gets a read that STARTS
   * after the call (an on-demand refresh after a revocation commit observes that
   * commit). A failed or slow read keeps the previous snapshot — never clears it.
   */
  refresh(): Promise<void> {
    const run = this.refreshTail.then(() => this.doRefresh());
    this.refreshTail = run;
    return run;
  }

  /**
   * Be told each time a refresh settles, whatever it found; returns an unsubscribe.
   *
   * It exists for a request this machine holds open while it waits for a record that another
   * machine has already committed (`StrandAdmissionJudge` in `strand-admission-protocol.ts`):
   * the event that can make such a request's answer change is a new snapshot, so the holder is
   * woken by one rather than re-reading on a timer (`docs/architecture.md` → "Trust and
   * admission").
   *
   * Fires on a FAILED read too, which keeps the previous snapshot: a listener that re-judges
   * against it finds nothing changed and waits on, which is the honest outcome — treating a
   * failed read as a decision would answer a request on evidence this machine does not hold.
   */
  onSnapshotRefreshed(listener: () => void): () => void {
    this.snapshotListeners.add(listener);
    return () => this.snapshotListeners.delete(listener);
  }

  /**
   * Is `remotePeerId` positively revoked in the current snapshot? Synchronous by
   * design — this is judged inside libp2p gates where an await against the DB
   * would deadlock (the control stream gate's argument).
   */
  isRevoked(remotePeerId: string): boolean {
    return this.revokedPeerIds.has(remotePeerId);
  }

  /**
   * May `remotePeerId` be served? Synchronous for the same reason as
   * {@link isRevoked}. The verdict ladder, in order:
   *
   *  - **Revoked** → false. Positive evidence against wins over everything;
   *    a grant cannot buy back a peer id a removal cut.
   *  - **Admitted** → true. A binding under a live member key is the strand's
   *    own record of the claim. (It can never also be revoked — see
   *    {@link deriveAdmissionSets}' disjointness invariant.)
   *  - **A live admission grant** → true. The peer proved a claim in-band
   *    (`strand-admission-proof.ts`) and this machine has not forgotten it yet.
   *  - **Not {@link ready}** → true. The launch window: no evidence held, so
   *    nothing to deny on.
   *  - **{@link StrandRevocationEnforcementConfig.admitBoundPeersOnly} off** →
   *    true. The deny-list-only posture, kept as an operator escape hatch.
   *  - Otherwise false — UNCLAIMED on a snapshot this machine has actually read.
   *
   * This is what the per-stream gate, the cohort predicate and the block
   * catch-up judge on for a closed strand. The connection gater, the dial hook
   * and the relay-reservation hook deliberately do NOT — see
   * {@link createRevocationConnectionGater}.
   */
  isAdmitted(remotePeerId: string): boolean {
    if (this.revokedPeerIds.has(remotePeerId)) {
      return false;
    }
    if (this.admittedPeerIds.has(remotePeerId) || this.grants.has(remotePeerId)) {
      return true;
    }
    return !this.snapshotReady || !this.admitBoundPeersOnly;
  }

  /**
   * Place `proof` against the CURRENT snapshot, recording a grant for its peer
   * id when it holds; what it turned out to prove, or false.
   *
   * `strandId` is a parameter rather than a field because it is the value the
   * proof's signature is checked AGAINST: the caller asserts "this proof must be
   * for my strand" and this verifies the signature over that assertion. The
   * enforcer's `label` is a log tag and deliberately not load-bearing here.
   *
   * The caller must have already checked that `proof.peerId` is the peer that
   * presented it — only the stream handler holds the connection that can
   * establish that, and without it a proof places for whatever peer id it names
   * ({@link verifyAdmissionProof}'s doc says the same).
   *
   * Reads nothing but memory, so an unproven peer cannot make this machine do a
   * database read. Before the first successful refresh the key sets are empty and
   * every proof refuses; a handler should check {@link ready} first and tell the
   * prover to come back rather than reporting a refusal it cannot act on.
   */
  placeAdmissionProof(proof: StrandAdmissionProof, strandId: string): StrandAdmissionProofKind | false {
    const kind = verifyAdmissionProof(proof, strandId, this.proofKeys);
    if (!kind) {
      log('[%s] admission proof for %s did not place', this.deps.label, proof.peerId);
      return false;
    }
    this.grants.grant(proof.publicKey, proof.peerId);
    log('[%s] admission proof placed as %s — granting %s', this.deps.label, kind, proof.peerId);
    return kind;
  }

  /**
   * The fail-closed PRIMARY layer, and the ALLOWLIST: the per-stream predicate
   * wired as `createLibp2pNode({ authorizeInboundStream })`, gating all four
   * `/optimystic/strand-<id>/{repo,cluster,sync,block-transfer}` protocols plus
   * the blob protocol. Also what catches a peer arriving over a RELAYED
   * connection, or over a connection admitted before the snapshot said anything
   * about it.
   *
   * This is the boundary that matters, because every row a peer reads and every
   * transaction it commits travels one of those protocols: refusing an unclaimed
   * peer's streams refuses its reads AND its writes, with no commit-time check
   * anywhere (`docs/strands/admission.md` → "Limits and accepted tradeoffs").
   * Fail-closed by contract — only a literal `true` admits, and a throw, a
   * rejection or a timeout denies — so a judge that cannot answer closes the
   * door rather than opening it.
   *
   * Being that boundary is also why it is the one gate that REPORTS what it refused
   * ({@link reportRefusal}): a refusal here is the one a user eventually sees, as an
   * outage.
   */
  authorizeStream(remotePeerId: string, protocol: string): boolean {
    if (this.isAdmitted(remotePeerId)) {
      return true;
    }
    this.reportRefusal(remotePeerId, protocol);
    this.refreshAfterRefusal();
    return false;
  }

  /**
   * Take another look at the membership rows, at most once per
   * {@link REVOCATION_REFUSAL_REFRESH_MIN_MS}. A refusal is the moment worth re-reading at:
   * the snapshot behind it is as likely to be the stale thing as the peer is to be a
   * stranger, and the peer being refused is the one whose record would change the answer.
   *
   * Bounded by an interval of its own rather than by the refusal report's latch
   * (`strand-refusal-report.ts`): that latch is per (peer id, verdict) and five minutes wide,
   * so on a two-machine strand it would allow the refused peer exactly one re-read and then
   * leave the question shut for as long as the backstop does.
   *
   * It runs on the same single-flight watch as every other scheduled refresh, so the chain
   * cannot stack however fast the refusals arrive, and it schedules nothing at all when
   * {@link StrandRevocationEnforcementConfig.autoRefresh} is off or the enforcer is not
   * running.
   *
   * What it does NOT fix, and cannot: this node leaves a peer it refuses out of its own
   * cohorts (`StrandInstanceManager`'s `strandNetworkMember`), so when the rows this machine
   * is missing are held only by the refused peer, no re-read can reach them — the refused
   * machine's admission proof is the only way in
   * (`a-woken-closed-strand-machine-refuses-on-evidence-it-does-not-have`).
   */
  private refreshAfterRefusal(): void {
    const now = Date.now();
    if (now - this.refusalRefreshedAt < REVOCATION_REFUSAL_REFRESH_MIN_MS) {
      return;
    }
    this.refusalRefreshedAt = now;
    this.scheduleFollowUp(0, 'a refusal may mean this snapshot is behind');
  }

  /**
   * Log one refusal and, when the refused peer is one of this party's own machines, signal
   * it to the embedder — both de-duplicated per (peer id, verdict, own-machine) so a peer
   * that keeps dialling is reported once rather than once per stream
   * (`strand-refusal-report.ts` argues the policy).
   *
   * Here and NOT in {@link isAdmitted} deliberately. That method is also the strand's
   * cohort-membership predicate and its block-catch-up push gate
   * (`strand-instance-manager.ts`), which call it inside per-peer loops on hot paths: a
   * report there would fire for peers nothing was refused to, as often as a cohort is
   * assembled. A stream is where a refusal actually costs the peer something.
   */
  private reportRefusal(remotePeerId: string, protocol: string): void {
    const verdict: StrandRefusalVerdict = this.revokedPeerIds.has(remotePeerId) ? 'revoked' : 'unclaimed';
    const partyMachine = this.isOwnPartyMachine(remotePeerId);
    if (!this.refusals.shouldReport(remotePeerId, { verdict, partyMachine })) {
      return;
    }
    log('[%s] refused %s on %s: %s%s', this.deps.label, remotePeerId, protocol,
      verdict === 'revoked' ? 'in the deny set' : 'no claim on the membership rows this machine has read',
      partyMachine ? ' — and THIS party names it as a machine of the strand' : '');
    if (partyMachine) {
      this.signalEmbedder(
        () => this.deps.onPartyMachineRefused?.({ peerId: remotePeerId, verdict }),
        'onPartyMachineRefused'
      );
    }
  }

  /**
   * Does this party's own control record name `remotePeerId` as a machine of this strand?
   * False when no list was wired, and false with one log line when its accessor throws —
   * a refusal must still be refused and still be logged when attribution is unavailable.
   *
   * The throw is logged ONCE per runtime, outside the de-duplication the refusal report
   * itself gets: this runs before that report is asked, on a gate that sees a stream per
   * request, so a standing failure logged per call would bury the refusals it is failing
   * to attribute.
   */
  private isOwnPartyMachine(remotePeerId: string): boolean {
    try {
      return this.deps.partyStrandPeerIds?.().has(remotePeerId) === true;
    } catch (error) {
      if (!this.partyMachinesUnavailable) {
        this.partyMachinesUnavailable = true;
        log('[%s] party machines unavailable — refusals are not attributed to this party: %o', this.deps.label, error);
      }
      return false;
    }
  }

  /**
   * The watch every scheduled refresh runs on: the deps' change subscription, or
   * a timer-only one when changes are not watched or the subscription throws.
   *
   * NOTE: a refresh can wake itself once. Its read may start a read-repair sync
   * (a held block read more than Optimystic's `readRepairWindowMs`, 10 s, after
   * its last check), and that sync's landing raises a change. The follow-up
   * refresh runs within the coalescing window plus one read — well inside the
   * read-repair window — so it starts no second sync and the chain stops there.
   * If idle sync counts on a strand do not fall with this subscription, suspect
   * this loop first.
   */
  private subscribe(): TableChangeWatch {
    const onChange = (): Promise<void> => this.refresh();
    const options: TableChangeWatchOptions = {
      label: `strand-revocation:${this.deps.label}`,
      backstopMs: this.backstopMs,
      scheduler: this.deps.scheduler,
    };
    if (this.autoRefresh && this.deps.watchChanges) {
      try {
        return this.deps.watchChanges(onChange, options);
      } catch (error) {
        log('[%s] membership change subscription failed — refreshing on the backstop and retries only: %o', this.deps.label, error);
      }
    }
    return scheduleRuns(onChange, options);
  }

  /**
   * One serialized snapshot rebuild; contains every failure (contract: never rejects).
   *
   * NOTE: nothing here carries a deadline — a `readRows` or a `hangUp` that never
   * settles wedges the refresh chain, which freezes the deny set (the watch runs
   * one refresh at a time, and every later `refresh()` chains behind the stuck one).
   * Both are bounded in practice (Quereus reads settle; libp2p's connection close
   * has its own timeout). If a strand is ever seen with a stale deny set and no
   * refresh log line, wrap both awaits in a timeout rather than hunting further.
   */
  private async doRefresh(): Promise<void> {
    if (this.stopped) return;
    try {
      const rows = await this.deps.readRows();
      if (this.stopped) return;
      const { admitted, revoked } = deriveAdmissionSets(rows);
      this.admittedPeerIds = admitted;
      this.revokedPeerIds = revoked;
      this.proofKeys = { memberKeys: rows.memberKeys, redeemableInviteKeys: rows.redeemableInviteKeys };
      this.snapshotReady = true;
      // The peer ids, not just the counts: "is this sibling in my admitted set?" is the
      // question a report of mutual refusal turns on, and a count cannot answer it.
      log('[%s] snapshot refreshed: %d revoked %s, %d admitted %s, %d redeemable invite(s)',
        this.deps.label, revoked.size, samplePeerIds(revoked), admitted.size, samplePeerIds(admitted),
        rows.redeemableInviteKeys.size);
      this.followUpWideStrand(rows);
      // Awaited inside the refresh, so an on-demand refresh() resolves only once
      // the cut has been made — that is what makes "revoke, then refresh" an
      // immediate teardown for the caller rather than a scheduled one.
      await this.tearDownRevoked(this.revokedPeerIds);
    } catch (error) {
      log('[%s] snapshot refresh failed — keeping previous snapshot: %o', this.deps.label, error);
      this.scheduleFollowUp(REVOCATION_REFRESH_RETRY_MS, 'refresh failed');
    } finally {
      this.notifySnapshotRefreshed();
    }
  }

  /**
   * Tell every {@link onSnapshotRefreshed} listener that a refresh settled, containing each
   * one's throw: a listener is another subsystem's re-judge, and one that fails must not break
   * the refresh chain that the deny set depends on.
   *
   * Over a COPY of the set, because a listener unsubscribes itself from inside this call — a
   * held request whose verdict this refresh decided does exactly that.
   *
   * Last in `doRefresh`, so it follows the revoked-session teardown as well as the snapshot
   * itself. A listener woken by a refresh that cut sessions therefore waits on `hangUp` too,
   * which is what makes "the refresh settled" mean the same thing here as it does to
   * {@link refresh}'s own caller.
   */
  private notifySnapshotRefreshed(): void {
    for (const listener of [...this.snapshotListeners]) {
      try {
        listener();
      } catch (error) {
        log('[%s] a snapshot-refresh listener threw: %o', this.deps.label, error);
      }
    }
  }

  /** Arm one more refresh `delayMs` from now, unless {@link StrandRevocationEnforcementConfig.autoRefresh} is off or the enforcer is not running. */
  private scheduleFollowUp(delayMs: number, reason: string): void {
    if (!this.autoRefresh || !this.watch) return;
    log('[%s] %s — refreshing again in %dms', this.deps.label, reason, delayMs);
    this.watch.trigger(delayMs);
  }

  /** Schedule {@link REVOCATION_WIDE_STRAND_REFRESH_MS} when `rows` bind more distinct peers than the cluster holds. */
  private followUpWideStrand(rows: StrandRevocationRows): void {
    const breadth = this.deps.cohortBreadth;
    if (breadth === undefined) return;
    const boundPeers = new Set(rows.bindings.map((binding) => binding.peerId)).size;
    if (boundPeers > breadth) {
      this.scheduleFollowUp(REVOCATION_WIDE_STRAND_REFRESH_MS, `${boundPeers} bound peers on a cluster of ${breadth}`);
    }
  }

  /**
   * Close what is already OPEN to the peers of `revoked` — the teardown half of
   * enforcement (module doc: "Removal cuts LIVE sessions too"). Never rejects:
   * every failure is contained, so the refresh chain survives, and a failed
   * `hangUp` schedules a retry.
   *
   * `revoked` is passed IN rather than read off the field, so the sweep judges
   * the exact snapshot its own refresh produced; likewise the connection list is
   * enumerated once, before any await, so a peer re-admitted mid-sweep is at
   * worst hung up once and reconnects.
   *
   * NOTE: dropping the revoked peer from the strand's Optimystic cohort needs no
   * separate action — machines quiesce strands routinely and the remaining cohort
   * keeps committing, so an unreachable cohort peer is already tolerated, and
   * `denyDialPeer` makes the exclusion fast (a local refusal, not a dial timeout).
   * Two residual facts, both accepted: the removed node keeps every block it had
   * already replicated (revocation is forward-looking), and a block whose only
   * holders were the removed party's machines can be unavailable to the rest
   * until repair.
   *
   * NOTE: post-removal commit latency is real and MEASURED, not hypothetical. On
   * the two-parties-by-two-machines fixture in
   * `integration-tests/src/scenarios/strand-removal-cuts-network.integration.ts`
   * the remaining cohort's FIRST write after a cut fails repeatedly with
   * `BlockUnavailableError: … (peers-unreachable)` before it commits — three or
   * four failures, 3.5-4.3 s, over four runs — because the cohort still listed
   * the removed party's now unreachable machines and had to downsize to the
   * live holders first. It
   * recovers on its own, so this is a latency cost, not a defect, and it is
   * stated for app authors in `docs/strands/membership.md` → "What removal does to the
   * network". If it ever
   * stops recovering — a write that never commits, or `cluster-fetch:no-quorum` —
   * that is an upstream (Optimystic) conversation, not a workaround here.
   */
  private async tearDownRevoked(revoked: ReadonlySet<string>): Promise<void> {
    if (this.stopped) {
      return;
    }
    const network = this.resolveNetwork();
    if (!network) {
      return;
    }
    const selfPeerId = network.peerId.toString();
    // Judged on EVERY pass, including the empty-set one: leaving the set is what
    // re-arms the signal (see trackSelfRevoked). Being revoked ourselves tears
    // nothing down on our own behalf — the other side's gate already refuses us —
    // so the sweep below still runs for every OTHER revoked peer in the pass.
    this.trackSelfRevoked(revoked.has(selfPeerId));
    if (revoked.size === 0) {
      return;
    }
    for (const peer of connectedRevokedPeers(network, revoked, selfPeerId, this.deps.label)) {
      await this.hangUpRevoked(network, peer);
    }
  }

  /** The lazily-read network handle; an accessor that throws costs this pass only. */
  private resolveNetwork(): StrandRevocationNetwork | undefined {
    try {
      return this.deps.getNetwork?.();
    } catch (error) {
      log('[%s] network handle unavailable — teardown skipped this pass: %o', this.deps.label, error);
      return undefined;
    }
  }

  /** One hangUp, contained: a stopping node or an already-closed connection is not an error here. */
  private async hangUpRevoked(network: StrandRevocationNetwork, peer: PeerId): Promise<void> {
    try {
      await network.hangUp(peer);
      log('[%s] hung up revoked peer %s', this.deps.label, peer.toString());
    } catch (error) {
      log('[%s] hangUp of revoked peer %s failed: %o', this.deps.label, peer.toString(), error);
      this.scheduleFollowUp(REVOCATION_REFRESH_RETRY_MS, 'hangUp failed');
    }
  }

  /**
   * Latch {@link StrandRevocationEnforcerDeps.onSelfRevoked} to the TRANSITION
   * into the revoked state: fired once on entry, and re-armed the moment this
   * node is out of the set again — a manager can re-admit a party it removed
   * (a fresh `Member` row makes the orphaned bindings live again), and a second
   * removal has to be reported like the first. Leaving the set after a report is
   * the other edge, {@link StrandRevocationEnforcerDeps.onSelfRestored}.
   */
  private trackSelfRevoked(selfRevoked: boolean): void {
    if (selfRevoked === this.selfRevokedSignaled) {
      return;
    }
    this.selfRevokedSignaled = selfRevoked;
    if (selfRevoked) {
      log('[%s] THIS node is revoked from the strand (removed or left) — signalling', this.deps.label);
      this.signalEmbedder(this.deps.onSelfRevoked, 'onSelfRevoked');
    } else {
      log('[%s] THIS node is no longer revoked from the strand — signalling', this.deps.label);
      this.signalEmbedder(this.deps.onSelfRestored, 'onSelfRestored');
    }
  }

  /** Fire one embedder handler; a throw is logged and must not derail the caller. */
  private signalEmbedder(handler: (() => void) | undefined, name: string): void {
    try {
      handler?.();
    } catch (error) {
      log('[%s] %s handler threw: %o', this.deps.label, name, error);
    }
  }
}

/**
 * The distinct peer ids of `network`'s open connections that are in `revoked`,
 * as the `PeerId` objects `hangUp` takes — reusing each connection's own
 * `remotePeer` rather than parsing the string back, so no peer-id codec is
 * needed here. Self is excluded (a node holds no connection to itself, and
 * hanging one up would be nonsense if it did), and a peer connected twice — say
 * one direct and one relayed — yields ONE hangUp, which closes both. A throw
 * mid-enumeration is logged and keeps whatever was collected before it: a
 * partial sweep beats none, and the next refresh re-enumerates anyway.
 */
function connectedRevokedPeers(
  network: StrandRevocationNetwork,
  revoked: ReadonlySet<string>,
  selfPeerId: string,
  label: string
): PeerId[] {
  const targets = new Map<string, PeerId>();
  try {
    for (const connection of network.getConnections()) {
      const remotePeerId = connection.remotePeer.toString();
      if (remotePeerId !== selfPeerId && revoked.has(remotePeerId)) {
        targets.set(remotePeerId, connection.remotePeer);
      }
    }
  } catch (error) {
    log('[%s] connection enumeration failed — teardown skipped this pass: %o', label, error);
  }
  return [...targets.values()];
}

/**
 * Derive the two peer-id sets one snapshot supports:
 *
 * - **admitted** — every peer id with at least one binding whose member key has
 *   a live `Member` row. That binding is the member key's own signed statement
 *   that the peer id is one of its machines (`registerMemberPeer`), so it is
 *   the strand's durable claim record.
 * - **revoked** — every peer id with at least one ORPHANED binding (a
 *   `MemberPeer` row whose member key has no live `Member` row) AND no
 *   live-membered one.
 *
 * **The two sets are disjoint by construction.** A peer id bound under both a
 * live and a dead member key lands in `admitted` and is removed from `revoked`
 * by the same rule — a machine serving a live member must not be cut. Callers
 * rely on this: a judge that had to decide which of two verdicts wins would need
 * a precedence rule, and there is none to get wrong. Per-binding, not
 * per-member, so every machine of a multi-device removed party lands in
 * `revoked` and every machine of a live party in `admitted`.
 *
 * A peer id in NEITHER set is UNCLAIMED — this machine holds no evidence about
 * it either way. {@link StrandRevocationEnforcer.isAdmitted} decides what that
 * means.
 */
export function deriveAdmissionSets(rows: StrandRevocationRows): StrandAdmissionSets {
  const orphaned = new Set<string>();
  const live = new Set<string>();
  for (const binding of rows.bindings) {
    (rows.memberKeys.has(binding.memberKey) ? live : orphaned).add(binding.peerId);
  }
  for (const peerId of live) {
    orphaned.delete(peerId);
  }
  return { admitted: live, revoked: orphaned };
}

/**
 * The capabilities a composition needs from the enforcer: the deny verdict for
 * the connection gater below, and the admission verdict for the per-stream gate,
 * the cohort-membership predicate and the block catch-up's push gate
 * (`strand-instance-manager.ts`).
 */
export type StrandRevocationJudge = Pick<StrandRevocationEnforcer, 'isRevoked' | 'isAdmitted'>;

/**
 * Build a closed strand's connection gater: the caller-supplied gater (if any)
 * with revoked-peer denial composed onto three hooks. The opportunistic
 * SECONDARY layer — the per-stream gate above is the fail-closed primary, and it
 * is the only one of the four that carries the allowlist.
 *
 * **All three hooks stay revoked-only, deliberately.** Each is a decision, not
 * an omission:
 *
 *  - `denyInboundEncryptedConnection`: deny iff revoked. It must ADMIT an
 *    unplaced peer, because the admission proof has to ride a connection —
 *    refusing the connection refuses the proof and restores the mutual-denial
 *    trap the proof exists to break. The control network's gate admits every
 *    stranger's connection for the same reason and leaves the judgement to its
 *    per-stream guard.
 *  - `denyDialPeer`: deny iff revoked. An allowlist here would refuse the seed
 *    machine a joiner was given — the one machine it must reach, and the one it
 *    holds no claim for yet. Refusing a REVOKED peer's dial locally is still
 *    worth it: it is instant, so Optimystic wastes no dial timeout on a peer
 *    this node will not talk to.
 *  - `denyInboundRelayReservation`: deny iff revoked — matters when the strand
 *    node runs the relay server (the default on a `'server'` node), where
 *    admitting the reservation would let a removed party keep using this node's
 *    forwarding capacity. Left OUT of the allowlist on two grounds: a
 *    wrongly-denied reservation is not self-healing (the control gater's
 *    "relay-reservation seam" argues it), and what a stranger gets from one is
 *    forwarding capacity, not rows — its streams are still refused. If strand
 *    relays are ever abused for bandwidth, the fix is a budget of their own (the
 *    `NOTE:` on `relayServerInit` in `strand-instance-manager.ts`), not an
 *    allowlist here.
 *
 * Composition semantics: every hook of `base` is preserved as-is; on the three
 * composed hooks a deny from EITHER the base gater or the revocation check
 * denies, and an error (or a decision slower than `decisionTimeoutMs`) in
 * either is fail-open — the base error admits through to the revocation check,
 * a revocation-check error admits outright, and the fail-closed stream gate
 * still stands behind both. The deadline is belt-and-braces: the snapshot read
 * is synchronous.
 *
 * NOTE: accepted tradeoff — swallowing a BASE hook's throw diverges from
 * `createMembershipConnectionGater`, which lets it propagate to libp2p (a
 * fail-closed outcome there). Uniform fail-open was chosen for this module so
 * every hook has one failure direction, and it was the shape the plan specified;
 * the cost is that an embedder gater which throws is silently admitted here
 * while the same gater passed raw to an OPEN strand would refuse. Loud in the
 * log either way. Revisit if an embedder ever ships a gater whose throw is a
 * meaningful deny, or if the two gaters are unified.
 *
 * NOTE: `base` is spread, so a gater passed as a CLASS INSTANCE would lose its
 * prototype methods — same caveat as `createMembershipConnectionGater`; every
 * caller in this repo supplies a plain object (the RN/web permissive gaters,
 * e.g. `{ denyDialMultiaddr: () => false }`, keep working unchanged).
 */
export function createRevocationConnectionGater(
  enforcer: Pick<StrandRevocationJudge, 'isRevoked'>,
  base?: ConnectionGater,
  decisionTimeoutMs: number = ADMISSION_DECISION_TIMEOUT_MS
): ConnectionGater {
  /** The base gater's verdict, fail-open: an error or absence is "not denied". */
  const baseDenies = async (decide: () => Promise<boolean> | boolean | undefined, hook: string): Promise<boolean> => {
    try {
      return await decide() === true;
    } catch (error) {
      log('base gater %s threw — treating as not-denied (fail-open): %o', hook, error);
      return false;
    }
  };
  /** The revocation verdict, bounded and fail-open. */
  const revokedDenies = async (peerId: PeerId, hook: string): Promise<boolean> => {
    const remotePeerId = peerId.toString();
    try {
      const revoked = await decideWithinDeadline(
        () => enforcer.isRevoked(remotePeerId), false, decisionTimeoutMs, `${hook}(${remotePeerId})`
      );
      if (revoked) {
        log('%s: %s is revoked — denying', hook, remotePeerId);
      }
      return revoked;
    } catch (error) {
      log('%s revocation check threw for %s — admitting (fail-open; stream gate decides): %o', hook, remotePeerId, error);
      return false;
    }
  };
  return {
    ...base,
    denyDialPeer: async (peerId: PeerId): Promise<boolean> => {
      if (await baseDenies(() => base?.denyDialPeer?.(peerId), 'denyDialPeer')) {
        return true;
      }
      return revokedDenies(peerId, 'denyDialPeer');
    },
    denyInboundEncryptedConnection: async (peerId: PeerId, maConn: MultiaddrConnection): Promise<boolean> => {
      if (await baseDenies(() => base?.denyInboundEncryptedConnection?.(peerId, maConn), 'denyInboundEncryptedConnection')) {
        return true;
      }
      return revokedDenies(peerId, 'denyInboundEncryptedConnection');
    },
    denyInboundRelayReservation: async (peerId: PeerId): Promise<boolean> => {
      if (await baseDenies(() => base?.denyInboundRelayReservation?.(peerId), 'denyInboundRelayReservation')) {
        return true;
      }
      return revokedDenies(peerId, 'denyInboundRelayReservation');
    }
  };
}
