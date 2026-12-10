/**
 * The single definition of the field vector every signed control-plane message
 * covers. Both producers of signed bytes — `control-database.ts`'s
 * `buildAuthorizationMessage` (raw digest bytes) and `peer-authorization.ts`'s
 * digest helpers (base64url digest strings) — build their vector here, so the
 * byte layout cannot drift between them or away from the SQL constraints in
 * `schemas/control.qsql`.
 *
 * Every vector leads with two fixed literals and the party id:
 *
 *   digest(<domain>, <action>, <party id>, <row field 1>, ..., <row field n>)
 *
 * so a signature verifies ONLY against the one rule, in the one party, it was
 * minted for. Without the tags, several rules built byte-identical tuples (e.g.
 * `ValidationKey` insert and `OwnerKey` insert both signed `digest(Key, StampId)`),
 * so an approval for a narrow grant doubled as an approval for full ownership.
 * Without the party, two parties sharing an owner key (one node key owning two
 * cadres, a hardware owner key) would accept each other's approvals. The SQL side
 * reads the party from the node-local `party_id()` function `ControlDatabase`
 * registers (never from a context value or a replicated table), and every
 * TypeScript signer and verifier passes the party it is configured for.
 *
 * Two digests carry NO party ({@link UnboundControlDomain}): the `FormationUsage`
 * `'consent'` and `'vouch'` digests, whose signers do not know the party (see the
 * schema's `FormationUsage.Authorized` comment), and the offline `'Cadre.Enrollment'`
 * vouch, which no table checks.
 *
 * One more family of approvals is built here and read nowhere in this repository:
 * {@link extensionAuthorizationFields}, the `Ext.<id>` domain an extension's own
 * application asks the node's owner signer for. Same layout, disjoint domain —
 * see {@link ExtensionDomain} at the bottom of this file.
 *
 * This module deliberately has no Quereus / Optimystic / libp2p imports so the
 * lightweight verifiers (`peer-authorization.ts`, consumed by the offline
 * `cadre enroll register` check) can use it without pulling in the runtime.
 */

/**
 * Names of the CadreControl tables, in schema order. The single list: the
 * {@link ControlTable} union is derived from it and `ControlDatabase.countRows`
 * guards its dynamic `from` clause against it (keeping the table name off the
 * SQL-injection surface), so a new table cannot be added to one and missed in
 * the other.
 *
 * `Revocation` is here for the same two reasons as every other entry: it
 * derives a `'CadreControl.Revocation'` domain tag — its `Authorized` CHECK
 * verifies an owner signature over the `'remove'`-tagged digest that
 * `peer-authorization.ts`'s `revocationDigest` mints, and its `AuthorizedReissue`
 * CHECK the `'reissue'`-tagged digest `ControlDatabase.reissueRevocations`
 * signs — and `countRows` counts it.
 */
export const CONTROL_TABLES = [
  'OwnerKey',
  'ValidationKey',
  'Strand',
  'StrandPartyKey',
  'PendingStrandPartyKey',
  'JoinedStrand',
  'JoinRequest',
  'JoinSuccess',
  'JoinFailure',
  'CadrePeer',
  'DeviceToken',
  'StrandPeer',
  'FormationInvite',
  'FormationUsage',
  'CadreInvite',
  'CadreInviteUsage',
  'OwnerGrant',
  'OwnerGrantUsage',
  'Extension',
  'Revocation',
] as const;

/**
 * Name of a CadreControl table. Doubles as the table half of a
 * {@link ControlDomain} tag.
 */
export type ControlTable = typeof CONTROL_TABLES[number];

