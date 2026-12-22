/**
 * The formation responder's record-arrival hold: a redemption that is only EARLY waits a
 * bounded time for the records that would let it be answered, instead of being refused at once
 * (`docs/architecture.md` → "Trust and admission", `docs/strands/formation.md` → "Holding a
 * redemption that is only early").
 *
 * An invitation is handed out and the inviting app is then closed, in the expectation that the
 * party's always-on machine will let the guest in. That machine needs four records to answer a
 * members-only redemption, and each was written seconds earlier on the inviting phone: the
 * invitation's own row, the host strand's control row, this party's membership key for that
 * strand, and a running strand runtime that the control row is what starts. A machine missing
 * any one of them answered the matching retryable rejection, and the joiner's retry then landed
 * well after the record did ([#72](https://github.com/gotchoices/sereus/issues/72)). An
 * invitation demanding an outside approval needs a fifth, the party's enrolled `ValidationKey`
 * row, whose absence refused the redemption FINALLY
 * ([#75](https://github.com/gotchoices/sereus/issues/75)).
 *
 * ## What this module is, and what it deliberately is not
 *
 * It is a WAIT placed in front of the responder's existing path, between the consent check and
 * the token check (`FormationListener.runSession`). It writes nothing, wakes nothing, decides
 * nothing and touches no rejection site: when it returns — because the records arrived, because
 * the allowance ran out, or because it declined to hold at all — the normal path runs and
 * produces exactly the code and reason it produces today. That is the property to preserve in
 * any later change here.
 *
 * It classifies with {@link decideFormationReadiness}, the same walk the
 * `/sereus/formation-ready/1.0.0` probe answers with, over the same six injected reads. That
 * walk already orders the gaps the way a real redemption fails through them, so one shared
 * function keeps the hold's idea of "not yet" from drifting from the probe's, and from the
 * issuance both predict. Seven rejection codes are therefore held — `token-unknown`,
 * `host-strand-unknown`, `host-party-key-missing`, `host-strand-not-running`,
 * `control-data-unreachable` where this machine lacks a starting block of the control database, the
 * database-still-building case of `host-strand-unavailable`, and the unenrolled-key case of
 * `approval-invalid` — and nothing else is: `spent` ends a hold at once, because no amount of
 * waiting makes an expired or used-up invitation redeemable, and `host-strand-invite-refused`
 * can only be learnt by attempting the write, so holding before it is impossible and holding
 * after it would be a second attempt, which is a retry rather than a hold.
 *
 * The approval gap is the one held code a redemption calls FINAL, and holding it is the point:
 * the walk reaches it only when the party enrolled no approval key THAT THIS MACHINE CAN SEE,
 * which on a machine seconds behind the inviting phone is a replication lag like the others. The
 * hook's own answer is not held and cannot be — see
 * {@link decideFormationReadiness} → "What the walk cannot test".
 *
 * ## What wakes a hold
 *
 * Not a control table watch. A table this machine's `Database` has not yet touched hears local
 * commits only, so on a machine that has never answered a redemption the very first
 * `CadreControl.FormationInvite` row to replicate in raises no event at all — the class
 * `debt-table-watch-misses-a-tables-first-row` owns, and the token gap is squarely inside it.
 * So this takes a second subscription on the control store's own change feed
 * ({@link FormationHoldOptions.subscribeStorageChanges}, the strand watcher's wake source),
 * debounced the same way: every record a hold waits for arrives as blocks landing in that
 * store, the first row of a table included, and the strand runtime going live is itself driven
 * by the strand watcher that same feed wakes. One feed covers all seven gaps. Generalizing the
 * seam belongs to that debt ticket; a second instance here is evidence for it, not a reason to
 * build its fix.
 *
 * A node whose control node exposes no storage repo has no feed, and simply does not hold —
 * logged once at construction rather than once per session.
 *
 * ## A token hold is on a borrowed connection
 *
 * The control node's connection gate keeps the formation stranger window open only while this
 * node holds an unexpired, not-fully-consumed invitation it can SEE. So if the `FormationInvite`
 * row is not here, the joiner is a stranger the policy cannot place, and its connection carries
 * the provisional-admission deadline — one relayed-request budget from the connection opening
 * (`docs/cadre/control-security.md` → "Provisional admission"). A token hold that outlived that
 * deadline would have its connection cut out from under it, and the joiner would see an aborted
 * stream instead of a named refusal: strictly worse than today. Hence {@link tokenHoldHorizonMs}
 * clamps the token gap, and only the token gap — every other gap is reached only after the token
 * check passed, which means the row IS here, which means the window is open and the connection
 * was admitted outright.
 *
 * Rejected: telling the gate not to cut a connection carrying a live formation session. It would
 * need a registration from this layer into the control-network gater, and it would let any
 * stranger hold a connection past the deadline by opening a formation stream — which is exactly
 * what that deadline bounds.
 */

