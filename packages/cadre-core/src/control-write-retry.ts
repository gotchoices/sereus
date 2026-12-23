import { CoordinatorPartialCommitError, PeersIncompleteError, SyncRetryExhaustedError, TornActionError } from '@optimystic/db-core';
import { ConcurrentModificationError, PartialCommitError } from '@optimystic/quereus-plugin-optimystic';
import { causeChain, chainMessages, reportsCohortOutOfSpace, reportsUnansweredShortfall, reportsUnreachableCohort, retryControlOperation } from './control-retry.js';
import type { ControlRetryOptions } from './control-retry.js';

/**
 * Bounded retry for TRANSIENT control-write failures — the classifier and loop behind
 * `ControlDatabase.lockedWithRetry`, the single funnel every local control write passes
 * through.
 *
 * Why this exists: the control database replicates every block to the whole party, so a
 * three-machine party commits control writes unanimously (`ceil(3 × 0.75) = 3` approvals) —
 * and no `superMajorityThreshold` can lower that bar without violating Optimystic's
 * partition-safety condition at the shipped admission fraction (the arithmetic lives in
 * `docs/cadre/control-replication.md` → "Replication cluster size"). Cadre therefore accepts unanimity
 * and absorbs the transient half of its cost here: a write that failed because the cohort
 * did not ANSWER (a stream reset mid-connection-formation, zero approvals) is re-presented
 * a moment later, which the degraded-cohort-member scenario measured as safe (a failed
 * write rolls back, nothing half-commits) and effective (the next write commits in ~1 s).
 *
 * A write somebody actually REJECTED is never retried on the strength of the rejection itself —
 * nothing here claims a rejection, at any phase (the shortfall claim reads the vote count for
 * exactly this reason), because re-presenting one would re-present a spent signature against a
 * cohort that already said no. Rejections are re-presented anyway when they arrive inside the
 * transactor's promise-phase aggregate, which {@link isUncommittedTransactorAggregate}
 * claims on the PHASE alone, whatever the cause inside says. Safe because nothing has committed
 * at that phase, and deliberately kept — one of the remaining promise-phase rejections is exactly
 * the kind a re-presentation fixes. See the accepted-tradeoff `NOTE:` there for which, and why no
 * blanket rejection veto is wanted.
 *
 * A failure that says some of the write may be STORED is a different matter, and never
 * re-presented whatever text it carries: {@link reportsPossiblyStoredWrite} vetoes it by type
 * before any matcher runs. The one half-landed write that IS re-presented is a torn write the
 * library marks final — not saved and unable to land ({@link isFinalTornWrite}).
 *
 * A cohort with no room left is vetoed the same way, by {@link reportsCohortOutOfSpace}: nothing
 * about the write's revision is the problem, so a rebase sends the same bytes to the same full
 * machines. A veto rather than an omission from the matcher list, because the phase-level claim
 * above would otherwise re-admit one arriving inside a promise-phase aggregate.
 *
 * FOUR policies ship from here, and the split is deliberate: the default
 * ({@link isRetriableControlWriteFailure}, {@link CONTROL_WRITE_ATTEMPTS}) sits under every
 * control write; {@link SCHEMA_INIT_RETRY_POLICY} is opted into by
 * `ControlDatabase.applyControlSchema` alone; {@link LOST_UPDATE_RETRY_POLICY} is opted into by
 * the `CadrePeer` writers whose bodies re-read the row and decide again, and
 * {@link OWNER_REMOVAL_RETRY_POLICY} by `ControlDatabase.deleteOwnerKey` alone. Each widened one absorbs
 * an extra failure class whose re-run safety holds for its opted-in bodies and NOT for writes in
 * general; anything added to the default list must be safe for all ~19 callers.
 *
 * Lives outside `control-database.ts` so a spec can drive the classifier against real engine
 * errors without importing the whole database class. The loop itself lives in
 * `control-retry.ts`, shared with the READ policy (`control-read-retry.ts`) — this module
 * owns the write policies: their classifiers, attempt counts, backoff and budget.
 */

/**
 * Attempts allowed per control write: the first, plus two retries of a transiently-failed
 * cluster commit. Bounded so a genuinely unreachable cohort terminates in the transactor's
 * own error rather than spinning; two retries covers the observed failure (a stream still
 * forming when the write fired) with margin.
 */
export const CONTROL_WRITE_ATTEMPTS = 3;

/**
 * Attempts allowed for {@link SCHEMA_INIT_RETRY_POLICY}, the one call site that also absorbs a
 * self-coordination refusal.
 *
 * Two more than {@link CONTROL_WRITE_ATTEMPTS} because what this retry buys is wall-clock for a
 * cold-starting node's bootstrap dials to land, and because the refusal is cheap to re-provoke
 * relative to a cluster round-trip: `findCoordinator` already spends its own bounded wait before
 * raising (3 attempts, 500 ms apart, `db-p2p/src/libp2p-key-network.ts` ~422) and then decides
 * LOCALLY that it may not elect itself, so no peer is contacted and no cohort deadline is
 * consumed.
 *
 * Note that the ~1 s `findCoordinator` spends internally is real, on top of this policy's own
 * backoff — which is exactly why {@link CONTROL_WRITE_RETRY_BUDGET_MS} and not this count is what
 * actually terminates the loop in the worst case.
 */
