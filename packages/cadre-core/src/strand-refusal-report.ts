/**
 * What a closed strand says when it refuses a peer, and the de-duplication that keeps a
 * peer which keeps dialling from burying the rest of the log.
 *
 * The refusal happens at the per-stream gate (`StrandRevocationEnforcer.authorizeStream`),
 * which runs once per STREAM, and Optimystic opens one per request — so a peer this
 * machine will not serve is refused as often as it retries, and a line per refusal would
 * crowd out everything else the strand logs. A refusal is therefore reported once per
 * (peer id, {@link StrandRefusal}) pair, again when the refusal CHANGES (an unclaimed peer
 * that later turns up in the deny set is news, and so is learning that the refused peer is
 * one of this party's own machines), and again after
 * {@link STRAND_REFUSAL_REPORT_COOL_OFF_MS} so a standing refusal stays visible.
 *
 * In memory and session-scoped: the enforcer clears it on stop, so a quiesce → resume
 * reports afresh rather than staying quiet about a refusal that is still happening.
 *
 * NOTE: this is the THIRD store of the TTL-with-caps shape, after `StrandAdmissionGrants`
 * and `DelegateAdmissionStore`, whose own NOTE named a third as the point to extract a
 * shared base. `size`, `clear`, `prune` and `evictAtCap` are the same code again here; the
 * two differences this class has — no per-key cap, and a read that latches rather than
 * answering a verdict — are in the members a base would NOT own. Ticket
 * `debt-ttl-with-caps-store-copied-three-times`.
 */

/** Why a closed strand's per-stream gate refused a peer. */
export type StrandRefusalVerdict =
  /** The peer is in the deny set: a binding under a member key with no live `Strand.Member` row. */
  | 'revoked'
  /** This machine has read its membership rows and holds no claim for the peer. */
  | 'unclaimed';

/** What one refusal said — and so the identity a report is de-duplicated on. */
export interface StrandRefusal {
  verdict: StrandRefusalVerdict;
  /** Whether this party's own control database names the peer as a machine of this strand. */
  partyMachine: boolean;
}

/**
 * One reported refusal of a machine this party itself names for the strand, as the
 * enforcer hands it to its embedder.
 */
export interface StrandPartyMachineRefusal {
  /** The refused machine's peer id in the strand's network. */
  peerId: string;
  verdict: StrandRefusalVerdict;
}

/** {@link StrandPartyMachineRefusal} with the strand it happened on, as `CadreNode` emits it. */
export interface StrandPartyMachineRefusalEvent extends StrandPartyMachineRefusal {
  strandId: string;
}

/**
 * How long one (peer id, refusal) pair stays reported before it is reported again. The
 * same magnitude as `DEFAULT_REVOCATION_BACKSTOP_MS`, so a refusal that outlives a
 * snapshot refresh is said again beside the refreshed snapshot rather than once at the
 * start of an outage nobody was watching for.
 */
export const STRAND_REFUSAL_REPORT_COOL_OFF_MS = 5 * 60_000;

/**
 * Cap on remembered reports, so a peer cycling fresh peer ids cannot grow the map. At the
 * cap the longest-ago report is dropped, which costs only an extra log line if that peer
 * is refused again.
 */
export const MAX_STRAND_REFUSAL_REPORTS = 64;

interface RememberedReport extends StrandRefusal {
  /** Epoch ms the report was made at. */
  reportedAt: number;
}

/**
 * Which refusals this machine has already reported for one strand. Built per enforcer and
 * cleared with it.
 */
export class StrandRefusalReports {
  private readonly reported = new Map<string, RememberedReport>();

  constructor(private readonly coolOffMs: number = STRAND_REFUSAL_REPORT_COOL_OFF_MS) {}

  /** Number of remembered reports — test/diagnostic surface. */
  get size(): number {
    return this.reported.size;
  }

  /**
   * Should `peerId`'s refusal be reported now? True once per (peer id, refusal) pair per
   * cool-off, and at once when the refusal differs from the last one reported for the peer.
   *
   * RECORDS the report it answers true for, so a caller must report every refusal it is
   * told to — asking twice is not the same as asking once.
   */
  shouldReport(peerId: string, refusal: StrandRefusal, now: number = Date.now()): boolean {
    this.prune(now);
    const previous = this.reported.get(peerId);
    if (previous?.verdict === refusal.verdict && previous.partyMachine === refusal.partyMachine) {
      return false;
    }
    if (previous === undefined) {
      this.evictAtCap();
    }
    this.reported.set(peerId, { ...refusal, reportedAt: now });
    return true;
  }

  /** Forget every report, so the next refusal of each peer is reported again. */
  clear(): void {
    this.reported.clear();
  }

  /** Drop every report whose cool-off has run out; they can no longer suppress anything. */
  private prune(now: number): void {
    for (const [peerId, report] of this.reported) {
      if (report.reportedAt + this.coolOffMs <= now) {
        this.reported.delete(peerId);
      }
    }
  }

  /**
   * At the cap, drop the longest-ago report to make room for the insert the caller is about
   * to do. Scanned rather than taken from the head of the map: a re-report overwrites its
   * entry in place, so insertion order is not report order.
   */
  private evictAtCap(): void {
    if (this.reported.size < MAX_STRAND_REFUSAL_REPORTS) {
      return;
    }
    let victim: string | undefined;
    let oldest = Number.POSITIVE_INFINITY;
    for (const [peerId, report] of this.reported) {
      if (report.reportedAt < oldest) {
        oldest = report.reportedAt;
        victim = peerId;
      }
    }
    if (victim !== undefined) {
      this.reported.delete(victim);
    }
  }
}
