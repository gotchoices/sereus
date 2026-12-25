import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import debug from 'debug';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import type { Database } from '@quereus/quereus';
import { CadreNode } from '../src/cadre-node.js';
import { buildAuthorizationMessage, pendingJoinId } from '../src/control-database.js';
import type { ControlDatabase } from '../src/control-database.js';
import {
  cadrePeerVoucherDigest,
  cadrePeerRemoveDigest,
  deviceTokenAddDigest,
  verifyOwnerKeyVoucher,
  verifyRevocationSigner,
} from '../src/peer-authorization.js';
import type { DeviceTokenAuthorizedRow } from '../src/peer-authorization.js';
import {
  expectConstraintFailure,
  freshKeyPair,
  freshStamp,
  signAs,
  signB64,
  revocationMessage,
  reissueMessage,
  type KeyPair,
} from './control-constraint-helpers.js';
import { mintConsent } from './formation-consent-helper.js';
import { signPeerRecord } from '../src/peer-record.js';

/**
 * Remove-then-replay resurrection coverage for `CadreControl.Revocation`, plus the
 * authorization of `ValidationKey` / `Strand` deletes.
 *
 * Before this suite's fix, deleting an `OwnerKey` or `CadrePeer` row freed its one-off
 * `StampId` nonce: `unique` only holds over LIVE rows. The original add-approval signature
 * never expires — and for `CadrePeer` it is even STORED on the replicated row as `VouchSig`
 * — so anyone who kept a copy could re-seat a removed owner or peer verbatim, making every
 * removal undoable.
 *
 * `ValidationKey` and `Strand` joined the guarded set later. Their authorization was a bare
 * `constraint Authorized check (...)`, which in Quereus covers insert and update only — so
 * DELETE on either table was gated by nothing at all and any writer could drop a strand row
 * (destroying the party's `MemberPrivateKey` for that network) or a validation key. They now
 * carry the same `AuthorizedDelete` + `RevocationRecorded` + `NotRevoked` triple as the
 * tables above, and the `Revocation.RowIsGone` branch list was extended to match.
 *
 * The fix is an append-only `CadreControl.Revocation` table that retires
 * `(TableName, StampId)` on removal, and records the removed row's key (`RowKey`) so the
 * consent branch of `Strand.AuthorizedInsert` can refuse any id that has ever been
 * removed. Four constraints carry it, each pinned here BY NAME:
 *   - `NotRevoked` (on the guarded tables) refuses an insert naming a retired stamp — the
 *     replay itself;
 *   - `RevocationRecorded` (on the guarded tables) refuses a delete that does not carry
 *     the matching tombstone in the same transaction — a bare delete would free the stamp;
 *   - `RowIsGone` / `NoDelete` / `FreshTombstone` / `ReissueOnly` (on Revocation) keep
 *     the tombstone honest: a stamp may only be retired once its row is gone, never
 *     un-retired, and the only mutable column is the `ReissuedAt` re-broadcast counter
 *     (owner-signed, monotonic — see `control-revocation-reissue.spec.ts` for the
 *     re-issue coverage, including `AuthorizedReissue`);
 *   - `Authorized` (on Revocation) makes the append itself an owner action — retiring a
 *     stamp evicts a peer party-wide and permanently forecloses re-admitting that row, so
 *     an unauthenticated append was both a flooding surface and a remote eviction /
 *     pre-block primitive.
 *
 * Legitimate re-adds mint a FRESH stamp per insert, so removal is stamp-retirement, not an
 * identity ban — the accept-side tests pin that too.
 *
 * Every test boots its OWN `CadreNode` (empty bootstrap, a device) seeded with
 * one founding owner: these probes mutate the owner set and peer table, so a shared
 * database would leak state between them.
 *
 * NOTE: this file covers four constraints and is past 1200 lines. The split the earlier
 * note here called for has happened: the `ReissuedAt` re-issue coverage lives in
 * `control-revocation-reissue.spec.ts`, and the shared signing fixtures (`freshKeyPair`,
 * `freshStamp`, `signAs`, `signB64`, `revocationMessage`, `reissueMessage`) were lifted
 * into `control-constraint-helpers.ts` rather than duplicated.
 */

const log = debug('sereus:cadre:test:revocation-replay');

/** The enrollment message the insert branch binds for an unlabelled row: digest('CadreControl.OwnerKey', 'add', party_id(), new.Key, coalesce(new.Label, ''), new.StampId). */
const enrollMessage = (partyId: string, key: string, stampId: string): Uint8Array =>
  buildAuthorizationMessage('CadreControl.OwnerKey', 'add', partyId, [key, '', stampId]);

/** The removal message the delete branch binds: digest('CadreControl.OwnerKey', 'remove', party_id(), old.Key, old.StampId). */
const removeMessage = (partyId: string, key: string, stampId: string): Uint8Array =>
  buildAuthorizationMessage('CadreControl.OwnerKey', 'remove', partyId, [key, stampId]);

/** `ValidationKey` binds (Key, StampId) under both action tags. */
const validationKeyMessage = (partyId: string, action: 'add' | 'remove', key: string, stampId: string): Uint8Array =>
  buildAuthorizationMessage('CadreControl.ValidationKey', action, partyId, [key, stampId]);

/** The machine every raw `Strand` insert here names as founder (`Strand.FounderPeerId`). */
const FOUNDER_PEER_ID = 'founder-machine-peer-id';

/** `Strand`'s add branch binds the whole row; MemberPrivateKey signs as '' when null. */
const strandAddMessage = (
  partyId: string,
  id: string,
  type: string,
  memberPrivateKey: string | null,
  stampId: string,
): Uint8Array =>
  buildAuthorizationMessage('CadreControl.Strand', 'add', partyId, [id, type, memberPrivateKey ?? '', FOUNDER_PEER_ID, stampId]);

/** `Strand`'s delete branch binds only the stored (Id, StampId) — a distinct, narrower digest. */
const strandRemoveMessage = (partyId: string, id: string, stampId: string): Uint8Array =>
  buildAuthorizationMessage('CadreControl.Strand', 'remove', partyId, [id, stampId]);