export const SCHEMA_INIT_ATTEMPTS = 5;

/**
 * Elapsed-time ceiling on the whole retry loop, measured from the START of the first
 * attempt and checked after a failed attempt BEFORE sleeping.
 *
 * This budget — not the attempt count — is what makes the policy safe to sit under every
 * control write. A transient failure (stream reset while a connection is still forming)
 * surfaces in well under a second, so it is retried and the loop adds at most ~2.2 s. A
 * genuinely silent cohort member costs ~21 s per consensus round (two `ClusterClient`
 * response-deadline attempts, 10.5 s each at the default declared link): one pend round plus
 * the cancel discharge's three rounds, about 84 s for one write in
 * `control-write-degraded-cohort-member.integration.ts`, which already exceeds this budget
 * when attempt 1 returns — so that case is surfaced immediately and retry adds ZERO latency
 * to the case where it cannot help.
 *
 * It cuts the loop off by design, so it does not grow with the link: its job is to end the
 * retries of slow attempts, and the caller gets the last attempt's error unchanged. An attempt
 * whose read phase consulted a silent peer ends at about one per-peer read deadline
 * (`cohortReadDeadlineMs` in `link-budget.ts`: 7 s at the default declared link, 5 s before it
 * was derived, 1 s at Optimystic's own default), so it still gets one retry inside this budget
 * where it once got two; an attempt that runs into the `ClusterClient` response deadline
 * (10.5 s at the default declared link) still gets none. See `docs/network/deadlines.md` →
 * "Deadlines over Optimystic's reads and commits".
 *
 * NOTE: a failed commit attempt also pays a cancel discharge before its error returns
 * (optimystic `TransactorSource.transact`'s catch) — bounded by six rounds and
 * `abortOrCancelTimeoutMs`, which every collection this repo opens sets to the larger of 5 s
 * and the RPC dial deadline: 42.5 s at the default declared link (`optimysticDialLimits` in
 * `link-budget.ts`;
 * `../optimystic/packages/quereus-plugin-optimystic/src/optimystic-adapter/collection-factory.ts`).
 * One cancel that runs its full budget therefore ends the retries on its own, cutting the
 * three-attempt policy to however many attempts came before it. A cancel only runs that long
 * when a peer stays silent, and that attempt has already spent its pend round past this
 * budget, so the cut loses nothing there. After a transient fault the cancel is either
 * answered or gives up after its six rounds against a dead transport, in about a second
 * either way (optimystic `NetworkTransactor.MAX_CANCEL_ROUNDS`). Not observed — every
 * measured round of the transient-reset case committed on attempt 3 of 3 — so this is a
 * condition to watch, not work to do: if that case ever starts failing with
 * `failed after 2/3 attempt(s)`, the cancel discharge is where the time went.
 */
// eslint-disable-next-line no-restricted-syntax -- cuts off by design: it ends the retries of slow attempts rather than waiting them out; see docs/network/deadlines.md → "Deadlines over Optimystic's reads and commits"
export const CONTROL_WRITE_RETRY_BUDGET_MS = 10_000;

/**
 * Backoff before retry N, jittered ±50% (so the first sleep is 125–375 ms — the jitter can
 * never floor a delay to zero). Each single sleep is additionally capped at the LARGEST
 * delay in the list, so a `stop()` racing a backoff is never held up by more than ~1 s.
 * There is no `AbortSignal` at this seam to cancel a sleep outright; the cap is the
 * substitute, deliberately not plumbing one through every write path.
 */
const CONTROL_WRITE_RETRY_DELAYS_MS: readonly number[] = [250, 1_000];

/**
 * Backoff for {@link SCHEMA_INIT_RETRY_POLICY}, jittered and capped the same way. Worst case
 * ~4.6 s of sleep across four retries (375 + 750 + 1500 + 2000, each capped at the largest base),
 * which stays inside {@link CONTROL_WRITE_RETRY_BUDGET_MS} — the budget still terminates the loop
 * first if any single attempt is itself slow.
 *
 * Sized against measured facts, not guessed:
 *
 *  - the self-coordination guard clears the moment the node has ONE connection again (both
 *    branches that raise `grace-period-not-elapsed` require `getConnections().length === 0`), not
 *    when the 30 s grace period expires — so this does NOT need to cover the grace period, only
 *    the gap until a bootstrap dial completes;
 *  - the guard's 30 s `gracePeriodMs` cannot be tuned from this repo anyway: no caller in either
 *    repo passes a `SelfCoordinationConfig`, so the default is always in force;
 *  - a node that has NEVER connected is waved through as a bootstrap node (network high-water
 *    mark of 1), so this retry only ever delays a node that HAS seen peers. One whose peers are
 *    gone for good still fails, ~4.6 s later — which is why the budget stays at the shared
 *    ceiling rather than stretching to cover the full 30 s window.
 */
const SCHEMA_INIT_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1_000, 2_000];