/**
 * The control tables whose rows carry a single-use `StampId` retired into
 * `CadreControl.Revocation` on delete — i.e. the ones the schema's
 * `NotRevoked` / `RevocationRecorded` CHECK pair guards, and the only values
 * `Revocation.RowIsGone` accepts in `TableName`. `Extract` from
 * {@link ControlTable} rather than a fresh literal list, so a renamed table is a
 * compile error here instead of a silently dead branch.
 *
 * `CadreInvite` and `OwnerGrant` are the two members whose rows are never deleted: a
 * tombstone there is a withdrawal over a row that stays (`NotRevoked` refuses re-seating
 * the withdrawn row; there is no `RevocationRecorded`, since nothing is ever removed), so
 * they are revocable without being removable — `control-database.ts`'s `RemovableTable`
 * excludes them.
 *
 * Lives in this import-free module rather than beside its main consumer
 * (`control-database.ts`) so the lightweight signers — `peer-authorization.ts`'s
 * `revocationDigest` — can type against it without pulling in the runtime.
 */
export type RevocableTable = Extract<ControlTable, 'OwnerKey' | 'CadrePeer' | 'ValidationKey' | 'Strand' | 'StrandPartyKey' | 'PendingStrandPartyKey' | 'JoinedStrand' | 'JoinRequest' | 'DeviceToken' | 'Extension' | 'CadreInvite' | 'OwnerGrant'>;

/**
 * What a signature authorizes, scoped to one table rule — or, for
 * `'Cadre.Enrollment'`, the offline peer vouch that `cadre enroll register`
 * verifies (no table checks it, so it needs its own domain to stay disjoint
 * from every table rule).
 */
export type ControlDomain = `CadreControl.${ControlTable}` | 'Cadre.Enrollment';

/**
 * The domains whose digests bind no party id — the only two
 * {@link unboundAuthorizationFields} accepts. `FormationUsage`: neither signer knows
 * the party, and the invitation token scopes the digest instead (the reason is at the
 * schema's `FormationUsage.Authorized` comment). `Cadre.Enrollment`: no table checks it.
 */
export type UnboundControlDomain = 'CadreControl.FormationUsage' | 'Cadre.Enrollment';

/** Every domain whose digests bind the party id — the only ones {@link controlAuthorizationFields} accepts. */
export type BoundControlDomain = Exclude<ControlDomain, UnboundControlDomain>;

/**
 * The action half of the tag:
 *  - `'add'` / `'remove'` — insert / delete of the named row.
 *  - `'vouch'` — an owner (or validation key) vouches the row's semantics
 *    without adding or removing it: the `CadrePeer` membership vouch (shared,
 *    deliberately, by its insert and its owner-update branch), the
 *    `FormationUsage` disclosure validation, and the offline enrollment vouch.
 *    `DeviceToken` has no `'vouch'` digest — its owner re-touch branch was
 *    removed (it rewrote the row outside the monotonicity guard), so an owner
 *    correcting a token deletes and re-inserts it.
 *  - `'publish'` — a peer self-signs its OWN record (the `CadrePeer` /
 *    `DeviceToken` self-update branches), with its own key rather than an
 *    owner key.
 *  - `'consent'` — a peer self-signs its OWN `FormationUsage` or
 *    `CadreInviteUsage` redemption (the joiner proving it agreed to join), with
 *    its own key, or the key an `OwnerGrantUsage` seats signs that it is held.
 *    Distinct from the approver's `'vouch'` over the same table so the two
 *    stored signatures are never interchangeable.
 *  - `'redeem'` — the holder of a `CadreInvite`'s or `OwnerGrant`'s private key
 *    proves possession on the usage row. Distinct from the `'consent'` over the
 *    same fields: the two signatures are by different keys and neither may stand
 *    in for the other.
 *  - `'reissue'` — an owner re-writes an existing `Revocation` tombstone,
 *    bumping its `ReissuedAt` counter so a tombstone committed while the node
 *    was alone can be re-broadcast. Distinct from `'remove'` so a tombstone
 *    append approval can never be replayed as a re-issue and vice versa.
 */
export type ControlAction = 'add' | 'remove' | 'vouch' | 'publish' | 'consent' | 'redeem' | 'reissue';