import debug from 'debug';
import { describeThrown } from './describe-thrown.js';
import { decideFormationReadiness, type FormationReadinessReads } from './formation-readiness-protocol.js';
import { recordArrivalHoldMs, relayedRequestBudgetMs, resolveLinkRoundTripMs } from './link-budget.js';
import { secretTag } from './secret-tag.js';
import { defaultTimeoutScheduler, type TimeoutScheduler } from './timeout-scheduler.js';
import type { FormationReadinessGap, FormationReadyResponse } from './types.js';

const log = debug('sereus:cadre:formation-hold');

/**
 * Default cap on redemptions HELD open at once, under the formation listener's own cap of 100
 * concurrent sessions (`DEFAULT_MAX_CONCURRENT_SESSIONS`).
 *
 * The same 32 the admission exchange's and the readiness probe's stream caps use, for the same
 * reason: it is generous for legitimate use while keeping a flood's footprint small. A SECOND,
 * smaller cap rather than leaning on the session cap, because an unknown token is
 * indistinguishable from a guessed one — without it a flood of guessed tokens could fill the
 * session pool with holds while redemptions that could be answered at once still need slots.
 *
 * Over the cap nothing is held: the normal path runs and answers today's code immediately. That
 * is the one timing a caller can observe that the hold introduces, and what it reports is this
 * node's load rather than anything about the token.
 */
const DEFAULT_MAX_FORMATION_HOLDS = 32;

/**
 * How long a burst on the control store's change feed is collapsed before it wakes the holds.
 *
 * The same 250 ms, for the same reason, as the strand watcher's trigger on the same feed
 * (`CadreNode.noteControlStorageChanged`): the feed is unfiltered, a store catch-up pushes many
 * blocks and each wake costs one readiness walk, so a window keeps a push to one walk instead of
 * one per block. Short enough that a record landing alone is acted on at once.
 */
const HOLD_WAKE_DEBOUNCE_MS = 250;

/**
 * The latest a TOKEN hold may end: one round trip before the joiner's connection reaches its
 * provisional-admission deadline (`PROVISIONAL_ADMISSION_DEADLINE_MS` in
 * `membership-connection-gater.ts`, one {@link relayedRequestBudgetMs} from the connection
 * opening), measured from `connection.timeline.open`.
 *
 * The margin covers two skews in the same direction. The gate arms its timer in the gater hook,
 * during the inbound upgrade and so slightly BEFORE `timeline.open` is set, which makes the real
 * deadline a little earlier than this arithmetic says; and the refusal still has to travel back
 * to the joiner after the hold ends. One round trip covers both.
 *
 * Always above a whole allowance at every declaration (`2L` against `6L + 4 000`), so a hold on
 * a freshly opened connection is never cut short — the clamp bites only on a connection that was
 * already open for a while when the redemption arrived.
 */
export function tokenHoldHorizonMs(linkRoundTripMs?: number): number {
  const link = resolveLinkRoundTripMs(linkRoundTripMs);
  return relayedRequestBudgetMs(link) - link;
}