/**
 * Does any link of the `cause` chain report a transactor aggregate from a phase where nothing can
 * have committed yet?
 *
 * `NetworkTransactor` composes one `PeersIncompleteError` for all four of its operations and says
 * which in `phase` (`db-core/src/transactor/peers-incomplete-error.ts`). Only two of the four are
 * safe to re-present:
 *
 * - `get` (a block read, which a write body also performs) and `pend` (phase 1) fail before
 *   anything commits, so the write is known not to have landed. `get` raises it only when a
 *   coordinator answered and left a block out; a block nobody answered for fails typed
 *   instead, which {@link matchesRetriableFailure} claims ({@link reportsUnreachableCohort});
 * - `commit` (phase 2) is REACHABLE here and NOT safe. `commitBlock` throws the
 *   aggregate when a header/tail commit got NO response at all — precisely the transient
 *   class this retry targets — and that escapes `commit()`, survives `TransactorSource`'s
 *   cancel-and-rethrow (cancel reaches PENDING actions only; a peer that already committed
 *   stays committed) and `Collection.syncInternal` (which retries StaleFailure RETURN values,
 *   not throws), reaching this funnel QuereusError-wrapped. The tail commit is one batch to
 *   one coordinator running consensus internally, so a no-response there is INDETERMINATE:
 *   the commit may have completed with only the response lost. Re-running the write body over
 *   a write that landed turns a success into a constraint failure (e.g.
 *   `UNIQUE constraint failed: CadrePeer.PeerId`). Surfacing the transient error instead lets
 *   the caller re-read committed state and decide. The commit phase is vetoed by
 *   {@link reportsIndeterminateCommit}, not here;
 * - `cancel` — a failed attempt's own cancel that could not discharge the pend it left behind —
 *   is neither claimed here nor vetoed there, so it falls through unmatched and is not retried.
 *   Per LINK, not per chain: a cancel aggregate carrying a `get`/`pend` one below it is still
 *   claimed on that lower link, which is right for the same reason the lower link alone is
 *   (nothing committed at either phase) and is what the text matcher this replaced also did.
 *
 * What still fails CLOSED is the error not arriving: a future wrapper that drops `cause` takes
 * every link below it with it, so no typed claim matches and the write is simply not retried.
 * `control-write-degraded-cohort-member.integration.ts` turns that into a red assertion on a live
 * aggregate; NOTE: on Optimystic 1.20.0 none of its cases produced an aggregate at all (2026-10-28:
 * the injected reset failed the write's read typed, and a pend's shortfall arrives on its own), so
 * that guard can pass without ever seeing one.
 *
 * NOTE: accepted tradeoff — a REJECTION raised while promises are still being collected reaches
 * this repo wrapped in this same aggregate, and this matcher claims it on the phase alone,
 * whatever the cause inside says. That re-presents such a rejection up to two more times inside
 * the 10 s budget. Kept deliberately, and re-decided on 2026-09-17 against the current upstream
 * behaviour rather than inherited:
 *
 *  - Contention is no longer a rejection at all. "Another write holds this block right now"
 *    (`pending conflict`) is now a `held` verdict that counts toward neither approvals nor
 *    rejections (`validatePendOperations`,
 *    `../optimystic/packages/db-p2p/src/cluster/cluster-repo.ts`), so the rejection this tradeoff
 *    was originally written about does not arrive any more. It reaches this funnel as
 *    `SyncRetryExhaustedError` instead, which {@link reportsPossiblyStoredWrite} declines by type
 *    — upstream documents resubmitting after it as unsafe (the attempt that spent the budget may
 *    have left its log entry standing), and its collection sync has already spent ten retries on
 *    the race. The torn-write rule beside it: a `TornActionError` is re-presented only when
 *    `final` is true; any other torn write is declined.
 *  - What remains rejectable at the promise phase is stale revision, membership-not-admitted, an
 *    expired transaction, and a configured validator's refusal (`ClusterMember.evaluatePromise`).
 *    A block whose revision a member cannot establish is approved, not refused: the member logs
 *    `validation-block-unavailable` and votes on (`judgeStaleRevisions`). Stale revision is worth
 *    a retry: this loop re-runs the WHOLE write body, reads included
 *    (`ControlDatabase.withWriteLock`'s contract), so attempt 2 presents a pend against the
 *    revision that made attempt 1 stale. A blanket "decline any chain reporting a validator
 *    rejection" rule would remove that retry to save two wasted attempts on the others.
 *
 * Revisit if a re-presentation ever becomes expensive relative to what it buys — a rejection class
 * that costs a full cohort round-trip to re-present, or a write body whose reads are no longer
 * cheap — or when upstream offers a typed refusal surface to classify the rejection itself on.
 * Contention is no longer the reason to revisit.
 *
 * An aggregate whose per-peer details came out EMPTY (possible when `formatBatchStatuses` has no
 * batches to format) is claimed like any other: `phase` is on the error whether or not a batch
 * formatted, and `get`/`pend` is itself the proof that nothing committed.
 *
 * Exported for the READ classifier (`control-read-retry.ts`), which reuses it verbatim, `pend`
 * included: a control read presents no transaction, so it cannot produce a `pend` aggregate at
 * all — claiming that phase there is unreachable rather than unsafe, and one shared predicate is
 * one thing to keep correct instead of two.
 */
export function isUncommittedTransactorAggregate(links: readonly Error[]): boolean {
	return links.some(link => link instanceof PeersIncompleteError
		&& (link.phase === 'get' || link.phase === 'pend'));
}

