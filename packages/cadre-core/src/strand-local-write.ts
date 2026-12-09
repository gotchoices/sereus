import debug from 'debug';
import type { Database } from '@quereus/quereus';

const log = debug('sereus:cadre:strand-local-write');

/**
 * The marker that lets this machine tell its OWN strand writes apart from data arriving from
 * elsewhere.
 *
 * The strand node's storage change feed — what `strand-activity-detector.ts` listens to — fires
 * for every revision that lands, whether this machine committed it or another machine's commit or
 * push delivered it. The event carries no writer identity and none is reachable from this
 * repository (`blocked/report-change-event-carries-no-writer-identity`), so the only way to
 * exclude this machine's own writes is to know, at the instant an event arrives, that one is in
 * flight. That is what {@link StrandLocalWrites} records.
 *
 * Every strand write cadre-core makes of its own accord goes through `execStrandTransaction` in
 * `strand-membership-writer.ts` — the one strand write path in the package — so one wrapper there
 * marks all of them: membership reconciliation, the founder bootstrap, seats, peer bindings,
 * party-key rotation, revocations and invites alike. An APP's writes are deliberately NOT marked:
 * a node that both runs an app and holds push credentials triggering the fan-out on its own app's
 * write is exactly what `CadreNode.notifyStrandActivity` does today.
 *
 * ONE MARKER PER STRAND RUNTIME, not one per strand id. `StrandInstanceManager` owns a marker for
 * each strand it launches and hands the same object to that launch's database and to its detector,
 * so two nodes holding the same strand in one process — every integration scenario, and any
 * embedder that runs more than one `CadreNode` — cannot mask each other's arrivals. A process-wide
 * table keyed by strand id would: one node's membership write would be in flight for the other
 * node's detector too, and that detector would drop the very commit it exists to report.
 *
 * The writers are handed a bare Quereus `Database` and no strand id or marker — that is the whole
 * of their signature, membership rows and nothing else — so which marker a database belongs to is
 * recorded here, by `StrandDatabase` when it composes one, in the shape the Sereus Quereus
 * plugin's `offlineControllerOf` already uses for the same problem.
 *
 * NOTE: the founder bootstrap's empty-collection step (`createEmptyCollections`, which commits a
 * collection per declared table) does NOT go through `execStrandTransaction` and so is unmarked.
 * It is unreachable with a detector listening today: it runs only while the strand's `Strand.Header`
 * is absent, and the detector is armed only once the database is published, which for a machine
 * that stores the strand's blocks means the Header is held. If a founder bootstrap ever runs
 * against a published database with no Header, mark that step too — the cost until then is one
 * wake sent for this machine's own founding.
 *
 * NOTE: the marker is a counter, not a set of action ids, so it is coarse: a remote arrival that
 * lands inside the brief window of one of this machine's own membership writes is attributed to
 * the write and dropped. Accepted — the window is one `db.exec`, these writes happen at launch and
 * on membership change, and a dropped wake is recoverable (the next arrival reports, and under the
 * hibernation timers the check-in is the backstop). A write that never settles would blind the
 * detector for as long as it hangs, bounded by the runtime's own lifetime: the marker dies with
 * the runtime that owns it. Revisit if a machine ever writes a strand continuously: the fix is to
 * match the feed's action ids against the ids of this machine's own writes, which needs the
 * upstream change named above.
 */

/**
 * One strand runtime's in-flight write count: how many writes this machine is making through that
 * runtime's database right now. Created by `StrandInstanceManager` per launch, read by that
 * launch's `StrandActivityDetector`, and dropped with the runtime.
 */
export class StrandLocalWrites {
  private inFlight = 0;

  /** Whether a write this machine is making on this strand is in flight right now. */
  get active(): boolean {
    return this.inFlight > 0;
  }

  /** Run `body` marked as a write this machine is making. */
  async run<T>(body: () => Promise<T>): Promise<T> {
    this.inFlight += 1;
    try {
      return await body();
    } finally {
      this.inFlight -= 1;
    }
  }
}

/** Which runtime's marker each live strand composition writes through, by its `Database`. */
const writesOfDatabase = new WeakMap<Database, StrandLocalWrites>();

/**
 * Record that writes through `db` belong to `writes`, so a write through it can be marked.
 * Called by `StrandDatabase` as it composes the database. The entry dies with the `Database`.
 */
export function bindStrandWrites(db: Database, writes: StrandLocalWrites): void {
  writesOfDatabase.set(db, writes);
}

/**
 * Run `body` marked as a write this machine is making on `db`'s strand, so a storage change event
 * arriving while it runs is attributed to this machine rather than reported as activity.
 *
 * A `db` bound to no marker (a test double, a database composed outside `StrandDatabase`) runs
 * `body` unmarked: a missing binding must not swallow the body, and over-reporting activity is the
 * safe direction.
 */
export function inLocalStrandWrite<T>(db: Database, body: () => Promise<T>): Promise<T> {
  const writes = writesOfDatabase.get(db);
  if (writes === undefined) {
    log('a strand write ran on a database bound to no in-flight marker; not marked as local');
    return body();
  }
  return writes.run(body);
}