/** What one {@link FormationHold.hold} call needs to know about the session it is holding. */
export interface FormationHoldRequest {
  /** The invitation token the contact frame carried; walked, and logged only as a digest. */
  token: string;
  /**
   * When libp2p opened the joiner's connection (`Connection.timeline.open`), which bounds a
   * token hold ({@link tokenHoldHorizonMs}). Absent — a test double, or a libp2p that reported
   * no timeline — leaves the token gap bounded by the allowance alone.
   */
  connectionOpenedAtMs?: number;
  /**
   * Aborted when the session ends, so no hold outlives the stream it would answer: the listener
   * aborts it in the `finally` that closes the stream, which the session deadline reaches even
   * though a joiner dropping the stream raises nothing of its own.
   */
  signal?: AbortSignal;
  /** How the listener names this session in its own log lines, so the two can be read together. */
  label?: string;
}

/** What {@link FormationHold} needs from its host (`CadreNode`), injected so it is testable alone. */
export interface FormationHoldOptions {
  /**
   * The six reads {@link decideFormationReadiness} walks, and the same ones the readiness probe is answered from.
   */
  reads: FormationReadinessReads;
  /**
   * Subscribe `onChange` to every block landing in the CONTROL store — a replicated push, a
   * fetched block, a local commit — and return the unsubscribe. `CadreNode` passes its control
   * node's `storageRepo.onAnyCollectionChange`. Omitted (a node without one, a test double),
   * nothing holds: see the module doc's "What wakes a hold".
   */
  subscribeStorageChanges?: (onChange: () => void) => () => void;
  /**
   * This machine's declared link round trip (`NetworkConfig.linkRoundTripMs`), from which the
   * allowance and the token clamp derive. The default declaration when omitted.
   */
  linkRoundTripMs?: number;
  /** Cap on redemptions held at once; defaults to {@link DEFAULT_MAX_FORMATION_HOLDS}. */
  maxHolds?: number;
  /** Timer seam for the allowance and the wake debounce; omit for real (unref'd) timeouts. */
  scheduler?: TimeoutScheduler;
  /** Clock seam for the allowance and the readiness walk's `now`; omit for `Date.now`. */
  now?: () => number;
}

/**
 * One held session's wake latch.
 *
 * {@link notify} is called from the store feed's debounce and from {@link FormationHold.stop};
 * {@link wait} resolves on the first notify after it was called, at `withinMs`, or when the
 * session's signal aborts.
 *
 * A notify arriving while the hold is mid-walk is LATCHED rather than lost. The walk is up to six
 * reads, so a record landing during one must make the next wait return at once instead of
 * sitting out the rest of the allowance — which is also why the waiter is registered before
 * the first walk rather than after it. An ABORT during a walk is checked the same way, since
 * `addEventListener` never fires for a signal that has already aborted.
 */
class HoldWaiter {
  private woken = false;
  private pending: (() => void) | undefined;

  notify(): void {
    this.woken = true;
    const resolve = this.pending;
    this.pending = undefined;
    resolve?.();
  }

  wait(scheduler: TimeoutScheduler, withinMs: number, signal: AbortSignal | undefined): Promise<void> {
    if (this.woken || signal?.aborted) {
      this.woken = false;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      // `timer` is declared below and closed over here: `finish` cannot run before
      // `setTimeout` returns, since every one of its three callers is asynchronous.
      const finish = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        this.woken = false;
        this.pending = undefined;
        scheduler.clearTimeout(timer);
        signal?.removeEventListener('abort', finish);
        resolve();
      };
      const timer = scheduler.setTimeout(finish, withinMs);
      signal?.addEventListener('abort', finish, { once: true });
      this.pending = finish;
    });
  }
}

/**
 * The responder's record-arrival hold, as the module doc describes it. One instance per node,
 * wired into the formation listener as {@link FormationListenerOptions.holdForRecordArrival}
 * and stopped with the node.
 */