/**
 * Does any link of the failure's `cause` chain report a COMMIT-phase transactor aggregate — i.e.
 * an outcome nobody can call committed or not?
 *
 * Vetoes the whole chain rather than the one link carrying the phase, and vetoes it regardless of
 * which claim would otherwise have taken it: an indeterminate commit anywhere in the chain costs a
 * retry we could have had instead of risking a re-run over a write that landed.
 *
 * Fails CLOSED in the only direction that matters: this veto and every TYPED claim the write
 * classifier makes rest on the same `instanceof`, so a chain this cannot see (a wrapper that
 * dropped `cause`, a second loaded copy of `@optimystic/db-core`) is a chain no typed claim can
 * see either, and nothing is retried for the veto to have to stop.
 *
 * NOTE: that symmetry holds for every claim matched by type, which is all of them in the default
 * and lost-update policies. Schema init adds one matched by TEXT
 * ({@link isSelfCoordinationGraceRefusal}), and a commit aggregate raised OVER that refusal embeds
 * it as the aggregate's own `; root: …` tail — so a chain that kept the text and lost the typed
 * link would be claimed with this veto blind, where the text veto this replaced declined it. Fine
 * today: every wrapper between the transactor and `applyControlSchema` passes the inner error as
 * `cause` (Quereus' DDL, module-create and failed-apply wrappers all do). Revisit if one stops, or
 * if the default policy ever grows a text matcher of its own — either way the veto then needs a
 * text arm beside the typed one.
 */
function reportsIndeterminateCommit(links: readonly Error[]): boolean {
	return links.some(link => link instanceof PeersIncompleteError && link.phase === 'commit');
}

/**
 * Does any link of the `cause` chain say some of this write may be stored, or may still be?
 * Such a failure is never re-presented — a re-run could store the write twice.
 *
 * - `SyncRetryExhaustedError` (and its `SyncRevisionStalledError` subclass): upstream documents
 *   resubmitting as unsafe, because the attempt that spent the budget may have left its log
 *   entry standing.
 * - `TornActionError` without `final: true`: the write's log entry is stored and nobody could
 *   establish that the rest can never land — it may be saved already, or land later.
 * - `CoordinatorPartialCommitError` / `PartialCommitError`: another collection or tree of the
 *   same transaction is already durable, and re-running the whole body would apply it twice.
 *
 * Every one of these embeds text from elsewhere in its message (a responder's refusal, the
 * underlying failure), and upstream may chain that failure on `cause` besides — so this veto runs
 * before any claim.
 *
 * Matched by TYPE: each survives the bridge's and Quereus' rewraps on `cause`. An error built by a
 * second loaded copy of `@optimystic/db-core` (or of the plugin, for `PartialCommitError`) fails
 * `instanceof`, and then this veto does not fire — but neither does any claim against that same
 * copy, so nothing is retried for it to have to stop. The asymmetry with
 * {@link isFinalTornWrite} is deliberate: there, a missed `instanceof` means no retry, which is the
 * safe side. No text fallback parses `TornActionError`'s closing sentence, since upstream says its
 * wording is for log lines only.
 *
 * NOTE: the plugin is registered through its `/plugin` entry (`control-database.ts`) but
 * `PartialCommitError` is imported from its root entry; the two are one class only because the
 * plugin's build emits both entries over one shared chunk. If upstream ever bundles the entries
 * separately, this `instanceof` stops matching with every spec still green — import the class from
 * the entry the plugin is registered through.
 */
function reportsPossiblyStoredWrite(links: readonly Error[]): boolean {
	return links.some(link =>
		link instanceof SyncRetryExhaustedError
		|| (link instanceof TornActionError && link.final !== true)
		|| link instanceof CoordinatorPartialCommitError
		|| link instanceof PartialCommitError);
}

/**
 * A torn write the library marks FINAL: not saved, unable to land, its pending records confirmed
 * cancelled — so submitting it again stores it once.
 *
 * Worth re-presenting, not merely safe to: upstream raises it mostly when a rival holds the
 * revision this write's log entry claimed, which is contention, and the loop re-runs the write
 * body's reads, so the next attempt builds on the rival's revision — the same argument that keeps
 * stale-revision rejections retried (the accepted-tradeoff `NOTE:` on
 * {@link isUncommittedTransactorAggregate}).
 *
 * NOTE: `CoordinatorStaleLossError` (db-core; "nothing durably committed, safe to re-drive") is not
 * claimed, so it falls to the text matchers; it escapes only after the coordinator's own retry budget
 * ran out. Seen abandoning a control write on 2026-09-18 (`control-delete-while-alone-convergence`,
 * under load): a node's own storage refused its own pend as a `stale conflict` for the ~14 s the
 * coordinator spent re-driving, then gave up. Still not claimed here — the failing attempt already
 * ran past {@link CONTROL_WRITE_RETRY_BUDGET_MS}, so a retry from this loop would never get to run,
 * and the refusal came from the node's OWN storage disagreeing with its own revision view, which does
 * not change while the node is alone; re-driving the same write body again would hit the same
 * refusal. The cause (a commit torn by a sibling that stopped mid-commit, leaving the node with a
 * revision view its own storage disputes) is `tickets/blocked/forked-control-collection-sync-livelocks.md`
 * → "Second trigger".
 */
function isFinalTornWrite(link: Error): boolean {
	return link instanceof TornActionError && link.final === true;
}

