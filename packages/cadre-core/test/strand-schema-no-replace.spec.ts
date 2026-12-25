import { describe, it } from 'vitest';
import {
  cancelInvite,
  consumeInvite,
  issueInvite,
  registerMemberPeer,
  removeMemberPeer,
} from '../src/strand-membership-writer.js';
import { expectNoStoredRowReplaceable } from './replace-stored-rows.js';
import { freshKeyPair, openStrand } from './strand-spec-helpers.js';

/**
 * No table of the strand schema lets `insert or replace` remove a stored row, whichever unique key
 * the new row shares with it. The tables and their keys are read from the applied schema, so a
 * `unique` column added later is covered without an edit here, and a table added later fails the
 * sweep until a row is stored in it below.
 */
describe('insert or replace over the strand schema', () => {
  it('refuses to replace a stored row of any table, by its primary key or by any other unique key', async () => {
    const { db, founder } = await openStrand('c');
    await db.exec('insert into Strand.AppSchemaVersion (Version) values (1)');
    await registerMemberPeer(db, { memberKeyPair: founder, peerId: 'peer-kept' });
    await registerMemberPeer(db, { memberKeyPair: founder, peerId: 'peer-cleared' });
    await removeMemberPeer(db, { memberKeyPair: founder, peerId: 'peer-cleared' });
    await consumeInvite(db, { ...await issueInvite(db, { managerKeyPair: founder }), memberKey: freshKeyPair().publicKeyB64 });
    const { inviteKey } = await issueInvite(db, { managerKeyPair: founder });
    await cancelInvite(db, { managerKeyPair: founder, inviteKey });

    await expectNoStoredRowReplaceable(db, 'Strand');
  });
});