export class FormationHold {
  private readonly reads: FormationReadinessReads;
  private readonly subscribeStorageChanges?: (onChange: () => void) => () => void;
  private readonly scheduler: TimeoutScheduler;
  private readonly now: () => number;
  private readonly holdMs: number;
  private readonly tokenHorizonMs: number;
  private readonly maxHolds: number;
  /** The live holds — both the count the cap is read against and what {@link stop} releases. */
  private readonly waiters = new Set<HoldWaiter>();
  private unsubscribe: (() => void) | null = null;
  private wakeTimer: unknown = null;
  private stopped = false;

  constructor(options: FormationHoldOptions) {
    this.reads = options.reads;
    this.subscribeStorageChanges = options.subscribeStorageChanges;
    this.scheduler = options.scheduler ?? defaultTimeoutScheduler;
    this.now = options.now ?? Date.now;
    this.holdMs = recordArrivalHoldMs(options.linkRoundTripMs);
    this.tokenHorizonMs = tokenHoldHorizonMs(options.linkRoundTripMs);
    this.maxHolds = options.maxHolds ?? DEFAULT_MAX_FORMATION_HOLDS;
    if (!this.subscribeStorageChanges) {
      log('record-arrival holds are inert: the control node exposes no storage repo, so nothing '
        + 'would wake a hold; early redemptions are refused as before');
      return;
    }
    this.unsubscribe = this.subscribeStorageChanges(() => this.noteControlStorageChanged());
  }

  /** Number of redemptions held open right now, beside the listener's `activeCount`. */
  get heldCount(): number {
    return this.waiters.size;
  }

  /**
   * Hold `request`'s session until this machine could answer it, or until its allowance is out.
   * Resolves either way, and never rejects: the caller's next step is the normal path, which
   * answers whatever it answers today.
   *
   * Declines to hold at all — resolving at once, with no walk and no slot taken — when there is
   * no wake source, when the node has stopped, when the session is already over, or when
   * {@link maxHolds} redemptions are already held.
   */
  hold(request: FormationHoldRequest): Promise<void> {
    if (this.unsubscribe === null || this.stopped || request.signal?.aborted) {
      return Promise.resolve();
    }
    if (this.waiters.size >= this.maxHolds) {
      log('%s: over the hold cap (%d) — the normal path answers at once', this.describe(request), this.maxHolds);
      return Promise.resolve();
    }
    return this.runHold(request);
  }