/**
 * A LOST UPDATE: the optimystic bridge refusing a commit because another writer changed or
 * removed a row this statement read (`TransactionBridge.mapCommitRefusal` over a
 * `TreeEntryChangedError`, `quereus-plugin-optimystic/src/optimystic-adapter/txn-bridge.ts`).
 * Claimed by TYPE for {@link LOST_UPDATE_RETRY_POLICY} only.
 *
 * Why it is a proven non-commit: the refusal is raised inside the action's atomic handler, so
 * none of that action's entries land. A refusal after a sibling tree or collection of the same
 * transaction already synced is not delivered bare — the per-tree sweep wraps it in
 * `PartialCommitError`, the coordinator path in `CoordinatorPartialCommitError` — and
 * {@link reportsPossiblyStoredWrite} vetoes both by type before this predicate runs. A bare chain
 * carrying this class therefore means nothing of the write is durable.
 *
 * Why it is not in the default list: the rejection is of the write's READ SET, not of its
 * signature, so re-presenting the same statement is only right when the body re-reads the row and
 * decides again over what it finds. That is a property of each opted-in body (see the policy's
 * `NOTE:`), not of control writes in general.
 *
 * Not matched by text: `ConcurrentModificationError` is exported from both the plugin's root and
 * `/plugin` entries over one shared chunk, as `PartialCommitError` is, so the one `instanceof`
 * covers both (the `NOTE:` on {@link reportsPossiblyStoredWrite} applies to it too). A second
 * loaded copy of the plugin would fail the `instanceof` and the lost update would then simply not
 * be retried — the safe side.
 */
function isLostUpdate(link: Error): boolean {
	return link instanceof ConcurrentModificationError;
}

/**
 * Optimystic refusing to let a node elect ITSELF coordinator because its last connection dropped
 * less than the guard's grace period ago (`Libp2pKeyPeerNetwork.shouldAllowSelfCoordination` →
 * `findCoordinator`, `db-p2p/src/libp2p-key-network.ts`).
 *
 * Matched ONLY with the `grace-period-not-elapsed` reason. The same sentence is raised with three
 * other reasons and none of them is worth a retry: `disabled` is static configuration, and
 * `partition-detected` / `suspicious-shrinkage` describe a network condition that will not resolve
 * inside a few seconds of backoff. The grace-period one WILL — it clears as soon as the node holds
 * one connection again, which a cold-starting node dialling its bootstrap peers is actively
 * working on.
 *
 * NOTE: matched by TEXT, not by type. `FindCoordinatorError` (`code: 'SELF_COORDINATION_BLOCKED'`)
 * is exported from `@optimystic/db-p2p`, and when this matcher was written the error OBJECT did not
 * survive the trip: `OptimysticVirtualTable.initialize` rethrew as `new Error(message)` with no
 * `cause`. It now rethrows through `rewrapAsQueryError`, which keeps `cause`
 * (`quereus-plugin-optimystic/src/optimystic-module.ts`); whether every Quereus wrapper above it on
 * the schema-init path keeps it too has not been checked, and the text still arrives either way.
 * This matcher — the module's only one — fails CLOSED: a rewording upstream stops the retry
 * engaging, it never makes it unsafe.
 */
const SELF_COORDINATION_GRACE_REFUSAL =
	/Self-coordination blocked: grace-period-not-elapsed\. No coordinator available for key\./;

/** Self-coordination refused because the node's last connection dropped moments ago. */
function isSelfCoordinationGraceRefusal(message: string): boolean {
	return SELF_COORDINATION_GRACE_REFUSAL.test(message);
}

/**
 * The error messages the DEFAULT write policy claims: none. Every failure it re-presents is now
 * claimed by TYPE in {@link matchesRetriableFailure} — the transactor's get/pend aggregate
 * ({@link isUncommittedTransactorAggregate}), a block read the cohort could not answer
 * ({@link reportsUnreachableCohort}), an unanswered super-majority shortfall
 * ({@link reportsUnansweredShortfall}) and a final torn write ({@link isFinalTornWrite}) — and so
 * are all three vetoes.
 *
 * Kept empty rather than deleted for two reasons: it is what {@link RETRIABLE_SCHEMA_INIT_MATCHERS}
 * spreads, so the "widened, not replaced" relation between the two policies stays expressed in
 * code; and a future text matcher has one obvious home. The only text matcher left in this module
 * is the schema-init self-coordination refusal, which comes from `@optimystic/db-p2p`, not from the
 * transactor.
 *
 * Deliberately NOT matched, here or anywhere: every constraint / authorization failure
 * (`CHECK constraint failed:`, `UNIQUE constraint failed:`) — those reach the same funnel
 * and must be retried zero times: the cohort REFUSED the write, so re-presenting it
 * re-presents a spent signature and can never commit.
 */
const RETRIABLE_CONTROL_WRITE_MATCHERS: readonly ((message: string) => boolean)[] = [];

