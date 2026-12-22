/**
 * Doubles shared by the record-arrival hold's own spec (`formation-hold.spec.ts`) and the
 * listener-level proof in `strand-formation-protocol.spec.ts`.
 *
 * Three pieces: a clock whose timers fire only when the test advances it (so a hold woken by the
 * store feed can be told apart from one that ran out its allowance), the readiness reads over a
 * mutable record of what this machine is pretending to hold, and a {@link FormationHold} over
 * both with the store feed under the test's hand.
 */
import { FormationHold } from '../src/formation-hold.js';
import type { FormationReadinessReads, HostStrandRuntimeKind } from '../src/formation-readiness-protocol.js';
import type { TimeoutScheduler } from '../src/timeout-scheduler.js';

/** An arbitrary fixed epoch, so every assertion about the clock reads as a delta. */
export const T0 = 1_700_000_000_000;

/** Let every promise chain started by a fired timer run to completion. */
export const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** A clock whose timers fire only when the test advances it. */
export function manualClock(): {
  now: () => number;
  scheduler: TimeoutScheduler;
  advance: (ms: number) => Promise<void>;
} {
  let now = T0;
  let nextHandle = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const fireEarliest = async (until: number): Promise<boolean> => {
    let earliest: [number, { at: number; fn: () => void }] | undefined;
    for (const entry of timers) {
      if (entry[1].at <= until && (!earliest || entry[1].at < earliest[1].at)) earliest = entry;
    }
    if (!earliest) return false;
    timers.delete(earliest[0]);
    now = Math.max(now, earliest[1].at);
    earliest[1].fn();
    await settle();
    return true;
  };
  return {
    now: () => now,
    scheduler: {
      setTimeout: (fn, ms) => {
        const handle = nextHandle++;
        timers.set(handle, { at: now + ms, fn });
        return handle;
      },
      clearTimeout: (handle) => { timers.delete(handle as number); },
    },
    advance: async (ms) => {
      const until = now + ms;
      while (await fireEarliest(until)) { /* fire every timer due by `until` */ }
      now = until;
    },
  };
}

/** What a machine is pretending to hold, as a test flips it between readiness walks. */
export interface HeldRecords {
  /** The `FormationInvite` row: absent is the `invitation-record` gap (`token-unknown`). */
  invite: boolean;
  /** The control database's starting blocks: absent is the `control-database` gap. */
  controlGenesis: boolean;
  /** The bound host `Strand` row: absent is the `strand-record` gap (`host-strand-unknown`). */
  strand: boolean;
  /** This party's `StrandPartyKey` for it: absent is the `membership-key` gap. */
  partyKey: boolean;
  /** How this machine's runtime for the host strand stands. */
  runtime: HostStrandRuntimeKind;
}

/** Everything present, so a walk over it answers `answerable`: flip one field per case. */
export function allRecordsHeld(): HeldRecords {
  return { invite: true, controlGenesis: true, strand: true, partyKey: true, runtime: 'live' };
}

/**
 * The readiness reads over `records`, plus a count of how many walks they served — which is
 * what says whether a hold re-walked on a wake or only at its bound.
 *
 * Shapes the invitation as a bound, never-expiring, unmetered one into a CLOSED host strand, so
 * every gap the hold covers is reachable by flipping one field of {@link HeldRecords}.
 */
export function stubReadinessReads(records: HeldRecords): { reads: FormationReadinessReads; walks: () => number } {
  let walks = 0;
  return {
    walks: () => walks,
    reads: {
      readToken: async (token) => {
        walks++;
        return {
          token,
          invite: records.invite
            ? { sAppId: 'app', expiresAtMs: null, totalUses: null, strandId: 'host-strand', validationUrl: null }
            : null,
          usesRecorded: null
        };
      },
      holdsControlGenesis: async () => records.controlGenesis,
      resolveStrand: async () => records.strand
        ? { kind: 'bound', strandId: 'host-strand', strandType: 'c', strandStampId: 'stamp', memberPrivateKey: 'secret' }
        : { kind: 'missing', strandId: 'host-strand' },
      // The stub invitation carries no `ValidationUrl`, so the walk never asks this.
      holdsApprovalKey: async () => true,
      holdsMembershipKey: async () => records.partyKey,
      hostStrandRuntime: () => records.runtime
    }
  };
}

/** A {@link FormationHold} over `records`, on a hand-cranked clock, with the store feed by hand. */
export function holdHarness(records: HeldRecords, maxHolds?: number): {
  hold: FormationHold;
  clock: ReturnType<typeof manualClock>;
  walks: () => number;
  /** Fire the control store's change feed, as a block landing here does. */
  landRecord: () => void;
} {
  const clock = manualClock();
  const { reads, walks } = stubReadinessReads(records);
  const listeners: Array<() => void> = [];
  const hold = new FormationHold({
    reads,
    subscribeStorageChanges: (onChange) => {
      listeners.push(onChange);
      return () => { listeners.splice(listeners.indexOf(onChange), 1); };
    },
    scheduler: clock.scheduler,
    now: clock.now,
    ...(maxHolds === undefined ? {} : { maxHolds })
  });
  return { hold, clock, walks, landRecord: () => listeners.forEach((onChange) => onChange()) };
}