  /**
   * Drop the wake subscription and end every live hold, which is what lets the node tear down
   * without waiting on sessions: a hold left awaiting a wake that can never come would sit out
   * its whole allowance against a feed nobody is feeding.
   */
  stop(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.wakeTimer !== null) {
      this.scheduler.clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }
    if (this.waiters.size === 0) {
      return;
    }
    log('releasing %d held redemption(s)', this.waiters.size);
    // A copy: each released hold removes its own waiter as it unwinds, which is a turn later.
    [...this.waiters].forEach((waiter) => waiter.notify());
  }

  /**
   * One hold: walk, and while the walk reports a gap, wait for a wake or for the allowance.
   *
   * Re-walking on every wake is what lets ONE allowance cover a session whose token row lands
   * and whose strand row is then still missing — the walk advances through the gaps as records
   * arrive — and is also how a hold racing the invitation being spent, or the party's key being
   * replaced, resolves: every walk re-reads, and `spent` ends the hold at once.
   *
   * The allowance covers the walks as well as the waiting. A walk that consults a cohort rather
   * than answering from held blocks can therefore outlast the whole allowance on a cold
   * responder, and the hold then ends mid-walk with the normal path producing today's refusal —
   * the right failure for a responder that is not converged.
   */
  private async runHold(request: FormationHoldRequest): Promise<void> {
    const waiter = new HoldWaiter();
    this.waiters.add(waiter);
    const startedMs = this.now();
    const endByMs = startedMs + this.holdMs;
    let holding = false;
    let clampReported = false;
    try {
      for (;;) {
        if (this.stopped || request.signal?.aborted) {
          this.reportEnd(request, holding, startedMs, 'abandoned');
          return;
        }
        const answer = await this.walk(request.token);
        if (answer === null || answer.status !== 'gaps') {
          this.reportEnd(request, holding, startedMs, answer?.status ?? 'undecided');
          return;
        }
        const waitUntilMs = this.boundFor(endByMs, answer.gaps, request.connectionOpenedAtMs);
        if (waitUntilMs < endByMs && !clampReported) {
          clampReported = true;
          log('%s: the token hold ends %dms early, at this connection\'s provisional-admission horizon',
            this.describe(request), endByMs - waitUntilMs);
        }
        const remainingMs = waitUntilMs - this.now();
        if (remainingMs <= 0) {
          this.reportEnd(request, holding, startedMs, `gaps: ${answer.gaps.join(', ')}`);
          return;
        }
        if (!holding) {
          holding = true;
          log('%s: holding for up to %dms (gaps: %s)',
            this.describe(request), waitUntilMs - startedMs, answer.gaps.join(', '));
        }
        await waiter.wait(this.scheduler, remainingMs, request.signal);
      }
    } finally {
      this.waiters.delete(waiter);
    }
  }

  /**
   * Whether this machine could answer the redemption right now, or `null` when the walk itself
   * failed. A throw here is a local read problem, not the joiner's doing, so it ends the hold and
   * lets the normal path report whatever it reports — the same posture the readiness probe takes
   * when its own reads throw.
   */
  private async walk(token: string): Promise<FormationReadyResponse | null> {
    try {
      return await decideFormationReadiness(this.reads, token, this.now());
    } catch (error) {
      log('deciding whether to hold %s failed — the normal path answers: %s',
        secretTag(token), describeThrown(error));
      return null;
    }
  }

  /**
   * When the current wait must end: the session's remaining allowance, and — only while the gap
   * is the invitation's own row — no later than this connection's token-hold horizon (see the
   * module doc's "A token hold is on a borrowed connection").
   *
   * Recomputed per wait rather than once per hold, because the walk advances: a session that
   * held for its token row and is now waiting for the strand row is on a connection the gate has
   * since admitted outright, and clamping it would cut a hold short on a connection that carries
   * no deadline at all.
   */
  private boundFor(endByMs: number, gaps: readonly FormationReadinessGap[], openedAtMs: number | undefined): number {
    if (openedAtMs === undefined || !gaps.includes('invitation-record')) {
      return endByMs;
    }
    return Math.min(endByMs, openedAtMs + this.tokenHorizonMs);
  }

  /** One line per hold that actually held, saying how long it ran and what ended it. */
  private reportEnd(request: FormationHoldRequest, holding: boolean, startedMs: number, outcome: string): void {
    if (holding) {
      log('%s: held %dms, ending with %s', this.describe(request), this.now() - startedMs, outcome);
    }
  }

  /** A held session as the logs name it: the listener's own label, plus the token's digest. */
  private describe(request: FormationHoldRequest): string {
    const tag = secretTag(request.token);
    return request.label === undefined ? `redemption ${tag}` : `${request.label} (token ${tag})`;
  }

  /**
   * Called synchronously by the store as each block lands, so it arms a timer and nothing more.
   * Only the first event of a window arms one; the rest join it. A node with nothing held pays
   * one set-size test per block, which is why the subscription can be taken for the node's whole
   * life rather than per hold.
   */
  private noteControlStorageChanged(): void {
    if (this.wakeTimer !== null || this.waiters.size === 0) {
      return;
    }
    this.wakeTimer = this.scheduler.setTimeout(() => {
      this.wakeTimer = null;
      this.waiters.forEach((waiter) => waiter.notify());
    }, HOLD_WAKE_DEBOUNCE_MS);
  }
}