/**
 * The (currently empty) default list PLUS the self-coordination grace refusal — the classifier for
 * schema init ONLY ({@link SCHEMA_INIT_RETRY_POLICY}), deliberately not folded into the list above.
 *
 * Why this class is safe HERE and not everywhere: a write refused at coordinator SELECTION never
 * reached a peer, so re-presenting it is a proven non-commit. But `findCoordinator` is also
 * reached from `NetworkTransactor.commitBlock` during PHASE 2 (`resolveCoordinator`,
 * `db-core/src/transactor/network-transactor.ts`), and `commit()` commits the header block before
 * the rest — so a general control write refused there can be refused AFTER something already
 * committed. Worse, it is thrown from the batch assembly OUTSIDE the `try` that composes the
 * commit-phase aggregate (`batchesForPayload`, `db-core/src/transactor/network-transactor.ts`), so
 * it normally arrives with no aggregate around it at all and
 * {@link reportsIndeterminateCommit} has nothing to veto on — and re-running an insert body over a
 * write that landed is exactly the `UNIQUE constraint failed: CadrePeer.PeerId` failure that veto
 * exists to prevent. (The one path where the veto does fire is the per-block retry's
 * re-resolution inside `processBatches`, where such a throw becomes the commit aggregate's root
 * cause.)
 *
 * Schema init does not have that problem: `apply schema` is a diff rather than a replay, and a
 * failed apply is taken back whole — Quereus unwinds every step it ran and verifies the catalog
 * against a pre-apply fingerprint — so a re-run emits exactly the DDL the live catalog is missing.
 * The full argument, including the plugin-side dependency that unwind carries, is at the
 * `applyControlSchema` call site in `control-database.ts`.
 *
 * RETRIED DELIBERATELY, not by oversight: the failures Quereus cannot take back. When the unwind
 * does not complete — an undo statement threw, the post-unwind catalog did not match the pre-apply
 * fingerprint, that catalog could not be re-collected to check, or a step the differ marks
 * irreversible because it discards data (dropping a table or a column, narrowing a column's type —
 * of which only dropping a column reaches a `CadreControl` apply, as the catalog-only migration
 * step `refuseIncompatibleControlStore` in `control-schema-version.ts` lets through; it discards
 * nothing there, since rows keep the field) poisoned the journal before it
 * ran, leaving nothing unwound — Quereus keeps the failing step's own message, APPENDS the reason the
 * schema could not be restored, and carries the original as `cause`. So a transient cause
 * underneath still matches here, and no veto ({@link reportsPossiblyStoredWrite},
 * {@link reportsIndeterminateCommit}, {@link reportsCohortOutOfSpace}) looks for that reason text.
 * Retrying over a partially migrated
 * schema is safe for the same reason the ordinary re-run is: the plugin commits whatever its write
 * batch holds, so storage and the catalog are left in step either way, and the next apply diffs
 * against what is really there. Vetoing it instead would turn a healable transient outage into a
 * dead start.
 */
const RETRIABLE_SCHEMA_INIT_MATCHERS: readonly ((message: string) => boolean)[] = [
	...RETRIABLE_CONTROL_WRITE_MATCHERS,
	isSelfCoordinationGraceRefusal,
];

/**
 * Did this control write fail because the cluster cohort did not ANSWER — i.e. is
 * re-presenting the SAME signed write a moment later the right response?
 *
 * Classifies entirely by TYPE, over the `cause` chain — by the time a failure reaches
 * `ControlDatabase` it is wrapped in a `QuereusError` (the real chain is `QuereusError` → `Error`
 * → `Error`), so every claim and veto must work at any depth. Anything that is not an `Error` is
 * never retried.
 *
 * Three vetoes run over the whole chain before any claim: {@link reportsPossiblyStoredWrite}
 * (a spent sync budget, a non-final torn write, a partial commit),
 * {@link reportsIndeterminateCommit} (a commit-phase transactor aggregate) and
 * {@link reportsCohortOutOfSpace} (the cohort had no room). A chain any veto
 * flags, at any level, is never retried on the strength of some other level looking transient.
 * Four failures are claimed as retriable: the transactor's get/pend aggregate
 * ({@link isUncommittedTransactorAggregate}, shared with the read classifier), a block read the
 * cohort could not answer ({@link reportsUnreachableCohort}, also shared with it), an unanswered
 * super-majority shortfall ({@link reportsUnansweredShortfall}, shared with the edge node's
 * `retryAfterRestart`) and a final torn write ({@link isFinalTornWrite}).
 *
 * The RETRIABLE failures need a real multi-node cluster to produce, so the unit cases build the
 * upstream classes directly; the degraded-cohort scenario
 * (`control-write-degraded-cohort-member.integration.ts`) asserts this classifier against the
 * super-majority shortfall from a real silent member, and absorbs a real stream reset end to end
 * (on Optimystic 1.20.0 the reset fails the write's read as an unanswered block, claimed by type).
 */
export function isRetriableControlWriteFailure(error: unknown): boolean {
	return matchesRetriableFailure(error, RETRIABLE_CONTROL_WRITE_MATCHERS);
}

/**
 * {@link isRetriableControlWriteFailure} widened by exactly one class — the self-coordination
 * grace refusal ({@link RETRIABLE_SCHEMA_INIT_MATCHERS}) — for `ControlDatabase.applyControlSchema`.
 *
 * Opt-in per call site, via {@link SCHEMA_INIT_RETRY_POLICY}. Every other control write keeps the
 * default classifier untouched.
 */
export function isRetriableSchemaInitFailure(error: unknown): boolean {
	return matchesRetriableFailure(error, RETRIABLE_SCHEMA_INIT_MATCHERS);
}

