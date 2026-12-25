import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import debug from 'debug';
import {
  generatePrivateKey,
  getPublicKey,
  sign as cryptoSign,
  randomBytes,
} from '@optimystic/quereus-plugin-crypto';
import type { Database } from '@quereus/quereus';
import { CadreNode } from '../src/cadre-node.js';
import { buildAuthorizationMessage } from '../src/control-database.js';
import type { ControlDatabase } from '../src/control-database.js';
import { expectConstraintFailure } from './control-constraint-helpers.js';
import { CONTROL_SCHEMA } from '../src/control-schema.js';
import { replaceOnce, writeSchemaFile } from '../../../test-harness/control-schema-releases.js';

/**
 * Escalation and destruction coverage for `CadreControl.OwnerKey`.
 *
 * Before this suite's fix the table had three holes, each measured against a real
 * control database:
 *   - the authorizer subquery read the POST-mutation row set, so a stranger could
 *     insert itself and name itself `context.OwnerKey` (and two strangers could seat
 *     each other in one transaction);
 *   - the constraint never named `delete`, so ANY owner row could be removed with no
 *     authorization at all — including the last one, which permanently bricks the
 *     party's control plane (every other CadreControl CHECK requires an OwnerKey row);
 *   - the bootstrap branch counted the post-image, so it was also true of an update
 *     that re-pointed the sole owner row, and of a same-transaction delete-then-insert
 *     swap of the sole owner.
 *
 * The authorizer set is now read from `committed.OwnerKey` (the PRE-transaction
 * snapshot), `delete` is authorized over a `'remove'`-scoped digest by a DIFFERENT
 * pre-existing owner, `update` is forbidden outright, and `MinOneOwner` floors the
 * table at one row.
 *
 * Every test boots its OWN `CadreNode` (empty bootstrap, a device) seeded
 * with one founding owner: these attacks mutate the owner set — one of them emptied it
 * pre-fix — so a shared database would leak state between probes.
 */

const log = debug('sereus:cadre:test:ownerkey-authz');

interface KeyPair {
  privateKey: string;
  publicKey: string;
}

function freshKeyPair(): KeyPair {
  const privateKey = generatePrivateKey('ed25519', 'base64url') as string;
  return {
    privateKey,
    publicKey: getPublicKey(privateKey, 'ed25519', 'base64url', 'base64url') as string,
  };
}

const freshStamp = (): string => randomBytes(256, 'base64url') as string;

/** ed25519-sign the raw canonical message bytes (no pre-hash), as the schema's verify expects. */
function signAs(kp: KeyPair, message: Uint8Array): string {
  return cryptoSign(message, kp.privateKey, 'ed25519', 'bytes', 'base64url', 'base64url') as string;
}

/** The enrollment message the insert branch binds for an unlabelled row: digest('CadreControl.OwnerKey', 'add', party_id(), new.Key, coalesce(new.Label, ''), new.StampId). */
const enrollMessage = (partyId: string, key: string, stampId: string): Uint8Array =>
  buildAuthorizationMessage('CadreControl.OwnerKey', 'add', partyId, [key, '', stampId]);

/** The removal message the delete branch binds: digest('CadreControl.OwnerKey', 'remove', party_id(), old.Key, old.StampId). */
const removeMessage = (partyId: string, key: string, stampId: string): Uint8Array =>
  buildAuthorizationMessage('CadreControl.OwnerKey', 'remove', partyId, [key, stampId]);