/**
 * The `CadreInvite` columns its `'add'` signature binds, in the schema's order and
 * with the row's stored forms: `expiresAt` is the engine-canonical `datetime` string
 * (`canonicalDatetime`), never epoch ms, because the SQL side digests
 * `cast(new.ExpiresAt as text)` after coercion. Structurally satisfied by a
 * `CadreInviteRow` (`types.ts`), which adds the issuer pair the signature does not cover.
 */
export interface CadreInviteSignedFields {
  key: string;
  peerId: string | null;
  expiresAt: string | null;
  totalUses: number | null;
  stampId: string;
}

/**
 * The row-field half of a `CadreInvite` `'add'` digest, shared by the signer
 * (`control-database.ts`'s `cadreInviteAddMessage`, raw bytes) and the verifier
 * (`peer-authorization.ts`'s `cadreInviteAddDigest`, base64url) so the two cannot
 * drift. SQL mirror, in `CadreInvite.AuthorizedInsert`:
 * `new.Key, coalesce(new.PeerId, ''), coalesce(cast(new.ExpiresAt as text), ''),
 * coalesce(cast(new.TotalUses as text), ''), new.StampId`.
 */
export function cadreInviteRowFields(row: CadreInviteSignedFields): string[] {
  return [
    row.key,
    row.peerId ?? '',
    row.expiresAt ?? '',
    row.totalUses === null ? '' : String(row.totalUses),
    row.stampId,
  ];
}

/**
 * The `OwnerGrant` columns its `'add'` signature binds, in the schema's order and with
 * the row's stored forms (`expiresAt` canonical, as {@link CadreInviteSignedFields}).
 * `label` is the label the seated `OwnerKey` row must carry: the issuer's choice, bound
 * here so the holder cannot seat the key under another name. Structurally satisfied by
 * an `OwnerGrantRow` (`types.ts`), which adds the issuer pair the signature does not cover.
 */
export interface OwnerGrantSignedFields {
  key: string;
  label: string | null;
  expiresAt: string | null;
  totalUses: number | null;
  stampId: string;
}

/**
 * The row-field half of an `OwnerGrant` `'add'` digest, shared by the signer
 * (`control-database.ts`'s `ownerGrantAddMessage`) and the verifier
 * (`peer-authorization.ts`'s `ownerGrantAddDigest`), as {@link cadreInviteRowFields} is.
 * SQL mirror, in `OwnerGrant.AuthorizedInsert`: `new.Key, coalesce(new.Label, ''),
 * coalesce(cast(new.ExpiresAt as text), ''), coalesce(cast(new.TotalUses as text), ''), new.StampId`.
 */
export function ownerGrantRowFields(row: OwnerGrantSignedFields): string[] {
  return [
    row.key,
    row.label ?? '',
    row.expiresAt ?? '',
    row.totalUses === null ? '' : String(row.totalUses),
    row.stampId,
  ];
}

/**
 * What a machine states about its part in one strand on its `CadreControl.StrandPeer` row.
 * `'client'`: it runs the strand without storing any of its blocks (`NodeRoles.strandCohortMember`
 * off). A serving machine states no role (`null` on the row), which is also what every row written
 * before the column existed means. The schema's `KnownStrandPeerRole` check admits the same values.
 */
export type StrandPeerRole = 'client';

/**
 * The `StrandPeer` columns its `'add'` signature binds, in the schema's order. Structurally
 * satisfied by a `StrandPeerRow` (`types.ts`), which adds the signature itself.
 */
export interface StrandPeerSignedFields {
  strandId: string;
  peerId: string;
  strandPeerId: string;
  role: StrandPeerRole | null;
}

/**
 * The row-field half of a `StrandPeer` `'add'` digest, shared by the signer
 * (`ControlDatabase.insertStrandPeer`) and the verifier (`peer-authorization.ts`'s
 * `strandPeerAddDigest`). Two forms, chosen by the row's own role, mirroring the two branches
 * of `StrandPeer.Authorized`: `new.StrandId, new.PeerId, new.StrandPeerId` when `role` is
 * null, the form every row before control schema version 5 was signed over, and the same with
 * `new.Role` appended when it is set. The framed digest is injective over its field list, so a
 * row signed over one form never verifies against the other; the schema's `StrandPeer` comment
 * says why the null form is kept rather than digesting `coalesce(Role, '')`.
 */