/**
 * {@link isRetriableControlWriteFailure} widened by exactly one class — a lost update
 * ({@link isLostUpdate}), claimed by type — for the `CadrePeer` writers that re-read the row inside
 * their locked body. Opt-in per call site, via {@link LOST_UPDATE_RETRY_POLICY}; all three vetoes
 * still run first, so a lost update carried inside a partial commit, a spent sync budget, a
 * non-final torn write or a full cohort stays declined.
 */
export function isRetriableLostUpdateFailure(error: unknown): boolean {
	return matchesRetriableFailure(error, RETRIABLE_CONTROL_WRITE_MATCHERS, isLostUpdate);
}

/**
 * Shared body of the three classifiers: walk the `cause` chain, let
 * {@link reportsPossiblyStoredWrite}, {@link reportsIndeterminateCommit} and
 * {@link reportsCohortOutOfSpace} veto it, then claim
 * a get/pend transactor aggregate ({@link isUncommittedTransactorAggregate}), a block read the
 * cohort could not answer ({@link reportsUnreachableCohort}), an unanswered
 * super-majority shortfall ({@link reportsUnansweredShortfall}), a final torn write
 * ({@link isFinalTornWrite}) or any link `claimsLink` names, then ask `matchers`. The vetoes run
 * BEFORE any claim for every policy — a chain reporting a possibly-stored write, a commit-phase
 * batch or a full cohort is never retried, however transient some other level looks, and a final
 * torn write or a lost update carried by a partial commit is still declined because a sibling
 * collection landed.
 * `claimsLink` is the one typed claim a policy may add; it sits here beside the shared typed claims
 * so the vetoes stay in one place above all of them.
 *
 * The three shared typed claims are predicates over the WHOLE chain and the policy's own is per
 * link, which is why the one `some` below carries only the latter. The shortfall claim being shared
 * with the edge node is what keeps the two write policies from drifting on it; where a shortfall
 * leaves the write is still decided here, by the commit-phase veto above.
 */
function matchesRetriableFailure(
	error: unknown,
	matchers: readonly ((message: string) => boolean)[],
	claimsLink?: (link: Error) => boolean
): boolean {
	if (!(error instanceof Error)) {
		return false;
	}
	const links = causeChain(error);
	if (reportsPossiblyStoredWrite(links) || reportsIndeterminateCommit(links)
		|| reportsCohortOutOfSpace(links)) {
		return false;
	}
	// NOTE: an unanswered read can fail AFTER this write's log entry is stored: the refresh between
	// commit attempts reads the collection's log ends, and finishing the write's own entry
	// (`Collection.completeOwnEntry`) asks `getStatus` when no attempt is retained at the entry's
	// revision (a forked lineage — both commit paths retain the failed attempt before refreshing).
	// Either throw escapes the refresh loop unwrapped. Claimed anyway, because the get/pend
	// aggregate those same reads raise is already claimed beside it, so this adds no new case: the
	// re-run is a new transaction whose body re-reads the blocks, so it diffs to nothing or fails on
	// `UNIQUE` where the earlier write landed, and writes it once where it did not. A refresh that
	// already saved a sibling collection arrives as `CoordinatorPartialCommitError`, which the veto
	// above declines.
	if (isUncommittedTransactorAggregate(links) || reportsUnreachableCohort(links)
		|| reportsUnansweredShortfall(links)
		|| links.some(link => isFinalTornWrite(link) || claimsLink?.(link) === true)) {
		return true;
	}
	return chainMessages(error).some(message => matchers.some(matches => matches(message)));
}

/**
 * Policy and pacing overrides for {@link retryControlWrite}. Production callers pass nothing
 * (or a named policy such as {@link SCHEMA_INIT_RETRY_POLICY}); specs inject a recorded
 * `sleep`, a shorter delay list, or a fake clock so no test ever waits out a real backoff.
 *
 * Every field defaults to the shipped control-write policy ({@link CONTROL_WRITE_ATTEMPTS},
 * {@link CONTROL_WRITE_RETRY_DELAYS_MS}, {@link isRetriableControlWriteFailure}), so an
 * omitted field is byte-identical to the behaviour before per-call-site policies existed.
 * The field shapes and semantics live on the shared {@link ControlRetryOptions}.
 */
export type ControlWriteRetryOptions = ControlRetryOptions;

/**
 * The schema-init policy: `ControlDatabase.applyControlSchema`'s distributed DDL, which
 * additionally absorbs optimystic's self-coordination grace refusal and gets more attempts over a
 * longer backoff to do it (see {@link SCHEMA_INIT_ATTEMPTS} and
 * {@link SCHEMA_INIT_RETRY_DELAYS_MS}). Still bounded by the shared
 * {@link CONTROL_WRITE_RETRY_BUDGET_MS}.
 *
 * NOTE: exactly one call site opts in today, and the re-run safety this policy assumes is that
 * site's, not a general property — `apply schema` is a diff, and a failed apply is unwound whole
 * and verified against the pre-apply catalog (full argument at the `applyControlSchema` call site
 * in `control-database.ts`). A second opt-in must re-derive that argument for its own write body
 * first; if this policy ever grows a third consumer, rename it for what the callers share rather
 * than widening it by default. {@link LOST_UPDATE_RETRY_POLICY} is a separate policy for a
 * separate class, not a second consumer of this one.
 */
export const SCHEMA_INIT_RETRY_POLICY: Readonly<ControlWriteRetryOptions> = {
	attempts: SCHEMA_INIT_ATTEMPTS,
	delaysMs: SCHEMA_INIT_RETRY_DELAYS_MS,
	isRetriable: isRetriableSchemaInitFailure,
};