describe('OwnerKey self-authorization and unauthorized deletion', () => {
  let node: CadreNode;
  let db: ControlDatabase;
  let rawDb: Database;
  let founder: KeyPair;

  async function ownerKeys(): Promise<string[]> {
    const keys: string[] = [];
    for await (const row of rawDb.eval('select Key from CadreControl.OwnerKey')) {
      keys.push(String(row.Key));
    }
    return keys.sort();
  }

  async function stampIdOf(key: string): Promise<string> {
    const row = await rawDb.get('select StampId from CadreControl.OwnerKey where Key = ?', [key]);
    return String(row?.StampId);
  }

  /**
   * Stores the context pair as the row's `VouchOwner`/`VouchSig` (the owner-signed branch pins
   * them equal), so a genesis insert (both null) and a signed enrollment both ride their own
   * branch. `storedVouch` lets a case present a valid signature while storing something else.
   */
  function rawInsertOwnerKey(
    contextOwner: string | null,
    signature: string | null,
    key: string,
    stampId: string,
    storedVouch: { owner: string | null; sig: string | null } = { owner: contextOwner, sig: signature },
  ): Promise<void> {
    return rawDb.exec(
      `insert into CadreControl.OwnerKey (Key, StampId, VouchOwner, VouchSig)
         with context OwnerKey = ?, Signature = ?
         values (?, ?, ?, ?)`,
      [contextOwner, signature, key, stampId, storedVouch.owner, storedVouch.sig],
    );
  }

  function rawDeleteOwnerKey(
    contextOwner: string | null,
    signature: string | null,
    key: string,
  ): Promise<void> {
    return rawDb.exec(
      `delete from CadreControl.OwnerKey
         with context OwnerKey = ?, Signature = ?
         where Key = ?`,
      [contextOwner, signature, key],
    );
  }

  /**
   * Retire an OwnerKey stamp into `CadreControl.Revocation`. Every delete below rides in
   * a transaction alongside one of these: `RevocationRecorded` refuses a bare delete, and
   * keeping the tombstone present keeps each rejection test pinned to its ORIGINAL
   * constraint name instead of widening the accepted alternatives.
   *
   * Owner-signed over its OWN domain-tagged digest (`Revocation.Authorized`) — the
   * delete's `'CadreControl.OwnerKey'` `'remove'` signature does not satisfy it.
   */
  function tombstoneOwnerKeyStamp(ownerKey: string, stampId: string): Promise<void> {
    const signature = signAs(founder, buildAuthorizationMessage('CadreControl.Revocation', 'remove', node.partyId, ['OwnerKey', ownerKey, stampId]));
    return rawDb.exec(
      `insert into CadreControl.Revocation (TableName, RowKey, StampId, SignerKey, SignerSig)
         with context OwnerKey = ?, Signature = ?
         values ('OwnerKey', ?, ?, ?, ?)`,
      [founder.publicKey, signature, ownerKey, stampId, founder.publicKey, signature],
    );
  }

  function rawUpdateOwnerKey(fromKey: string, toKey: string): Promise<void> {
    return rawDb.exec(
      `update CadreControl.OwnerKey
         with context OwnerKey = null, Signature = null
         set Key = ?
         where Key = ?`,
      [toKey, fromKey],
    );
  }

  /** Run `statements` in one explicit transaction: commit on success, rollback on failure. */
  async function inTransaction(statements: () => Promise<void>): Promise<void> {
    await rawDb.beginTransaction();
    try {
      await statements();
      await rawDb.commit();
    } catch (error) {
      // A failed commit() already tore the transaction down, so rollback() throws
      // "no transaction active" — log it rather than masking the real cause.
      try {
        await rawDb.rollback();
      } catch (rollbackError) {
        log('Rollback after a rejected transaction was a no-op: %s', rollbackError);
      }
      throw error;
    }
  }

  /** Seat a second owner the legitimate way: the founder signs the new row. */
  async function enrollByFounder(newOwner: KeyPair): Promise<void> {
    const stamp = freshStamp();
    await rawInsertOwnerKey(
      founder.publicKey,
      signAs(founder, enrollMessage(node.partyId, newOwner.publicKey, stamp)),
      newOwner.publicKey,
      stamp,
    );
  }

  /** Boot a brand-new node onto a unique party, leaving its OwnerKey table empty. */
  async function bootFreshParty(schemaPath?: string): Promise<void> {
    node = new CadreNode({
      controlNetwork: {
        partyId: 'ownerkey-authz-' + Math.random().toString(36).slice(2),
        bootstrapNodes: [],
        ...(schemaPath === undefined ? {} : { schemaPath }),
      },
      nodeClass: 'device',
    });
    await node.start();

    const controlDb = node.getControlDatabase();
    expect(controlDb).not.toBeNull();
    db = controlDb!;
    rawDb = db.getDatabase();
  }

  beforeEach(async () => {
    founder = freshKeyPair();
    await bootFreshParty();
    expect(await db.ensureOwnerKey(founder.publicKey)).toBe(true);
  }, 60_000);

  afterEach(async () => {
    await node?.stop();
  });

  // ── Genesis / acceptance ───────────────────────────────────────────────────

  it('genesis: ensureOwnerKey seats the founder on a fresh party', async () => {
    // The bootstrap branch now requires an EMPTY pre-transaction owner set, so this also
    // proves the tightened branch did not break the only production writer.
    expect(await ownerKeys()).toEqual([founder.publicKey]);
    expect((await stampIdOf(founder.publicKey)).length).toBeGreaterThan(0);
  }, 60_000);

  it('genesis: the founding transaction may seat more than one unsigned key', async () => {
    // Pins the semantics of the tightened bootstrap branch, which now tests the
    // PRE-transaction count rather than the post-image: on a party that had no owner, EVERY
    // row inserted in that one transaction rides the branch. Not an escalation — whoever
    // writes the founding transaction already owns the party outright, so a co-founder row
    // grants nothing a single row would not. Every LATER enrollment needs a signature.
    await node.stop();
    await bootFreshParty();   // discard the beforeEach party: this one must start ownerless

    const coFounder = freshKeyPair();
    await inTransaction(async () => {
      await rawInsertOwnerKey(null, null, founder.publicKey, freshStamp());
      await rawInsertOwnerKey(null, null, coFounder.publicKey, freshStamp());
    });

    expect(await ownerKeys()).toEqual([founder.publicKey, coFounder.publicKey].sort());
  }, 60_000);

  it('rejects: founding again a party whose every owner was removed', async () => {
    // Two machines that cannot reach each other can still remove each other's owner key, and one
    // machine cannot build what they converge to: no owner row, only retired stamps. The schema
    // here differs from the shipped one in accepting an unsigned tombstone, to seat that state.
    await node.stop();
    const dir = await mkdtemp(join(tmpdir(), 'ownerless-party-'));
    try {
      const signedTombstone = "constraint Authorized check on insert (\n            exists (select 1 from OwnerKey A where A.Key = context.OwnerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId) and verify(digest('CadreControl.Revocation', 'remove'";
      const unsigned = replaceOnce(CONTROL_SCHEMA, signedTombstone, signedTombstone.replace('exists (', 'true or exists ('));
      await bootFreshParty(await writeSchemaFile(dir, 'unsigned-tombstones', unsigned));
      await tombstoneOwnerKeyStamp(founder.publicKey, freshStamp());

      await expect(db.ensureOwnerKey(founder.publicKey)).rejects.toThrow(/Cannot found party .* again/);
      await expectConstraintFailure(rawInsertOwnerKey(null, null, founder.publicKey, freshStamp()), 'Authorized');
      expect(await ownerKeys()).toEqual([]);
    } finally {
      await node.stop();
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('accepts: a pre-existing owner enrolls a second owner with a row-bound signature', async () => {
    const second = freshKeyPair();
    await enrollByFounder(second);

    expect(await ownerKeys()).toEqual([founder.publicKey, second.publicKey].sort());
    // The approval is stored on the row, pinned to the verified context pair, so a reader can
    // later re-check who approved this owner (the anchor extension builds on it).
    const row = await rawDb.get('select VouchOwner, VouchSig, VouchUsage from CadreControl.OwnerKey where Key = ?', [second.publicKey]);
    expect(row?.VouchOwner).toBe(founder.publicKey);
    expect(typeof row?.VouchSig).toBe('string');
    expect(row?.VouchUsage).toBeNull();
  }, 60_000);

  it('rejects: an owner-signed add that stores no VouchOwner/VouchSig (the pin is null-safe)', async () => {
    // A valid founder signature in context, nothing stored on the row. A bare
    // `new.VouchOwner = context.OwnerKey` would evaluate to null and PASS (a null CHECK is not
    // a violation), leaving a signed owner row with no stored approval; the schema compares
    // through coalesce so the pin holds.
    const before = await ownerKeys();
    const second = freshKeyPair();
    const stamp = freshStamp();

    await expectConstraintFailure(
      rawInsertOwnerKey(
        founder.publicKey,
        signAs(founder, enrollMessage(node.partyId, second.publicKey, stamp)),
        second.publicKey,
        stamp,
        { owner: null, sig: null },
      ),
      'Authorized',
    );
    expect(await ownerKeys()).toEqual(before);
  }, 60_000);

  it('accepts: an owner enrolled by the founder can itself enroll a third owner', async () => {
    // The rule is "any owner that existed before this transaction", not "the founder" —
    // authority is transitive across transactions even though it never is within one.
    const second = freshKeyPair();
    await enrollByFounder(second);

    const third = freshKeyPair();
    const stamp = freshStamp();
    await rawInsertOwnerKey(
      second.publicKey,
      signAs(second, enrollMessage(node.partyId, third.publicKey, stamp)),
      third.publicKey,
      stamp,
    );

    expect(await ownerKeys()).toEqual([founder.publicKey, second.publicKey, third.publicKey].sort());
  }, 60_000);

  it('accepts: a pre-existing owner removes ANOTHER owner with a remove-scoped signature', async () => {
    const second = freshKeyPair();
    await enrollByFounder(second);
    const stamp = await stampIdOf(second.publicKey);

    await inTransaction(async () => {
      await rawDeleteOwnerKey(
        founder.publicKey,
        signAs(founder, removeMessage(node.partyId, second.publicKey, stamp)),
        second.publicKey,
      );
      await tombstoneOwnerKeyStamp(second.publicKey, stamp);
    });

    expect(await ownerKeys()).toEqual([founder.publicKey]);
  }, 60_000);

  // ── Negative control ───────────────────────────────────────────────────────

  it('negative control: a garbage signature from a REAL owner is rejected', async () => {
    // Guards against a future regression that disables the constraint outright: this
    // insert differs from the accepted enrollment above ONLY in the signature bytes, so a
    // pass here would mean `verify` is no longer evaluated.
    const before = await ownerKeys();
    const target = freshKeyPair();

    await expectConstraintFailure(
      rawInsertOwnerKey(founder.publicKey, randomBytes(64, 'base64url') as string, target.publicKey, freshStamp()),
      'Authorized',
    );
    expect(await ownerKeys()).toEqual(before);
  }, 60_000);

  // ── Self-authorization (the deferred-subquery hole) ────────────────────────

  it('rejects: a stranger enrolling itself by signing its own row', async () => {
    // Pre-fix this was ACCEPTED — the deferred CHECK saw the row being inserted, so
    // `exists (select 1 from OwnerKey A where A.Key = context.OwnerKey ...)` matched the
    // attacker's own in-flight row.
    const before = await ownerKeys();
    const attacker = freshKeyPair();
    const stamp = freshStamp();

    await expectConstraintFailure(
      rawInsertOwnerKey(
        attacker.publicKey,
        signAs(attacker, enrollMessage(node.partyId, attacker.publicKey, stamp)),
        attacker.publicKey,
        stamp,
      ),
      'Authorized',
    );
    expect(await ownerKeys()).toEqual(before);
  }, 60_000);

  it('rejects: two strangers seating each other in ONE transaction (mutual promotion)', async () => {
    const before = await ownerKeys();
    const a = freshKeyPair();
    const b = freshKeyPair();
    const stampA = freshStamp();
    const stampB = freshStamp();

    await expectConstraintFailure(
      inTransaction(async () => {
        // B "authorizes" A ...
        await rawInsertOwnerKey(b.publicKey, signAs(b, enrollMessage(node.partyId, a.publicKey, stampA)), a.publicKey, stampA);
        // ... and A "authorizes" B, in the same transaction.
        await rawInsertOwnerKey(a.publicKey, signAs(a, enrollMessage(node.partyId, b.publicKey, stampB)), b.publicKey, stampB);
      }),
      'Authorized',
    );
    expect(await ownerKeys()).toEqual(before);
  }, 60_000);

  // ── Unauthorized deletion (delete was uncovered) ───────────────────────────

  it('rejects: an unsigned delete of one owner while two exist', async () => {
    const second = freshKeyPair();
    await enrollByFounder(second);
    const before = await ownerKeys();
    const stamp = await stampIdOf(second.publicKey);

    // The tombstone rides along so `RevocationRecorded` is satisfied and the ONLY
    // failing constraint is the authorization one — the assertion stays pinned to it.
    await expectConstraintFailure(
      inTransaction(async () => {
        await rawDeleteOwnerKey(null, null, second.publicKey);
        await tombstoneOwnerKeyStamp(second.publicKey, stamp);
      }),
      'Authorized',
    );
    expect(await ownerKeys()).toEqual(before);
  }, 60_000);

  it('rejects: an unsigned delete of the LAST owner (would brick the control plane)', async () => {
    const before = await ownerKeys();
    const stamp = await stampIdOf(founder.publicKey);

    // Two constraints are violated at once here (unsigned AND last-row), and the deferred
    // queue does not promise which reports first — either name proves the intended block.
    await expectConstraintFailure(
      inTransaction(async () => {
        await rawDeleteOwnerKey(null, null, founder.publicKey);
        await tombstoneOwnerKeyStamp(founder.publicKey, stamp);
      }),
      'MinOneOwner',
      'Authorized',
    );
    expect(await ownerKeys()).toEqual(before);
  }, 60_000);

  it('rejects: a signed mutual removal that would EMPTY the table (MinOneOwner floor)', async () => {
    // Both removals are individually authorized — each owner existed before the
    // transaction and signs the OTHER's remove digest — so only the minimum-one-owner
    // floor stands between the party and a permanently unauthorizable control database.
    const second = freshKeyPair();
    await enrollByFounder(second);
    const before = await ownerKeys();
    const founderStamp = await stampIdOf(founder.publicKey);
    const secondStamp = await stampIdOf(second.publicKey);

    await expectConstraintFailure(
      inTransaction(async () => {
        await rawDeleteOwnerKey(
          founder.publicKey,
          signAs(founder, removeMessage(node.partyId, second.publicKey, secondStamp)),
          second.publicKey,
        );
        await rawDeleteOwnerKey(
          second.publicKey,
          signAs(second, removeMessage(node.partyId, founder.publicKey, founderStamp)),
          founder.publicKey,
        );
        await tombstoneOwnerKeyStamp(second.publicKey, secondStamp);
        await tombstoneOwnerKeyStamp(founder.publicKey, founderStamp);
      }),
      'MinOneOwner',
    );
    expect(await ownerKeys()).toEqual(before);
  }, 60_000);

  it('rejects: an owner signing its OWN removal (no self-resignation path)', async () => {
    const second = freshKeyPair();
    await enrollByFounder(second);
    const before = await ownerKeys();
    const stamp = await stampIdOf(second.publicKey);

    await expectConstraintFailure(
      inTransaction(async () => {
        await rawDeleteOwnerKey(
          second.publicKey,
          signAs(second, removeMessage(node.partyId, second.publicKey, stamp)),
          second.publicKey,
        );
        await tombstoneOwnerKeyStamp(second.publicKey, stamp);
      }),
      'Authorized',
    );
    expect(await ownerKeys()).toEqual(before);
  }, 60_000);

  // ── Eviction by replacement ────────────────────────────────────────────────

  it('rejects: an owner evicting another by reusing its stamp in a validly signed `insert or replace`', async () => {
    // The new row takes the other owner's unique StampId, so `or replace` would remove that
    // owner with no 'remove' signature and no tombstone: the delete rules never run for it.
    const evictor = freshKeyPair();
    await enrollByFounder(evictor);
    const before = await ownerKeys();
    const founderStamp = await stampIdOf(founder.publicKey);
    const added = freshKeyPair();
    const signature = signAs(evictor, enrollMessage(node.partyId, added.publicKey, founderStamp));

    await expectConstraintFailure(
      rawDb.exec(
        `insert or replace into CadreControl.OwnerKey (Key, StampId, VouchOwner, VouchSig)
           with context OwnerKey = ?, Signature = ?
           values (?, ?, ?, ?)`,
        [evictor.publicKey, signature, added.publicKey, founderStamp, evictor.publicKey, signature],
      ),
      'NoReplace',
    );
    expect(await ownerKeys()).toEqual(before);
  }, 60_000);

  it('accepts: revouchOwnerKey deletes a row and seats its key again in one transaction', async () => {
    // `committed.OwnerKey` still shows the deleted row at commit; its retired stamp is what
    // lets NoReplace admit the successor.
    const dependent = freshKeyPair();
    await enrollByFounder(dependent);
    const oldStamp = await stampIdOf(dependent.publicKey);

    expect(await db.revouchOwnerKey(dependent.publicKey, founder.publicKey, (message) => signAs(founder, message))).toBe(true);

    expect(await ownerKeys()).toEqual([founder.publicKey, dependent.publicKey].sort());
    expect(await stampIdOf(dependent.publicKey)).not.toBe(oldStamp);
    expect(await db.queryRevokedStamps('OwnerKey')).toContain(oldStamp);
  }, 60_000);

  // ── Sole-owner takeover (the ungated bootstrap branch) ─────────────────────

  it('rejects: an unsigned update re-pointing the sole owner row at an attacker key', async () => {
    // Pre-fix this rode the bootstrap branch: the post-update image still held exactly one
    // row, so `count(1) <= 1` was true. OwnerKey rows are now insert/delete only.
    const attacker = freshKeyPair();

    await expectConstraintFailure(rawUpdateOwnerKey(founder.publicKey, attacker.publicKey), 'NoUpdate');
    expect(await ownerKeys()).toEqual([founder.publicKey]);
  }, 60_000);

  it('rejects: an unsigned delete-of-founder + insert-of-attacker in ONE transaction (sole-owner swap)', async () => {
    const attacker = freshKeyPair();
    const founderStamp = await stampIdOf(founder.publicKey);

    await expectConstraintFailure(
      inTransaction(async () => {
        await rawDeleteOwnerKey(null, null, founder.publicKey);
        await tombstoneOwnerKeyStamp(founder.publicKey, founderStamp);
        await rawInsertOwnerKey(null, null, attacker.publicKey, freshStamp());
      }),
      'Authorized',
    );
    expect(await ownerKeys()).toEqual([founder.publicKey]);
  }, 60_000);

  // ── Cross-direction signature replay ──────────────────────────────────────

  it('rejects: an ENROLLMENT signature replayed as a removal', async () => {
    // The enrollment signature covers digest('CadreControl.OwnerKey', 'add', party_id(), Key, Label, StampId);
    // the delete branch binds the 'remove' action tag, so the two can never substitute.
    const second = freshKeyPair();
    const stamp = freshStamp();
    const enrollSig = signAs(founder, enrollMessage(node.partyId, second.publicKey, stamp));
    await rawInsertOwnerKey(founder.publicKey, enrollSig, second.publicKey, stamp);
    const before = await ownerKeys();

    await expectConstraintFailure(
      inTransaction(async () => {
        await rawDeleteOwnerKey(founder.publicKey, enrollSig, second.publicKey);
        await tombstoneOwnerKeyStamp(second.publicKey, stamp);
      }),
      'Authorized',
    );
    expect(await ownerKeys()).toEqual(before);
  }, 60_000);

  it('rejects: a REMOVAL signature replayed as an enrollment', async () => {
    const before = await ownerKeys();
    const target = freshKeyPair();
    const stamp = freshStamp();
    const removeSig = signAs(founder, removeMessage(node.partyId, target.publicKey, stamp));

    await expectConstraintFailure(
      rawInsertOwnerKey(founder.publicKey, removeSig, target.publicKey, stamp),
      'Authorized',
    );
    expect(await ownerKeys()).toEqual(before);
  }, 60_000);
});