export function strandPeerRowFields(row: StrandPeerSignedFields): string[] {
  const fields = [row.strandId, row.peerId, row.strandPeerId];
  return row.role === null ? fields : [...fields, row.role];
}

/** The `PendingStrandPartyKey` columns its `'add'` signature binds, in the schema's order and with the row's stored forms. */
export interface PendingStrandPartyKeySignedFields {
  strandId: string;
  publicKey: string;
  sealedKey: string;
  superseded: string | null;
  stampId: string;
}

/**
 * The row-field half of a `PendingStrandPartyKey` `'add'` digest. SQL mirror, in
 * `PendingStrandPartyKey.AuthorizedInsert`:
 * `new.Id, new.PublicKey, new.SealedKey, coalesce(new.Superseded, ''), new.StampId`.
 */
export function pendingStrandPartyKeyRowFields(row: PendingStrandPartyKeySignedFields): string[] {
  return [row.strandId, row.publicKey, row.sealedKey, row.superseded ?? '', row.stampId];
}

/**
 * The full ordered field vector a party-bound control-plane signature covers. Digest
 * this with the crypto plugin's injective multi-field encoding (every field TEXT);
 * the SQL mirror passes the same literals as leading `digest(...)` arguments and
 * reads the party from its node-local `party_id()`:
 *
 *   TS:  digest(controlAuthorizationFields('CadreControl.X', 'add', partyId, [a, b]), 'sha256', ...)
 *   SQL: digest('CadreControl.X', 'add', party_id(), new.A, new.B)
 */
export function controlAuthorizationFields(
  domain: BoundControlDomain,
  action: ControlAction,
  partyId: string,
  rowFields: string[],
): string[] {
  return [domain, action, partyId, ...rowFields];
}

/**
 * The field vector of the two party-free digests ({@link UnboundControlDomain}):
 *
 *   TS:  digest(unboundAuthorizationFields('CadreControl.FormationUsage', 'consent', [a, b]), 'sha256', ...)
 *   SQL: digest('CadreControl.FormationUsage', 'consent', new.A, new.B)
 */
export function unboundAuthorizationFields(
  domain: UnboundControlDomain,
  action: ControlAction,
  rowFields: string[],
): string[] {
  return [domain, action, ...rowFields];
}

/**
 * What an approval an EXTENSION's application asks for is scoped to: `Ext.<extension id>`.
 *
 * A separate type beside {@link ControlDomain}, not a template literal widening it: widened,
 * `'CadreControl.Extention'` would typecheck as a control domain and the compiler would stop
 * catching a misspelled table. Kept apart, the two sets are disjoint by construction — every
 * control domain is `CadreControl.<Table>` or `Cadre.Enrollment` — so an approval minted for an
 * extension can never satisfy a control rule, and a control approval can never satisfy an
 * extension's check.
 */
export type ExtensionDomain = `Ext.${string}`;

/** The domain tag extension `extensionId`'s approvals are scoped to. */
export function extensionDomain(extensionId: string): ExtensionDomain {
  return `Ext.${extensionId}`;
}

/**
 * The full ordered field vector an extension approval covers — {@link controlAuthorizationFields}
 * with the extension's own domain in front:
 *
 *   digest('Ext.<id>', <action>, <party id>, <field 1>, ..., <field n>)
 *
 * `action` is the application's own word for what the owner approved. Nothing in this repository
 * reads it, so it is an arbitrary string rather than a {@link ControlAction}; the extension that
 * asked for the approval is the only thing that knows what its actions mean.
 */
export function extensionAuthorizationFields(
  extensionId: string,
  action: string,
  partyId: string,
  rowFields: readonly string[],
): string[] {
  return [extensionDomain(extensionId), action, partyId, ...rowFields];
}