/**
 * The lost-update policy: the default classifier plus a lost update claimed by type
 * ({@link isRetriableLostUpdateFailure}), over the default attempts, backoff and budget. A re-run
 * here is a RE-DECISION, not a re-presentation: the body reads the row again under the lock and
 * signs over what it finds, so the write that lost to a rival is replaced by one made over the
 * rival's result. The budget bounds it as it bounds every write — a losing attempt whose read
 * phase waited out one per-peer read deadline (~7.5 s measured in the degraded-cohort scenario's
 * trio boot) gets exactly one retry, which is the ceiling to expect; one that waited out two
 * (14.7 s, measured once in 18 of that scenario's boots, on the member that cannot reach one
 * sibling) gets none and is abandoned on the budget, and the lost publish is then the reconcile
 * pass's or the heartbeat's to redo, as every abandoned self-publish is.
 *
 * NOTE: the re-run safety this policy assumes is each opted-in body's, not a general property. A
 * body may opt in only when its read of the row, its decision and its signature ALL run inside
 * the locked body, so that the re-run presents a write made over the row as it now stands rather
 * than the first attempt's signed record (which the rival may have stamped past, or which may
 * overwrite what the rival wrote). Three `CadrePeer` writers opt in, through
 * `ControlDatabase.mutateCadrePeer`'s policy parameter or `lockedWithRetry` directly:
 * `updateSelfPeerRecord` (re-reads and re-signs the node's own record), `reauthorizeCadrePeer`
 * (re-reads the stamp and decides again whether the row is still the owner's to re-touch) and
 * the two removals `deleteCadrePeer` / `removeMachine` (stamp read and signature already inside
 * the body, and a self-publish never changes the stamp the `'remove'` digest binds). A new opt-in
 * must re-derive that argument for its own body first.
 */
export const LOST_UPDATE_RETRY_POLICY: Readonly<ControlWriteRetryOptions> = {
	isRetriable: isRetriableLostUpdateFailure,
};

/** A `Revocation` row another machine filed first: the removal number, or the tombstone of the same key. */
const REVOCATION_KEY_TAKEN = /UNIQUE constraint failed: Revocation\b/;

/**
 * The owner-removal policy, for `ControlDatabase.deleteOwnerKey` alone: the lost-update policy
 * plus a primary key taken in `Revocation`, which is how a removal learns that another machine
 * removed an owner at the same moment. That body reads the owners and the last removal number
 * through storage on every attempt and signs inside, so its re-run decides again over the rival's
 * removal. Every veto still runs first, so a refusal inside a partial commit is not retried.
 */
export const OWNER_REMOVAL_RETRY_POLICY: Readonly<ControlWriteRetryOptions> = {
	isRetriable: (error) => matchesRetriableFailure(
		error, [...RETRIABLE_CONTROL_WRITE_MATCHERS, (message) => REVOCATION_KEY_TAKEN.test(message)], isLostUpdate),
};

/**
 * Run `attempt` up to {@link CONTROL_WRITE_ATTEMPTS} times (or `options.attempts`), retrying only
 * failures the policy's classifier — {@link isRetriableControlWriteFailure} by default —
 * calls transient, and only while {@link CONTROL_WRITE_RETRY_BUDGET_MS} has not elapsed.
 *
 * `attempt` must be atomic and re-runnable: a failed cluster write rolls back (nothing is
 * half-applied), and re-running the body re-runs its reads too — `ControlDatabase`'s
 * locked write bodies all satisfy this (see the contract on
 * `ControlDatabase.withWriteLock`). The backoff sleeps happen with NO lock held; the caller
 * takes and releases its lock inside `attempt`.
 *
 * On exhaustion (attempts or budget) the LAST error is rethrown unchanged — never wrapped,
 * so the exact messages downstream code and the degraded-cohort-member scenario assert on
 * survive. A non-retriable failure propagates from the attempt that raised it.
 *
 * Either way — declined or exhausted — an `options.onAbandon` observer is notified exactly
 * once before the rethrow (a `ControlRetryAbandonment`). Only WRITES pass one: an abandoned
 * read throws to a caller that is awaiting it, so nothing is lost silently there
 * (`control-read-retry.ts` says so at its own seam), while an abandoned write may have no
 * caller at all — a background self-record republish is `void`-ed with a `debug` catch, so
 * its failure reaches nobody unless something is listening here.
 * `ControlDatabase.setControlWriteAbandonedListener` is the only thing that passes one in
 * production; `retryControlWrite` itself neither supplies nor requires an observer.
 */
export function retryControlWrite<T>(
	attempt: () => Promise<T>,
	options: ControlWriteRetryOptions = {}
): Promise<T> {
	return retryControlOperation(attempt, {
		attempts: CONTROL_WRITE_ATTEMPTS,
		delaysMs: CONTROL_WRITE_RETRY_DELAYS_MS,
		budgetMs: CONTROL_WRITE_RETRY_BUDGET_MS,
		isRetriable: isRetriableControlWriteFailure,
		// The default prefix, named anyway: the degraded-cohort scenario asserts on
		// `Control write [<label>] …` lines byte-for-byte.
		logPrefix: 'Control write',
	}, options);
}
