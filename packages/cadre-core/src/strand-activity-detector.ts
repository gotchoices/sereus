import debug from 'debug';
import type { CollectionChangeListener } from '@optimystic/db-core';
import { defaultTimeoutScheduler, type TimeoutScheduler } from './timeout-scheduler.js';
import { describeThrown } from './describe-thrown.js';

const log = debug('sereus:cadre:strand-activity');

/**
 * Detects that data this machine did not write landed on a strand it stores, so an always-on node
 * wakes the party's sleeping phones on its own rather than waiting for the program that embeds it
 * to report activity (docs/strands/hibernation.md → "Server fan-out").
 *
 * The signal is the strand node's storage-wide change feed, `storageRepo.onAnyCollectionChange` —
 * the same feed `strand-first-sync-gate.ts` and `peer-join-backfill.ts` subscribe to. Each strand
 * runs its own libp2p node with its own storage, so one subscription names one strand with no
 * lookup, and it needs neither an app schema nor Quereus: a STORAGE REPLICA, a strand this machine
 * stores and serves with no app attached, has a feed like any other. That is what rules out the
 * two alternatives — the Quereus plugin's adopted-commits callback and
 * `StrandDatabase.watchTables` both need an app schema, which a replica has none of.
 *
 * Optimystic emits an event from exactly three places, and all three mean new data: a consensus
 * commit this node applied (made here or by another machine whose cohort includes this node), a
 * pushed replica that ADVANCED a block's revision, and a pending revision this node held becoming
 * committed during a read. A catch-up push of revisions this node already holds advances nothing
 * and emits nothing, which is what keeps a reconnect from looking like activity. So no filtering on
 * the event's `tailId` is wanted here: `tailId` separates a commit from a push, not a local write
 * from a remote one.
 *
 * The feed carries no writer identity, so an arrival cannot be attributed to the party that wrote
 * it (`blocked/report-change-event-carries-no-writer-identity`). What this detector does exclude is
 * THIS MACHINE's own writes, through the in-flight marker in `strand-local-write.ts`.
 *
 * This module holds one strand's subscription and its coalescing window and nothing else — no
 * node, no database, no fan-out — so what it reports is decided by the window and the marker alone.
 */

/** One coalesced report that data this node did not write landed on a strand it stores. */
export interface StrandActivityDetected {
  readonly strandId: string;
  /** How many storage change events the window folded into this report. Diagnostics only. */
  readonly events: number;
}

export interface StrandActivityDetectorDeps {
  readonly strandId: string;
  /** The strand node's storage-wide change feed. */
  readonly subscribeStorageChanges: (listener: CollectionChangeListener) => () => void;
  /** Whether a write this machine is making on this strand is in flight right now. */
  readonly localWriteInFlight: () => boolean;
  /** Called from a timer, never from inside a commit. Throws are logged and dropped. */
  readonly onDetected: (detected: StrandActivityDetected) => void;
  readonly scheduler?: TimeoutScheduler;
  readonly coalesceMs?: number;
}

/**
 * How long one report waits for more events before it goes out. Long enough to fold the several
 * events of one multi-collection commit — a transaction that writes a table and its indexes
 * commits each collection as its own request, and the catch-all feed is never held, so they all
 * arrive within that commit's own call — and negligible against the wake's own budget, which is
 * tens of seconds.
 */
export const DEFAULT_STRAND_ACTIVITY_COALESCE_MS = 250;

/**
 * One strand's arrival detector: subscribes to the strand node's storage change feed and reports
 * at most one coalesced {@link StrandActivityDetected} per {@link DEFAULT_STRAND_ACTIVITY_COALESCE_MS}.
 *
 * Armed when the strand's database is published rather than when its runtime is built, so a first
 * join's whole-store catch-up push — which advances every block and would otherwise produce a
 * report — arms nothing. Disarmed when the runtime is released, so a hibernating strand leaves no
 * listener on a stopped node; a resume builds a fresh detector.
 */
export class StrandActivityDetector {
  private readonly scheduler: TimeoutScheduler;
  private readonly coalesceMs: number;
  private readonly onStorageChange: CollectionChangeListener;
  private unsubscribe: (() => void) | undefined;
  /** Set while a coalescing window is open. */
  private window: unknown;
  /** Events the open window has folded in. */
  private events = 0;
  /** Of those, how many arrived while no write of this machine's was in flight. */
  private arrivals = 0;
  private armed = false;
  private stopped = false;

  constructor(private readonly deps: StrandActivityDetectorDeps) {
    this.scheduler = deps.scheduler ?? defaultTimeoutScheduler;
    this.coalesceMs = deps.coalesceMs ?? DEFAULT_STRAND_ACTIVITY_COALESCE_MS;
    this.onStorageChange = () => this.noteEvent();
  }

  /** Subscribe and begin reporting. Idempotent; never re-arms after {@link disarm}. */
  arm(): void {
    if (this.stopped || this.armed) return;
    this.armed = true;
    this.unsubscribe = this.deps.subscribeStorageChanges(this.onStorageChange);
    log('[%s] armed: an arrival this machine did not write is reported, coalesced over %dms',
      this.deps.strandId, this.coalesceMs);
  }

  /** Unsubscribe, cancel a pending window, report nothing afterwards. Idempotent. */
  disarm(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.cancelWindow();
  }

  /**
   * Called synchronously by the store as each change event is dispatched, so it does counter work
   * and arms a timer, and nothing else — no await, no read, no fan-out call. The same discipline
   * `PeerJoinBackfill.noteCommitted` documents.
   *
   * Whether a write of this machine's was in flight is recorded PER EVENT, at the moment the event
   * arrives: by the time the window closes the write has usually finished, so asking then would
   * mark every own-write event as remote.
   */
  private noteEvent(): void {
    if (this.stopped) return;
    this.events += 1;
    if (!this.deps.localWriteInFlight()) {
      this.arrivals += 1;
    }
    if (this.window === undefined) {
      this.window = this.scheduler.setTimeout(() => this.report(), this.coalesceMs);
    }
  }

  /**
   * One window's verdict. The window reports if AT LEAST ONE of its events arrived outside a write
   * of this machine's; a window every event of which fell inside one is this machine's own write
   * and is dropped. A mixed window reports, because a remote arrival must not be lost to a
   * membership write that happened to overlap it.
   */
  private report(): void {
    this.window = undefined;
    if (this.stopped) return;
    const events = this.events;
    const arrivals = this.arrivals;
    this.events = 0;
    this.arrivals = 0;
    if (arrivals === 0) {
      log('[%s] %d storage change event(s) all arrived inside this machine\'s own write; not activity',
        this.deps.strandId, events);
      return;
    }
    log('[%s] activity detected: %d storage change event(s), %d outside this machine\'s own writes',
      this.deps.strandId, events, arrivals);
    try {
      this.deps.onDetected({ strandId: this.deps.strandId, events });
    } catch (error) {
      // The handler runs on this timer, so a throw would otherwise reach the runtime's unhandled
      // path. The fan-out already guarantees the same for its own trigger.
      log('[%s] the detected-activity handler threw (dropped): %s', this.deps.strandId, describeThrown(error));
    }
  }

  private cancelWindow(): void {
    if (this.window !== undefined) {
      this.scheduler.clearTimeout(this.window);
      this.window = undefined;
    }
    this.events = 0;
    this.arrivals = 0;
  }
}
