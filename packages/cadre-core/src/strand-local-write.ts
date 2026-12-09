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
 * flight. That is what the counter here records.
 *
 * Every strand write cadre-core makes of its own accord goes through `execStrandTransaction` in
 * `strand-membership-writer.ts` — the one `db.exec` site for a strand in the package — so one
 * wrapper there marks all of them: membership reconciliation, the founder bootstrap, seats, peer
 * bindings, party-key rotation, revocations and invites alike. An APP's writes are deliberately
 * NOT marked: a node that both runs an app and holds push credentials triggering the fan-out on
 * its own app's write is exactly what `CadreNode.notifyStrandActivity` does today.
 *
 * The writers are handed a bare Quereus `Database` and no strand id — that is the whole of their
 * signature, membership rows and nothing else — so which strand a database belongs to is recorded
 * here instead, by `StrandDatabase` when it composes one, in the shape the Sereus Quereus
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
 * hibernation timers the check-in is the backstop). Revisit if a machine ever writes a strand
 * continuously: the fix is to match the feed's action ids against the ids of this machine's own
 * writes, which needs the upstream change named above.
 */

/** Which strand each live strand composition belongs to, by its `Database`. */
const strandOfDatabase = new WeakMap<Database, string>();

/** How many writes this machine is making on each strand right now; absent means none. */
const writesInFlight = new Map<string, number>();

/**
 * Record that `db` is strand `strandId`'s database, so a write through it can be marked.
 * Called by `StrandDatabase` as it composes the database. The entry dies with the `Database`.
 */
export function bindStrandDatabase(db: Database, strandId: string): void {
  strandOfDatabase.set(db, strandId);
}

/**
 * Run `body` marked as a write this machine is making on `db`'s strand, so a storage change event
 * arriving while it runs is attributed to this machine rather than reported as activity.
 *
 * A `db` bound to no strand (a test double, a database composed outside `StrandDatabase`) runs
 * `body` unmarked: a missing binding must not swallow the body, and over-reporting activity is the
 * safe direction.
 */
export async function inLocalStrandWrite<T>(db: Database, body: () => Promise<T>): Promise<T> {
  const strandId = strandOfDatabase.get(db);
  if (strandId === undefined) {
    log('a strand write ran on a database bound to no strand; not marked as local');
    return body();
  }
  writesInFlight.set(strandId, (writesInFlight.get(strandId) ?? 0) + 1);
  try {
    return await body();
  } finally {
    const remaining = (writesInFlight.get(strandId) ?? 1) - 1;
    if (remaining > 0) {
      writesInFlight.set(strandId, remaining);
    } else {
      writesInFlight.delete(strandId);
    }
  }
}

/** Whether this machine is making a write on `strandId` right now. */
export function localStrandWriteInFlight(strandId: string): boolean {
  return (writesInFlight.get(strandId) ?? 0) > 0;
}