describe('Revocation: remove-then-replay resurrection is closed', () => {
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

  function cadrePeerRow(peerId: string): Promise<Record<string, unknown> | undefined> {
    return rawDb.get('select PeerId from CadreControl.CadrePeer where PeerId = ?', [peerId]);
  }

  function validationKeyRow(key: string): Promise<Record<string, unknown> | undefined> {
    return rawDb.get('select Key from CadreControl.ValidationKey where Key = ?', [key]);
  }

  /** `Extension` has no public stamp reader — `deleteGuardedRow` reads it internally. */
  async function extensionStampOf(id: string): Promise<string> {
    const row = await rawDb.get('select StampId from CadreControl.Extension where Id = ?', [id]);
    return String(row?.StampId);
  }

  function strandRow(id: string): Promise<Record<string, unknown> | undefined> {
    return rawDb.get('select Id, StampId from CadreControl.Strand where Id = ?', [id]);
  }

  function rawInsertOwnerKey(
    contextOwner: string | null,
    signature: string | null,
    key: string,
    stampId: string,
  ): Promise<void> {
    // VouchOwner/VouchSig store the context pair: the owner-signed branch pins them equal.
    return rawDb.exec(
      `insert into CadreControl.OwnerKey (Key, StampId, VouchOwner, VouchSig)
         with context OwnerKey = ?, Signature = ?
         values (?, ?, ?, ?)`,
      [contextOwner, signature, key, stampId, contextOwner, signature],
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

  /** The full 8-column insert `AuthorizedInsert` demands: `VouchOwner`/`VouchSig` MUST equal the context pair. */
  function rawInsertCadrePeer(
    contextOwner: string,
    vouchSig: string,
    peerId: string,
    stampId: string,
  ): Promise<void> {
    return rawDb.exec(
      `insert into CadreControl.CadrePeer (PeerId, PublicKey, Multiaddr, UpdatedAt, Sig, StampId, VouchOwner, VouchSig)
         with context OwnerKey = ?, Signature = ?
         values (?, ?, ?, ?, ?, ?, ?, ?)`,
      [contextOwner, vouchSig, peerId, null, '', null, null, stampId, contextOwner, vouchSig],
    );
  }

  /**
   * The owner re-vouch branch of `AuthorizedUpdate` (the shape
   * `SeedBootstrapService.reauthorizePeer` writes). `newStampId` null keeps the row's
   * stamp — the only shape the branch allows; passing a value exercises the rotation
   * attempt the branch must refuse.
   */
  function rawRevouchCadrePeer(
    contextOwner: string,
    signature: string,
    peerId: string,
    newStampId: string | null,
  ): Promise<void> {
    const stampAssignment = newStampId === null ? '' : 'StampId = ?, ';
    const stampParam = newStampId === null ? [] : [newStampId];
    return rawDb.exec(
      `update CadreControl.CadrePeer
         with context OwnerKey = ?, Signature = ?
         set ${stampAssignment}VouchOwner = ?, VouchSig = ?
         where PeerId = ?`,
      [contextOwner, signature, ...stampParam, contextOwner, signature, peerId],
    );
  }

  function rawDeleteCadrePeer(
    contextOwner: string,
    signature: string,
    peerId: string,
  ): Promise<void> {
    return rawDb.exec(
      `delete from CadreControl.CadrePeer
         with context OwnerKey = ?, Signature = ?
         where PeerId = ?`,
      [contextOwner, signature, peerId],
    );
  }

  function rawInsertValidationKey(
    contextOwner: string | null,
    signature: string | null,
    key: string,
    stampId: string,
  ): Promise<void> {
    return rawDb.exec(
      `insert into CadreControl.ValidationKey (Key, StampId)
         with context OwnerKey = ?, Signature = ?
         values (?, ?)`,
      [contextOwner, signature, key, stampId],
    );
  }

  function rawDeleteValidationKey(
    contextOwner: string | null,
    signature: string | null,
    key: string,
  ): Promise<void> {
    return rawDb.exec(
      `delete from CadreControl.ValidationKey
         with context OwnerKey = ?, Signature = ?
         where Key = ?`,
      [contextOwner, signature, key],
    );
  }

  function rawInsertStrand(
    contextOwner: string | null,
    signature: string | null,
    id: string,
    type: string,
    memberPrivateKey: string | null,
    stampId: string,
  ): Promise<void> {
    // FounderOwnerKey must equal the context owner (the schema's AuthorizedInsert
    // pins the stored column to the verified signer) or the insert is rejected.
    return rawDb.exec(
      `insert into CadreControl.Strand (Id, Type, MemberPrivateKey, StampId, FounderOwnerKey, FounderPeerId)
         with context OwnerKey = ?, Signature = ?
         values (?, ?, ?, ?, ?, ?)`,
      [contextOwner, signature, id, type, memberPrivateKey, stampId, contextOwner, FOUNDER_PEER_ID],
    );
  }

  function rawDeleteStrand(
    contextOwner: string | null,
    signature: string | null,
    id: string,
  ): Promise<void> {
    return rawDb.exec(
      `delete from CadreControl.Strand
         with context OwnerKey = ?, Signature = ?
         where Id = ?`,
      [contextOwner, signature, id],
    );
  }

  function rawInsertDeviceToken(
    contextOwner: string | null,
    signature: string | null,
    row: DeviceTokenAuthorizedRow,
  ): Promise<void> {
    return rawDb.exec(
      `insert into CadreControl.DeviceToken (PeerId, Platform, Token, UpdatedAt, Sig, StampId)
         with context OwnerKey = ?, Signature = ?
         values (?, ?, ?, ?, ?, ?)`,
      [contextOwner, signature, row.peerId, row.platform, row.token, row.updatedAt, row.sig, row.stampId],
    );
  }

  /**
   * A tombstone append under CALLER-CHOSEN authorization context — the `Authorized` probe.
   * The stored signer pair defaults to the context pair, the only shape `Authorized` admits.
   */
  function rawTombstone(
    contextOwner: string | null,
    signature: string | null,
    tableName: string,
    rowKey: string,
    stampId: string,
    stored: { signerKey: string | null; signerSig: string | null } = { signerKey: contextOwner, signerSig: signature },
  ): Promise<void> {
    return rawDb.exec(
      `insert into CadreControl.Revocation (TableName, RowKey, StampId, SignerKey, SignerSig)
         with context OwnerKey = ?, Signature = ?
         values (?, ?, ?, ?, ?)`,
      [contextOwner, signature, tableName, rowKey, stampId, stored.signerKey, stored.signerSig],
    );
  }

  /**
   * Retire a stamp into the append-only tombstone table, owner-signed over the digest
   * `Revocation.Authorized` verifies: `digest('CadreControl.Revocation', 'remove',
   * party_id(), new.TableName, new.RowKey, new.StampId)`. `tableName` is a plain string (not
   * `RevocableTable`) so the tests can probe names outside the guarded set — `RowIsGone`
   * is what must reject those, and it only gets the chance once `Authorized` is satisfied.
   */
  function tombstoneStamp(tableName: string, rowKey: string, stampId: string): Promise<void> {
    return rawTombstone(
      founder.publicKey,
      signAs(founder, revocationMessage(node.partyId, tableName, rowKey, stampId)),
      tableName,
      rowKey,
      stampId,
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

  /** Seat a second owner the legitimate way, handing back what a replay attacker captures. */
  async function enrollByFounder(newOwner: KeyPair): Promise<{ stamp: string; enrollSig: string }> {
    const stamp = freshStamp();
    const enrollSig = signAs(founder, enrollMessage(node.partyId, newOwner.publicKey, stamp));
    await rawInsertOwnerKey(founder.publicKey, enrollSig, newOwner.publicKey, stamp);
    return { stamp, enrollSig };
  }

  /** Admit a peer the legitimate way, handing back what a replay attacker captures (VouchSig is even STORED on the row). */
  async function admitPeer(peerId: string): Promise<{ stamp: string; vouchSig: string }> {
    const stamp = freshStamp();
    const vouchSig = signB64(founder, cadrePeerVoucherDigest(node.partyId, peerId, stamp));
    await rawInsertCadrePeer(founder.publicKey, vouchSig, peerId, stamp);
    return { stamp, vouchSig };
  }

  /** The legitimate removal shape: signed delete + tombstone in ONE transaction. */
  async function removeOwnerKey(target: KeyPair, stamp: string): Promise<void> {
    await inTransaction(async () => {
      await rawDeleteOwnerKey(
        founder.publicKey,
        signAs(founder, removeMessage(node.partyId, target.publicKey, stamp)),
        target.publicKey,
      );
      await tombstoneStamp('OwnerKey', target.publicKey, stamp);
    });
  }

  async function removeCadrePeer(peerId: string, stamp: string): Promise<void> {
    await inTransaction(async () => {
      await rawDeleteCadrePeer(
        founder.publicKey,
        signB64(founder, cadrePeerRemoveDigest(node.partyId, peerId, stamp)),
        peerId,
      );
      await tombstoneStamp('CadrePeer', peerId, stamp);
    });
  }

  /** Enroll a validation key the legitimate way, handing back what a replay attacker captures. */
  async function enrollValidationKey(key: string): Promise<{ stamp: string; addSig: string }> {
    const stamp = freshStamp();
    const addSig = signAs(founder, validationKeyMessage(node.partyId, 'add', key, stamp));
    await rawInsertValidationKey(founder.publicKey, addSig, key, stamp);
    return { stamp, addSig };
  }

  /** Seat a strand the legitimate (owner-signed) way — the non-consent branch of AuthorizedInsert. */
  async function seatStrand(
    id: string,
    type: 'o' | 'c' = 'c',
    memberPrivateKey: string | null = 'member-key-' + Math.random().toString(36).slice(2),
  ): Promise<{ stamp: string; addSig: string }> {
    const stamp = freshStamp();
    const addSig = signAs(founder, strandAddMessage(node.partyId, id, type, memberPrivateKey, stamp));
    await rawInsertStrand(founder.publicKey, addSig, id, type, memberPrivateKey, stamp);
    return { stamp, addSig };
  }

  /**
   * Seat a DeviceToken row the legitimate (owner-signed) way — no CadrePeer row needed
   * (DeviceToken carries no foreign key to it). `UpdatedAt`/`Sig` stay null: the row is
   * only ever a tombstone target here, never resolved, and the owner insert branch does
   * not require the peer's own self-sig to be present.
   */
  async function seatDeviceToken(peerId: string): Promise<{ stamp: string; addSig: string }> {
    const row: DeviceTokenAuthorizedRow = {
      peerId,
      platform: 'fcm',
      token: 'tok-' + Math.random().toString(36).slice(2),
      updatedAt: null,
      sig: null,
      stampId: freshStamp(),
    };
    const addSig = signB64(founder, deviceTokenAddDigest(node.partyId, row));
    await rawInsertDeviceToken(founder.publicKey, addSig, row);
    return { stamp: row.stampId, addSig };
  }

  /** The legitimate ValidationKey removal shape: signed delete + tombstone in ONE transaction. */
  async function removeValidationKey(key: string, stamp: string): Promise<void> {
    await inTransaction(async () => {
      await rawDeleteValidationKey(
        founder.publicKey,
        signAs(founder, validationKeyMessage(node.partyId, 'remove', key, stamp)),
        key,
      );
      await tombstoneStamp('ValidationKey', key, stamp);
    });
  }

  /** The legitimate Strand removal shape: signed delete + tombstone in ONE transaction. */
  async function removeStrand(id: string, stamp: string): Promise<void> {
    await inTransaction(async () => {
      await rawDeleteStrand(
        founder.publicKey,
        signAs(founder, strandRemoveMessage(node.partyId, id, stamp)),
        id,
      );
      await tombstoneStamp('Strand', id, stamp);
    });
  }

  beforeEach(async () => {
    founder = freshKeyPair();
    node = new CadreNode({
      controlNetwork: {
        partyId: 'revocation-replay-' + Math.random().toString(36).slice(2),
        bootstrapNodes: [],
      },
      nodeClass: 'device',
    });
    await node.start();

    const controlDb = node.getControlDatabase();
    expect(controlDb).not.toBeNull();
    db = controlDb!;
    rawDb = db.getDatabase();
    expect(await db.ensureOwnerKey(founder.publicKey)).toBe(true);
  }, 60_000);

  afterEach(async () => {
    await node?.stop();
  });

  // ── The replay itself: a captured add approval is dead after removal ───────

  it('OwnerKey: a captured enrollment approval cannot re-seat a removed owner', async () => {
    const removed = freshKeyPair();
    const { stamp, enrollSig } = await enrollByFounder(removed);

    await removeOwnerKey(removed, stamp);
    expect(await ownerKeys()).toEqual([founder.publicKey]);

    // Replay the captured enrollment VERBATIM. The signature still verifies and the
    // founder is still an owner, so `Authorized` passes — ONLY `NotRevoked` stands
    // between the party and the resurrection, making the constraint name unambiguous.
    await expectConstraintFailure(
      rawInsertOwnerKey(founder.publicKey, enrollSig, removed.publicKey, stamp),
      'NotRevoked',
    );
    expect(await ownerKeys()).toEqual([founder.publicKey]);
  }, 60_000);

  it('OwnerKey: an owner removed in the same transaction cannot vouch an add there (Authorized reads live Revocation beside the committed snapshot)', async () => {
    // The signer of an add is read from `committed.OwnerKey`, so an owner removed in this
    // very transaction is still in that snapshot; what disqualifies it is its tombstone, read
    // LIVE, so the one filed here counts. Without that clause the transaction commits and a
    // stranger vouched by an owner removed in the same breath stands. This is the one shape
    // of "row present beside its tombstone" a single database can hold, since RowIsGone and
    // NotRevoked keep the committed state free of it.
    const removed = freshKeyPair();
    const { stamp: removedStamp } = await enrollByFounder(removed);
    const stranger = freshKeyPair();
    const strangerStamp = freshStamp();

    await expectConstraintFailure(
      inTransaction(async () => {
        await rawDeleteOwnerKey(
          founder.publicKey,
          signAs(founder, removeMessage(node.partyId, removed.publicKey, removedStamp)),
          removed.publicKey,
        );
        await tombstoneStamp('OwnerKey', removed.publicKey, removedStamp);
        await rawInsertOwnerKey(
          removed.publicKey,
          signAs(removed, enrollMessage(node.partyId, stranger.publicKey, strangerStamp)),
          stranger.publicKey,
          strangerStamp,
        );
      }),
      'Authorized',
    );
    // The rollback undid the removal too: the transaction stands or falls as one.
    expect(await ownerKeys()).toEqual([founder.publicKey, removed.publicKey].sort());
  }, 60_000);

  it('CadrePeer: a captured admission approval cannot re-seat a removed peer', async () => {
    const peerId = '12D3KooWRevocationReplayTarget';
    const { stamp, vouchSig } = await admitPeer(peerId);

    await removeCadrePeer(peerId, stamp);
    expect(await cadrePeerRow(peerId)).toBeUndefined();

    // Replay exactly what the removed peer still holds (its VouchSig rode on the
    // replicated row). Signature valid, founder still an owner — only NotRevoked stands.
    await expectConstraintFailure(
      rawInsertCadrePeer(founder.publicKey, vouchSig, peerId, stamp),
      'NotRevoked',
    );
    expect(await cadrePeerRow(peerId)).toBeUndefined();
  }, 60_000);

  // ── Retirement is mandatory: a bare delete would free the stamp again ──────

  it('OwnerKey: a SIGNED delete with no tombstone is refused (RevocationRecorded)', async () => {
    const target = freshKeyPair();
    const { stamp } = await enrollByFounder(target);
    const before = await ownerKeys();

    // Fully authorized (founder signs the remove digest, two owners exist) — the ONLY
    // missing piece is the tombstone, so the constraint name is unambiguous.
    await expectConstraintFailure(
      rawDeleteOwnerKey(
        founder.publicKey,
        signAs(founder, removeMessage(node.partyId, target.publicKey, stamp)),
        target.publicKey,
      ),
      'RevocationRecorded',
    );
    expect(await ownerKeys()).toEqual(before);
  }, 60_000);

  it('CadrePeer: a SIGNED delete with no tombstone is refused (RevocationRecorded)', async () => {
    const peerId = '12D3KooWBareDeleteTarget';
    const { stamp } = await admitPeer(peerId);

    await expectConstraintFailure(
      rawDeleteCadrePeer(
        founder.publicKey,
        signB64(founder, cadrePeerRemoveDigest(node.partyId, peerId, stamp)),
        peerId,
      ),
      'RevocationRecorded',
    );
    expect(await cadrePeerRow(peerId)).toBeDefined();
  }, 60_000);

  it('CadrePeer: a tombstone filed under the WRONG TableName does not satisfy RevocationRecorded', async () => {
    const peerId = '12D3KooWWrongTableTombstone';
    const { stamp } = await admitPeer(peerId);

    // `RowIsGone` accepts ('OwnerKey', stamp) — no OwnerKey row carries a CadrePeer's
    // stamp — so the tombstone itself is fine; what must fail is the DELETE, whose
    // RevocationRecorded subquery is scoped to TableName = 'CadrePeer'. Without that
    // scoping a stamp retired under any table name would unlock every guarded delete.
    await expectConstraintFailure(
      inTransaction(async () => {
        await rawDeleteCadrePeer(
          founder.publicKey,
          signB64(founder, cadrePeerRemoveDigest(node.partyId, peerId, stamp)),
          peerId,
        );
        await tombstoneStamp('OwnerKey', peerId, stamp);
      }),
      'RevocationRecorded',
    );
    expect(await cadrePeerRow(peerId)).toBeDefined();
  }, 60_000);

  // ── The stamp cannot be rotated out from under the tombstone ───────────────

  it('CadrePeer: an owner re-vouch may re-bind the voucher but NOT rotate the StampId', async () => {
    const peerId = '12D3KooWStampRotationTarget';
    const { stamp } = await admitPeer(peerId);

    // A rotation would strand the OLD stamp: never tombstoned (a delete only retires
    // the stamp it carries), no longer on a live row, so the original admission
    // approval — replicated to everyone as VouchSig — would resurrect the peer after
    // the next removal. The delete+tombstone transaction is the only retirement path.
    const rotated = freshStamp();
    await expectConstraintFailure(
      rawRevouchCadrePeer(
        founder.publicKey,
        signB64(founder, cadrePeerVoucherDigest(node.partyId, peerId, rotated)),
        peerId,
        rotated,
      ),
      'AuthorizedUpdate',
    );
    expect(await db.queryCadrePeerStampId(peerId)).toBe(stamp);

    // The legitimate re-touch (reauthorizePeer's shape) still passes: same stamp,
    // freshly signed voucher.
    await rawRevouchCadrePeer(
      founder.publicKey,
      signB64(founder, cadrePeerVoucherDigest(node.partyId, peerId, stamp)),
      peerId,
      null,
    );
    expect(await db.queryCadrePeerStampId(peerId)).toBe(stamp);
  }, 60_000);

  it('CadrePeer: an owner re-vouch (replayable from the stored VouchSig) may not rewrite what the machine itself published', async () => {
    const peerId = '12D3KooWProfileKeepTarget';
    const machine = freshKeyPair();
    expect(await db.insertCadrePeer(
      { peerId, publicKey: machine.publicKey, multiaddr: '', updatedAt: Date.now(), sig: null, profile: null },
      founder.publicKey,
      message => signAs(founder, message),
    )).toBe(true);
    await db.updateSelfPeerRecord(peerId, () => signPeerRecord(
      node.partyId,
      { peerId, publicKey: machine.publicKey, addrs: [], updatedAt: Date.now() + 60_000, profile: 'storage' },
      machine.privateKey,
    ));
    const stamp = (await db.queryCadrePeerStampId(peerId))!;
    const revouchSig = signB64(founder, cadrePeerVoucherDigest(node.partyId, peerId, stamp));

    const published = await db.queryPeerRecord(peerId);

    // rawRevouchCadrePeer's write plus one assignment, so only that column's clause can refuse it.
    for (const assignment of [`Profile = 'transaction'`, `Multiaddr = '/ip4/6.6.6.6/tcp/4001'`, `Sig = 'forged'`, `PublicKey = '${freshKeyPair().publicKey}'`]) {
      await expectConstraintFailure(
        rawDb.exec(
          `update CadreControl.CadrePeer
             with context OwnerKey = ?, Signature = ?
             set VouchOwner = ?, VouchSig = ?, ${assignment}
             where PeerId = ?`,
          [founder.publicKey, revouchSig, founder.publicKey, revouchSig, peerId],
        ),
        'AuthorizedUpdate',
      );
    }

    await rawRevouchCadrePeer(founder.publicKey, revouchSig, peerId, null);
    expect(await db.queryPeerRecord(peerId)).toEqual(published);
  }, 60_000);

  it('CadrePeer: an owner re-vouch signed for another PeerId may not rename the row', async () => {
    const peerId = '12D3KooWRenameTarget';
    const { stamp } = await admitPeer(peerId);
    const renamed = '12D3KooWRenamedTo';
    const renameSig = signB64(founder, cadrePeerVoucherDigest(node.partyId, renamed, stamp));

    await expectConstraintFailure(
      rawDb.exec(
        `update CadreControl.CadrePeer
           with context OwnerKey = ?, Signature = ?
           set PeerId = ?, VouchOwner = ?, VouchSig = ?
           where PeerId = ?`,
        [founder.publicKey, renameSig, renamed, founder.publicKey, renameSig, peerId],
      ),
      'AuthorizedUpdate',
    );
    expect(await db.queryCadrePeerStampId(peerId)).toBe(stamp);
    expect(await cadrePeerRow(renamed)).toBeUndefined();
  }, 60_000);

  // ── Removal is stamp-retirement, not an identity ban ───────────────────────

  it('OwnerKey: after removal, a re-add with a FRESH stamp and fresh signature succeeds', async () => {
    const rotated = freshKeyPair();
    const { stamp } = await enrollByFounder(rotated);
    await removeOwnerKey(rotated, stamp);
    expect(await ownerKeys()).toEqual([founder.publicKey]);

    const freshStampId = freshStamp();
    await rawInsertOwnerKey(
      founder.publicKey,
      signAs(founder, enrollMessage(node.partyId, rotated.publicKey, freshStampId)),
      rotated.publicKey,
      freshStampId,
    );
    expect(await ownerKeys()).toEqual([founder.publicKey, rotated.publicKey].sort());
    expect(await stampIdOf(rotated.publicKey)).toBe(freshStampId);
  }, 60_000);

  it('CadrePeer: after removal, a re-add with a FRESH stamp and fresh signature succeeds', async () => {
    const peerId = '12D3KooWReAdmitTarget';
    const { stamp } = await admitPeer(peerId);
    await removeCadrePeer(peerId, stamp);
    expect(await cadrePeerRow(peerId)).toBeUndefined();

    const freshStampId = freshStamp();
    await rawInsertCadrePeer(
      founder.publicKey,
      signB64(founder, cadrePeerVoucherDigest(node.partyId, peerId, freshStampId)),
      peerId,
      freshStampId,
    );
    expect(await cadrePeerRow(peerId)).toBeDefined();
  }, 60_000);

  // ── ValidationKey / Strand: delete used to be gated by NOTHING ─────────────
  //
  // Each attack below rides in a transaction alongside its tombstone so
  // `RevocationRecorded` is satisfied and the ONLY failing constraint is the authorization
  // one — the same technique control-ownerkey-self-authorization.spec.ts uses to keep a
  // rejection pinned to the constraint it is actually about.

  it('ValidationKey: a delete is refused unless an owner signs the remove digest (AuthorizedDelete)', async () => {
    const key = 'val-del-' + Math.random().toString(36).slice(2);
    const { stamp, addSig } = await enrollValidationKey(key);
    const decoy = 'val-decoy-' + Math.random().toString(36).slice(2);
    const { stamp: decoyStamp } = await enrollValidationKey(decoy);

    const attack = (contextOwner: string | null, signature: string | null) =>
      inTransaction(async () => {
        await rawDeleteValidationKey(contextOwner, signature, key);
        await tombstoneStamp('ValidationKey', key, stamp);
      });

    // Before the fix `Authorized` was a bare `check`, which in Quereus covers insert and
    // update only — so this unsigned delete was ACCEPTED and the row simply vanished.
    await expectConstraintFailure(attack(null, null), 'AuthorizedDelete');

    // The enrollment approval covers the same (Key, StampId) fields, but under the 'add'
    // action tag, so it can never be replayed as a removal.
    await expectConstraintFailure(attack(founder.publicKey, addSig), 'AuthorizedDelete');

    // A genuine 'remove' signature minted for ANOTHER row does not transplant onto this one.
    await expectConstraintFailure(
      attack(founder.publicKey, signAs(founder, validationKeyMessage(node.partyId, 'remove', decoy, decoyStamp))),
      'AuthorizedDelete',
    );

    expect(await validationKeyRow(key)).toBeDefined();
  }, 60_000);

  it('Strand: a delete is refused unless an owner signs the remove digest (AuthorizedDelete)', async () => {
    // A closed strand's row carries MemberPrivateKey — the party's own membership key for
    // that network — so an ungated delete was live data destruction, not just a registry edit.
    const id = 'strand-del-' + Math.random().toString(36).slice(2);
    const { stamp, addSig } = await seatStrand(id);
    const decoy = 'strand-decoy-' + Math.random().toString(36).slice(2);
    const { stamp: decoyStamp } = await seatStrand(decoy);

    const attack = (contextOwner: string | null, signature: string | null) =>
      inTransaction(async () => {
        await rawDeleteStrand(contextOwner, signature, id);
        await tombstoneStamp('Strand', id, stamp);
      });

    await expectConstraintFailure(attack(null, null), 'AuthorizedDelete');
    await expectConstraintFailure(attack(founder.publicKey, addSig), 'AuthorizedDelete');
    await expectConstraintFailure(
      attack(founder.publicKey, signAs(founder, strandRemoveMessage(node.partyId, decoy, decoyStamp))),
      'AuthorizedDelete',
    );

    expect(await strandRow(id)).toBeDefined();
  }, 60_000);

  it('Strand: a formation invitation authorizes forming a strand, never destroying one', async () => {
    // `AuthorizedInsert`'s consent branch is signature-free (the existence of a
    // FormationUsage row IS the authorization). Mirroring it onto delete would let any
    // invited peer drop the host strand, so `AuthorizedDelete` deliberately omits it.
    const token = 'fi-consent-del-' + Math.random().toString(36).slice(2);
    const id = 'strand-consent-del-' + Math.random().toString(36).slice(2);
    await db.insertFormationInvite(token, 'sapp-consent-del', founder.publicKey,
      message => signAs(founder, message), { totalUses: 1 });
    await db.redeemInvitation({ token, strandId: id, ...mintConsent(token) });

    const stamp = String((await strandRow(id))?.StampId);
    await expectConstraintFailure(
      inTransaction(async () => {
        await rawDeleteStrand(null, null, id);
        await tombstoneStamp('Strand', id, stamp);
      }),
      'AuthorizedDelete',
    );
    expect(await strandRow(id)).toBeDefined();

    // The owner branch does not care HOW the row was seated: the same signed-delete +
    // tombstone shape removes a consent-formed strand as cleanly as an owner-seated one.
    await removeStrand(id, stamp);
    expect(await strandRow(id)).toBeUndefined();
  }, 60_000);

  it('Strand: a redemption record cannot re-seat the strand it formed after a tombstoned removal', async () => {
    // `FormationUsage` is append-only, so the redemption record outlives the strand it
    // formed forever. While the consent branch keyed on the strand ID ALONE, that record
    // re-authorized ANY later insert of that id: after a fully legitimate owner-signed,
    // tombstoned removal, any writer on the replicated control database could re-seat the
    // strand with NO owner key, NO signature, a FRESH StampId (sidestepping `NotRevoked`,
    // which retires only the removed row's stamp) and an ATTACKER-CHOSEN
    // `MemberPrivateKey` — the party's own secret for that network.
    const token = 'fi-consent-replay-' + Math.random().toString(36).slice(2);
    const id = 'strand-consent-replay-' + Math.random().toString(36).slice(2);
    await db.insertFormationInvite(token, 'sapp-consent-replay', founder.publicKey,
      message => signAs(founder, message), { totalUses: 1 });
    await db.redeemInvitation({ token, strandId: id, ...mintConsent(token) });

    const stamp = String((await strandRow(id))?.StampId);
    await removeStrand(id, stamp);
    expect(await strandRow(id)).toBeUndefined();

    // Door 1 — a FRESH stamp. `NotRevoked` passes (that stamp was never retired) and the
    // owner branch is false (no context key/signature), so `AuthorizedInsert` can only
    // reject via the consent branch: no usage row names this (id, stamp) pair — and the
    // closed shape plus caller-chosen member key are refused outright anyway.
    await expectConstraintFailure(
      rawInsertStrand(null, null, id, 'c', 'ATTACKER-KEY-' + id, freshStamp()),
      'AuthorizedInsert',
    );
    expect(await strandRow(id)).toBeUndefined();

    // Door 2 — the ORIGINAL stamp, in the exact open/keyless shape the redemption seated.
    // Here the consent branch DOES match (the surviving usage row names exactly this pair,
    // from an unbound invite, and no other stamp was ever used for the id), so
    // `AuthorizedInsert` passes and only `NotRevoked` stands — and the removal retired
    // that stamp permanently. Both doors pinned.
    await expectConstraintFailure(
      rawInsertStrand(null, null, id, 'o', null, stamp),
      'NotRevoked',
    );
    expect(await strandRow(id)).toBeUndefined();
  }, 60_000);

  it('Strand: a spare use of the SAME token cannot re-seat a strand id after a tombstoned removal', async () => {
    // Attack closed here: a totalUses-2 invite seats the strand; the owner then does a
    // fully legitimate signed delete + tombstone; the token's SECOND use tries to re-seat
    // the same id with a fresh stamp. `FormationUsage` is append-only, so the first
    // redemption's record survives the removal — and the consent branch's once-EVER rule
    // (no usage row under any OTHER stamp may name the id) forecloses the re-seat
    // permanently, whatever shape the second redemption attempts.
    const token = 'fi-spare-use-' + Math.random().toString(36).slice(2);
    const id = 'strand-spare-use-' + Math.random().toString(36).slice(2);
    await db.insertFormationInvite(token, 'sapp-spare-use', founder.publicKey,
      message => signAs(founder, message), { totalUses: 2 });
    await db.redeemInvitation({ token, strandId: id, ...mintConsent(token) });

    const stamp = String((await strandRow(id))?.StampId);
    await removeStrand(id, stamp);
    expect(await strandRow(id)).toBeUndefined();

    // The spare use mints a NEW stamp, so `NotRevoked` passes; the invite is valid, so the
    // usage row's `Authorized` passes; only the Strand consent branch can reject.
    await expectConstraintFailure(
      db.redeemInvitation({ token, strandId: id, ...mintConsent(token) }),
      'AuthorizedInsert',
    );
    expect(await strandRow(id)).toBeUndefined();
  }, 60_000);

  it('Strand: re-joining a removed strand id is owner-gated — a fresh redemption cannot, an owner re-seat + bound invite can', async () => {
    // A strand id may be consent-seated once, EVER. After a tombstoned removal even a
    // FRESH single-use invite cannot re-form the id unsigned — that shape was
    // indistinguishable from the spare-use replay above. The id is NOT blacklisted
    // forever, though: re-join is owner-gated. The owner re-seats the id signed (fresh
    // stamp, fresh signature), issues an invite BOUND to it, and the returning party
    // records its consent against the live row — record-only, no unsigned Strand insert.
    const id = 'strand-rejoin-' + Math.random().toString(36).slice(2);
    const first = 'fi-rejoin-a-' + Math.random().toString(36).slice(2);
    await db.insertFormationInvite(first, 'sapp-rejoin', founder.publicKey,
      message => signAs(founder, message), { totalUses: 1 });
    await db.redeemInvitation({ token: first, strandId: id, ...mintConsent(first) });

    const firstStamp = String((await strandRow(id))?.StampId);
    await removeStrand(id, firstStamp);
    expect(await strandRow(id)).toBeUndefined();

    // A fresh, valid, unbound invite: the redemption still may not re-form the id — the
    // first redemption's surviving usage row trips the once-ever clause.
    const second = 'fi-rejoin-b-' + Math.random().toString(36).slice(2);
    await db.insertFormationInvite(second, 'sapp-rejoin', founder.publicKey,
      message => signAs(founder, message), { totalUses: 1 });
    await expectConstraintFailure(
      db.redeemInvitation({ token: second, strandId: id, ...mintConsent(second) }),
      'AuthorizedInsert',
    );
    expect(await strandRow(id)).toBeUndefined();

    // The owner-gated path: signed re-seat with a fresh stamp, then a BOUND invite the
    // returning party records consent against.
    await seatStrand(id, 'o', null);
    const reseated = await strandRow(id);
    expect(reseated).toBeDefined();
    expect(reseated?.StampId).not.toBe(firstStamp);

    const bound = 'fi-rejoin-c-' + Math.random().toString(36).slice(2);
    await db.insertFormationInvite(bound, 'sapp-rejoin', founder.publicKey,
      message => signAs(founder, message), { totalUses: 1, strandId: id });
    await db.recordFormationUsage({ token: bound, strandId: id, ...mintConsent(bound) });
    expect(await db.countFormationUsage(bound)).toBe(1);
  }, 60_000);

  it('Strand: an id seated ONLY owner-signed, then removed, can never be consent-seated', async () => {
    // The once-ever FormationUsage rule keys off a surviving usage row, and an owner-signed
    // seat writes none — so this id's removal leaves no usage trace. What forecloses the
    // re-seat is the tombstone: removeStrand files a Revocation row naming the id in
    // RowKey, and the consent branch refuses any id that has ever been tombstoned. The
    // redemption transaction writes the usage row and the strand row together, so
    // FormationUsage.StrandExists is satisfied in-flight and the rejecting constraint is
    // unambiguously AuthorizedInsert.
    const id = 'strand-owner-only-removed-' + Math.random().toString(36).slice(2);
    const { stamp } = await seatStrand(id, 'c', 'owner-member-key-' + id);
    await removeStrand(id, stamp);
    expect(await strandRow(id)).toBeUndefined();

    const token = 'fi-owner-only-removed-' + Math.random().toString(36).slice(2);
    await db.insertFormationInvite(token, 'sapp-owner-only-removed', founder.publicKey,
      message => signAs(founder, message), { totalUses: 1 });
    await expectConstraintFailure(
      db.redeemInvitation({ token, strandId: id, ...mintConsent(token) }),
      'AuthorizedInsert',
    );
    expect(await strandRow(id)).toBeUndefined();

    // The tombstone does NOT block the owner-gated re-join: the owner branch ignores
    // Revocation.RowKey, so a signed re-seat with a fresh stamp succeeds, and a BOUND
    // invite records the returning party's consent against the live row.
    await seatStrand(id, 'o', null);
    const reseated = await strandRow(id);
    expect(reseated).toBeDefined();
    expect(reseated?.StampId).not.toBe(stamp);

    const bound = 'fi-owner-only-rejoin-' + Math.random().toString(36).slice(2);
    await db.insertFormationInvite(bound, 'sapp-owner-only-removed', founder.publicKey,
      message => signAs(founder, message), { totalUses: 1, strandId: id });
    await db.recordFormationUsage({ token: bound, strandId: id, ...mintConsent(bound) });
    expect(await db.countFormationUsage(bound)).toBe(1);
  }, 60_000);

  it('ValidationKey: a signed delete must carry a tombstone under the matching TableName (RevocationRecorded)', async () => {
    const key = 'val-tomb-' + Math.random().toString(36).slice(2);
    const { stamp } = await enrollValidationKey(key);
    const removeSig = (): string => signAs(founder, validationKeyMessage(node.partyId, 'remove', key, stamp));

    // Fully authorized — the ONLY missing piece is the tombstone.
    await expectConstraintFailure(
      rawDeleteValidationKey(founder.publicKey, removeSig(), key),
      'RevocationRecorded',
    );
    expect(await validationKeyRow(key)).toBeDefined();

    // A tombstone filed under another table's name does not satisfy the scoped subquery.
    await expectConstraintFailure(
      inTransaction(async () => {
        await rawDeleteValidationKey(founder.publicKey, removeSig(), key);
        await tombstoneStamp('OwnerKey', key, stamp);
      }),
      'RevocationRecorded',
    );
    expect(await validationKeyRow(key)).toBeDefined();

    // The legitimate shape: signed delete + matching tombstone in ONE transaction.
    await removeValidationKey(key, stamp);
    expect(await validationKeyRow(key)).toBeUndefined();
  }, 60_000);

  it('Strand: a signed delete must carry a tombstone under the matching TableName (RevocationRecorded)', async () => {
    const id = 'strand-tomb-' + Math.random().toString(36).slice(2);
    const { stamp } = await seatStrand(id);
    const removeSig = (): string => signAs(founder, strandRemoveMessage(node.partyId, id, stamp));

    await expectConstraintFailure(
      rawDeleteStrand(founder.publicKey, removeSig(), id),
      'RevocationRecorded',
    );
    expect(await strandRow(id)).toBeDefined();

    await expectConstraintFailure(
      inTransaction(async () => {
        await rawDeleteStrand(founder.publicKey, removeSig(), id);
        await tombstoneStamp('CadrePeer', id, stamp);
      }),
      'RevocationRecorded',
    );
    expect(await strandRow(id)).toBeDefined();

    await removeStrand(id, stamp);
    expect(await strandRow(id)).toBeUndefined();
  }, 60_000);

  it('a signed delete must carry a tombstone naming the REMOVED ROW, not just its stamp (RevocationRecorded)', async () => {
    // RowKey is what Strand.AuthorizedInsert's consent branch reads, so a removal that files a
    // misnamed tombstone would silently fail to foreclose the id. RevocationRecorded binds it at
    // the removal site for every guarded table — Strand because it is load-bearing there, and
    // CadrePeer to pin that the convention ("RowKey is the row's primary key") is enforced, not
    // just writer discipline.
    const id = 'strand-rowkey-' + Math.random().toString(36).slice(2);
    const { stamp } = await seatStrand(id);
    await expectConstraintFailure(
      inTransaction(async () => {
        await rawDeleteStrand(founder.publicKey, signAs(founder, strandRemoveMessage(node.partyId, id, stamp)), id);
        await tombstoneStamp('Strand', 'some-other-strand-id', stamp);
      }),
      'RevocationRecorded',
    );
    expect(await strandRow(id)).toBeDefined();

    const peerId = '12D3KooWRowKeyBindingTarget';
    const { stamp: peerStamp } = await admitPeer(peerId);
    await expectConstraintFailure(
      inTransaction(async () => {
        await rawDeleteCadrePeer(
          founder.publicKey,
          signB64(founder, cadrePeerRemoveDigest(node.partyId, peerId, peerStamp)),
          peerId,
        );
        await tombstoneStamp('CadrePeer', '12D3KooWSomeOtherPeer', peerStamp);
      }),
      'RevocationRecorded',
    );
    expect(await cadrePeerRow(peerId)).toBeDefined();

    // Both rows still remove cleanly once the tombstone names them correctly.
    await removeStrand(id, stamp);
    await removeCadrePeer(peerId, peerStamp);
    expect(await strandRow(id)).toBeUndefined();
    expect(await cadrePeerRow(peerId)).toBeUndefined();
  }, 60_000);

  it('ValidationKey: a captured enrollment approval cannot re-seat a removed key, but a fresh stamp can', async () => {
    const key = 'val-replay-' + Math.random().toString(36).slice(2);
    const { stamp, addSig } = await enrollValidationKey(key);
    await removeValidationKey(key, stamp);
    expect(await validationKeyRow(key)).toBeUndefined();

    // Replay the captured enrollment VERBATIM: the signature still verifies and the founder
    // is still an owner, so `AuthorizedInsert` passes — only `NotRevoked` stands.
    await expectConstraintFailure(
      rawInsertValidationKey(founder.publicKey, addSig, key, stamp),
      'NotRevoked',
    );
    expect(await validationKeyRow(key)).toBeUndefined();

    // Removal retires the STAMP, not the identity: a fresh stamp + fresh signature re-enrolls.
    const freshStampId = freshStamp();
    await rawInsertValidationKey(
      founder.publicKey,
      signAs(founder, validationKeyMessage(node.partyId, 'add', key, freshStampId)),
      key,
      freshStampId,
    );
    expect(await validationKeyRow(key)).toBeDefined();
  }, 60_000);

  it('Strand: a captured add approval cannot re-seat a removed strand, but a fresh stamp can', async () => {
    const id = 'strand-replay-' + Math.random().toString(36).slice(2);
    const memberPrivateKey = 'member-key-' + Math.random().toString(36).slice(2);
    const { stamp, addSig } = await seatStrand(id, 'c', memberPrivateKey);
    await removeStrand(id, stamp);
    expect(await strandRow(id)).toBeUndefined();

    await expectConstraintFailure(
      rawInsertStrand(founder.publicKey, addSig, id, 'c', memberPrivateKey, stamp),
      'NotRevoked',
    );
    expect(await strandRow(id)).toBeUndefined();

    const freshStampId = freshStamp();
    await rawInsertStrand(
      founder.publicKey,
      signAs(founder, strandAddMessage(node.partyId, id, 'c', memberPrivateKey, freshStampId)),
      id,
      'c',
      memberPrivateKey,
      freshStampId,
    );
    expect(await strandRow(id)).toBeDefined();
  }, 60_000);

  // ── The tombstone table keeps itself honest ────────────────────────────────

  it('Revocation: tombstoning a LIVE row\'s stamp is refused on every TableName branch (RowIsGone)', async () => {
    // No accompanying delete: retiring a live stamp would let the NEXT delete of that row
    // ride a pre-planted tombstone, decoupling retirement from the removal transaction.
    const founderStamp = await stampIdOf(founder.publicKey);
    await expectConstraintFailure(tombstoneStamp('OwnerKey', founder.publicKey, founderStamp), 'RowIsGone');

    const peerId = '12D3KooWLiveStampTarget';
    const { stamp } = await admitPeer(peerId);
    await expectConstraintFailure(tombstoneStamp('CadrePeer', peerId, stamp), 'RowIsGone');

    const valKey = 'val-live-stamp-' + Math.random().toString(36).slice(2);
    const { stamp: valStamp } = await enrollValidationKey(valKey);
    await expectConstraintFailure(tombstoneStamp('ValidationKey', valKey, valStamp), 'RowIsGone');

    const strandId = 'strand-live-stamp-' + Math.random().toString(36).slice(2);
    const { stamp: strandStamp } = await seatStrand(strandId);
    await expectConstraintFailure(tombstoneStamp('Strand', strandId, strandStamp), 'RowIsGone');

    const deviceTokenPeerId = '12D3KooWLiveStampTargetDeviceToken';
    const { stamp: deviceTokenStamp } = await seatDeviceToken(deviceTokenPeerId);
    await expectConstraintFailure(tombstoneStamp('DeviceToken', deviceTokenPeerId, deviceTokenStamp), 'RowIsGone');

    const joinedId = 'joined-live-stamp-' + Math.random().toString(36).slice(2);
    await db.insertJoinedStrand({ Id: joinedId, Type: 'o', MemberPrivateKey: null }, founder.publicKey, m => signAs(founder, m));
    const joinedStamp = await db.queryJoinedStrandStampId(joinedId);
    await expectConstraintFailure(tombstoneStamp('JoinedStrand', joinedId, joinedStamp!), 'RowIsGone');

    const now = Date.now();
    const pending = await db.insertJoinRequest({
      Id: pendingJoinId('token-live-stamp-' + Math.random().toString(36).slice(2)),
      Invitation: 'invitation', Disclosure: '{}', RequestedAt: now, ExpiresAt: now + 60_000,
    }, founder.publicKey, m => signAs(founder, m));
    await expectConstraintFailure(tombstoneStamp('JoinRequest', pending.Id, pending.StampId), 'RowIsGone');

    const extensionId = 'extlivestamp' + Math.random().toString(36).slice(2);
    await db.insertExtension(extensionId, 1, founder.publicKey, m => signAs(founder, m));
    await expectConstraintFailure(tombstoneStamp('Extension', extensionId, await extensionStampOf(extensionId)), 'RowIsGone');
  }, 60_000);

  it('Revocation: a TableName outside the guarded set is refused (every RowIsGone branch false)', async () => {
    // `FormationInvite` carries a unique StampId but is NOT revocable — invites are
    // insert/delete only and their stamps are never retired — so no RowIsGone branch
    // names it and a tombstone against it is refused.
    await expectConstraintFailure(tombstoneStamp('FormationInvite', 'fi-not-revocable', freshStamp()), 'RowIsGone');
  }, 60_000);

  it('Revocation: a tombstone is permanent — delete refused, and update may move only the counter (NoDelete / ReissueOnly / AuthorizedReissue)', async () => {
    // Retiring a never-existing stamp is allowed and harmless: a stamp carries 128 bits of
    // CSPRNG output, so a future legitimate stamp cannot collide with a pre-planted tombstone.
    // Every write below keys on StampId ALONE — matching production (reissueRevocations) —
    // because equality over the full composite primary key (TableName, StampId) hits the
    // point-lookup descent that has been observed missing an existing row (see the statement
    // comment in reissueRevocations).
    const rowKey = '12D3KooWOrphanTombstoneTarget';
    const orphan = freshStamp();
    await tombstoneStamp('CadrePeer', rowKey, orphan);

    // Withdrawal is dead outright: NoDelete is the only on-delete constraint, so the
    // unsigned shape pins it alone (control-revocation-reissue.spec.ts pins the
    // owner-signed shape).
    await expectConstraintFailure(
      rawDb.exec('delete from CadreControl.Revocation where StampId = ?', [orphan]),
      'NoDelete',
    );

    // An update that touches the identity is refused even when FULLY owner-authorized:
    // the founder signs the reissue digest over the NEW values and the counter moves
    // upward, so AuthorizedReissue passes and the identity clause of ReissueOnly is the
    // single rejector.
    const rotatedStamp = freshStamp();
    await expectConstraintFailure(
      rawDb.exec(
        `update CadreControl.Revocation
           with context OwnerKey = ?, Signature = ?
           set StampId = ?, ReissuedAt = 1
           where StampId = ?`,
        [
          founder.publicKey,
          signAs(founder, reissueMessage(node.partyId, 'CadrePeer', rowKey, rotatedStamp, 1)),
          rotatedStamp,
          orphan,
        ],
      ),
      'ReissueOnly',
    );

    // The stored signer pair is the filing owner's for good: a fully authorized re-issue that
    // rewrites it, to another value or to null, is refused by the same clause.
    const reissueSig = signAs(founder, reissueMessage(node.partyId, 'CadrePeer', rowKey, orphan, 1));
    for (const [signerKey, signerSig] of [[founder.publicKey, reissueSig], [null, null]] as const) {
      await expectConstraintFailure(
        rawDb.exec(
          `update CadreControl.Revocation
             with context OwnerKey = ?, Signature = ?
             set ReissuedAt = 1, SignerKey = ?, SignerSig = ?
             where StampId = ?`,
          [founder.publicKey, reissueSig, signerKey, signerSig, orphan],
        ),
        'ReissueOnly',
      );
    }

    // And a counter-only bump is an OWNER action: identity untouched and moving upward,
    // so ReissueOnly passes and AuthorizedReissue is the single rejector of the unsigned
    // shape. (The accept direction lives in control-revocation-reissue.spec.ts.)
    //
    // "Unsigned" is a PRESENT `with context` clause bound to nulls, matching
    // `rawTombstone(null, null, …)`: a null OwnerKey matches no row in the constraint's
    // `exists (select 1 from OwnerKey A where A.Key = context.OwnerKey …)`, so the check
    // fails by name. Omitting the clause outright would instead die at plan time — a
    // table declaring mutation context requires its NOT NULL variables from any statement
    // whose constraints read them — which is fail-closed but not the named rejection this
    // probe pins.
    await expectConstraintFailure(
      rawDb.exec(
        `update CadreControl.Revocation
           with context OwnerKey = ?, Signature = ?
           set ReissuedAt = 1
           where StampId = ?`,
        [null, null, orphan],
      ),
      'AuthorizedReissue',
    );

    const still = await rawDb.get(
      'select StampId, ReissuedAt, SignerKey, SignerSig from CadreControl.Revocation where StampId = ?',
      [orphan],
    );
    expect(still).toBeDefined();
    expect(Number(still?.ReissuedAt)).toBe(0);
    expect(still?.SignerKey).toBe(founder.publicKey);
    expect(still?.SignerSig).toBe(signAs(founder, revocationMessage(node.partyId, 'CadrePeer', rowKey, orphan)));
  }, 60_000);

  // ── Appending a tombstone is itself an OWNER action (Authorized) ───────────
  //
  // `RowIsGone` and `NoDelete` / `ReissueOnly` above only constrain WHEN a stamp may be
  // retired and that retirement sticks — none asks WHO is retiring it. Without `Authorized` any writer
  // reaching the replicated control database could append here, and the two concrete
  // consequences (measured before the constraint landed) are inverted in the FLOOD and
  // PRE-BLOCK tests below.

  it('Revocation: an UNSIGNED tombstone is refused (Authorized)', async () => {
    const peerId = '12D3KooWUnsignedTombstoneTarget';
    await expectConstraintFailure(
      rawTombstone(null, null, 'CadrePeer', peerId, freshStamp()),
      'Authorized',
    );
    // A context owner with no signature, and a signature with no owner, are equally dead:
    // the CHECK needs BOTH halves to name a live OwnerKey row.
    const stamp = freshStamp();
    await expectConstraintFailure(
      rawTombstone(founder.publicKey, null, 'CadrePeer', peerId, stamp),
      'Authorized',
    );
    await expectConstraintFailure(
      rawTombstone(null, signAs(founder, revocationMessage(node.partyId, 'CadrePeer', peerId, stamp)), 'CadrePeer', peerId, stamp),
      'Authorized',
    );
  }, 60_000);

  it('Revocation: a tombstone signed by a NON-OWNER is refused (Authorized)', async () => {
    const stranger = freshKeyPair();
    const peerId = '12D3KooWNonOwnerTombstoneTarget';
    const stamp = freshStamp();

    // Own key, own signature — valid ed25519, but no OwnerKey row names it.
    await expectConstraintFailure(
      rawTombstone(
        stranger.publicKey,
        signAs(stranger, revocationMessage(node.partyId, 'CadrePeer', peerId, stamp)),
        'CadrePeer',
        peerId,
        stamp,
      ),
      'Authorized',
    );

    // Claiming the founder's key does not help: `verify` runs against the key the
    // OwnerKey row stores, not against whoever signed.
    await expectConstraintFailure(
      rawTombstone(
        founder.publicKey,
        signAs(stranger, revocationMessage(node.partyId, 'CadrePeer', peerId, stamp)),
        'CadrePeer',
        peerId,
        stamp,
      ),
      'Authorized',
    );
  }, 60_000);

  it('Revocation: a tombstone that stores a signer pair other than the context pair is refused (Authorized)', async () => {
    // The stored pair is what a node that received the row by replication verifies, so it
    // must be the pair verified at write time. Every probe carries a valid founder context
    // over an orphan stamp, so only the pin can reject. Each probe breaks one clause: a null
    // in either column (null-safety), or the other owner's value in either column.
    const second = freshKeyPair();
    await enrollByFounder(second);
    const peerId = '12D3KooWSignerPinTarget';
    const stamp = freshStamp();
    const founderSig = signAs(founder, revocationMessage(node.partyId, 'CadrePeer', peerId, stamp));
    const secondSig = signAs(second, revocationMessage(node.partyId, 'CadrePeer', peerId, stamp));
    for (const stored of [
      { signerKey: founder.publicKey, signerSig: null },
      { signerKey: null, signerSig: founderSig },
      { signerKey: founder.publicKey, signerSig: secondSig },
      { signerKey: second.publicKey, signerSig: founderSig },
    ]) {
      await expectConstraintFailure(
        rawTombstone(founder.publicKey, founderSig, 'CadrePeer', peerId, stamp, stored),
        'Authorized',
      );
    }
    expect((await db.queryRevokedStamps('CadrePeer')).size).toBe(0);
  }, 60_000);

  it('Revocation: an owner signature does not transplant across TableName, RowKey or StampId (Authorized)', async () => {
    // The digest binds the WHOLE row, so one owner-signed tombstone authorizes exactly one
    // (TableName, RowKey, StampId) triple — otherwise a single genuine retirement would be
    // a reusable warrant to retire anything.
    const peerId = '12D3KooWTransplantTombstoneTarget';
    const signedStamp = freshStamp();
    const otherStamp = freshStamp();

    await expectConstraintFailure(
      rawTombstone(
        founder.publicKey,
        signAs(founder, revocationMessage(node.partyId, 'CadrePeer', peerId, signedStamp)),
        'CadrePeer',
        peerId,
        otherStamp,
      ),
      'Authorized',
    );

    await expectConstraintFailure(
      rawTombstone(
        founder.publicKey,
        signAs(founder, revocationMessage(node.partyId, 'OwnerKey', peerId, signedStamp)),
        'CadrePeer',
        peerId,
        signedStamp,
      ),
      'Authorized',
    );

    // A signature over a DIFFERENT RowKey does not transplant either: the consent branch
    // of Strand.AuthorizedInsert trusts the stored RowKey, so an owner signature must
    // cover exactly the row name the tombstone files under.
    await expectConstraintFailure(
      rawTombstone(
        founder.publicKey,
        signAs(founder, revocationMessage(node.partyId, 'CadrePeer', '12D3KooWSomeOtherPeer', signedStamp)),
        'CadrePeer',
        peerId,
        signedStamp,
      ),
      'Authorized',
    );

    // And the pre-RowKey 2-field digest shape is dead: a signature omitting RowKey
    // entirely never verifies against the 3-field digest the schema binds.
    await expectConstraintFailure(
      rawTombstone(
        founder.publicKey,
        signAs(founder, buildAuthorizationMessage('CadreControl.Revocation', 'remove', node.partyId, ['CadrePeer', signedStamp])),
        'CadrePeer',
        peerId,
        signedStamp,
      ),
      'Authorized',
    );
  }, 60_000);

  it('Revocation: the delete\'s own remove signature does not double as the tombstone\'s (Authorized)', async () => {
    // A legitimate removal transaction mints TWO owner signatures over the same stamp: one
    // for the guarded table's delete, one for the tombstone. Domain separation
    // ('CadreControl.CadrePeer' vs 'CadreControl.Revocation') is what keeps them from
    // standing in for each other — so a captured delete approval never buys a retirement,
    // and vice versa. Probed against an orphan stamp (no live row), so `RowIsGone` passes
    // and only `Authorized` can reject.
    const orphan = freshStamp();
    const peerId = '12D3KooWDigestTransplantTarget';
    await expectConstraintFailure(
      rawTombstone(
        founder.publicKey,
        signB64(founder, cadrePeerRemoveDigest(node.partyId, peerId, orphan)),
        'CadrePeer',
        peerId,
        orphan,
      ),
      'Authorized',
    );

    // Same test from the OwnerKey side, where both digests are raw-byte encoded — so the
    // rejection is the domain tag doing the work, not an encoding mismatch.
    const ownerOrphan = freshStamp();
    const ghost = freshKeyPair();
    await expectConstraintFailure(
      rawTombstone(
        founder.publicKey,
        signAs(founder, removeMessage(node.partyId, ghost.publicKey, ownerOrphan)),
        'OwnerKey',
        ghost.publicKey,
        ownerOrphan,
      ),
      'Authorized',
    );
  }, 60_000);

  it('Revocation: unsigned appends cannot FLOOD the append-only table', async () => {
    // Before `Authorized`, 25 bare inserts were accepted and permanent — they replicate
    // party-wide and `listAuthorizedMembers` re-reads the whole retired set per inbound
    // gate request, so the table is a growth surface worth gating.
    for (let i = 0; i < 25; i++) {
      await expectConstraintFailure(
        rawTombstone(null, null, 'CadrePeer', '12D3KooWFloodTarget' + i, freshStamp()),
        'Authorized',
      );
    }
    expect((await db.queryRevokedStamps('CadrePeer')).size).toBe(0);
  }, 60_000);

  it('Revocation: an unsigned tombstone cannot PRE-BLOCK a peer that is not locally visible', async () => {
    // The sharper consequence: `RowIsGone` reads LOCALLY VISIBLE rows, so a tombstone
    // naming a peer this node has not converged on passes it. Unauthenticated, that
    // evicted the peer party-wide AND permanently foreclosed the owner's own later
    // admission of that exact row via `NotRevoked`.
    const peerId = '12D3KooWPreBlockTarget';
    const stamp = freshStamp();
    expect(await cadrePeerRow(peerId)).toBeUndefined();

    await expectConstraintFailure(
      rawTombstone(null, null, 'CadrePeer', peerId, stamp),
      'Authorized',
    );
    expect((await db.queryRevokedStamps('CadrePeer')).size).toBe(0);

    // The admission the pre-block would have refused forever still goes through.
    await rawInsertCadrePeer(
      founder.publicKey,
      signB64(founder, cadrePeerVoucherDigest(node.partyId, peerId, stamp)),
      peerId,
      stamp,
    );
    expect(await cadrePeerRow(peerId)).toBeDefined();
  }, 60_000);

  it('Revocation: ANY live owner may file a tombstone, not only the founder', async () => {
    // The CHECK matches `context.OwnerKey` against the OwnerKey SET, so authority is
    // "an owner", not "the founding key" — the same rule every sibling table uses.
    // Pinned in the accept direction so a future narrowing to the founder is a failure
    // here rather than a silently broken second owner device.
    const second = freshKeyPair();
    await enrollByFounder(second);

    const peerId = '12D3KooWSecondOwnerRetires';
    const { stamp } = await admitPeer(peerId);

    await inTransaction(async () => {
      await rawDeleteCadrePeer(
        second.publicKey,
        signB64(second, cadrePeerRemoveDigest(node.partyId, peerId, stamp)),
        peerId,
      );
      await rawTombstone(
        second.publicKey,
        signAs(second, revocationMessage(node.partyId, 'CadrePeer', peerId, stamp)),
        'CadrePeer',
        peerId,
        stamp,
      );
    });

    expect(await cadrePeerRow(peerId)).toBeUndefined();
    expect((await db.queryRevokedStamps('CadrePeer')).has(stamp)).toBe(true);
  }, 60_000);

  it('Revocation: a tombstone signed by an owner REMOVED since is refused (Authorized reads live OwnerKey)', async () => {
    // `Authorized` reads the LIVE OwnerKey table, not `committed.OwnerKey` (see the
    // constraint comment) — so a signature minted while its key was an owner dies the
    // moment that key leaves the set, exactly like every sibling rule. Probed against an
    // orphan stamp so `RowIsGone` passes and only `Authorized` can reject.
    const second = freshKeyPair();
    const { stamp: secondStamp } = await enrollByFounder(second);

    const orphan = freshStamp();
    const orphanPeerId = '12D3KooWRemovedOwnerTombstoneTarget';
    const signedWhileOwner = signAs(second, revocationMessage(node.partyId, 'CadrePeer', orphanPeerId, orphan));

    await removeOwnerKey(second, secondStamp);
    expect(await ownerKeys()).toEqual([founder.publicKey]);

    await expectConstraintFailure(
      rawTombstone(second.publicKey, signedWhileOwner, 'CadrePeer', orphanPeerId, orphan),
      'Authorized',
    );
    expect((await db.queryRevokedStamps('CadrePeer')).size).toBe(0);
  }, 60_000);

  // ── The PRODUCTION removal paths still satisfy Authorized ──────────────────
  //
  // Every test above writes its tombstone through this file's own signing helper. These
  // four drive the real removal APIs instead, so a mismatch between what the shipped code
  // signs and what the schema verifies fails here rather than in the field. Both
  // encodings are covered: `deleteStrand` / `deleteValidationKey` are handed signers over
  // raw canonical bytes, `removePeer` hands one that signs the base64url digest string.

  it('removePeer retires the stamp end to end (raw-bytes and digest-string signers agree)', async () => {
    await node.initializeSeedBootstrap(founder.privateKey);
    const droneKey = await generateKeyPair('Ed25519');
    const peerId = peerIdFromPrivateKey(droneKey).toString();

    await node.authorizePeer(peerId, ['/ip4/192.168.1.100/tcp/4001']);
    const stamp = await db.queryCadrePeerStampId(peerId);
    expect(stamp).not.toBeNull();

    await node.removePeer(peerId);
    expect(await cadrePeerRow(peerId)).toBeUndefined();
    expect((await db.queryRevokedStamps('CadrePeer')).has(stamp!)).toBe(true);
  }, 60_000);

  it('deleteValidationKey retires the stamp end to end', async () => {
    const key = 'val-prod-delete-' + Math.random().toString(36).slice(2);
    await db.insertValidationKey(key, founder.publicKey, message => signAs(founder, message));
    const stamp = await db.queryValidationKeyStampId(key);
    expect(stamp).not.toBeNull();

    await db.deleteValidationKey(key, founder.publicKey, message => signAs(founder, message));
    expect(await validationKeyRow(key)).toBeUndefined();
    expect((await db.queryRevokedStamps('ValidationKey')).has(stamp!)).toBe(true);
  }, 60_000);

  it('deleteStrand retires the stamp end to end', async () => {
    const id = 'strand-prod-delete-' + Math.random().toString(36).slice(2);
    const { stamp } = await seatStrand(id);

    await db.deleteStrand(id, founder.publicKey, message => signAs(founder, message));
    expect(await strandRow(id)).toBeUndefined();
    expect((await db.queryRevokedStamps('Strand')).has(stamp)).toBe(true);

    // The tombstone names WHICH row was retired — the consent branch of
    // Strand.AuthorizedInsert depends on RowKey carrying the strand id.
    const tombstone = await rawDb.get(
      'select RowKey from CadreControl.Revocation where TableName = ? and StampId = ?',
      ['Strand', stamp],
    );
    expect(tombstone?.RowKey).toBe(id);
  }, 60_000);

  it('insertOwnerKeyVouched then deleteOwnerKey: the add stores its voucher, the removal retires the stamp and stores its signer', async () => {
    const reasons: string[] = [];
    db.setMembershipChangeListener(async (reason) => { reasons.push(reason); });
    const sign = (message: Uint8Array) => signAs(founder, message);
    const second = freshKeyPair();

    expect(await db.insertOwnerKeyVouched(second.publicKey, founder.publicKey, sign)).toBe(true);
    const stamp = await stampIdOf(second.publicKey);
    const added = await rawDb.get('select VouchOwner, VouchSig from CadreControl.OwnerKey where Key = ?', [second.publicKey]);
    expect(added?.VouchOwner).toBe(founder.publicKey);
    expect(added?.VouchSig).toBe(signAs(founder, enrollMessage(node.partyId, second.publicKey, stamp)));
    // The read-side verifiers rebuild the digest independently of the writer's message builder.
    expect(verifyOwnerKeyVoucher(node.partyId, second.publicKey, null, stamp, added?.VouchOwner as string, added?.VouchSig as string)).toBe(true);

    expect(await db.deleteOwnerKey(second.publicKey, founder.publicKey, sign)).toBe(true);
    expect(await ownerKeys()).toEqual([founder.publicKey]);
    expect((await db.queryRevokedStamps('OwnerKey')).has(stamp)).toBe(true);
    const [tombstone] = (await db.queryRevocations()).filter(row => row.stampId === stamp);
    expect(tombstone?.signerKey).toBe(founder.publicKey);
    expect(tombstone?.signerSig).toBe(signAs(founder, revocationMessage(node.partyId, 'OwnerKey', second.publicKey, stamp)));
    expect(verifyRevocationSigner(node.partyId, tombstone!)).toBe(true);
    expect(reasons).toEqual(['owner-key-add', 'owner-key-remove']);
  }, 60_000);
});
