import { describe, it, expect, beforeEach } from 'vitest';
import type { CollectionChangeEvent, CollectionChangeListener } from '@optimystic/db-core';
import { StrandActivityDetector, DEFAULT_STRAND_ACTIVITY_COALESCE_MS } from '../src/strand-activity-detector.js';
import type { StrandActivityDetected } from '../src/strand-activity-detector.js';
import type { TimeoutScheduler } from '../src/timeout-scheduler.js';

/**
 * **What this protects: what the arrival detector reports and what it drops.** Those two
 * decisions are the whole of the module, and both are invisible from outside it — a dropped
 * report looks exactly like a strand with nothing happening on it, and a report sent for this
 * machine's own membership write wakes the party's phones for nothing.
 *
 * The three cases: a multi-collection commit's several events fold into one report; a window
 * every event of which arrived inside one of this machine's own writes reports nothing, while a
 * window with one event outside one reports; and a disarm with a window still pending stays
 * silent. The storage feed and the clock are fakes, so nothing here waits on a real timer and no
 * libp2p node or database is built.
 *
 * Deliberately NOT tested here: that `StrandInstanceManager` builds the detector, arms it at the
 * publish and disarms it on release, and that the launch config and the event type carry the
 * report. A type and a read of `buildStrandRuntime` settle those; the end-to-end proof that a
 * detected arrival wakes a sleeping member is the `strand-activity-wakes-hibernating-member`
 * scenario.
 */

/** Hand-cranked timers; `advance` fires what falls due, in order. */
function virtualClock(): { scheduler: TimeoutScheduler; advance(ms: number): void } {
  let now = 0;
  let nextId = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const nextDue = (until: number): [number, { at: number; fn: () => void }] | undefined =>
    [...timers.entries()]
      .filter(([, timer]) => timer.at <= until)
      .sort(([idA, a], [idB, b]) => a.at - b.at || idA - idB)[0];
  return {
    scheduler: {
      setTimeout: (fn, ms) => {
        timers.set(++nextId, { at: now + ms, fn });
        return nextId;
      },
      clearTimeout: (handle) => { timers.delete(handle as number); },
    },
    advance(ms) {
      const until = now + ms;
      for (let due = nextDue(until); due; due = nextDue(until)) {
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = until;
    },
  };
}

/**
 * A stand-in for `storageRepo.onAnyCollectionChange`. The detector reads nothing off the event —
 * every emit from Optimystic's three sites means new data — so one shape serves for all of them.
 */
function fakeStorageFeed() {
  const listeners = new Set<CollectionChangeListener>();
  let rev = 0;
  return {
    subscribe: (listener: CollectionChangeListener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    get subscribed() { return listeners.size; },
    /** One change event, as a commit or a push would raise it. */
    emit(collectionId = 'col'): void {
      const event: CollectionChangeEvent = {
        collectionId, blockIds: [`b-${++rev}`], actionId: `tx-${rev}`, rev
      };
      listeners.forEach((listener) => listener(event));
    }
  };
}

describe('StrandActivityDetector', () => {
  let feed: ReturnType<typeof fakeStorageFeed>;
  let clock: ReturnType<typeof virtualClock>;
  let reports: StrandActivityDetected[];
  let localWrite: boolean;

  function build(): StrandActivityDetector {
    return new StrandActivityDetector({
      strandId: 's-1',
      subscribeStorageChanges: feed.subscribe,
      localWriteInFlight: () => localWrite,
      onDetected: (detected) => { reports.push(detected); },
      scheduler: clock.scheduler
    });
  }

  beforeEach(() => {
    feed = fakeStorageFeed();
    clock = virtualClock();
    reports = [];
    localWrite = false;
  });

  it('folds one commit\'s several collection events into a single report', () => {
    const detector = build();

    // Before arming it is subscribed to nothing, which is what keeps a first join's whole-store
    // catch-up push — every block of it advancing a revision — from being reported as activity.
    feed.emit();
    expect(feed.subscribed).toBe(0);

    detector.arm();

    // A transaction that writes a table and its indexes commits each collection as its own
    // request, and the catch-all feed is never held, so the events arrive together.
    feed.emit('App.Data');
    feed.emit('App.Data/index/_uniq_1');
    feed.emit('App.Data/index/_uniq_2');
    expect(reports).toEqual([]);

    clock.advance(DEFAULT_STRAND_ACTIVITY_COALESCE_MS);

    expect(reports).toEqual([{ strandId: 's-1', events: 3 }]);

    // The window is spent: a later arrival starts a new one and is counted on its own.
    feed.emit();
    clock.advance(DEFAULT_STRAND_ACTIVITY_COALESCE_MS);
    expect(reports).toEqual([{ strandId: 's-1', events: 3 }, { strandId: 's-1', events: 1 }]);
    detector.disarm();
  });

  // NOTE: accepted tradeoff — this is the ONLY coverage of the in-flight write marker, and
  // deliberately so. Reaching it end-to-end takes a CLOSED strand, because only a closed strand's
  // replica writes membership rows at launch; that path has a flake history, and the scenario it
  // would be added to (`strand-activity-wakes-hibernating-member`) proves a different thing — the
  // detector's arming point. A second test of one behaviour at ten times the cost was weighed by
  // `review/strand-activity-detector-scenario` and declined. Revisit if the marker's own shape
  // changes (a per-arrival match against the write rather than "a write is in flight"), or if a
  // closed-strand always-on scenario lands for other reasons and the assertion is nearly free.
  it('drops a window written entirely by this machine, and reports a mixed one', () => {
    const detector = build();
    detector.arm();

    // This machine's own membership write: every event of the window arrives inside it.
    localWrite = true;
    feed.emit();
    feed.emit();
    localWrite = false;
    clock.advance(DEFAULT_STRAND_ACTIVITY_COALESCE_MS);
    expect(reports).toEqual([]);

    // A remote arrival landing in the same window as one of this machine's writes still reports:
    // losing it would cost the party's phones a wake they cannot get back.
    localWrite = true;
    feed.emit();
    localWrite = false;
    feed.emit();
    clock.advance(DEFAULT_STRAND_ACTIVITY_COALESCE_MS);
    expect(reports).toEqual([{ strandId: 's-1', events: 2 }]);
    detector.disarm();
  });

  it('reports nothing after disarm, with a window still pending', () => {
    const detector = build();
    detector.arm();
    feed.emit();

    detector.disarm();
    clock.advance(DEFAULT_STRAND_ACTIVITY_COALESCE_MS * 10);

    expect(reports).toEqual([]);
    // Unsubscribed, so the stopped node's feed holds no reference to a dead runtime's detector.
    expect(feed.subscribed).toBe(0);
    // An event that somehow still reaches the listener reports nothing either.
    feed.emit();
    clock.advance(DEFAULT_STRAND_ACTIVITY_COALESCE_MS);
    expect(reports).toEqual([]);
  });
});
