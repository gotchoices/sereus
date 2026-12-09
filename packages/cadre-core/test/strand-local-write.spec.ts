import { describe, it, expect } from 'vitest';
import type { Database } from '@quereus/quereus';
import { StrandLocalWrites, bindStrandWrites, inLocalStrandWrite } from '../src/strand-local-write.js';

/**
 * **What this protects: one machine's strand writes are invisible to another machine's arrival
 * detector.** The marker exists so a node does not wake the party's phones for its own membership
 * write; if it were shared between nodes it would do the opposite harm — one node's write would
 * silence the other node's detector for exactly the commit it exists to report, and the symptom is
 * a wake that simply never arrives.
 *
 * Two nodes holding the same strand in one process is the normal shape of every integration
 * scenario, so the marker is per strand RUNTIME and the binding is per `Database`. The databases
 * here are opaque tokens: `inLocalStrandWrite` only ever uses them as the key its marker is bound
 * under, so nothing of Quereus is needed to pin that.
 */

/** A stand-in for one runtime's composed database; only its identity is read. */
function databaseToken(): Database {
  return {} as Database;
}

describe('strand local-write marker', () => {
  it('marks only the runtime whose database the write ran through', async () => {
    const [dbA, dbB] = [databaseToken(), databaseToken()];
    const [writesA, writesB] = [new StrandLocalWrites(), new StrandLocalWrites()];
    bindStrandWrites(dbA, writesA);
    bindStrandWrites(dbB, writesB);

    let seen: { a: boolean; b: boolean } | undefined;
    await inLocalStrandWrite(dbA, async () => {
      seen = { a: writesA.active, b: writesB.active };
    });

    // Node A writing: A's own detector must drop the change events, B's must still report them.
    expect(seen).toEqual({ a: true, b: false });
    // And the mark is released, so a later arrival on A reports too.
    expect(writesA.active).toBe(false);
  });

  it('releases the mark when the write is refused', async () => {
    const db = databaseToken();
    const writes = new StrandLocalWrites();
    bindStrandWrites(db, writes);

    // Membership writes are refused routinely (a busy offline queue, someone else's open
    // transaction). A mark left behind by one would make the strand permanently undetectable on
    // this machine, which no later arrival could recover from.
    await expect(inLocalStrandWrite(db, () => Promise.reject(new Error('refused')))).rejects.toThrow('refused');
    expect(writes.active).toBe(false);
  });
});
