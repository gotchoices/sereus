import debug from 'debug';
import { toString as uint8ArrayToString } from 'uint8arrays';
import { Database, registerPlugin } from '@quereus/quereus';
import type { VTablePluginInfo, FunctionPluginInfo, SqlParameters, SqlValue } from '@quereus/quereus';
import cryptoPlugin from '@optimystic/quereus-plugin-crypto/plugin';
import optimysticPlugin from '@optimystic/quereus-plugin-optimystic/plugin';
import { digest, randomBytes } from '@optimystic/quereus-plugin-crypto';
import { BearerTokenError, secretDigest, secretTag } from './secret-tag.js';
import type { Libp2p } from '@libp2p/interface';
import type { IRepo, WriteDurability } from '@optimystic/db-core';
import { createEmptyCollections, declaredCollectionIds, registerPartyIdFunction } from '@serfab/quereus-plugin-sereus';
import type { CollectionRegistrySource, SereusPluginResult } from '@serfab/quereus-plugin-sereus';
import { controlCommitDurability, type ControlCommitListeners } from './control-commit-durability.js';
import type { StrandRow, StrandPeerRow, StrandPeerRole, PendingStrandPartyKeyRow, SealedPendingPartyKey, JoinRequestRow, JoinOutcome, PendingJoin, PeerAddressRecord, CadrePeerRow, OwnerKeyRow, RevocationRow, DeviceTokenRecord, DeviceTokenRow, PushPlatform, CadreInviteRow, CadreInviteUsageRow, CadreInviteRedemptionResult, CadreInviteStatus, OwnerGrantRow, OwnerGrantUsageRow, OwnerGrantRedemptionResult, OwnerGrantStatus, SeedPeer, MachineRemovalWrites, InstalledExtension, InstalledExtensions } from './types.js';
import { APPLY_CONTROL_SCHEMA, CONTROL_SCHEMA_DECLARATION, CONTROL_SCHEMA_NAME, CONTROL_TABLES_ADDED_SINCE_BASELINE, controlSchemaFileDeclaration } from './control-schema.js';
import { refuseIncompatibleControlStore } from './control-schema-version.js';
import { decodeAlwaysOn } from './node-class.js';
import type { PublishedProfile } from './node-class.js';
import { canonicalDatetime } from './canonical-datetime.js';
import { controlAuthorizationFields, unboundAuthorizationFields, extensionAuthorizationFields, cadreInviteRowFields, ownerGrantRowFields, strandPeerRowFields, pendingStrandPartyKeyRowFields, CONTROL_TABLES } from './control-authorization.js';
import type { ControlTable, RevocableTable, BoundControlDomain, UnboundControlDomain, ControlAction, CadreInviteSignedFields, OwnerGrantSignedFields, StrandPeerSignedFields } from './control-authorization.js';
import { requireEd25519PublicKeyB64 } from './ed25519-key.js';
import { strandMemberKeyPair } from './strand-member-key.js';
import { verifyCadreInviteRow, verifyOwnerGrantRow, verifyStrandPeerRow } from './peer-authorization.js';
import { OWNER_KEY_MAX_LABEL } from './owner-key-export.js';
import { retryControlWrite, LOST_UPDATE_RETRY_POLICY, OWNER_REMOVAL_RETRY_POLICY, SCHEMA_INIT_RETRY_POLICY } from './control-write-retry.js';
import { nextOwnerRemovalStamp, OwnerKeyRemovalRefusedError } from './owner-keys.js';
import type { ControlWriteRetryOptions } from './control-write-retry.js';
import { isCohortUnreachableRead, retryControlRead } from './control-read-retry.js';
import type { ControlReadRetryOptions } from './control-read-retry.js';
import { chainMessages } from './control-retry.js';
import type { ControlRetryAbandonment } from './control-retry.js';
import { TableWatchRegistry } from './table-change-watch.js';
import type { TableChangeWatch, TableChangeWatchOptions } from './table-change-watch.js';
import { MembershipView } from './membership-view.js';
import type { FormationInviteFacts } from './formation-token.js';
import { describeThrown } from './describe-thrown.js';

export type { ControlTable, RevocableTable, ControlDomain, ControlAction } from './control-authorization.js';

const log = debug('sereus:cadre:control-db');
const timing = debug('sereus:cadre:timing');

/**
 * Generate a unique stamp ID for transaction authorization.
 * Format: 32 bytes base64url encoded
 * - First 16 bytes: SHA-256 hash of peer ID (for distributed uniqueness)
 * - Last 16 bytes: Random bytes (for collision resistance)
 */
export function generateStampId(peerId: string): string {
  // Hash the peer ID and get first 16 bytes (128 bits). A purely local ID
  // generator: never signed/verified against SQL, so the framed single-field
  // digest is fine (the changed framing is not cross-checked anywhere).
  const peerIdHash = digest([peerId], 'sha256', 'bytes') as Uint8Array;
  const peerIdHashPart = peerIdHash.slice(0, 16);

  // Generate 16 random bytes
  const randomPart = randomBytes(128, 'bytes') as Uint8Array;

  // Combine peer ID hash and random bytes
  const combined = new Uint8Array(32);
  combined.set(peerIdHashPart, 0);
  combined.set(randomPart, 16);

  // Convert to base64url
  return uint8ArrayToString(combined, 'base64url');
}

/**
 * Every method of {@link ControlDatabase} was called before `initialize()` or after `close()`.
 *
 * A named type rather than a plain `Error` because it is reachable mid-request and a handler
 * has to tell it apart from a refusal: `CadreNode.stop()` closes the control database before
 * it stops the control node, so a protocol handler is still registered and serving on a node
 * whose database is gone. The strand-formation responder answers it `'internal'` by name
 * (`strand-formation-manager.ts`, `refuseProvisioning`) instead of calling it a conflict.
 */
export class ControlDatabaseNotInitializedError extends Error {
  constructor() {
    super('ControlDatabase not initialized. Call initialize() first.');
    this.name = 'ControlDatabaseNotInitializedError';
  }
}

/**
 * A `FormationUsage` was to be recorded against a host `Strand` row that is not
 * present locally.
 *
 * Consent is bound to the strand's one-off `StampId` (see the consent branch of
 * `Strand.AuthorizedInsert`), so a writer not handed the stamp reads the live row before
 * inserting, and throws this when the row is absent rather than leaving it to fail the
 * deferred `StrandExists` CHECK at commit (a far less legible error). The formation
 * responder hands the stamp over from `ControlFormationUsageRecorder.resolveStrand`, which
 * reports an absent row as `missing`; a row removed after that read fails the CHECK instead.
 */
export class MissingHostStrandError extends BearerTokenError {
  constructor(readonly strandId: string, token: string) {
    super(`Cannot record formation usage for token tag=${secretTag(token)}: host strand ${strandId} is not present`, token);
    this.name = 'MissingHostStrandError';
  }
}

/**
 * A formation write was abandoned because the caller's `AbortSignal` fired BEFORE the
 * `FormationUsage` insert was issued — the invite's single use is NOT spent.
 *
 * Thrown by the formation write paths ({@link ControlDatabase.recordFormationUsage},
 * {@link ControlDatabase.redeemInvitation}) and by `ControlFormationUsageRecorder`'s
 * pre-approval checks when the responder's provisioning budget expires while the work is
 * still queued (e.g. behind the write lock) or still asking the approval hook. Never
 * thrown once the insert has been issued: a half-issued write must be allowed to land,
 * and the formation listener's settle grace then adopts it as a successful join. The
 * manager rethrows this error instead of mapping it to a retryable conflict — the
 * listener's timeout path owns the reply.
 */
export class FormationAbortedError extends BearerTokenError {
  constructor(
    token: string,
    operation: string,
    options?: { cause?: unknown }
  ) {
    super(`Formation ${operation} for token tag=${secretTag(token)} was aborted before its write was issued`, token, options);
    this.name = 'FormationAbortedError';
  }
}

/**
 * The invitation's seat budget is already spent: the count of recorded usage rows for the
 * invitation has reached its `TotalUses`, so this redemption cannot be given a seat. `token`
 * is the `FormationInvite.Token`, the `CadreInvite.Key` or the `OwnerGrant.Key`, whichever
 * table the caller redeemed against.
 *
 * Raised off the committed-count check ({@link ControlDatabase.assertSeatRemains}) ahead of
 * the write, inside {@link ControlDatabase.redeemInvitation} /
 * {@link ControlDatabase.recordFormationUsage}, off the same check for a cadre invitation
 * ({@link ControlDatabase.redeemCadreInvite}) and an owner grant
 * ({@link ControlDatabase.redeemOwnerGrant}), and off the unlocked re-check
 * `ControlFormationUsageRecorder.authorizeUsage` runs after an outside approval, before the
 * manager issues a membership pass — and off nothing else. It exists because
 * without it the refusal surfaces as a generic `CHECK constraint failed: Authorized` from the
 * schema's own count-based cap clause, which the manager answers with the retryable
 * `'token-unknown'` — sending the joiner round the inviting party's machines after a seat
 * none of them can give it.
 * Two redemptions of one token racing on the SAME node serialize behind the local write
 * queue, so the loser reads the winner's committed row and is refused here by name — the
 * use count `StrandFormationManager.validateToken` reads cannot catch that, since it was
 * read before either redemption wrote anything.
 */
export class InvitationExhaustedError extends BearerTokenError {
  constructor(
    token: string,
    readonly usesRecorded: number,
    readonly totalUses: number,
  ) {
    // One tagging rule for every table this error serves. A `CadreInvite.Key` or an
    // `OwnerGrant.Key` is a public key that could have been printed in full, and is tagged
    // anyway so the rule lives in one place — the redemption protocols log those keys in full
    // on their own adjacent lines, so nothing becomes harder to correlate.
    super(
      `Invitation tag=${secretTag(token)} is exhausted: ${usesRecorded} of ${totalUses} use(s) already recorded`,
      token
    );
    this.name = 'InvitationExhaustedError';
  }
}

/**
 * {@link ControlDatabase.seatCadreInvite} was refused by `CadreInvite.AuthorizedInsert`: the
 * row's `IssuerKey` is not an owner on THIS node, or its `IssuerSig` does not verify. The
 * common cause is the first — the issuing owner's `OwnerKey` row has not replicated here yet,
 * or that owner has since been removed — which is why the redemption protocol maps this to a
 * retryable code; a tampered row fails the same way and simply never succeeds.
 */
export class CadreInviteIssuerUnknownError extends Error {
  constructor(
    readonly inviteKey: string,
    readonly issuerKey: string,
    options?: { cause?: unknown }
  ) {
    super(
      `Cadre invitation ${inviteKey} cannot be seated here: its issuer ${issuerKey} is not an owner on this node, or its signature does not verify`,
      options
    );
    this.name = 'CadreInviteIssuerUnknownError';
  }
}

/**
 * {@link ControlDatabase.seatOwnerGrant} was refused by `OwnerGrant.AuthorizedInsert`: the
 * grant twin of {@link CadreInviteIssuerUnknownError}, for the same two causes (the issuer's
 * `OwnerKey` row has not replicated here yet or has since been removed; or a tampered row).
 * Its own class rather than a shared one so a caller that handles invitation and grant
 * bundles can tell by `instanceof` which credential was refused.
 */
export class OwnerGrantIssuerUnknownError extends Error {
  constructor(
    readonly grantKey: string,
    readonly issuerKey: string,
    options?: { cause?: unknown }
  ) {
    super(
      `Owner grant ${grantKey} cannot be seated here: its issuer ${issuerKey} is not an owner on this node, or its signature does not verify`,
      options
    );
    this.name = 'OwnerGrantIssuerUnknownError';
  }
}

/**
 * An issued row (a `CadreInvite` or an `OwnerGrant`) the cadre holds that this node cannot read
 * yet: {@link ControlDatabase.seatCadreInvite} / {@link ControlDatabase.seatOwnerGrant} had its
 * insert refused by a cohort member already holding the row, and a refreshed read here still
 * finds nothing; or the redemption that follows the seat finds no row. It clears once this
 * node's store catches up, which is why the redemption paths answer it with the retryable
 * `conflict` code.
 */
export class IssuedRowNotHereYetError extends Error {
  constructor(
    readonly table: IssuedTable,
    readonly key: string,
    options?: { cause?: unknown }
  ) {
    super(`${table} ${key} is held by the cadre but not readable on this node yet; try again once it has synced`, options);
    this.name = 'IssuedRowNotHereYetError';
  }
}

/**
 * The refusal {@link CadreInviteIssuerUnknownError} and {@link OwnerGrantIssuerUnknownError}
 * wrap — the constraint named, as the engine words it; both tables name theirs `AuthorizedInsert`.
 */
const ISSUER_UNAUTHORIZED = /CHECK constraint failed: AuthorizedInsert\b/;

/**
 * What a recorded `FormationUsage` row came out as.
 *
 * `usageStampId` is echoed back so a caller that obtained an approver sign-off can prove the
 * nonce it signed over is the one that landed — the two must match or
 * `FormationUsage.Authorized` rejects the row (see {@link formationVouchMessage}).
 */
export interface FormationUsageResult {
  /** The single-use nonce written to `UsageStampId` (the row's primary key) — the caller's, or a freshly minted one. */
  usageStampId: string;
}

/**
 * Parse a stored Quereus `datetime` value into epoch milliseconds.
 *
 * Quereus canonicalises a `datetime` column to a bare UTC `PlainDateTime` string
 * (e.g. `2026-06-04T12:34:56`, no `Z`). JS `Date` reads a timezone-less
 * date-time as LOCAL, so we append `Z` when no offset/zone is present to keep the
 * value anchored to UTC. Numbers (already epoch ms) pass through.
 */
function parseStoredDatetimeMs(value: string | number): number {
  if (typeof value === 'number') return value;
  const hasZone = /[zZ]$|[+-]\d\d:?\d\d$/.test(value);
  return new Date(hasZone ? value : `${value}Z`).getTime();
}

/**
 * Parse a nullable stored `datetime` column into epoch ms, mapping both "absent"
 * and "unparseable" to null — i.e. "no expiry". Shared by every `ExpiresAt`
 * reader so the NaN guard cannot drift between them.
 */
export function parseNullableStoredDatetimeMs(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const parsed = parseStoredDatetimeMs(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Build the canonical authorization message that owner signatures are bound to.
 *
 * The message is a SINGLE framed SHA-256 digest over the ordered field vector from
 * {@link controlAuthorizationFields} (the crypto plugin's injective multi-field
 * encoding): two fixed literals — the domain tag naming the table rule and the action
 * tag — then the party id, then the row fields in the schema's fixed order, with the
 * single-use StampId as the final field where the table has one:
 *
 *   message = sha256(encodeFields([domain, action, partyId, field_1, ..., StampId]))   // raw digest bytes
 *
 * ed25519 signs these raw digest bytes DIRECTLY (no second hash). The SQL constraints
 * verify the identical bytes with one variadic call
 * (`verify(digest('CadreControl.X', 'add', party_id(), field_1, ...), context.Signature, A.Key, 'ed25519')`):
 * SQL `digest(...)` returns the base64url string of the same digest, which `verify`'s default
 * base64url input encoding decodes back to those raw bytes — so signer and verifier
 * operate on the same bytes. Every field is TEXT on both sides (the SQL columns are
 * `cast(... as text)` / `coalesce(...,'')`; the TS args are strings), so the per-field
 * type tags agree. Binding the row contents closes captured-stamp replay; the leading
 * domain/action tags scope the signature to ONE table rule, so an approval minted for
 * one constraint can never satisfy another (e.g. a ValidationKey enrollment can no
 * longer double as an OwnerKey enrollment); the party id scopes it to ONE party, so two
 * parties sharing an owner key never accept each other's approvals. `partyId` is the
 * party the signer is configured for, and the SQL side reads its own through the
 * node-local `party_id()` ({@link registerPartyIdFunction}). Single source of truth:
 * every signed writer (and every test/harness signer) MUST build the message through
 * this function with the schema's tags and field order, or `verify` will reject the row.
 */
export function buildAuthorizationMessage(
  domain: BoundControlDomain,
  action: ControlAction,
  partyId: string,
  rowFields: string[],
): Uint8Array {
  return digestAuthorizationFields(controlAuthorizationFields(domain, action, partyId, rowFields));
}

/**
 * {@link buildAuthorizationMessage} for the two party-free digests (`UnboundControlDomain`):
 * the same framed digest with no party id after the tags.
 */
function buildUnboundAuthorizationMessage(
  domain: UnboundControlDomain,
  action: ControlAction,
  rowFields: string[],
): Uint8Array {
  return digestAuthorizationFields(unboundAuthorizationFields(domain, action, rowFields));
}

/**
 * The bytes an owner signs to approve one action of one control database EXTENSION
 * (`ExtensionHandle.signOwner`): {@link buildAuthorizationMessage}'s layout over the `Ext.<id>`
 * domain ({@link extensionAuthorizationFields}).
 *
 * `extensionId` comes from the handle the application holds and never from the caller, so an
 * application cannot ask for an approval tagged with another extension's domain — or with a
 * control one, which the disjoint domain sets already make unverifiable either way.
 *
 * Nothing in this repository verifies these: an extension's own SQL cannot reach
 * `CadreControl.OwnerKey`, so an extension that wants a tamper-evident record stores the signer
 * and the signature on its row and its app verifies them against `ExtensionHandle.ownerKeys()`
 * (docs/cadre/extensions.md → "The trust boundary").
 */
export function buildExtensionApprovalMessage(
  extensionId: string,
  action: string,
  partyId: string,
  rowFields: readonly string[],
): Uint8Array {
  return digestAuthorizationFields(extensionAuthorizationFields(extensionId, action, partyId, rowFields));
}

/**
 * The ONE place a field vector becomes signable bytes: the crypto plugin's injective multi-field
 * encoding, SHA-256, raw bytes. Every signer above goes through it so the byte layout has a single
 * definition, as the field vectors have one in `control-authorization.ts`.
 */
function digestAuthorizationFields(fields: readonly string[]): Uint8Array {
  return digest(fields, 'sha256', 'bytes') as Uint8Array;
}

/**
 * `party_id()`, the node-local party binding every party-bound `digest(...)` in the control schema
 * puts third. Defined in `@serfab/quereus-plugin-sereus` (`party-id-function.ts`), the package both
 * compositions that apply a party-bound schema reach — `ControlDatabase.initialize` below and
 * `connectToExtension` — so one SQL function has one definition. Re-exported here because this is
 * where callers and specs have always found it.
 */
export { registerPartyIdFunction };

/**
 * The exact bytes an outside approver signs to authorize ONE redemption of a
 * `ValidationUrl`-bearing `FormationInvite` — the TS mirror of the `'vouch'` digest in
 * `FormationUsage.Authorized`, in the schema's field order.
 *
 * The approval covers the whole redemption: the invitation (`token`), the single-use nonce
 * the JOINING peer minted for THIS redemption (`usageStampId`), the network being joined
 * (`strandId`), the joining peer's own ed25519 public key (`peerKey`), and the disclosure
 * text. That makes it non-transferable — an approval cannot be re-presented for another use
 * of the same invitation, another network, or another joiner — and the nonce's `unique`
 * column makes a verbatim re-presentation a duplicate-row rejection. The joiner mints the
 * nonce ({@link generateStampId}) and sends it in its contact message; sign these bytes over
 * that same nonce, then pass BOTH the nonce and the signature to
 * {@link ControlDatabase.redeemInvitation} / {@link ControlDatabase.recordFormationUsage}:
 * signing one nonce and inserting another fails the CHECK.
 *
 * No party id, unlike every owner digest: the approver is sent only these five fields
 * (`formation-approval.ts`), and the `token` it binds is a random secret seated in one
 * party's `FormationInvite` table (the schema's `FormationUsage.Authorized` comment).
 */
export function formationVouchMessage(fields: {
  token: string;
  usageStampId: string;
  strandId: string;
  peerKey: string;
  disclosure: string;
}): Uint8Array {
  return buildUnboundAuthorizationMessage('CadreControl.FormationUsage', 'vouch', [
    fields.token, fields.usageStampId, fields.strandId, fields.peerKey, fields.disclosure,
  ]);
}

/**
 * The exact bytes the JOINING peer signs to consent to ONE redemption of a
 * `FormationInvite` — the TS mirror of the `'consent'` digest in the schema's
 * `FormationUsage.PeerConsented` constraint, in its field order.
 *
 * A sibling of {@link formationVouchMessage}, not a replacement: the approver's vouch
 * says the redemption may proceed, this says the joiner itself agreed to it, and the
 * two are signed by different keys over the same nonce so neither can stand in for
 * the other. Verify the result with `peer-authorization.ts`'s
 * `verifyFormationConsent`, whose `formationConsentDigest` is the base64url twin of
 * this vector — the two must stay in lockstep.
 *
 * `strandId` is deliberately absent, unlike its vouch sibling: the joiner cannot know
 * the strand when it signs (a bound invite's host strand arrives only in the result
 * frame; an unbound strand is minted by the responder). The responder cannot
 * substitute one anyway — a bound invite is pinned to its own strand by `Authorized`,
 * and an unbound redemption mints a fresh strand, so there is no victim to name. The
 * party id is absent for the same reason (it too arrives only in the result frame) and
 * the `token` scopes the digest to one party instead, as for {@link formationVouchMessage}.
 */
export function formationConsentMessage(fields: {
  token: string;
  usageStampId: string;
  peerKey: string;
  disclosure: string;
}): Uint8Array {
  return buildUnboundAuthorizationMessage('CadreControl.FormationUsage', 'consent', [
    fields.token, fields.usageStampId, fields.peerKey, fields.disclosure,
  ]);
}

/**
 * The exact bytes an owner signs to seat a `CadreInvite` row — the TS mirror of the `'add'`
 * digest in `CadreInvite.AuthorizedInsert`, over the whole row in the schema's order with
 * nullable columns as `''` (`cadreInviteRowFields`, shared with the base64url verifier
 * `peer-authorization.ts`'s `cadreInviteAddDigest`). `expiresAt` must already be the stored
 * canonical `datetime` string ({@link canonicalDatetime}), as {@link ControlDatabase.insertCadreInvite}
 * produces it, or the signed segment will not match what the CHECK sees after coercion.
 */
export function cadreInviteAddMessage(partyId: string, row: CadreInviteSignedFields): Uint8Array {
  return buildAuthorizationMessage('CadreControl.CadreInvite', 'add', partyId, cadreInviteRowFields(row));
}

/** The fields both redemption signatures cover; see {@link cadreInviteRedeemMessage}. */
export interface CadreInviteRedemptionFields {
  inviteKey: string;
  /** The single-use nonce the redeeming device minted for this redemption (`generateStampId`). */
  usageStampId: string;
  /** The redeeming device's own ed25519 public key (base64url). */
  peerKey: string;
}

/**
 * The exact bytes the HOLDER of a cadre invitation signs, with the invitation's private key,
 * to redeem it once — the TS mirror of the `'redeem'` digest `CadreInviteUsage.InvitePossessed`
 * verifies against the invitation's public key. Binding the device and the nonce means a
 * captured redemption can admit no other device and spend no other use.
 */
export function cadreInviteRedeemMessage(partyId: string, fields: CadreInviteRedemptionFields): Uint8Array {
  return buildAuthorizationMessage('CadreControl.CadreInviteUsage', 'redeem', partyId, [
    fields.inviteKey, fields.usageStampId, fields.peerKey,
  ]);
}

/**
 * The exact bytes the DEVICE signs, with its own key, to consent to being admitted by one
 * redemption — the TS mirror of the `'consent'` digest `CadreInviteUsage.PeerConsented`
 * verifies against `PeerKey`. Same fields as {@link cadreInviteRedeemMessage} under a
 * distinct action tag, so neither signature can stand in for the other.
 */
export function cadreInviteConsentMessage(partyId: string, fields: CadreInviteRedemptionFields): Uint8Array {
  return buildAuthorizationMessage('CadreControl.CadreInviteUsage', 'consent', partyId, [
    fields.inviteKey, fields.usageStampId, fields.peerKey,
  ]);
}

/**
 * The exact bytes an owner signs to seat an `OwnerGrant` row — the TS mirror of the `'add'`
 * digest in `OwnerGrant.AuthorizedInsert`, over the whole row in the schema's order with
 * nullable columns as `''` (`ownerGrantRowFields`, shared with the base64url verifier
 * `peer-authorization.ts`'s `ownerGrantAddDigest`). `expiresAt` must already be the stored
 * canonical `datetime` string, as {@link ControlDatabase.insertOwnerGrant} produces it, for
 * the reason on {@link cadreInviteAddMessage}.
 */
export function ownerGrantAddMessage(partyId: string, row: OwnerGrantSignedFields): Uint8Array {
  return buildAuthorizationMessage('CadreControl.OwnerGrant', 'add', partyId, ownerGrantRowFields(row));
}

/** The fields both owner-grant redemption signatures cover; see {@link ownerGrantRedeemMessage}. */
export interface OwnerGrantRedemptionFields {
  grantKey: string;
  /** The single-use nonce the holder minted for this redemption (`generateStampId`). */
  usageStampId: string;
  /** The owner key being seated (base64url ed25519). */
  seatedKey: string;
}

/**
 * The exact bytes the HOLDER of an owner grant signs, with the grant's private key, to redeem
 * it once — the TS mirror of the `'redeem'` digest `OwnerGrantUsage.GrantPossessed` verifies
 * against the grant's public key. Binding the seated key and the nonce means a captured
 * redemption can seat no other key and spend no other use.
 */
export function ownerGrantRedeemMessage(partyId: string, fields: OwnerGrantRedemptionFields): Uint8Array {
  return buildAuthorizationMessage('CadreControl.OwnerGrantUsage', 'redeem', partyId, [
    fields.grantKey, fields.usageStampId, fields.seatedKey,
  ]);
}

/**
 * The exact bytes the SEATED key signs, proving the holder holds it — the TS mirror of the
 * `'consent'` digest `OwnerGrantUsage.OwnerConsented` verifies against `SeatedKey`. Same
 * fields as {@link ownerGrantRedeemMessage} under a distinct action tag, so neither
 * signature can stand in for the other.
 */
export function ownerGrantConsentMessage(partyId: string, fields: OwnerGrantRedemptionFields): Uint8Array {
  return buildAuthorizationMessage('CadreControl.OwnerGrantUsage', 'consent', partyId, [
    fields.grantKey, fields.usageStampId, fields.seatedKey,
  ]);
}

/**
 * Minimal interface for the CollectionFactory returned by the optimystic plugin.
 * We only need the methods we actually use.
 */
interface CollectionFactory {
  registerLibp2pNode(networkName: string, node: Libp2p, coordinatedRepo: IRepo): void;
  shutdown(): Promise<void>;
}

/** Result of registering the optimystic plugin */
interface OptimysticPluginResult extends Pick<SereusPluginResult, 'onCommitDurability' | 'onCommitFullyHeld'> {
  collectionFactory: CollectionFactory;
  vtables: VTablePluginInfo[];
  functions: FunctionPluginInfo[];
  /**
   * Hydrate Quereus's in-memory catalog from persisted optimystic vtab schemas.
   * Must run BEFORE applying CONTROL_SCHEMA on a warm restart so the declarative
   * diff sees the existing tables and skips re-emitting CREATE TABLE / CREATE INDEX
   * for each persisted control object. Idempotent; `{ tables: 0, indexes: 0 }` on a
   * cold/in-memory start. Mirrors the strand path's hydrate-before-apply (see
   * compose-strand.ts).
   */
  hydrate: (db: Database) => Promise<{ tables: number; indexes: number }>;
  /** The transaction bridge, whose registry holds every collection a control table opened; see {@link ControlDatabase.ensureOwnerKey}. */
  txnBridge: CollectionRegistrySource;
  [key: string]: unknown;
}

/** Runtime guard for the dynamic-`from` count, over the one table list. */
const CONTROL_TABLE_SET: ReadonlySet<ControlTable> = new Set<ControlTable>(CONTROL_TABLES);

/** Primary-key column of each {@link RevocableTable}. */
type GuardedKeyColumn = 'Key' | 'Id' | 'PeerId';

/**
 * Which column identifies one row of each guarded table — the ONLY place that mapping
 * lives, so a stamp read and the delete that binds to it can never disagree about it.
 * Derived rather than passed: every guarded table has exactly one primary key, so a
 * `(table, keyColumn)` pair on a signature is a mismatch waiting to happen.
 */
const GUARDED_KEY_COLUMN: Readonly<Record<RevocableTable, GuardedKeyColumn>> = {
  OwnerKey: 'Key',
  CadrePeer: 'PeerId',
  ValidationKey: 'Key',
  Strand: 'Id',
  StrandPartyKey: 'Id',
  PendingStrandPartyKey: 'Id',
  JoinedStrand: 'Id',
  JoinRequest: 'Id',
  DeviceToken: 'PeerId',
  Extension: 'Id',
  CadreInvite: 'Key',
  OwnerGrant: 'Key',
};

/**
 * A guarded table of owner-issued credentials: signed rows that travel inside a bundle, are
 * seated verbatim by any member ({@link ControlDatabase.seatCadreInvite},
 * {@link ControlDatabase.seatOwnerGrant}), and are never deleted (`NoDelete`) because the
 * rows they admitted prove themselves through them. Withdrawing one is a tombstone alone
 * ({@link ControlDatabase.withdrawCadreInvite}, {@link ControlDatabase.withdrawOwnerGrant}).
 */
type IssuedTable = Extract<RevocableTable, 'CadreInvite' | 'OwnerGrant'>;

/** The write-reason prefix each {@link IssuedTable}'s seat and withdrawal log under. */
const ISSUED_TABLE_REASON: Readonly<Record<IssuedTable, string>> = { CadreInvite: 'cadre-invite', OwnerGrant: 'owner-grant' };

/** A guarded table an owner may remove a row from: every revocable table but the {@link IssuedTable}s. */
type RemovableTable = Exclude<RevocableTable, IssuedTable>;

/**
 * One row incarnation's owner-signed removal, ready for {@link ControlDatabase.execGuardedRemoval}:
 * the row's own `'remove'` signature over (key, stamp), and the tombstone's separate
 * `Revocation` signature over (table, key, stamp). Retiring a stamp is permanent and
 * party-wide, so the delete's signature deliberately does not cover it; the digests are
 * domain-separated and neither replays as the other.
 */
interface GuardedRemoval {
  readonly ref: RevokedRowRef & { readonly tableName: RemovableTable };
  readonly signature: string;
  readonly revocationSignature: string;
}

/**
 * A {@link GuardedRemoval} with whether it files its tombstone: not when the row's stamp is
 * already retired (a tombstone that arrived without its delete), since a second tombstone
 * collides on `Revocation`'s key. Run by {@link ControlDatabase.execRowRetirement}.
 */
interface RowRetirement {
  readonly removal: GuardedRemoval;
  readonly filesTombstone: boolean;
}

/** A `PendingStrandPartyKey` row as stored, retired or not ({@link ControlDatabase.readStoredPendingPartyKey}). */
interface StoredPendingPartyKey extends PendingStrandPartyKeyRow {
  readonly retired: boolean;
}

/** The columns every `PendingStrandPartyKey` read takes, as {@link pendingPartyKeyOfRow} maps them. */
const PENDING_PARTY_KEY_COLUMNS = 'PublicKey, SealedKey, Superseded, StampId';
const PENDING_PARTY_KEY_SELECT = `select ${PENDING_PARTY_KEY_COLUMNS} from CadreControl.PendingStrandPartyKey where Id = ?`;

function pendingPartyKeyOfRow(row: Record<string, SqlValue>): PendingStrandPartyKeyRow {
  const superseded = row.Superseded as string | null;
  return {
    publicKey: row.PublicKey as string,
    sealedKey: row.SealedKey as string,
    superseded: superseded === null ? [] : superseded.split(','),
    stampId: row.StampId as string,
  };
}

/** The columns every `StrandPeer` read takes, as {@link strandPeerRowOf} maps them. */
const STRAND_PEER_COLUMNS = 'StrandId, PeerId, StrandPeerId, Role, Sig';

/**
 * A stored `StrandPeer.Role` as this build knows it. Null, and a row written before the column
 * existed, read as a serving machine's. A value this build does not know also reads as null, and
 * the row then fails {@link verifyStrandPeerRow}, whose digest omits a null role, and is dropped:
 * a reader acts only on roles it knows, as a version-4 reader drops a row marked `'client'`. Such
 * a value reaches a store only from a machine that bypassed its own `KnownStrandPeerRole` check,
 * or from a later schema version that adds one.
 */
function strandPeerRoleOf(value: SqlValue): StrandPeerRole | null {
  return value === 'client' ? value : null;
}

/** A stored `StrandPeer` row as {@link StrandPeerRow}. */
function strandPeerRowOf(row: Record<string, SqlValue>): StrandPeerRow {
  return {
    strandId: row.StrandId as string,
    peerId: row.PeerId as string,
    strandPeerId: row.StrandPeerId as string,
    role: strandPeerRoleOf(row.Role),
    sig: row.Sig as string,
  };
}

/** How a `StrandPeer` role reads in a log line: the null role is the serving machine's. */
const strandPeerRoleName = (role: StrandPeerRole | null): string => role ?? 'serving';

/**
 * The "already present" line of {@link ControlDatabase.insertStrandPeer}. The row is immutable, so
 * when the held row states a role other than the one this machine now publishes, the line names
 * both: the stored role stands until the machine is removed and re-added.
 */
function logHeldStrandPeer(held: StrandPeerRow, role: StrandPeerRole | null): void {
  if (held.role === role) {
    log('StrandPeer row already present for strand %s (names %s); insert skipped', held.strandId, held.strandPeerId);
    return;
  }
  log(
    'StrandPeer row already present for strand %s (names %s) and states role %s; this machine now publishes role %s, and the row cannot be changed; insert skipped',
    held.strandId, held.strandPeerId, strandPeerRoleName(held.role), strandPeerRoleName(role)
  );
}

/**
 * The key the party moves to in one strand, for {@link ControlDatabase.removeMachine}: its public
 * half in the clear, its private half sealed to the machines that remain (`sealed-party-key.ts`).
 */
export interface PendingPartyKeyEntry extends SealedPendingPartyKey {
  readonly strandId: string;
}

/** One strand's pending-row replacement inside a removal: the stored row's retirement, if any, and the fresh insert. */
interface PendingPartyKeyReplacement {
  readonly retirement: RowRetirement | null;
  readonly insert: SignedInsert;
}

/**
 * One strand's control-row swap for {@link ControlDatabase.swapStrandPartyKeys}: the
 * `StrandPartyKey` row moves from `oldKey` to `newKey`, both encoded as its `PrivateKey`.
 */
export interface StrandPartyKeySwap {
  readonly strandId: string;
  readonly oldKey: string;
  readonly newKey: string;
}

/**
 * The exact bytes an owner signs to append one `Revocation` tombstone — `Revocation.Authorized`
 * binds the whole (TableName, RowKey, StampId) row under its own domain tag. Shared by both
 * tombstone writers (a guarded removal, an issued row's withdrawal) so the field order lives
 * in one place; the base64url verifier is `peer-authorization.ts`'s `revocationDigest`.
 */
function revocationTombstoneMessage(partyId: string, ref: { tableName: string; rowKey: string; stampId: string }): Uint8Array {
  return buildAuthorizationMessage('CadreControl.Revocation', 'remove', partyId, [ref.tableName, ref.rowKey, ref.stampId]);
}

/**
 * The exact bytes an owner signs to seat a further `OwnerKey` row (the signed-add branch of
 * `OwnerKey.Authorized`); the base64url twin is `peer-authorization.ts`'s `ownerKeyAddDigest`.
 */
function ownerKeyAddMessage(partyId: string, key: string, label: string | null, stampId: string): Uint8Array {
  return buildAuthorizationMessage('CadreControl.OwnerKey', 'add', partyId, [key, label ?? '', stampId]);
}

/**
 * An owner key's label as its row stores it: trimmed, a blank one left out, and refused past
 * {@link OWNER_KEY_MAX_LABEL} by name rather than by the schema's `LabelLength` check.
 * Idempotent, so a caller that checks before opening an owner approval can pass the result on.
 */
export function ownerKeyLabel(label: string | null | undefined): string | null {
  const trimmed = label?.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.length > OWNER_KEY_MAX_LABEL) {
    throw new Error(`An owner key's label must be at most ${OWNER_KEY_MAX_LABEL} characters (this one has ${trimmed.length})`);
  }
  return trimmed;
}

/**
 * Signs one owner digest's raw bytes (no pre-hash) and returns a base64url Ed25519 signature:
 * the callback every owner-signed writer takes. An `OwnerSign` from an open
 * `OwnerSigner.approve` fits it, and so does a synchronous signer.
 *
 * NOTE: writers that read the stamp they sign do so inside the write lock, so the lock is held
 * across these calls, and a `lockedWithRetry` re-run signs again inside the same approval.
 * Free for a software signer. If a prompting signer ever holds the lock long enough to stall
 * other control writes, sign outside the lock and re-check the stamp inside it.
 */
export type ControlSign = (message: Uint8Array) => string | Promise<string>;

/**
 * Signs this node's own address record over its `CadrePeer` row as it stands —
 * {@link ControlDatabase.updateSelfPeerRecord}'s callback, run inside the locked write body on
 * every attempt, so the record written is always stamped past the row that was actually read.
 */
export type SelfRecordSigner = (current: PeerAddressRecord) => PeerAddressRecord;

/**
 * Which owner re-touch {@link ControlDatabase.reauthorizeCadrePeer} makes over a `CadrePeer` row:
 *
 * - `'rebroadcast'` — the write-while-alone drain re-emitting a row that committed local-only. It
 *   bumps `UpdatedAt` so the row goes out as a fresh transaction, and writes only while the row's
 *   `Sig` is null: once the machine has self-published, the row is its to refresh, and a bump
 *   without a re-sign would leave its signature unverifiable.
 * - `'revouch'` — an owner rebinding the row's voucher to its own key before the vouching key is
 *   removed (`CadreNode.removeOwner`). Written whether or not the machine has self-published, and
 *   leaves `UpdatedAt` untouched, so a self-signed record stays verifiable.
 */
export type CadrePeerRetouchMode = 'rebroadcast' | 'revouch';

/**
 * What {@link ControlDatabase.reauthorizeCadrePeer} found and did: the row was re-touched; no
 * readable row exists (absent, or its stamp retired); or — `'rebroadcast'` only — the machine has
 * self-published since, so the row is no longer the owner's to re-emit. The two no-write outcomes
 * are decided over the row as read inside the locked body, so a caller can act on them.
 */
export type CadrePeerRetouchOutcome = 'retouched' | 'absent' | 'self-published';

/** A formation invitation written with a founding ({@link FoundingRows}), bound to the strand founded. */
export interface FoundingInvite {
  /** The invitation token, the `FormationInvite` primary key. */
  token: string;
  /** The sApp a redeemed strand will use. */
  sAppId: string;
  /** Epoch ms after which it cannot be redeemed; omit for never. */
  expiresAtMs?: number;
  /** How many redemptions it allows; omit for unlimited. */
  totalUses?: number;
  /** Web hook sent the disclosure; a `ValidationKey` then signs off each redemption. */
  validationUrl?: string;
}

/** The control rows one founding writes together; see {@link ControlDatabase.insertFoundingRows}. */
export interface FoundingRows {
  strand: { id: string; type: 'o' | 'c'; memberPrivateKey?: string };
  /** This party's membership identity key for a closed strand; absent for an open strand, or when a stored key is adopted. */
  partyKey?: string;
  /** A formation invitation bound to this strand (its `StrandId` is `strand.id`). */
  formationInvite?: FoundingInvite;
}

/** One owner-signed insert, stamped and signed: the statement and parameters to run under the write lock. */
interface SignedInsert {
  sql: string;
  params: SqlParameters;
}

/** What an owner asks {@link ControlDatabase.insertCadreInvite} (or {@link ControlDatabase.signCadreInvite}) to sign. */
export interface CadreInviteFields {
  /** The invitation public key (base64url ed25519), the row's primary key. */
  key: string;
  /** The device the invitation is for, or null for whoever redeems first. */
  peerId?: string | null;
  /** Epoch ms after which it cannot be redeemed; omit for never. */
  expiresAtMs?: number | null;
  /** How many redemptions it allows; omit for unlimited. */
  totalUses?: number | null;
}

async function signGuardedRemoval(
  partyId: string,
  tableName: RemovableTable,
  rowKey: string,
  stampId: string,
  signMessage: ControlSign
): Promise<GuardedRemoval> {
  const ref = { tableName, rowKey, stampId };
  return {
    ref,
    signature: await signMessage(buildAuthorizationMessage(`CadreControl.${tableName}`, 'remove', partyId, [rowKey, stampId])),
    revocationSignature: await signMessage(revocationTombstoneMessage(partyId, ref)),
  };
}

/** The control tables keyed by a strand id whose repeat insert a caller may treat as idempotent. */
type StrandIdTable = Extract<RevocableTable, 'Strand' | 'StrandPartyKey' | 'JoinedStrand'>;

/** The control tables whose repeat insert of a held key a caller may classify. */
type KeyConflictTable = StrandIdTable | IssuedTable | Extract<RevocableTable, 'JoinRequest'>;

/**
 * The rejection a second insert of an already-seated key into `table` produces, as the
 * optimystic vtab words it (`uniqueConstraintMessage`, qualified by table name only — no
 * schema prefix, matching `test/control-constraint-helpers.ts`'s `expectUniqueViolation`),
 * naming the table's {@link GUARDED_KEY_COLUMN}.
 *
 * Each table's `StampId` is unique too, but a fresh stamp is minted per insert attempt, so
 * only the primary key can collide on a repeat insert. An issued row's bundle copy repeats its
 * stamp as well, and the engine still names the key (`control-owner-grant.spec.ts` pins it).
 * Matching the column explicitly keeps any OTHER uniqueness failure out of the caller's
 * idempotency branch.
 */
function keyConflictPattern(table: KeyConflictTable): RegExp {
  return new RegExp(`UNIQUE constraint failed: ${table}\\.${GUARDED_KEY_COLUMN[table]}\\b`, 'i');
}

/**
 * Did this write to `table` fail because the strand id is already seated there?
 *
 * {@link CadreNode.publishStrand} uses this to tell "my own earlier publish already
 * landed" (re-read, and no-op when the row matches) apart from every other rejection —
 * an unauthorized signer, a retired stamp — which must keep surfacing. For `JoinedStrand`
 * the same test tells "another machine of this party already published this join" apart, and
 * for `StrandPartyKey` it tells a founding that this party's key for the id is already seated.
 *
 * Matched by TEXT, not by type: the typed engine error does not survive the trip out of
 * optimystic (same constraint the retry classifiers in `control-write-retry.ts` document).
 * Fails CLOSED — a rewording upstream turns the idempotent branch back into the raw
 * uniqueness error the caller saw before, never into a silent overwrite. The
 * `publish-strand.spec.ts` repeat-publish cases assert against the live engine error, so a
 * reword reddens there.
 */
export function isStrandIdConflict(error: unknown, table: StrandIdTable): boolean {
  return errorChainMatches(error, keyConflictPattern(table));
}

/**
 * Did a seat of an issued row fail because a cohort member already holds a row under its key?
 * {@link ControlDatabase.seatCadreInvite} / {@link ControlDatabase.seatOwnerGrant} reach this
 * on a node whose store lags the cohort: its guard read missed the row, and the member that
 * checked the commit refused the insert. Text-matched, failing closed, like {@link isStrandIdConflict}.
 */
export function isIssuedRowKeyConflict(error: unknown, table: IssuedTable): boolean {
  return errorChainMatches(error, keyConflictPattern(table));
}

/**
 * Did {@link ControlDatabase.insertJoinRequest} fail because the party already holds a
 * `JoinRequest` row for this invitation? The caller adopts the existing request instead.
 * Text-matched, failing closed, like {@link isStrandIdConflict}.
 *
 * NOTE: the existing row may be one {@link ControlDatabase.queryPendingJoin} hides (its stamp
 * is retired and no reap pass has removed it yet), so an adopting re-read can come back empty
 * until the next reap pass.
 */
export function isPendingJoinConflict(error: unknown): boolean {
  return errorChainMatches(error, keyConflictPattern('JoinRequest'));
}

/**
 * The `JoinRequest.Id` of an invitation: {@link secretDigest} of its token. One row per
 * invitation, and the `Revocation` tombstone that names a removed row carries this, never the
 * bearer token itself. Shared with the tag a log line and an error message carry, so the two
 * can never drift apart.
 */
export function pendingJoinId(token: string): string {
  return secretDigest(token);
}

/** A `JoinRequest` row as written: every column but the stamp, which each write mints. */
export type JoinRequestFields = Omit<JoinRequestRow, 'StampId'>;

/** A pending join as re-written: its request fields and its outcome, under a stamp the write mints. */
export type PendingJoinFields = Omit<PendingJoin, 'StampId'>;

/**
 * A pending-join write found that the live join is not the one the caller read: another write
 * recorded an outcome, asked again or dismissed it first. Nothing was written; the caller
 * decides again from `live`, which is null when the request is gone.
 */
export class PendingJoinChangedError extends Error {
  constructor(
    readonly id: string,
    readonly live: PendingJoin | null,
  ) {
    super(`Pending join ${id} changed: ${live === null ? 'no request' : `request ${live.StampId}, ${live.outcome?.kind ?? 'pending'}`}`);
    this.name = 'PendingJoinChangedError';
  }
}

/**
 * A `CadreControl.Revocation` row that retires nothing, which parties founded before
 * `control-collections-created-at-cadre-founding` may hold: an owner filed it so the table
 * had a collection, which genesis now creates. Nothing files it now. `RowIsGone` still admits
 * this exact triple, and {@link ControlDatabase.queryRevocations} skips it.
 */
const REVOCATION_LEDGER_MARKER = {
  tableName: 'Revocation',
  rowKey: 'ledger',
  stampId: 'opened',
} as const;

/** Whether any message in `error`'s cause chain matches `pattern`; false for a non-`Error`. */
function errorChainMatches(error: unknown, pattern: RegExp): boolean {
  return error instanceof Error && chainMessages(error).some(message => pattern.test(message));
}

/**
 * Project `CadrePeer` rows into the {@link SeedPeer} list a seed, or a cadre invitation
 * redemption reply, carries. `minterPeerId` is the machine minting the seed or answering the
 * redemption; it contributes an entry only through its own `CadrePeer` row.
 *
 * A peer is `preferred` when it is the minter, the one machine certain to be reachable by the
 * receiver at that moment, since it is delivering the seed or the reply, or an always-on
 * machine, the ones that stay dialable. Preference is a dial hint and reads no `OwnerKey` row:
 * owner keys are not machines, and a receiver derives trust from its own anchor, never from
 * this list. Being always on is self-declared and not checked here, so a machine misdeclaring
 * it costs the receiver a wasted dial at most.
 */
export function projectSeedPeers(rows: readonly CadrePeerRow[], minterPeerId: string): SeedPeer[] {
  return rows.map(({ peerId, multiaddr, profile }) => ({
    peerId,
    multiaddrs: multiaddr ? multiaddr.split(',') : [],
    preferred: peerId === minterPeerId || decodeAlwaysOn(profile) === true,
  }));
}

/**
 * The conditions an issued credential (a cadre invitation or an owner grant) must still meet
 * to be redeemed, short of its use count: not withdrawn, unexpired (`expiresAt <= now` is
 * expired, as the redemption refuses it), and issued by a current owner. Shared by
 * {@link ControlDatabase.hasLiveCadreInvite}, {@link ControlDatabase.isCadreInviteLive},
 * {@link ControlDatabase.listCadreInviteStatuses} and their owner-grant twins so they cannot
 * drift from each other, or from `CadreInviteUsage.Authorized` / `OwnerGrantUsage.Authorized`.
 */
function issuedRowStillOpen(
  row: { stampId: string; issuerKey: string; expiresAt: string | null },
  withdrawn: ReadonlySet<string>,
  owners: ReadonlySet<string>,
  nowMs: number
): boolean {
  if (withdrawn.has(row.stampId) || !owners.has(row.issuerKey)) {
    return false;
  }
  const expiresAtMs = parseNullableStoredDatetimeMs(row.expiresAt);
  return expiresAtMs === null || expiresAtMs > nowMs;
}

/**
 * Guarded tables a node may reap locally once their tombstone has committed — the
 * tables whose `AuthorizedDelete` carries the REAP branch (see the constraint comment on
 * `CadrePeer.AuthorizedDelete` in the schema). `Strand`, `StrandPartyKey` and
 * `PendingStrandPartyKey` are deliberately absent: their rows carry `MemberPrivateKey` /
 * `PrivateKey` / `SealedKey` — party secrets stored nowhere else (tickets/backlog/debt-strand-tombstone-reap.md
 * owns any future change). `JoinedStrand` also carries a `MemberPrivateKey` but IS reapable: that
 * secret is the joined strand's shared read key, which its founding party and every member
 * hold, so a reaped row is recoverable by re-forming. `JoinRequest` is reapable for the same
 * reason: the inviting party and the user also hold its invitation. `Extension` is reapable for
 * the plainest version of the reason: the row holds no secret at all, only the party's record
 * that an extension is installed, which an owner can write again. `OwnerKey` has no
 * production removal path and `MinOneOwner` makes an automated owner-key reap a
 * party-bricking hazard. `CadreInvite` and `OwnerGrant` are never deleted at all (their
 * tombstones are withdrawals over rows that stay), so there is nothing to reap.
 */
export const REAPABLE_TABLES = ['CadrePeer', 'DeviceToken', 'ValidationKey', 'JoinedStrand', 'JoinRequest', 'Extension'] as const satisfies readonly RevocableTable[];
export type ReapableTable = (typeof REAPABLE_TABLES)[number];

/**
 * Runtime membership test for {@link REAPABLE_TABLES}, narrowing a tombstone's
 * `TableName` to the subset {@link ControlDatabase.reapRevokedRow} accepts. A tombstone
 * naming an excluded table (`Strand`, `PendingStrandPartyKey`, `OwnerKey`, `CadreInvite`, `OwnerGrant`) is skipped silently —
 * `Strand` tombstones are the common case in a party that has unpublished a strand, so a
 * log line per skip would be per-pass noise.
 */
const REAPABLE_TABLE_SET: ReadonlySet<RevocableTable> = new Set<RevocableTable>(REAPABLE_TABLES);
const isReapableTable = (table: RevocableTable): table is ReapableTable => REAPABLE_TABLE_SET.has(table);

/**
 * Order {@link ControlDatabase.queryExtensions} reports installs in: code-unit order on the id,
 * never `localeCompare`, so the order cannot depend on the machine's locale.
 */
const byExtensionId = (a: InstalledExtension, b: InstalledExtension): number =>
  a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/** One control read's rows, and whether it took the committed-read path ({@link ControlDatabase.readRowsOnce}). */
interface RoutedRead {
  rows: Record<string, SqlValue>[];
  committed: boolean;
}

/**
 * The full-table scans the `Revocation`, `CadrePeer` and `OwnerKey` membership views load
 * ({@link ControlDatabase.readMembershipRows}); the four chain tables' scans sit beside their
 * row mappers below. Specs rig these reads by their text: `from CadreControl.Revocation`, and
 * the `CadrePeer` scan by its `select PeerId, Multiaddr, StampId` prefix, which no other
 * `CadrePeer` statement shares.
 */
const REVOCATION_SELECT_SQL = 'select TableName, RowKey, StampId, ReissuedAt, SignerKey, SignerSig from CadreControl.Revocation';
const CADRE_PEER_SELECT_SQL = 'select PeerId, Multiaddr, StampId, VouchOwner, VouchSig, VouchUsage, PublicKey, UpdatedAt, Profile, Sig from CadreControl.CadrePeer';
const OWNER_KEY_SELECT_SQL = 'select Key, Label, StampId, VouchOwner, VouchSig, VouchUsage from CadreControl.OwnerKey';

/** The `CadrePeer` rows of `rows` whose stamp is not in `revoked` — the live ones, as every reader judges them. */
function liveCadrePeerRows(rows: readonly Record<string, SqlValue>[], revoked: ReadonlySet<string>): CadrePeerRow[] {
  const live: CadrePeerRow[] = [];
  for (const row of rows) {
    const peer = cadrePeerRowOf(row);
    if (peer.stampId !== null && revoked.has(peer.stampId)) {
      continue;
    }
    live.push(peer);
  }
  return live;
}

/** A stored `CadrePeer` row as a {@link CadrePeerRow}. */
function cadrePeerRowOf(row: Record<string, SqlValue>): CadrePeerRow {
  return {
    peerId: row.PeerId as string,
    publicKey: (row.PublicKey as string | null) ?? null,
    multiaddr: (row.Multiaddr as string | null) ?? null,
    updatedAt: (row.UpdatedAt as number | null) ?? 0,
    profile: (row.Profile as PublishedProfile | null) ?? null,
    sig: (row.Sig as string | null) ?? null,
    stampId: (row.StampId as string | null) ?? null,
    vouchOwner: (row.VouchOwner as string | null) ?? null,
    vouchSig: (row.VouchSig as string | null) ?? null,
    vouchUsage: (row.VouchUsage as string | null) ?? null,
  };
}

/** A {@link CadrePeerRow} as the address record its machine signed ({@link PeerAddressRecord}); see {@link ControlDatabase.queryPeerRecord} for the coalescing. */
function peerAddressRecordOf(row: CadrePeerRow): PeerAddressRecord {
  const multiaddr = row.multiaddr ?? '';
  return {
    peerId: row.peerId,
    publicKey: row.publicKey ?? '',
    addrs: multiaddr.length > 0 ? multiaddr.split(',') : [],
    updatedAt: row.updatedAt,
    profile: row.profile,
    sig: row.sig ?? '',
  };
}

/** The columns {@link ControlDatabase.reauthorizeCadrePeer} signs over and bumps: a row it may write. */
interface RetouchTarget {
  stampId: string;
  updatedAt: number;
}

/**
 * {@link ControlDatabase.reauthorizeCadrePeer}'s decision over the row as read: the row to write,
 * or the {@link CadrePeerRetouchOutcome} that says why nothing is written — no readable row (a
 * stampless row counts, since the voucher digest binds the stamp), or a self-published row in
 * `'rebroadcast'` mode. One function so the pre-check outside the lock and the re-check inside it
 * cannot disagree.
 */
function retouchTarget(row: CadrePeerRow | null, mode: CadrePeerRetouchMode): RetouchTarget | 'absent' | 'self-published' {
  if (row === null || row.stampId === null) {
    return 'absent';
  }
  if (mode === 'rebroadcast' && row.sig !== null) {
    return 'self-published';
  }
  return { stampId: row.stampId, updatedAt: row.updatedAt };
}

/** A stored `Revocation` row as a {@link RevocationRow}; the caller has already skipped {@link REVOCATION_LEDGER_MARKER}. */
function revocationRowOf(row: Record<string, SqlValue>): RevocationRow {
  return {
    tableName: row.TableName as RevocableTable,
    rowKey: row.RowKey as string,
    stampId: row.StampId as string,
    reissuedAt: (row.ReissuedAt as number | null) ?? 0,
    signerKey: row.SignerKey as string,
    signerSig: row.SignerSig as string,
  };
}

/**
 * Every `CadreInvite` column, in the order {@link cadreInviteRowOf} reads them: the full scan the
 * `CadreInvite` membership view loads, and the base the point reads append their `where` to.
 */
const CADRE_INVITE_SELECT_SQL = 'select Key, PeerId, ExpiresAt, TotalUses, IssuerKey, IssuerSig, StampId from CadreControl.CadreInvite';

/**
 * A stored `CadreInvite` row as a {@link CadreInviteRow}. `ExpiresAt` is kept as the
 * engine-canonical string it reads back as — the form the `'add'` signature covers — never
 * parsed to ms here.
 */
function cadreInviteRowOf(row: Record<string, SqlValue>): CadreInviteRow {
  return {
    key: row.Key as string,
    peerId: (row.PeerId as string | null) ?? null,
    expiresAt: row.ExpiresAt == null ? null : String(row.ExpiresAt),
    totalUses: (row.TotalUses as number | null) ?? null,
    issuerKey: row.IssuerKey as string,
    issuerSig: row.IssuerSig as string,
    stampId: row.StampId as string,
  };
}

/** The full scan the `CadreInviteUsage` membership view loads, in the order {@link cadreInviteUsageRowOf} reads it. */
const CADRE_INVITE_USAGE_SELECT_SQL = 'select UsageStampId, InviteKey, PeerId, PeerKey, PeerStampId, InviteSig, PeerSig from CadreControl.CadreInviteUsage';

/** A stored `CadreInviteUsage` row as a {@link CadreInviteUsageRow}. */
function cadreInviteUsageRowOf(row: Record<string, SqlValue>): CadreInviteUsageRow {
  return {
    usageStampId: row.UsageStampId as string,
    inviteKey: row.InviteKey as string,
    peerId: row.PeerId as string,
    peerKey: row.PeerKey as string,
    peerStampId: row.PeerStampId as string,
    inviteSig: row.InviteSig as string,
    peerSig: row.PeerSig as string,
  };
}

/** Every `OwnerGrant` column, in the order {@link ownerGrantRowOf} reads them; as {@link CADRE_INVITE_SELECT_SQL}, the view's scan and the point read's base. */
const OWNER_GRANT_SELECT_SQL = 'select Key, Label, ExpiresAt, TotalUses, IssuerKey, IssuerSig, StampId from CadreControl.OwnerGrant';

/** A stored `OwnerGrant` row as an {@link OwnerGrantRow}; `ExpiresAt` kept canonical, as {@link cadreInviteRowOf} keeps it. */
function ownerGrantRowOf(row: Record<string, SqlValue>): OwnerGrantRow {
  return {
    key: row.Key as string,
    label: (row.Label as string | null) ?? null,
    expiresAt: row.ExpiresAt == null ? null : String(row.ExpiresAt),
    totalUses: (row.TotalUses as number | null) ?? null,
    issuerKey: row.IssuerKey as string,
    issuerSig: row.IssuerSig as string,
    stampId: row.StampId as string,
  };
}

/** The full scan the `OwnerGrantUsage` membership view loads, in the order {@link ownerGrantUsageRowOf} reads it. */
const OWNER_GRANT_USAGE_SELECT_SQL = 'select UsageStampId, GrantKey, SeatedKey, SeatedStampId, GrantSig, OwnerSig from CadreControl.OwnerGrantUsage';

/** A stored `OwnerGrantUsage` row as an {@link OwnerGrantUsageRow}. */
function ownerGrantUsageRowOf(row: Record<string, SqlValue>): OwnerGrantUsageRow {
  return {
    usageStampId: row.UsageStampId as string,
    grantKey: row.GrantKey as string,
    seatedKey: row.SeatedKey as string,
    seatedStampId: row.SeatedStampId as string,
    grantSig: row.GrantSig as string,
    ownerSig: row.OwnerSig as string,
  };
}

/** One issued row's standing, as {@link ControlDatabase.listCadreInviteStatuses} and {@link ControlDatabase.listOwnerGrantStatuses} report it. */
interface IssuedRowStanding<Row> {
  row: Row;
  live: boolean;
  withdrawn: boolean;
  usesRecorded: number;
}

/** A `JoinedStrand` row as a {@link StrandRow}; the schema's `KnownType` check backs the `Type` cast. */
function joinedStrandRow(row: Record<string, SqlValue>): StrandRow {
  return {
    Id: row.Id as string,
    MemberPrivateKey: row.MemberPrivateKey as string | null,
    Type: row.Type as 'o' | 'c',
    FounderOwnerKey: null,
    FounderPeerId: null,
  };
}

/** A party-own `Strand` row as a {@link StrandRow}; the `Type` cast as {@link joinedStrandRow}'s. */
function strandRow(row: Record<string, SqlValue>): StrandRow {
  return {
    Id: row.Id as string,
    MemberPrivateKey: row.MemberPrivateKey as string | null,
    Type: row.Type as 'o' | 'c',
    FounderOwnerKey: row.FounderOwnerKey as string | null,
    FounderPeerId: row.FounderPeerId as string | null,
  };
}

const STRAND_COLUMNS = 'Id, MemberPrivateKey, Type, FounderOwnerKey, FounderPeerId';

/** A `FormationInvite` row as {@link ControlDatabase.queryFormationInvite} reads it. */
export interface FormationInviteRow extends FormationInviteFacts {
  token: string;
}

const FORMATION_INVITE_SELECT_SQL = 'select Token, sAppId, ExpiresAt, TotalUses, ValidationUrl, StrandId from CadreControl.FormationInvite';

function formationInviteRowOf(row: Record<string, SqlValue>): FormationInviteRow {
  return {
    token: row.Token as string,
    sAppId: row.sAppId as string,
    expiresAtMs: parseNullableStoredDatetimeMs(row.ExpiresAt as string | number | null),
    totalUses: (row.TotalUses as number | null) ?? null,
    validationUrl: (row.ValidationUrl as string | null) ?? null,
    strandId: (row.StrandId as string | null) ?? null,
  };
}

const JOIN_REQUEST_INSERT_SQL = `
  insert into CadreControl.JoinRequest (Id, Invitation, Disclosure, RequestedAt, ExpiresAt, StampId)
    with context OwnerKey = ?, Signature = ?
    values (?, ?, ?, ?, ?, ?)
`;

const JOIN_SUCCESS_INSERT_SQL = `
  insert into CadreControl.JoinSuccess (RequestStampId, RecordedAt, StrandId, MembershipInvite)
    with context OwnerKey = ?, Signature = ?
    values (?, ?, ?, ?)
`;

const JOIN_FAILURE_INSERT_SQL = `
  insert into CadreControl.JoinFailure (RequestStampId, RecordedAt, Code, Reason)
    with context OwnerKey = ?, Signature = ?
    values (?, ?, ?, ?)
`;

/**
 * A request with its outcome in one statement: the outcome tables are keyed by the request's
 * stamp, so the join finds exactly this incarnation's outcome.
 */
const PENDING_JOIN_SELECT_SQL = `
  select R.Id, R.Invitation, R.Disclosure, R.RequestedAt, R.ExpiresAt, R.StampId,
         S.RecordedAt as JoinedAt, S.StrandId, S.MembershipInvite,
         F.RecordedAt as FailedAt, F.Code, F.Reason
    from CadreControl.JoinRequest R
      left join CadreControl.JoinSuccess S on S.RequestStampId = R.StampId
      left join CadreControl.JoinFailure F on F.RequestStampId = R.StampId
`;

/** A {@link PENDING_JOIN_SELECT_SQL} row as read. */
function pendingJoinOf(row: Record<string, SqlValue>): PendingJoin {
  return {
    Id: row.Id as string,
    Invitation: row.Invitation as string,
    Disclosure: row.Disclosure as string,
    RequestedAt: row.RequestedAt as number,
    ExpiresAt: row.ExpiresAt as number,
    StampId: row.StampId as string,
    outcome: joinOutcomeOf(row),
  };
}

/** The outcome half of a {@link PENDING_JOIN_SELECT_SQL} row; a request never has both (`JoinSuccess.NoFailure`, `JoinFailure.NotJoined`). */
function joinOutcomeOf(row: Record<string, SqlValue>): JoinOutcome | null {
  if (typeof row.JoinedAt === 'number') {
    return { kind: 'joined', RecordedAt: row.JoinedAt, StrandId: row.StrandId as string, MembershipInvite: row.MembershipInvite as string | null };
  }
  if (typeof row.FailedAt === 'number') {
    return { kind: 'failed', RecordedAt: row.FailedAt, Code: row.Code as string, Reason: row.Reason as string };
  }
  return null;
}

/** The fields `JoinRequest.AuthorizedInsert` signs, in the schema's order; integers sign as their text. */
function joinRequestAddFields(row: JoinRequestRow): string[] {
  return [row.Id, row.Invitation, row.Disclosure, String(row.RequestedAt), String(row.ExpiresAt), row.StampId];
}

/** A statement with its parameters, signed and ready to run. */
interface SignedStatement {
  readonly sql: string;
  readonly params: SqlValue[];
}

/**
 * The owner-signed insert of `outcome` for the request incarnation `requestStampId`: the
 * `JoinSuccess` / `JoinFailure` row and the signature its `AuthorizedInsert` verifies, over the
 * row's columns in the schema's order (a null column signs as `''`, an integer as its text).
 */
async function signJoinOutcomeInsert(
  partyId: string,
  requestStampId: string,
  outcome: JoinOutcome,
  ownerKey: string,
  signMessage: ControlSign
): Promise<SignedStatement> {
  const at = String(outcome.RecordedAt);
  const { table, sql, fields, values } = outcome.kind === 'joined'
    ? {
        table: 'JoinSuccess' as const, sql: JOIN_SUCCESS_INSERT_SQL,
        fields: [requestStampId, at, outcome.StrandId, outcome.MembershipInvite ?? ''],
        values: [requestStampId, outcome.RecordedAt, outcome.StrandId, outcome.MembershipInvite],
      }
    : {
        table: 'JoinFailure' as const, sql: JOIN_FAILURE_INSERT_SQL,
        fields: [requestStampId, at, outcome.Code, outcome.Reason],
        values: [requestStampId, outcome.RecordedAt, outcome.Code, outcome.Reason],
      };
  const signature = await signMessage(buildAuthorizationMessage(`CadreControl.${table}`, 'add', partyId, fields));
  return { sql, params: [ownerKey, signature, ...values] };
}

/**
 * Notified after a membership write (a `CadreControl.CadrePeer` or `OwnerKey` row, see
 * {@link ControlDatabase.mutateCadrePeer}) has COMMITTED.
 *
 * The one hook the party-membership snapshot a node admits control-DB traffic
 * against ({@link CadreNode.refreshMembershipGate}) hangs off, so that snapshot
 * is refreshed by the WRITE rather than by whoever remembered to ask. `reason`
 * only labels the log line. Must not reject (the notifier swallows and logs
 * anyway — a committed write never fails because a snapshot refresh did).
 */
export type MembershipChangeListener = (reason: string) => Promise<void>;

/**
 * Identity of the tombstone a committed guarded delete wrote — the triple a
 * {@link RevocationRow} is keyed and signed over. The counter is left out because a
 * fresh tombstone always seats it at 0 (`FreshTombstone`), and the signer pair because
 * the writer that files the row supplies it.
 */
export type RevokedRowRef = Pick<RevocationRow, 'tableName' | 'rowKey' | 'stampId'>;

/**
 * Notified after a guarded-table delete — and the `CadreControl.Revocation`
 * tombstone it writes in the same transaction — has COMMITTED.
 *
 * The seam the write-while-alone re-replication queue hangs off
 * ({@link CadreNode.noteGuardedDelete}): one listener covers every guarded table
 * because every owner delete funnels through {@link deleteGuardedRow} (or the
 * two-table `deleteStrandAndPartyKey`). Synchronous — the
 * handler only records the tombstone's identity; it must not throw (the notifier
 * swallows and logs anyway — a committed delete never fails because bookkeeping did).
 */
export type GuardedDeleteListener = (revocation: RevokedRowRef) => void;

/**
 * Notified when the control-write retry funnel GIVES UP on a local control write — the
 * classifier declined the failure as non-transient, or every attempt / the elapsed budget
 * ran out. Carries the operation label, how far it got and the error
 * ({@link ControlRetryAbandonment}).
 *
 * The seam that stops an abandoned BACKGROUND write from disappearing: those are `void`-ed
 * with a `debug`-only catch, and that namespace is off unless somebody set `DEBUG=`, so
 * without this the write, the operator and the embedding app all learn nothing. Synchronous
 * and must not throw — the retry loop swallows and logs if it does, because the write's own
 * failure is what has to reach the caller.
 */
export type ControlWriteAbandonedListener = (abandonment: ControlRetryAbandonment) => void;

/** The text of a {@link ControlDatabaseConfig.schemaPath} file; Node.js only. */
async function readSchemaFile(schemaPath: string): Promise<string> {
  if (typeof process === 'undefined' || !process.versions?.node) {
    throw new Error(
      'Loading schema from file is not supported in React Native. ' +
      'Remove the schemaPath option to use the embedded schema instead.'
    );
  }
  try {
    // Use require to conditionally load fs only in Node.js.
    // This won't be bundled by React Native's Metro bundler — a dynamic
    // import() would be statically picked up by Metro, so require is
    // intentional here (cross-platform constraint, not lazy CommonJS).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require('fs/promises');
    return await fs.readFile(schemaPath, 'utf-8');
  } catch (error) {
    throw new Error(
      `Failed to load schema from ${schemaPath}: ${describeThrown(error)}`,
      { cause: error }
    );
  }
}

export interface ControlDatabaseConfig {
  /**
   * Party ID for the control network. Also the party every owner and peer signature over a
   * control row binds ({@link buildAuthorizationMessage}), read on the SQL side through
   * `party_id()` ({@link registerPartyIdFunction}). Must be non-empty: parties with an empty
   * id would share approvals.
   */
  partyId: string;
  /**
   * Optional path to the control schema file, for tests that vary the schema.
   * If not provided, uses the embedded schema for cross-platform compatibility.
   * The file has the shape of `schemas/control.qsql`: one `declare schema CadreControl`
   * followed by one plain `apply schema CadreControl` ({@link controlSchemaFileDeclaration}).
   * Under a `CadreNode` it must declare every table of this build's control schema, because the
   * node watches and writes them.
   */
  schemaPath?: string;
  /** Libp2p node for the control network (injected) */
  libp2pNode: Libp2p;
  /** Coordinated repo from the libp2p node */
  coordinatedRepo: IRepo;
  /** Told how far each commit on this database has got. */
  commitListeners?: ControlCommitListeners;
}

/** How one local control write is made. */
export interface ControlWriteOptions {
  /**
   * The actions (`action-progress.ts`) the write is made for: its commit counts toward each of them
   * as well as toward the standing `control-writes`.
   */
  actionIds?: readonly string[];
}

/**
 * ControlDatabase manages the CadreControl schema using Quereus with Optimystic backend.
 * It provides typed query methods for accessing control network data.
 */
export class ControlDatabase {
  private db: Database | null = null;
  private collectionFactory: CollectionFactory | null = null;
  private txnBridge: CollectionRegistrySource | null = null;
  private readonly config: ControlDatabaseConfig;
  private initialized = false;
  private membershipListener: MembershipChangeListener | null = null;
  private guardedDeleteListener: GuardedDeleteListener | null = null;
  private controlWriteAbandonedListener: ControlWriteAbandonedListener | null = null;
  /** Tail of the local-write chain — see {@link withWriteLock}. */
  private writeQueue: Promise<unknown> = Promise.resolve();
  /** Subscriptions handed out by {@link watchTables}. */
  private readonly tableWatches = new TableWatchRegistry();
  /** The cached membership tables; see {@link readMembershipRows}. */
  private readonly revocationView = this.membershipView(REVOCATION_SELECT_SQL, 'revocations');
  private readonly cadrePeerView = this.membershipView(CADRE_PEER_SELECT_SQL, 'cadre-peers');
  private readonly ownerKeyView = this.membershipView(OWNER_KEY_SELECT_SQL, 'owner-keys');
  private readonly cadreInviteView = this.membershipView(CADRE_INVITE_SELECT_SQL, 'cadre-invites');
  private readonly cadreInviteUsageView = this.membershipView(CADRE_INVITE_USAGE_SELECT_SQL, 'cadre-invite-usages');
  private readonly ownerGrantView = this.membershipView(OWNER_GRANT_SELECT_SQL, 'owner-grants');
  private readonly ownerGrantUsageView = this.membershipView(OWNER_GRANT_USAGE_SELECT_SQL, 'owner-grant-usages');
  /** Each membership view by the qualified table it copies, for {@link watchMembershipViews}, {@link watchMembershipTables} and {@link invalidateMembershipViews}. */
  private readonly membershipViews = new Map<string, MembershipView<Record<string, SqlValue>>>([
    ['CadreControl.Revocation', this.revocationView],
    ['CadreControl.CadrePeer', this.cadrePeerView],
    ['CadreControl.OwnerKey', this.ownerKeyView],
    ['CadreControl.CadreInvite', this.cadreInviteView],
    ['CadreControl.CadreInviteUsage', this.cadreInviteUsageView],
    ['CadreControl.OwnerGrant', this.ownerGrantView],
    ['CadreControl.OwnerGrantUsage', this.ownerGrantUsageView],
  ]);
  /**
   * Locked write bodies currently running (see {@link runWriteBody}); what
   * {@link readRowsOnce} consults to route an unlocked read around a write that has
   * started but not yet opened its transaction. At most 1 while every writer takes the
   * lock — a count rather than a flag so it stays truthful if that ever stops holding.
   */
  private runningWriteBodies = 0;
  /**
   * The actions the running write body was given ({@link ControlWriteOptions.actionIds}). The plugin
   * reports a commit before the statement that made it resolves, so a report that arrives during
   * the body belongs to it.
   */
  private currentActions: readonly string[] = [];
  private unsubscribeCommits: (() => void) | null = null;
  /**
   * Pacing seams for {@link lockedWithRetry}. Production leaves this empty (real backoff,
   * real clock); specs inject a recorded `sleep` / fake `now` so no test waits out a real
   * backoff. Applied OVER the call site's policy, so it overrides pacing without a spec
   * having to restate the policy's attempts or classifier.
   */
  private controlWriteRetryPacing: ControlWriteRetryOptions = {};
  /**
   * Pacing seams for {@link readRows}'s retry — the read twin of
   * {@link controlWriteRetryPacing}, with the same contract: production leaves this
   * empty, specs inject a recorded `sleep` / fake `now` so no test waits out a real
   * backoff. Applied OVER the read policy's defaults but UNDER the call site's `label`.
   */
  private controlReadRetryPacing: ControlReadRetryOptions = {};

  constructor(config: ControlDatabaseConfig) {
    if (typeof config.partyId !== 'string' || config.partyId.length === 0) {
      throw new Error('ControlDatabase requires a non-empty partyId: every control approval is bound to it');
    }
    this.config = config;
  }

  /**
   * Initialize the database - load schema and register plugins
   */
  async initialize(): Promise<void> {
    if (this.initialized) {
      log('ControlDatabase already initialized');
      return;
    }

    log('Initializing ControlDatabase for party: %s', this.config.partyId);
    this.invalidateMembershipViews();

    // Create database instance
    this.db = new Database();

    // Register crypto plugin (provides digest, sign, verify functions)
    let t0 = performance.now();
    await registerPlugin(this.db, cryptoPlugin);
    timing('[controlDb] cryptoPlugin: %dms', Math.round(performance.now() - t0));
    log('Registered crypto plugin');

    // Register optimystic plugin with network transactor as default
    t0 = performance.now();
    const networkName = `control-${this.config.partyId}`;
    const pluginResult = optimysticPlugin(this.db, {
      default_transactor: 'network',
      default_key_network: 'libp2p',
      default_network_name: networkName,
      enable_cache: true,
      // Every member holds every control block (`CONTROL_REPLICATION_BREADTH`), so a control read
      // answers from this machine's own replica. Left unset, the `network` transactor would price
      // these tables as `distributed`.
      cost_profile: 'localDisk',
    }) as unknown as OptimysticPluginResult;

    // Register vtables and functions manually since we need access to collectionFactory
    for (const vtable of pluginResult.vtables) {
      this.db.registerModule(vtable.name, vtable.module, vtable.auxData);
    }
    for (const func of pluginResult.functions) {
      this.db.registerFunction(func.schema);
    }
    timing('[controlDb] optimysticPlugin: %dms', Math.round(performance.now() - t0));

    // Before hydrate: a warm restart parses the persisted CHECK text, which calls party_id().
    registerPartyIdFunction(this.db, this.config.partyId);

    this.collectionFactory = pluginResult.collectionFactory;
    this.txnBridge = pluginResult.txnBridge;
    this.subscribeToCommits(pluginResult);

    // Inject the libp2p node into the collection factory
    t0 = performance.now();
    this.collectionFactory.registerLibp2pNode(
      networkName,
      this.config.libp2pNode,
      this.config.coordinatedRepo
    );
    timing('[controlDb] registerLibp2pNode: %dms', Math.round(performance.now() - t0));
    log('Registered libp2p node with collection factory');

    // Network-back the control tables. CONTROL_SCHEMA's `declare schema CadreControl
    // { table ... }` tables carry NO per-table `using optimystic(...)`, so storage is
    // chosen by the database's DEFAULT vtab. Routing the default to optimystic (with
    // the network transactor + this party's control network) is what makes a control
    // write replicate peer-to-peer — exactly what connectToStrand does for strand
    // tables (compose-strand.ts). Without these two calls the tables fall back to
    // Quereus's in-memory vtab and never converge across the cadre.
    this.db.setDefaultVtabName('optimystic');
    this.db.setDefaultVtabArgs({
      networkName,
      transactor: 'network',
      keyNetwork: 'libp2p',
    });
    log('Set default vtab to optimystic (networkName=%s, transactor=network)', networkName);

    // Hydrate Quereus's catalog from any persisted optimystic vtab schemas BEFORE
    // applying CONTROL_SCHEMA, so a warm restart with persistent storage diffs the
    // control DDL against the already-present tables and re-emits nothing — the same
    // warm-start regression connectToStrand's hydrate-before-apply guards against.
    // No-op on a cold / in-memory start (`{ tables: 0, indexes: 0 }`).
    t0 = performance.now();
    const hydrated = await pluginResult.hydrate(this.db);
    timing('[controlDb] hydrate: %dms (tables=%d, indexes=%d)',
      Math.round(performance.now() - t0), hydrated.tables, hydrated.indexes);
    log('Hydrated control catalog (tables=%d, indexes=%d)', hydrated.tables, hydrated.indexes);

    // Load and execute the schema
    // NOTE: this is where a slow launch is felt. Duration is (raw-storage operations
    // issued) × per-operation storage latency: ~1ms/op on an idle machine, but
    // 50-90ms/op on a loaded disk or a phone's flash under launch contention. A cold
    // start now reaches the backend 48 times (10 tables + 1 index, 23 distinct blocks
    // — dominated by its genuine writes), a warm restart 13, because cadre-core leases
    // `@optimystic/db-p2p`'s write-through read cache over every scope's block store
    // (`withReadCache`, at `node-storage-cache.ts`). Uncached the same start issued ~2000 operations — the
    // upstream re-read amplification measured in
    // tickets/complete/optimystic-block-read-amplification-on-control-start.md (and
    // its follow-up ...-schema-catalog-reread-per-write-blows-storage-budgets.md),
    // which also rules out the retry policy and cluster deadlines. The counts are
    // pinned by packages/cadre-core/test/control-start-storage-op-budget.spec.ts; if
    // they grow — e.g. the cache leaves this path — that spec fails before anyone
    // has to debug a launch.
    t0 = performance.now();
    await this.loadSchema();
    timing('[controlDb] loadSchema: %dms', Math.round(performance.now() - t0));

    this.watchMembershipViews();
    this.initialized = true;
    log('ControlDatabase initialized successfully');
  }

  /**
   * Drop a membership view whenever its table changes: a commit made here, or a change this
   * node's storage takes in from elsewhere. `onInvalidate` is the whole consumer, so the run
   * does nothing; no backstop, since {@link MEMBERSHIP_VIEW_MAX_AGE_MS} bounds what the
   * subscription cannot hear. {@link close} disposes it with the rest.
   */
  private watchMembershipViews(): void {
    this.tableWatches.watch(this.db!, [...this.membershipViews.keys()], () => Promise.resolve(), {
      label: 'membership-view',
      onInvalidate: (table) => this.membershipViews.get(table)?.invalidate(),
    });
  }

  /**
   * {@link watchTables} on the membership tables: the seven the membership views copy
   * (`CadrePeer`, `OwnerKey`, `Revocation`, `CadreInvite`, `CadreInviteUsage`, `OwnerGrant`,
   * `OwnerGrantUsage`), which are exactly what the membership gate and the owner-anchor sync
   * read. `CadreNode.start` takes its gate watch here, so the gate hears every table its
   * reads can depend on and no list of them lives outside this class.
   */
  watchMembershipTables(onChange: () => Promise<void>, options: TableChangeWatchOptions): TableChangeWatch {
    return this.watchTables([...this.membershipViews.keys()], onChange, options);
  }

  /**
   * Empty every membership view, so the next read of each loads afresh and no load in
   * flight installs. Besides {@link initialize} and {@link close}, `CadreNode` calls it when
   * a sibling becomes reachable (its identify on a new connection): a machine that was offline
   * while that sibling committed learns of the commit only when it next reads the block from
   * storage, and dropping the views makes the pass that starts then read now rather than after
   * `MEMBERSHIP_VIEW_MAX_AGE_MS`.
   */
  invalidateMembershipViews(): void {
    for (const view of this.membershipViews.values()) {
      view.invalidate();
    }
  }

  private async loadSchema(): Promise<void> {
    let declaration: string;
    if (this.config.schemaPath) {
      log('Loading schema from file: %s', this.config.schemaPath);
      declaration = controlSchemaFileDeclaration(await readSchemaFile(this.config.schemaPath));
    } else {
      log('Using embedded control schema');
      declaration = CONTROL_SCHEMA_DECLARATION;
    }

    // Declaring runs no DDL; it only records the declaration the check and the apply both read.
    await this.db!.exec(declaration);
    // NOTE: accepted tradeoff — the hydrate that ran before this reads the network's ONE catalog
    // tree, so on a party with an extension installed it has put that extension's tables into
    // this `Database`'s catalog too. Harmless and left alone: `apply schema CadreControl` is
    // scoped, every empty-collection step names its schemas, and nothing in cadre-core reads an
    // extension's tables through the control database. An extension's own connect does the
    // opposite narrowing, because its handle is an application's and its writes must not go round
    // the write lock (`narrowCatalogToExtension` in `@serfab/quereus-plugin-sereus`;
    // docs/cadre/extensions.md → "Limits and accepted tradeoffs"). Revisit if cadre-core ever
    // runs an unqualified statement over this catalog, or if the extra records show up in the
    // control start's storage-op budget.
    // The apply below is also the MIGRATION of a warm store written under an older control
    // schema version: its diff runs each version's changes in order, every one applied to a
    // table's catalog record without a row rewritten, and ends by recording this build's version
    // on the store. A store the apply must not touch is refused HERE, before it runs anything: one
    // a newer release migrated (this machine is the one to update), one from before migrations,
    // or one whose diff would rewrite or discard rows (`control-schema-version.ts`).
    await refuseIncompatibleControlStore(this.db!, this.config.partyId);
    await this.applyControlSchema();
    log('Schema loaded and executed');
  }

  private subscribeToCommits(plugin: OptimysticPluginResult): void {
    const unsubscribeDurability = plugin.onCommitDurability(report => this.tellCommitListener('durability', listeners =>
      listeners.onCommitDurability?.(controlCommitDurability(report, listeners.connectedMachines?.() ?? []), this.currentActions)));
    const unsubscribeHeld = plugin.onCommitFullyHeld(({ transactionId }) =>
      this.tellCommitListener('held', listeners => listeners.onCommitHeld?.({ transactionId })));
    this.unsubscribeCommits = () => {
      unsubscribeDurability();
      unsubscribeHeld();
    };
  }

  /** Isolated: it runs inside the commit, which a listener's throw must not reach. */
  private tellCommitListener(kind: string, tell: (listeners: ControlCommitListeners) => void): void {
    try {
      if (this.config.commitListeners) {
        tell(this.config.commitListeners);
      }
    } catch (error) {
      log('Control commit %s listener threw: %O', kind, error);
    }
  }

  /** Apply the declared control schema, retrying transient cohort failures. */
  private async applyControlSchema(): Promise<void> {
    // Schema init is a DISTRIBUTED write, so it gets the same bounded transient-failure
    // retry every other control write does ({@link lockedWithRetry}). Every CadreControl
    // table is optimystic-backed (`initialize` routes the default vtab to optimystic),
    // so each `create table` needs a super-majority of the party's peers to answer. On a
    // node joining a party that already has two live members a single unanswered peer
    // during any one create otherwise kills startup outright.
    //
    // Re-running the apply after a partial failure is safe, and this is the
    // non-obvious part:
    //
    //  - `apply schema` is a DIFF, not a replay. Quereus collects the live catalog, diffs
    //    the declared schema against it, and only emits DDL for what is missing — which is
    //    exactly why `initialize` hydrates persisted optimystic schemas BEFORE getting here.
    //    A table the live catalog already lists generates no statements at all, which is what
    //    makes an apply over an already-complete schema (a warm start) a no-op.
    //  - a failed apply is taken back WHOLE (Quereus 4.20.0). The migration loop keeps an
    //    undo journal; when a step fails it runs that journal in reverse, re-renders the
    //    catalog, compares it against a fingerprint taken BEFORE the apply, and only then
    //    rethrows the step's own error. So attempt 2 does not resume where attempt 1 died —
    //    it re-emits the whole schema, because the catalog is back where the apply started.
    //
    // Together: attempt 2 emits exactly the DDL the live catalog is missing, whatever
    // attempt 1 reached. No `if not exists` juggling, no per-table loop, no statement
    // splitting.
    //
    // That second bullet carries a dependency the pre-4.20.0 argument did not have. The
    // unwind Quereus performs is the CATALOG's; whether STORAGE follows it is the optimystic
    // plugin's doing. Quereus runs the forward steps, the undo steps and the verification
    // all inside the module's `beginSchemaBatch`/`endSchemaBatch` pair, and the plugin puts
    // each undo statement (`drop table`, `drop index if exists`) through its ordinary hooks
    // in that one write batch, then commits the restored state. On a plugin build WITHOUT
    // those batch hooks storage would be left holding objects the catalog no longer lists,
    // and the re-run would diff against a catalog that disagrees with the blocks. So this
    // argument is a statement about the pair, not about Quereus alone — pinned by
    // `test/control-schema-apply-unwind.spec.ts`.
    //
    // The same argument covers the statements a MIGRATION runs (`control-schema-version.ts`'s
    // `catalog-only` kinds, from Optimystic 1.16.0): the plugin's `alterTable` arms (add column,
    // drop column, add and drop CHECK) and the tag change write the table's catalog record under
    // the batch's per-statement checkpoint, so a step that throws withdraws its own write, and a
    // batch whose commit fails is discarded whole and undone in a second batch (Quereus 4.25.0), so
    // the retry plans the whole change again. A change the record already holds — another machine
    // migrated first — is adopted with nothing written, and an undo of an adopted change touches
    // this machine's catalog only. The one arm Quereus marks irreversible is `drop column`: once it
    // has run, a later failure unwinds nothing (the apply reports the schema as partially
    // migrated), the plugin's `endSchemaBatch` commits the steps that landed — or, when that commit
    // fails, marks their tables to re-persist on next touch — and the retry's diff runs only the
    // steps still missing. No row is lost either way: rows keep a dropped column's field until they
    // are rewritten, and nothing reads it.
    //
    // NOTE: a cohort that keeps refusing the commit ends the retries with a thrown error and fails
    // the start, and this start does not wait. A machine whose siblings are offline does not reach
    // that: the bring-up quiet period holds every connection off, so the apply commits alone
    // (measured 2026-11-03, a v3 store with one sibling at an unrouted address migrated to v4 in a
    // 117 ms start). If a start ever fails here on a refused commit, make it wait, as the `App`
    // apply does (`applyAppSchemaOrDefer`).
    //
    // Only the "cohort did not answer, nothing committed" class is retried; the classifier
    // vetoes indeterminate commits and does not match `Missing block`, which is a durable
    // convergence fault a retry cannot heal (tracked separately) and must keep propagating.
    // The cases the unwind cannot cover — a failed undo statement, a post-unwind catalog
    // that does not match its fingerprint, an irreversible step — are retried deliberately
    // rather than vetoed; why, on `RETRIABLE_SCHEMA_INIT_MATCHERS`.
    //
    // This is the ONE call site on a non-default policy: the re-run safety argued above is
    // also what lets schema init absorb optimystic's self-coordination grace refusal, which
    // is unsafe for control writes in general. Why, on
    // `RETRIABLE_SCHEMA_INIT_MATCHERS` in `control-write-retry.ts`.
    await this.lockedWithRetry(() => this.db!.exec(APPLY_CONTROL_SCHEMA), SCHEMA_INIT_RETRY_POLICY, 'schema-init');
  }

  /**
   * One UNRETRIED drain of a control read to rows — every read in this class bottoms out
   * here (almost all via {@link readRows}, which adds the transient-failure retry), and
   * this is the ONE place the committed-read opt-in is spelled.
   *
   * Reached only through {@link readRows}, which drops straight here for the call sites
   * that pass `retry: false` — reads issued from INSIDE a locked write body, where a
   * backoff sleep would hold the write lock and the write funnel re-runs the read anyway
   * (see the NOTE on {@link readRows}).
   *
   * A control read normally queues on the database's exec mutex, so it does not answer
   * until whatever statement holds that mutex finishes. When a control WRITE is parked
   * against an unresponsive cohort member that is minutes, and a read that only wants
   * the last committed state waits the whole time for no reason
   * (`complete/control-reads-blocked-by-stalled-write`).
   *
   * Quereus's remedy is `readConcurrency: 'committed'` — a PER-CALL opt-in
   * (`Statement.tryRouteConcurrent` refuses anything that did not ask for it by name)
   * that runs an eligible read off the mutex against each table's last committed state.
   * Routing is best-effort and never an error: an ineligible statement falls back to
   * the serialized path silently — any side-effecting node, any table-valued function
   * call (pure ones included), any table whose module does not declare
   * `readCommittedSnapshot`, or an EXPLICIT transaction being open on this database.
   *
   * **It is asked for only while a write is in flight, and that condition is the whole
   * point.** The opt-in does not merely move the read off the mutex: it connects the
   * table with `_readCommitted`, and the optimystic vtab serves such a connection from
   * a pinned pre-transaction snapshot that NEVER refreshes from the network, where an
   * ordinary read calls `update()` on the collection first. Taking that path
   * unconditionally therefore trades "reads block behind a stalled write" for "reads
   * stop seeing what other machines wrote" — measured, not theorised: with every read
   * opted in, `control-write-degraded-cohort-member` could no longer observe a sibling
   * publishing its own `CadrePeer` row and failed at suite setup on two runs out of two.
   *
   * "A write is in flight" is {@link writeInFlight}, and it needs TWO signals because a
   * write is invisible to `getAutocommit()` for part of its life. `Database.exec` takes
   * the exec mutex first; the implicit transaction — the moment `getAutocommit()` turns
   * false — opens only after the write has acquired the mutex, planned the statement,
   * and awaited `begin()` on every connection. While the write WAITS for the mutex (a
   * serialized read holds it, say) it still reports autocommit, so a read routed on
   * `getAutocommit()` alone queued behind the write and answered only after its whole
   * commit — tens of seconds against a slow cohort member, which is what timed out the
   * degraded-cohort scenario's `isMember` read (verified against the engine directly;
   * `complete/control-read-queues-behind-a-write-waiting-for-the-database`). So an
   * UNLOCKED read also takes the committed path while any locked write body is running
   * ({@link runningWriteBodies}), which covers that queued window and everything else a
   * body does before its transaction opens. A read issued INSIDE a locked body
   * (`underWriteLock`) must not: that body is the one being counted, and its guard reads
   * need the refreshing path — so it keeps the transaction-only test.
   *
   * Both signals are sampled synchronously just before `eval`, which claims its place
   * on the mutex in that same tick, so the only race left is a body starting or ending
   * in between: a body that starts after the sample queues its statements BEHIND this
   * read, and one that ended before it has nothing left to queue behind.
   *
   * Residual gaps, both of which still queue a read behind a write:
   * - an EXPLICIT transaction ({@link inTransaction}) disqualifies the committed path in
   *   Quereus itself, so a read overlapping such a body's `COMMIT` falls back to the
   *   serialized path and waits for it;
   * - a writer that bypasses {@link withWriteLock} is not counted (in this repo only
   *   `reference-app-web`'s deliberately-rejected diagnostics insert does).
   *
   * What a committed read gives up is observing a write that has not finished
   * committing, and that is safe for every caller here: an AWAITED write is committed by
   * the time it returns, and a read inside {@link inTransaction} is disqualified by the
   * open explicit transaction and stays serialized, so it still sees its own
   * transaction's rows. A read after an UNAWAITED write on this database would be wrong
   * — no such caller exists, and {@link withWriteLock} is what keeps it that way.
   *
   * NOTE: counting whole bodies widens the stale (non-refreshing) window from "a
   * transaction is open" to "a locked body is running", which adds a body's pre-transaction
   * work and its post-commit tail (a `CadrePeer` write's membership-listener read). The
   * slow part of a write against a degraded cohort is its commit, already inside the old
   * window, so the added time is short; if a poller for replicated rows ever starves
   * behind back-to-back local writes, narrow the count to the span from a body's first
   * statement to its transaction opening.
   */
  private async readRowsOnce(sql: string, params: SqlParameters | undefined, underWriteLock: boolean): Promise<RoutedRead> {
    const committed = this.writeInFlight(underWriteLock);
    let iterator: AsyncIterableIterator<Record<string, SqlValue>>;
    if (committed) {
      log('read-eval: a write is in flight (%s), asking for a committed read: %s',
        this.db!.getAutocommit() ? 'locked body running, no transaction open yet' : 'transaction open', sql);
      iterator = this.db!.eval(sql, params, { readConcurrency: 'committed' });
    } else {
      iterator = this.db!.eval(sql, params);
    }
    const rows: Record<string, SqlValue>[] = [];
    for await (const row of iterator) {
      rows.push(row);
    }
    return { rows, committed };
  }

  /**
   * Whether a control read should ask for a committed read — see {@link readRowsOnce}.
   * `getAutocommit()` reports the whole `Database` (the property
   * {@link assertCommitBoundary} leans on), so false means some writer's transaction is
   * open. An unlocked read also counts a running locked body that has not opened its
   * transaction yet; a read inside such a body does not, since it is that body.
   */
  private writeInFlight(underWriteLock: boolean): boolean {
    if (!this.db!.getAutocommit()) {
      return true;
    }
    return !underWriteLock && this.runningWriteBodies > 0;
  }

  /**
   * {@link readRowsOnce} plus the bounded transient-failure retry
   * ({@link retryControlRead}) — the funnel every UNLOCKED control read goes through, so a
   * read that failed because the cluster could not be asked properly (a stream reset
   * mid-scan, a partially unreachable cohort) is re-presented a moment later instead of
   * surfacing to every reader.
   *
   * MATERIALIZES the read rather than returning a lazy iterator, and that shape is what
   * makes the retry possible at all: the failure happens during ITERATION, not at call
   * time, and a half-consumed iterator cannot be retried without re-yielding rows the
   * caller already saw. Materializing is safe here — every caller either drains to an
   * array anyway or takes the first row of a statement that yields at most one (a
   * primary-key lookup or a `count(1)`); nothing streams.
   *
   * Each ATTEMPT is a fresh {@link readRowsOnce} call, so the committed-read opt-in
   * ({@link writeInFlight}) is re-evaluated per attempt — a write can finish between
   * attempts and change the right answer.
   *
   * The retry's budget ({@link CONTROL_READ_RETRY_BUDGET_MS}, 1.5 s) is deliberately far
   * under the write funnel's: the tightest caller deadline over a control read is the
   * inbound admission gate's 2 s FAIL-OPEN timeout, and a read that outlives it spends its
   * retries after the gate has already admitted (see `control-read-retry.ts`).
   *
   * `label` names the read in the retry loop's `Control read [<label>] …` debug lines and
   * nothing else; several reads are in flight concurrently in a real party, so an
   * unlabelled line cannot be attributed — keep new call sites labelled.
   *
   * `retry: false` drops straight to {@link readRowsOnce}: reads issued from INSIDE a
   * locked write body must not retry on their own. `retryControlWrite`'s contract is that
   * backoff sleeps happen with NO lock held; a read retrying its own backoff inside a
   * locked body would sleep holding the write lock (stalling every other local writer),
   * and the write funnel already re-runs the body's reads when it re-runs the body. See
   * {@link queryStampId} / {@link assertSeatRemains} / {@link queryCadrePeers} for the
   * per-call opt-outs.
   *
   * NOTE: nothing structural enforces that opt-out — it is per-call because an unlocked
   * read runs CONCURRENTLY with a locked body, so `this`-state cannot tell the two apart,
   * and there is no async-context primitive available on every target platform (browser,
   * React Native) to carry the answer. Reads reached through a CALLBACK invoked under the
   * lock are the easy miss: `notifyMembershipChanged` runs its listener with the lock
   * held, and its membership read is opted out at {@link queryCadrePeers}. If another
   * under-lock callback seam is ever added, audit its read graph the same way.
   */
  private async readRows(
    sql: string,
    params: SqlParameters | undefined,
    label: string,
    retry = true
  ): Promise<Record<string, SqlValue>[]> {
    return (await this.readRowsRouted(sql, params, label, retry)).rows;
  }

  /**
   * {@link readRows}, also saying whether the attempt that answered took the committed-read
   * path — which a {@link MembershipView} load needs, since it may not keep such rows (see
   * {@link membershipView}).
   */
  private readRowsRouted(
    sql: string,
    params: SqlParameters | undefined,
    label: string,
    retry: boolean
  ): Promise<RoutedRead> {
    // `retry: false` marks the reads that may run inside a locked write body, which is
    // also what readRowsOnce's committed-read routing must know (see writeInFlight).
    // NOTE: the membership-gate refresh passes it on EVERY trigger, including the
    // unlocked ones (start, reconcile, seed-applied), so those keep the transaction-only
    // routing and can still queue behind a write waiting for the exec mutex (as before this
    // routing existed). Tolerable while its awaiting callers (reconcile, applySeed) carry no
    // tight deadline; if one ever does, pass the locked/unlocked distinction through instead.
    if (!retry) {
      return this.readRowsOnce(sql, params, true);
    }
    // The label lands LAST so the call site's name survives the spec-injected pacing —
    // it changes log attribution only, never behaviour (same layering as lockedWithRetry).
    return retryControlRead(
      () => this.readRowsOnce(sql, params, false),
      { ...this.controlReadRetryPacing, label }
    );
  }

  /**
   * A view over one membership table, loaded by its full scan `sql` through {@link readRows}'s
   * funnel. Rows a committed read served are never kept: that read may initialize an untouched
   * table provisionally, and the Optimystic plugin arms a table's replicated-change bridge only
   * on its full initialization (`OptimysticTable.initializeForCommittedRead`), so no later change
   * event would ever drop them.
   */
  private membershipView(sql: string, label: string): MembershipView<Record<string, SqlValue>> {
    return new MembershipView(async (retry) => {
      const { rows, committed } = await this.readRowsRouted(sql, undefined, label, retry);
      return { rows, installable: !committed };
    });
  }

  /**
   * A membership table's raw rows, from its {@link MembershipView}: `Revocation`, `CadrePeer`
   * and `OwnerKey`, the tables every membership, owner and peer-record read starts from, and
   * `CadreInvite`, `CadreInviteUsage`, `OwnerGrant` and `OwnerGrantUsage`, the chains every
   * membership refresh verifies invitation-admitted machines and grant-seated owner keys through.
   * Callers build fresh result objects from them and never mutate them.
   *
   * Reads the table directly instead when a caller under the write lock (`retry: false`) has an
   * explicit transaction open: such a read sees the transaction's own uncommitted rows, which
   * the view does not hold, and a rollback fires no change event, so keeping them would cache
   * rows that never existed. No reader of these tables runs inside {@link inTransaction} today;
   * this keeps one added later, or a spec's raw-handle transaction, correct.
   *
   * Reads that stay plain SQL on purpose: {@link queryStampId} (sees retired rows), the
   * schema's CHECK constraints, which read inside the committing transaction, the redemption's
   * one read of the held credential row ({@link queryCadreInvite},
   * {@link queryOwnerGrant}), and the indexed usage counts.
   */
  private readMembershipRows(view: MembershipView<Record<string, SqlValue>>, retry: boolean): Promise<readonly Record<string, SqlValue>[]> {
    this.ensureInitialized();
    if (!retry && !this.db!.getAutocommit()) {
      return view.readThrough(retry);
    }
    return view.read(retry);
  }

  /**
   * Query all strands from the control database
   */
  async queryStrands(): Promise<StrandRow[]> {
    this.ensureInitialized();
    const rows = await this.readRows(`select ${STRAND_COLUMNS} from CadreControl.Strand`, undefined, 'strands');
    return rows.map(strandRow);
  }

  /**
   * Read a single strand row by id, or null when absent. Single-row sibling of
   * {@link queryStrands}; the responder uses it to read a host strand's
   * `MemberPrivateKey` (the closed-strand read-gating secret) for delivery to a
   * validated invitee during provision-then-record formation.
   */
  async queryStrand(strandId: string): Promise<StrandRow | null> {
    this.ensureInitialized();
    const rows = await this.readRows(`select ${STRAND_COLUMNS} from CadreControl.Strand where Id = ?`, [strandId], 'strand');
    return rows.length === 0 ? null : strandRow(rows[0]!);
  }

  /**
   * {@link queryStrand} plus the row's `StampId`, in one read: the formation responder
   * resolves a bound invite's host strand with it and later records consent against that
   * stamp ({@link recordFormationUsage}'s `strandStampId`) without reading the row again.
   */
  async queryStrandWithStamp(strandId: string): Promise<(StrandRow & { StampId: string }) | null> {
    this.ensureInitialized();
    const rows = await this.readRows(
      `select ${STRAND_COLUMNS}, StampId from CadreControl.Strand where Id = ?`, [strandId], 'strand-with-stamp');
    return rows.length === 0 ? null : { ...strandRow(rows[0]!), StampId: rows[0]!.StampId as string };
  }

  /**
   * Every strand this party joined from another party (`CadreControl.JoinedStrand`), shaped
   * as a {@link StrandRow} so a reader can treat it like one of the party's own. A joiner
   * never founds, so `FounderOwnerKey` and `FounderPeerId` are always null. Read raw, like {@link queryStrands}:
   * no retired-stamp filter.
   */
  async queryJoinedStrands(): Promise<StrandRow[]> {
    this.ensureInitialized();
    const rows = await this.readRows('select Id, Type, MemberPrivateKey from CadreControl.JoinedStrand', undefined, 'joined-strands');
    return rows.map(joinedStrandRow);
  }

  /** Single-row sibling of {@link queryJoinedStrands}: the joined strand with this id, or null. */
  async queryJoinedStrand(strandId: string): Promise<StrandRow | null> {
    this.ensureInitialized();
    const rows = await this.readRows(
      'select Id, Type, MemberPrivateKey from CadreControl.JoinedStrand where Id = ?',
      [strandId],
      'joined-strand'
    );
    return rows.length === 0 ? null : joinedStrandRow(rows[0]!);
  }

  /**
   * Every join this party asked for and has not dismissed, pending or finished: each
   * `CadreControl.JoinRequest` row with its `JoinSuccess` / `JoinFailure` row.
   *
   * A request whose `StampId` is retired in `Revocation` is dropped, as {@link queryCadrePeers}
   * drops such rows: it is a re-asked or dismissed incarnation this node still holds until the
   * reap sweep removes it, or one re-seated by a replayed approval on a node that had not yet
   * seen the tombstone. Either way it must not bring a dismissed join back.
   */
  async queryPendingJoins(): Promise<PendingJoin[]> {
    this.ensureInitialized();
    const revoked = await this.queryRevokedStamps('JoinRequest');
    const rows = await this.readRows(PENDING_JOIN_SELECT_SQL, undefined, 'pending-joins');
    return rows.map(pendingJoinOf).filter(join => !revoked.has(join.StampId));
  }

  /** Single-row sibling of {@link queryPendingJoins}, with the same retired-stamp filter: the join with this id, or null. */
  async queryPendingJoin(id: string): Promise<PendingJoin | null> {
    this.ensureInitialized();
    const revoked = await this.queryRevokedStamps('JoinRequest');
    const join = await this.readPendingJoin(id, true);
    return join === null || revoked.has(join.StampId) ? null : join;
  }

  /** The raw read behind {@link queryPendingJoin}, with no retired-stamp filter. `retry: false` inside a locked write body. */
  private async readPendingJoin(id: string, retry: boolean): Promise<PendingJoin | null> {
    const rows = await this.readRows(`${PENDING_JOIN_SELECT_SQL} where R.Id = ?`, [id], 'pending-join', retry);
    return rows.length === 0 ? null : pendingJoinOf(rows[0]!);
  }

  /**
   * Count rows in a CadreControl table as seen by THIS database instance.
   *
   * `table` is validated against {@link CONTROL_TABLE_SET} before it is interpolated
   * into the `from` clause: the names are not user input, but the check keeps the
   * dynamic query off the injection surface and fails loudly on a typo instead of
   * emitting a malformed statement. The count reflects only the rows this node's
   * control DB has converged on — in the integration harness that is the owner
   * node (one ControlDatabase per party), i.e. the authoritative control-network
   * view, not a per-drone convergence guarantee.
   */
  async countRows(table: ControlTable): Promise<number> {
    this.ensureInitialized();
    if (!CONTROL_TABLE_SET.has(table)) {
      throw new Error(`Unknown CadreControl table: ${table}`);
    }
    for (const row of await this.readRows(`select count(1) as Count from CadreControl.${table}`, undefined, 'count-rows')) {
      return (row.Count as number) ?? 0;
    }
    return 0;
  }

  /**
   * Get the underlying database for advanced queries
   */
  getDatabase(): Database {
    this.ensureInitialized();
    return this.db!;
  }

  /**
   * Check whether any owner key exists in the control database.
   * Used to decide whether a fresh-party genesis insert is required.
   *
   * Deliberately RAW (no retired-stamp filter, unlike {@link getOwnerKeys}): the genesis
   * insert is refused by the schema whenever any physical row exists, so this must see one.
   * Served from the `OwnerKey` membership view ({@link readMembershipRows}), which holds every
   * physical row, so a genesis caller's pre-check and {@link ensureOwnerKey}'s re-check share
   * one storage read.
   */
  async hasOwnerKey(): Promise<boolean> {
    this.ensureInitialized();
    return (await this.readMembershipRows(this.ownerKeyView, true)).length > 0;
  }

  /**
   * Idempotent genesis: insert `key` as the founding owner key only when
   * the party has none yet. Returns true if it inserted, false if an owner
   * key already existed (so a repeat `--owner` start is a no-op).
   *
   * Before the insert, gives every control table its empty collection
   * ({@link commitEmptyControlCollections}). A collection committed while a machine is alone
   * forks if another machine creates the same collection independently; before genesis the
   * party has no owner, so no other machine can have been admitted and none can hold any of
   * its collections. The order makes the step repeatable: a crash between it and the insert
   * leaves no `OwnerKey` row, so the next start runs genesis again and commits only the
   * collections still missing, while a founder restart finds the row and commits nothing, so
   * it can never write an empty second history beside a table another machine has since
   * written. A failure propagates with nothing inserted.
   *
   * @param label - the user's name for the key ({@link insertOwnerKey}).
   * @throws when this node holds a retired owner key and no live one: the party had an owner, so it
   *   is not a fresh party to found, and the schema refuses the insert too.
   */
  async ensureOwnerKey(key: string, label?: string): Promise<boolean> {
    this.ensureInitialized();
    const trimmed = requireEd25519PublicKeyB64(key, 'owner key');
    if (await this.hasOwnerKey()) {
      log('Owner key already present; skipping genesis insert');
      return false;
    }
    if ((await this.queryRevokedStamps('OwnerKey')).size > 0) {
      throw new Error(`Cannot found party ${this.config.partyId} again: every owner key it had was removed, and only an owner can add another`);
    }
    // Two locked steps one after the other: the lock is not re-entrant, and the insert takes it itself.
    await this.commitEmptyControlCollections();
    await this.insertOwnerKey(trimmed, label);
    return true;
  }

  /**
   * Commit an empty collection for every `CadreControl` table, index tree and unique-enforcement
   * tree that has none, so a read of a table nobody has written is answered from this machine's
   * storage instead of asking the block's cohort to prove the collection absent — a round trip
   * per read on a party of several machines, and an error or a wait while they are offline.
   * Joining machines get these collections the ordinary way, by reading them from the cohort.
   *
   * Under the write lock: the helper commits whatever is staged in those collections outside any
   * SQL transaction, which is sound only while nothing else writes.
   *
   * Parties founded before this step, and tables a later control schema version adds, have no
   * such collections, and nothing creates them later: the start-time schema apply runs on every
   * machine, possibly alone, where committing one would be exactly the fork genesis avoids.
   *
   * NOTE: one `sync()` per collection, in sequence: 37 collections for today's schema (20 tables,
   * 3 indexes, 14 `unique` columns). Measured 2026-12-09 against Optimystic 1.32.0 (the linked
   * checkout at a1ad9169) in memory: 1,066 raw-storage operations over 111 distinct blocks, plus
   * 191 `flush` durability barriers. The counts are budgeted by
   * `control-start-storage-op-budget.spec.ts`'s genesis phase, which is where the history and the
   * per-release attribution live. The timings behind "how long does this take" were taken on
   * 2026-11-23 against npm Optimystic 1.29.1 at 35 collections and 183 barriers: 2.0–2.9 s on
   * `FileRawStorage` and 0.1–0.35 s in memory, byte-identical run to run and the same count on
   * either backend, so about 1/25 of the edge node's 60 s `DEFAULT_OWNER_GENESIS_TIMEOUT_MS`. Two
   * collections have been added since, so expect slightly more, not less.
   *
   * On disk the cost is the BARRIERS, not the writes: of that 2.1 s run, `flush` 183× cost
   * 1.4–1.5 s and every non-barrier method together under 40 ms. Genesis makes 38 commits — the 37
   * here, one per collection, plus the owner-key insert; it is the `saveCommitProof` figure in that
   * spec's printed breakdown, and `control-founding-consult-budget.spec.ts` pins the same 38 from
   * above the cache — and writes 115 blocks over 111 distinct ones, so the 191 barriers
   * are two per commit (pend and commit) plus roughly one per block written. The per-commit pair
   * is what costs: the per-block flushes coalesce behind an already-sealed commit and are nearly
   * free. So the lever is FEWER COMMITS rather than cheaper ones: ask
   * Optimystic for an API that commits several collections as one transaction, the one strand
   * founding would use too (requested in
   * `blocked/report-control-genesis-commits-one-collection-at-a-time`); do not build a private
   * batching path. Issuing the syncs concurrently instead was measured and does not help — the
   * file store's write group serializes them (NOTE on `syncInventedCollections` in
   * `@serfab/quereus-plugin-sereus`'s `empty-collections.ts`). Genesis latency matters most where
   * each storage operation is dear: phone flash under launch contention runs 50–90 ms per
   * operation (see the NOTE in `initialize`).
   */
  private async commitEmptyControlCollections(): Promise<void> {
    const t0 = performance.now();
    const committed = await this.withWriteLock(async () => {
      const durability: (WriteDurability | undefined)[] = [];
      try {
        return await createEmptyCollections(this.db!, this.txnBridge!, [CONTROL_SCHEMA_NAME], [], answer => { durability.push(answer); });
      } finally {
        // Once for the whole step, since each call saves the action records; and after a failure
        // too, for the collections that did commit.
        this.tellCommitListener('collections', listeners => listeners.onCollectionsCreated?.(durability));
      }
    });
    log('Committed %d empty control collections in %dms', committed, Math.round(performance.now() - t0));
  }

  /**
   * The collections every party was given empty when it was founded, by {@link ensureOwnerKey}. Worked
   * out from the schema; reads no storage.
   *
   * NOTE: a party founded on 1.17.0, the one release that recorded a schema version and committed no
   * empty collections, may lack some of these for good. Its machines would then never answer a
   * readiness probe `answerable`. If one turns up, found it again.
   */
  genesisCollectionIds(): readonly string[] {
    this.ensureInitialized();
    return declaredCollectionIds(this.db!, [CONTROL_SCHEMA_NAME], CONTROL_TABLES_ADDED_SINCE_BASELINE);
  }

  /**
   * Collect every owner key (`CadreControl.OwnerKey.Key`) as a set.
   *
   * This is the steady-state trust anchor for seeds: a seed's signer key is
   * trusted only if it is already enrolled here (see `SeedTrustPolicy`). It is
   * also the owner-identity source for `queryPeers`, decoupling owner
   * status from the libp2p transport peer ID.
   *
   * Rows whose `StampId` is retired in `CadreControl.Revocation` are excluded, as
   * {@link queryCadrePeers} excludes them: `OwnerKey` is never reaped (`MinOneOwner` makes
   * an automated reap able to empty the table), so a node that received the tombstone
   * without the delete (a removal committed while the remover was alone, re-issued on growth)
   * keeps the removed owner's physical row next to it. Without the filter a removed owner
   * would still count as an owner in every membership snapshot and seed-trust read, still
   * read as the issuer of a live invitation and still be preferred as a dial target. The
   * write side filters for itself: every owner lookup in the schema disqualifies a row whose
   * stamp is retired (`schemas/control.qsql` header), so a removed owner cannot sign here
   * once its tombstone has arrived, row or no row.
   *
   * `retry: false` from a caller that reads under the write lock, for the reason on
   * {@link queryCadrePeers}.
   */
  async getOwnerKeys(retry = true): Promise<Set<string>> {
    return new Set((await this.queryOwnerKeyRows(retry)).map(row => row.key));
  }

  /**
   * Every live `OwnerKey` row with its label and persisted proof ({@link OwnerKeyRow}) — what
   * the trusted-owner anchor sync derives from (`CadreNode.syncOwnerAnchor`) and the owner-key
   * listing shows (`CadreNode.listOwnerKeys`). Rows whose
   * `StampId` is retired in `CadreControl.Revocation` are excluded here, as
   * {@link queryCadrePeers} excludes them and for the reason on {@link getOwnerKeys}, which
   * reads through this. A row with no stamp (the schema permits it; no writer produces one)
   * is dropped too: no proof can bind to it, so no reader could ever derive it.
   *
   * `retry: false` from the membership-gate refresh, which runs as the control database's
   * membership listener with that database's write lock held — the reason on
   * {@link queryCadrePeers}; both reads here take the flag.
   *
   * @param retired - the retired `OwnerKey` stamps, when the caller has already read the
   *   tombstones (`CadreNode.syncOwnerAnchor` reads {@link queryRevocations} for their
   *   signers); omitted, they are read here. Both come from the same `Revocation` view
   *   ({@link readMembershipRows}), so passing the set saves only the filtering.
   */
  async queryOwnerKeyRows(retry = true, retired?: ReadonlySet<string>): Promise<OwnerKeyRow[]> {
    this.ensureInitialized();
    const revoked = retired ?? await this.queryRevokedStamps('OwnerKey', retry);
    return this.liveOwnerKeyRows(await this.readMembershipRows(this.ownerKeyView, retry), revoked);
  }

  /** The `OwnerKey` rows of `stored` that carry a stamp not in `revoked`; the filter of {@link queryOwnerKeyRows}. */
  private liveOwnerKeyRows(stored: readonly Record<string, SqlValue>[], revoked: ReadonlySet<string>): OwnerKeyRow[] {
    const rows: OwnerKeyRow[] = [];
    for (const row of stored) {
      const stampId = (row.StampId as string | null) ?? null;
      if (stampId === null) {
        log('queryOwnerKeyRows: dropping OwnerKey row %s with no StampId', row.Key);
        continue;
      }
      if (revoked.has(stampId)) {
        continue;
      }
      rows.push({
        key: row.Key as string,
        label: (row.Label as string | null) ?? null,
        stampId,
        vouchOwner: (row.VouchOwner as string | null) ?? null,
        vouchSig: (row.VouchSig as string | null) ?? null,
        vouchUsage: (row.VouchUsage as string | null) ?? null,
      });
    }
    return rows;
  }

  /**
   * Enumerate the CadrePeer rows (cadre membership) for admin/membership reads.
   * Includes the persisted voucher columns, which
   * {@link CadreNode.listAuthorizedMembers} re-checks against its node-local anchor.
   *
   * Rows whose `StampId` is retired in `CadreControl.Revocation` are excluded HERE, so
   * every membership reader inherits the exclusion — a revoked peer is neither
   * authorizable nor addressable (a replayed row planted at a retired stamp must not
   * be RPC'd or handed out as an address). Reads the retired set through
   * {@link queryRevokedStamps} rather than inlining the SQL, so tests can interpose on
   * that seam to model the replicated live-row-plus-tombstone merge state.
   *
   * Both tables come from their membership views ({@link readMembershipRows}), so a call after
   * the first costs no storage read until one of the two tables changes.
   *
   * NOTE: this filter is HAND-MIRRORED by the gate suites' fake control databases
   * (`test/membership-gate-helpers.ts` and `test/cadre-node-authorized-surface.spec.ts`),
   * which feed the node rows directly. Nothing enforces that the copies stay true, so a
   * change to the filter's SHAPE here (what it keys on, which table it consults) must be
   * carried into both, or those suites keep passing against a contract the database no
   * longer honours. Fine while the filter is one `Set.has` on `StampId`; if it grows a
   * second dimension, give the fakes a shared fixture or a contract test instead.
   *
   * `retry: false` is passed by exactly one caller —
   * `CadreNode.refreshAuthorizedControlPeers`, the membership-gate snapshot refresh —
   * because {@link notifyMembershipChanged} invokes that listener with the write lock
   * HELD, and a retrying read there would sleep its backoff holding the lock (see the
   * NOTE on {@link readRows}). It costs nothing: that refresh is best-effort, keeps the
   * previous snapshot on failure, and is re-driven by the next write and by the timed
   * reconcile. BOTH of this method's reads take the flag — retrying either one under the
   * lock is the same defect.
   */
  async queryCadrePeers(retry = true): Promise<CadrePeerRow[]> {
    this.ensureInitialized();
    const revoked = await this.queryRevokedStamps('CadrePeer', retry);
    return liveCadrePeerRows(await this.readMembershipRows(this.cadrePeerView, retry), revoked);
  }

  /**
   * The live `CadrePeer` rows as {@link queryCadrePeers} judges them, and every `Revocation`
   * tombstone, both read through storage now rather than served from the membership views.
   * For the one reader that races the views' lag: the membership reconciler's sibling binding
   * (`strand-party-peers.ts`), which must not bind a machine under a key because the removal
   * that tombstoned it reached storage with no change event, which the view would serve for
   * up to `MEMBERSHIP_VIEW_MAX_AGE_MS`. The chain tables stay on the views: a chain row missing
   * makes a machine untrusted, which that reader ignores rather than acts on. One read of each
   * table; the tombstones filter the rows and are returned, so the caller joins them once.
   */
  async queryMachineRowsFresh(): Promise<{ peers: CadrePeerRow[]; tombstones: RevocationRow[] }> {
    this.ensureInitialized();
    const tombstones = (await this.readRevocationRowsOrNone(true, 'fresh'))
      .filter((row) => row.TableName !== REVOCATION_LEDGER_MARKER.tableName)
      .map(revocationRowOf);
    const revoked = new Set(tombstones.filter((tombstone) => tombstone.tableName === 'CadrePeer').map((tombstone) => tombstone.stampId));
    return { peers: liveCadrePeerRows(await this.cadrePeerView.readThrough(true), revoked), tombstones };
  }

  /**
   * The cadre's peers as a seed or a redemption reply carries them: every live `CadrePeer`
   * row with its addresses, the minter and every always-on machine marked preferred
   * ({@link projectSeedPeers}).
   *
   * Read through {@link queryCadrePeers}, never a raw `CadrePeer` select, so a removed
   * member's addresses are never packed into a seed or handed to a redeeming device as a
   * dial hint: a revoked peer is off the addressable surface everywhere, and this is one of
   * its exits.
   */
  async querySeedPeers(minterPeerId: string): Promise<SeedPeer[]> {
    return projectSeedPeers(await this.queryCadrePeers(), minterPeerId);
  }

  /**
   * Every approver public key currently enrolled in `CadreControl.ValidationKey` — the
   * set a `ValidationUrl` redemption's approval signature must be signed by (see
   * {@link ControlFormationUsageRecorder}, which checks one key at a time via
   * {@link queryValidationKeyStampId}).
   *
   * Sorted in TypeScript rather than SQL so the order is stable regardless of storage
   * order; the enrolled set is a handful of keys, so the sort is free.
   */
  async queryValidationKeys(): Promise<string[]> {
    this.ensureInitialized();
    const keys: string[] = [];
    for (const row of await this.readRows('select Key from CadreControl.ValidationKey', undefined, 'validation-keys')) {
      keys.push(row.Key as string);
    }
    return keys.sort();
  }

  /**
   * Read one guarded row's single-use `StampId` nonce (null when the row does not
   * exist). Every owner-signed delete / re-touch path must bind its signature to the
   * row's CURRENT nonce, so they all read through here first.
   *
   * Deliberately RAW — no `Revocation` filtering (unlike {@link queryCadrePeers} /
   * {@link queryPeerRecord}): {@link deleteGuardedRow} and the insert-if-absent guard
   * in the `CadrePeer` upsert need to see a physically present row. Filtering here
   * would make an insert-if-absent guard read "absent" for a row that exists and
   * collide on the primary key.
   *
   * `table` and its {@link GUARDED_KEY_COLUMN} column are interpolated into the SQL; both
   * come from closed literal unions — no caller-supplied string can reach the statement
   * (same injection-surface discipline as {@link countRows}'s `CONTROL_TABLE_SET` guard).
   *
   * NOTE: `retry: false` is passed by exactly the call sites that run INSIDE a locked
   * write body — {@link deleteGuardedRow} and {@link insertCadrePeer}'s insert-if-absent
   * guard. A read retrying there would sleep its backoff HOLDING the write lock
   * (`retryControlWrite`'s contract is that backoff sleeps happen with no lock held), and
   * the write funnel already re-runs the body's reads when it re-runs the body. The
   * unlocked callers — the public stamp readers and {@link reapRevokedRow}, whose stamp
   * read runs BEFORE its lock is taken — keep the default retried path. Explicit per call
   * rather than an ambient flag: unlocked reads run concurrently with a locked body, so
   * `this`-state cannot tell the two apart. The same flag threads through
   * {@link findCadrePeerRow} for the two writers that read the whole row inside their body.
   */
  private async queryStampId(
    table: RevocableTable,
    keyValue: string,
    retry = true
  ): Promise<string | null> {
    this.ensureInitialized();
    const sql = `select StampId from CadreControl.${table} where ${GUARDED_KEY_COLUMN[table]} = ?`;
    for (const row of await this.readRows(sql, [keyValue], `stamp-${table}`, retry)) {
      return (row.StampId as string | null) ?? null;
    }
    return null;
  }

  /**
   * `CadrePeer` stamp nonce — read by {@link SeedBootstrapService.removePeer} as its
   * row-present gate before it delegates to {@link deleteCadrePeer}. The in-class
   * `CadrePeer` writers go straight to {@link queryStampId} ({@link insertCadrePeer}) or read
   * the whole row ({@link reauthorizeCadrePeer}, through {@link findCadrePeerRow}).
   */
  queryCadrePeerStampId(peerId: string): Promise<string | null> {
    return this.queryStampId('CadrePeer', peerId);
  }

  /**
   * `DeviceToken` stamp nonce. {@link deleteDeviceToken} reads the stamp itself, so this
   * is the reader for callers that need to observe a live row's nonce — asserting a token
   * was seated, or that a removal retired the stamp it named.
   */
  queryDeviceTokenStampId(peerId: string): Promise<string | null> {
    return this.queryStampId('DeviceToken', peerId);
  }

  /** `Strand` stamp nonce — bound into {@link deleteStrand}'s remove digest. */
  queryStrandStampId(strandId: string): Promise<string | null> {
    return this.queryStampId('Strand', strandId);
  }

  /** `StrandPartyKey` stamp nonce — bound into {@link deleteStrandPartyKey}'s remove digest. */
  queryStrandPartyKeyStampId(strandId: string): Promise<string | null> {
    return this.queryStampId('StrandPartyKey', strandId);
  }

  /** `PendingStrandPartyKey` stamp nonce, retired or not — bound into {@link deletePendingStrandPartyKey}'s remove digest. */
  queryPendingStrandPartyKeyStampId(strandId: string): Promise<string | null> {
    return this.queryStampId('PendingStrandPartyKey', strandId);
  }

  /** `JoinedStrand` stamp nonce — bound into {@link deleteJoinedStrand}'s remove digest. */
  queryJoinedStrandStampId(strandId: string): Promise<string | null> {
    return this.queryStampId('JoinedStrand', strandId);
  }

  /**
   * Read THIS party's own strand membership private key (base64 protobuf; decode with
   * `strandMemberKeyPair`) for one strand, or null when no `StrandPartyKey` row exists.
   * The identity source the closed-strand founder bootstrap derives its `Member.Key` /
   * `Manager.MemberKey` from — deliberately NOT `Strand.MemberPrivateKey`, the
   * strand-wide read secret every joining party receives.
   */
  async queryStrandPartyKey(strandId: string): Promise<string | null> {
    this.ensureInitialized();
    for (const row of await this.readRows(
      'select PrivateKey from CadreControl.StrandPartyKey where Id = ?',
      [strandId],
      'strand-party-key'
    )) {
      return (row.PrivateKey as string | null) ?? null;
    }
    return null;
  }

  /**
   * The key this party is moving to in one strand, or null when no rotation is pending there. The
   * key itself rides sealed (`sealedKey`); `CadreNode` opens it under this machine's identity key
   * before driving the rotation, and a reader that only asks whether a rotation is pending never
   * needs to.
   *
   * A row whose stamp is retired reads as absent, as {@link queryPendingJoin} treats one: the
   * table has no reap branch, so a node that received the tombstone without the delete keeps the
   * physical row, and a replayed approval can re-seat a removed row on a node that has not seen
   * its tombstone. Either way a key that was replaced, perhaps because a removed machine had it,
   * must not read as the key to move to.
   */
  async queryPendingStrandPartyKey(strandId: string): Promise<PendingStrandPartyKeyRow | null> {
    this.ensureInitialized();
    const revoked = await this.queryRevokedStamps('PendingStrandPartyKey');
    const rows = await this.readRows(PENDING_PARTY_KEY_SELECT, [strandId], 'pending-strand-party-key');
    const row = rows[0];
    if (row === undefined || revoked.has(row.StampId as string)) {
      return null;
    }
    return pendingPartyKeyOfRow(row);
  }

  /** Every {@link queryPendingStrandPartyKey} row at once, by strand id, a retired stamp hidden the same way. */
  async queryPendingStrandPartyKeys(): Promise<Map<string, PendingStrandPartyKeyRow>> {
    this.ensureInitialized();
    const revoked = await this.queryRevokedStamps('PendingStrandPartyKey');
    const rows = await this.readRows(`select Id, ${PENDING_PARTY_KEY_COLUMNS} from CadreControl.PendingStrandPartyKey`, undefined, 'pending-strand-party-keys');
    const pending = new Map<string, PendingStrandPartyKeyRow>();
    for (const row of rows) {
      if (!revoked.has(row.StampId as string)) {
        pending.set(row.Id as string, pendingPartyKeyOfRow(row));
      }
    }
    return pending;
  }

  /**
   * Every machine's signed statement of its peer id in one strand. A row whose signature does
   * not verify against the key its `PeerId` derives from is dropped ({@link verifyStrandPeerRow}).
   * Which rows are live machines and which removed ones is the caller's question.
   *
   * NOTE: on a party whose store migrated to this table, nothing holds its collection until a
   * machine writes it, so a read asks the cohort to prove it empty and can fail while the other
   * machines are offline (`backlog/feat-strand-tables-added-by-a-later-schema-get-their-collection`).
   * A failure propagates rather than reading as "no rows": decide that with the caller that would
   * act on an empty list.
   */
  async queryStrandPeers(strandId: string): Promise<StrandPeerRow[]> {
    this.ensureInitialized();
    const rows = await this.readStrandPeerRows(strandId, true);
    return rows.filter((row) => {
      const verified = verifyStrandPeerRow(this.config.partyId, row);
      if (!verified) {
        log('StrandPeer row dropped: signature does not verify for machine %s in strand %s', row.peerId, strandId);
      }
      return verified;
    });
  }

  /**
   * The raw `StrandPeer` rows of one strand. Filters on the leading primary-key column only and
   * compares again here: the optimystic module serves an equality on the whole composite key
   * with a single point lookup that can miss a row on a networked table, and declines a partial
   * match, which then scans (`scanMemberPeers` in `strand-membership-writer.ts`).
   * `retry: false` inside a locked write body.
   *
   * NOTE: because the predicate is not pushed down, this walks every strand's rows per call. Fine
   * at party scale; if a party ever runs many strands on many machines, this wants a reliable
   * composite-key seek rather than a secondary index, which would restore the seek dependency.
   */
  private async readStrandPeerRows(strandId: string, retry: boolean): Promise<StrandPeerRow[]> {
    const rows = await this.readRows(
      `select ${STRAND_PEER_COLUMNS} from CadreControl.StrandPeer where StrandId = ?`,
      [strandId],
      'strand-peers',
      retry
    );
    return rows.filter((row) => row.StrandId === strandId).map(strandPeerRowOf);
  }

  /** `ValidationKey` stamp nonce — bound into {@link deleteValidationKey}'s remove digest. */
  queryValidationKeyStampId(key: string): Promise<string | null> {
    return this.queryStampId('ValidationKey', key);
  }

  /**
   * Collect the retired `StampId` nonces recorded in `CadreControl.Revocation` for one
   * {@link RevocableTable}. A stamp
   * lands here when its row is removed ({@link SeedBootstrapService.removePeer},
   * {@link deleteValidationKey}, {@link deleteStrand}), and retirement is permanent —
   * rows are never deleted (only their `ReissuedAt` counter moves, via
   * {@link reissueRevocations}). Read-side mitigation for the write-time race: the
   * schema's `NotRevoked` CHECK only sees locally visible tombstones, so a node that
   * converged on a resurrected row before its tombstone can hold both; readers
   * ({@link queryCadrePeers}, {@link queryPeerRecord},
   * {@link CadreNode.resolveDeviceToken}) drop any row whose stamp appears here.
   *
   * Served from the `Revocation` membership view ({@link readMembershipRows}), dropped by
   * every change to the table, local or replicated into this node's storage, so a tombstone
   * arriving by replication is seen on the next call. The cost that matters is the storage
   * layer's, paid by a cold view's load: while `Revocation` has never been written, this node
   * does not hold its block, and Optimystic consults a block's cohort on every read of a block
   * it does not hold, each a round trip to every other member on a multi-machine party. The row
   * count only grows (append-only) but stays small while removals are rare; revisit if
   * removals become routine and the scan itself shows up in a profile.
   *
   * An isolated node that has never received the `Revocation` block reads it as holding no
   * revocations instead of throwing — see {@link readRevocationRowsOrNone}.
   *
   * `retry: false` is forwarded by {@link queryCadrePeers} for the one caller that reads
   * under the write lock — see that method's note.
   */
  async queryRevokedStamps(tableName: RevocableTable, retry = true): Promise<Set<string>> {
    this.ensureInitialized();
    const stamps = new Set<string>();
    for (const row of await this.readRevocationRowsOrNone(retry)) {
      if (row.TableName === tableName) {
        stamps.add(row.StampId as string);
      }
    }
    return stamps;
  }

  /**
   * The `Revocation` rows behind {@link queryRevokedStamps}, answering NO ROWS when the view's
   * load fails `cohort-unreachable` ({@link isCohortUnreachableRead}): this node does not hold
   * the block and could ask no other cohort member about it. Every other failure rethrows.
   * The retry in {@link readRows} runs first, so a node whose connectivity returns within
   * the read budget still gets the real answer. The empty answer is never installed in the
   * view (a failed load keeps nothing), so the next call asks again.
   *
   * Without this, a machine cut off from every other machine in its party before it ever
   * received the block — a joining machine gets it only by reading it from the cohort, and
   * on a party founded before genesis created every control collection it exists nowhere
   * until the first tombstone or the marker ({@link REVOCATION_LEDGER_MARKER}) — cannot
   * answer ANY membership, peer-record or device-token lookup, although it holds those
   * rows locally.
   *
   * NOTE: accepted tradeoff — `cohort-unreachable` on THIS read, and only this read, is
   * treated as "no revocations known". It adds no fail-open that does not already exist:
   * an isolated node holding a stale `Revocation` block is served it silently (the consult
   * reaches nobody, so no doubt is raised), and a revocation authored elsewhere is invisible
   * to it either way until connectivity returns. The other reasons still throw:
   * `peers-unreachable` means part of the cohort answered, and `claimed-elsewhere` /
   * `unmaterializable` mean the block exists, so an empty answer could admit a revoked
   * member. Do not move this into {@link readRows}: an empty answer is known-safe only for
   * a table whose empty state is its never-written state; decide any other table in its
   * own reader. Revisit if optimystic starts reporting a held-but-stale block distinctly
   * (the equivalence above then breaks), or if revocation enforcement must fail closed
   * under partition.
   *
   * NOTE: an isolated node pays the whole read retry (up to
   * `CONTROL_READ_RETRY_BUDGET_MS`, plus the slow attempt that exhausted it) before this
   * answers, on every call since the answer is not kept, and {@link queryPeerRecord} may then
   * load the `CadrePeer` view on top. If an isolated node's lookups are seen exceeding the
   * admission gate's 2 s deadline (`ADMISSION_DECISION_TIMEOUT_MS`), skip the retry for this
   * read when the first attempt fails `cohort-unreachable`.
   */
  private async readRevocationRowsOrNone(retry: boolean, served: 'view' | 'fresh' = 'view'): Promise<readonly Record<string, SqlValue>[]> {
    try {
      return served === 'fresh'
        ? await this.revocationView.readThrough(retry)
        : await this.readMembershipRows(this.revocationView, retry);
    } catch (error) {
      if (!isCohortUnreachableRead(error)) {
        throw error;
      }
      log('revoked-stamps: no cohort member reachable and the Revocation block is not held here; reading as no revocations known: %s', error);
      return [];
    }
  }

  /**
   * Every locally-held `CadreControl.Revocation` tombstone — identity triple, its
   * `ReissuedAt` counter and the stored signer pair. Consumed by the cohort-growth re-issue
   * sweep, which enumerates what this node holds before {@link reissueRevocations}
   * re-broadcasts it, and by the reap sweep ({@link reapRevokedRows}). Plain scan with no
   * `where`, so the composite-primary-key point-lookup hazard (see the statement comment in
   * {@link reissueRevocations}) does not arise. Unlocked, like every other read.
   *
   * Skips the ledger marker ({@link REVOCATION_LEDGER_MARKER}) an older party may hold: it
   * retires nothing, so neither sweep may reap or re-sign it, and skipping it keeps
   * `RevocationRow.tableName` a {@link RevocableTable}. Filtered on `TableName` alone, in
   * TypeScript: `RowIsGone` admits no other row under `'Revocation'`.
   *
   * `retry: false` from a caller that reads under the write lock, for the reason on
   * {@link queryCadrePeers}.
   */
  async queryRevocations(retry = true): Promise<RevocationRow[]> {
    this.ensureInitialized();
    const rows: RevocationRow[] = [];
    for (const row of await this.readMembershipRows(this.revocationView, retry)) {
      if (row.TableName !== REVOCATION_LEDGER_MARKER.tableName) {
        rows.push(revocationRowOf(row));
      }
    }
    return rows;
  }

  /**
   * Read a single peer's address record (the full `CadrePeer` row) by PeerId, found in the
   * `CadrePeer` membership view ({@link readMembershipRows}).
   *
   * Returns null when no row exists, or when the row's `StampId` is retired in
   * `CadreControl.Revocation` — a revoked peer reads as absent, so the resolver
   * ({@link CadreNode.resolvePeerAddrs}) never hands out a revoked peer's addresses.
   * The stamp is read for that check only and then dropped; the returned
   * {@link PeerAddressRecord} shape is unchanged. Reads the retired set through
   * {@link queryRevokedStamps} rather than inlining the SQL, so tests can interpose on
   * that seam (see {@link queryCadrePeers}).
   *
   * Missing/null column values are coalesced
   * to their empty form (`''` key/sig, `[]` addrs, `0` stamp) so the caller's
   * verify/freshness gates uniformly reject an unpublished or malformed row.
   * The split `addrs` re-join to the exact stored `Multiaddr` (split-on-`,` is
   * the inverse of join-on-`,`), so the resolver re-verifies over the same bytes
   * the publisher signed.
   *
   * `retry: false` from the one caller that reads under the write lock,
   * {@link updateSelfPeerRecord}'s body, for the reason on {@link queryCadrePeers}.
   */
  async queryPeerRecord(peerId: string, retry = true): Promise<PeerAddressRecord | null> {
    const row = await this.findCadrePeerRow(peerId, retry);
    return row === null ? null : peerAddressRecordOf(row);
  }

  /**
   * One readable `CadrePeer` row by PeerId from the membership view, or null when no row exists
   * or its stamp is retired in `Revocation` — the single-row read behind {@link queryPeerRecord}
   * and the two writers that decide over the row inside their locked body
   * ({@link updateSelfPeerRecord}, {@link reauthorizeCadrePeer}). Same retired-stamp rule as
   * {@link queryCadrePeers}, and the same `retry` contract.
   */
  private async findCadrePeerRow(peerId: string, retry: boolean): Promise<CadrePeerRow | null> {
    this.ensureInitialized();
    const revoked = await this.queryRevokedStamps('CadrePeer', retry);
    const row = (await this.readMembershipRows(this.cadrePeerView, retry)).find((candidate) => candidate.PeerId === peerId);
    if (row === undefined) {
      return null;
    }
    const peer = cadrePeerRowOf(row);
    return peer.stampId !== null && revoked.has(peer.stampId) ? null : peer;
  }

  /**
   * Apply a peer's own self-signed address-record update to its existing row: read the row
   * under the write lock, have `sign` build the record over it, and write that record.
   *
   * Authorization is carried entirely by the record: the `Sig` column (verified
   * by the `AuthorizedUpdate` self-branch against the stored `PublicKey`) plus
   * the strictly-increasing `UpdatedAt`. No owner key is involved, so this
   * is the refresh path for any member — owner or drone — once its row
   * exists. `PublicKey` is intentionally not in the SET list (it is immutable on
   * self-update and the constraint enforces `new.PublicKey = old.PublicKey`).
   *
   * The read, the decision and the signature all run INSIDE the locked body, which is what
   * lets it opt into {@link LOST_UPDATE_RETRY_POLICY}: the row has a second writer, the owner's
   * re-touch ({@link reauthorizeCadrePeer}), and the two fire together while a cadre starts.
   * When this write loses that race the commit is refused as a lost update and re-run, and the
   * re-run reads the row the rival left — including its bumped `UpdatedAt`, which a record
   * signed before the race could no longer exceed — and signs past it. A record signed outside
   * the body would be re-presented unchanged and refused again, this time by the schema's
   * monotonic rule, which is correctly never retried. The row's read inside is `retry: false`
   * (see {@link queryStampId}'s NOTE).
   *
   * Returns the record actually written, so the caller's bookkeeping describes the row rather
   * than the first record it signed; null, and nothing written, when no readable row exists:
   * the row is absent, or its stamp is retired in `Revocation` (a revoked node reads its own row
   * as absent every heartbeat, and must not refresh it).
   *
   * Deliberately NOT wrapped in {@link mutateCadrePeer}, the one `CadrePeer` mutator that
   * is not: it only ever touches THIS node's own row (sole caller
   * `CadreNode.publishSelfRecord`), and `CadreNode.listAuthorizedMembers` filters self out
   * of the membership snapshot, so it cannot change that snapshot. It also runs on the
   * periodic self-registration refresh, where a notify would add a recurring membership
   * read for nothing.
   *
   * Its INSERT counterpart (`SeedBootstrapService.insertSelfPeerRecord`) does notify. Not an
   * inconsistency: it shares the one owner-signed insert path with every other member's
   * row, and a self insert happens once at startup, so the wasted refresh is a single read
   * — cheaper than a conditional carve-out inside the shared writer. Only the repeating
   * path is worth exempting.
   *
   * @param peerId - the row to refresh: this node's own.
   * @param sign - builds the signed record over the row as read; called once per attempt.
   */
  async updateSelfPeerRecord(peerId: string, sign: SelfRecordSigner): Promise<PeerAddressRecord | null> {
    this.ensureInitialized();
    const written = await this.lockedWithRetry(async () => {
      // retry: false — inside the locked write body (see queryStampId's NOTE).
      // NOTE: this read of the Revocation and CadrePeer views is charged to the retry budget,
      // so a cold view load that waits out a per-peer read deadline leaves the attempt no room
      // for its one retry (the 14.7 s abandonment the policy's doc cites). The caller's read
      // outside the funnel warms the views, so this is a cache hit except when a table change
      // between the two reads dropped them — the racing case itself. If that residual ever
      // matters, measure which phase of the losing attempt pays the deadline first; the
      // retired-stamp check cannot simply move outside, since `publishSelfRecord`'s insert
      // path reads a revoked node's row as absent and relies on this body to skip it.
      const current = await this.queryPeerRecord(peerId, false);
      if (current === null) {
        return null;
      }
      const record = sign(current);
      // Bare `exec` — inside the non-re-entrant write lock (see insertCadrePeer).
      await this.db!.exec(`
        update CadreControl.CadrePeer
          with context OwnerKey = null, Signature = ?
          set Multiaddr = ?, UpdatedAt = ?, Profile = ?, Sig = ?
          where PeerId = ?
      `, [record.sig, record.addrs.join(','), record.updatedAt, record.profile, record.sig, peerId]);
      return record;
    }, LOST_UPDATE_RETRY_POLICY, 'self-record-update');
    if (written === null) {
      log('Self peer record not updated: no readable CadrePeer row for %s (absent, or its stamp retired)', peerId);
    } else {
      log('Self peer record updated: %s (updatedAt=%d)', peerId, written.updatedAt);
    }
    return written;
  }

  /**
   * Read a single peer's device push token (the full `DeviceToken` row) by PeerId.
   *
   * Returns null when no row exists. Missing/null column values are coalesced to
   * their empty form (`''` token/sig, `0` stamp) so the caller's verify/freshness
   * gates uniformly reject an unpublished or malformed row. `platform` is returned
   * verbatim (the resolver validates it against {@link PushPlatform} and re-verifies
   * the self-signature, which covers the platform field).
   *
   * `stampId` rides along ({@link DeviceTokenRow}) because the resolver must drop a
   * row whose stamp is retired in `CadreControl.Revocation`; it is NOT part of
   * {@link DeviceTokenRecord}, which is the self-signed shape the peer's `Sig` covers.
   */
  async queryDeviceToken(peerId: string): Promise<DeviceTokenRow | null> {
    this.ensureInitialized();
    for (const row of await this.readRows(
      'select PeerId, Platform, Token, UpdatedAt, Sig, StampId from CadreControl.DeviceToken where PeerId = ?',
      [peerId],
      'device-token'
    )) {
      return {
        peerId: row.PeerId as string,
        platform: (row.Platform as string ?? '') as PushPlatform,
        token: (row.Token as string | null) ?? '',
        updatedAt: (row.UpdatedAt as number | null) ?? 0,
        sig: (row.Sig as string | null) ?? '',
        stampId: (row.StampId as string | null) ?? '',
      };
    }
    return null;
  }

  /**
   * Apply a peer's own self-signed device-token update to an existing row.
   *
   * Authorization is carried entirely by the record: the `Sig` column (verified by
   * the `DeviceToken.AuthorizedUpdate` self-branch against the stored
   * `CadrePeer.PublicKey`) plus the strictly-increasing `UpdatedAt`. No owner key
   * is involved, so this is the refresh / rotation path for any member once both its
   * `CadrePeer` row (for the PublicKey) and its `DeviceToken` row exist. `PeerId` is
   * intentionally not in the SET list (immutable; the constraint enforces
   * `new.PeerId = old.PeerId`). Mirrors {@link updateSelfPeerRecord}.
   */
  async updateSelfDeviceToken(record: DeviceTokenRecord): Promise<void> {
    this.ensureInitialized();
    await this.execWrite(`
      update CadreControl.DeviceToken
        with context OwnerKey = null, Signature = ?
        set Platform = ?, Token = ?, UpdatedAt = ?, Sig = ?
        where PeerId = ?
    `, [record.sig, record.platform, record.token, record.updatedAt, record.sig, record.peerId], 'device-token-update');
    log('Self device token updated: %s (platform=%s, updatedAt=%d)', record.peerId, record.platform, record.updatedAt);
  }

  /**
   * Insert the initial owner key (bootstrap - no existing owners required)
   *
   * @param label - the user's name for the key, at most {@link OWNER_KEY_MAX_LABEL}
   *   characters once trimmed; blank is stored as none.
   */
  async insertOwnerKey(key: string, label?: string): Promise<void> {
    this.ensureInitialized();
    const storedLabel = ownerKeyLabel(label);
    log('Inserting owner key: %s', key);

    // Bootstrap is authorized by the schema's genesis branch — `(select count(1) from
    // committed.OwnerKey) = 0`, i.e. the party had no owner before this transaction — so no
    // signature is needed. Every other branch of `OwnerKey.Authorized` requires a PRE-EXISTING,
    // unretired owner, so this method only ever succeeds on a fresh party; a second
    // owner is seated by {@link insertOwnerKeyVouched} and removed by {@link deleteOwnerKey}.
    // We still persist a fresh, unique StampId in the row's own column to satisfy the
    // not-null/unique anti-replay constraint — the StampId is a real column value, not the
    // optimystic `StampId()` SQL function.
    const stampId = generateStampId(this.config.libp2pNode.peerId.toString());
    await this.execWrite(`
      insert into CadreControl.OwnerKey (Key, Label, StampId)
        with context OwnerKey = null, Signature = null
        values (?, ?, ?)
    `, [key, storedLabel, stampId], 'owner-key-insert');
    log('Owner key inserted');
  }

  /**
   * Owner-signed INSERT of a further `OwnerKey` row, notifying the membership listener once
   * it has committed. The signed-add branch of `OwnerKey.Authorized`: the signer must be an
   * owner in the pre-transaction snapshot, its signature covers the `'add'` digest over
   * (Key, Label, StampId), and the stored `VouchOwner`/`VouchSig` are that same pair, so a
   * reader can later judge the add against its own anchor (`verifyOwnerKeyVoucher`).
   *
   * Through {@link mutateCadrePeer}, the membership hub. The liveness read, the stamp and the
   * signature all sit inside the locked body: a {@link lockedWithRetry} re-run starts over a
   * rolled-back attempt with a fresh stamp, as {@link redeemCadreInvite} does.
   *
   * @param label - the user's name for the key, as {@link insertOwnerKey}'s.
   * @returns `true` when this call seated the row, `false` when `key` is already a live owner
   *   here (nothing written, whatever its label).
   * @throws when this node holds `key`'s row under a retired stamp
   *   ({@link liveOwnerKeyStamp}), or when the schema refuses the signer.
   */
  async insertOwnerKeyVouched(
    key: string,
    ownerKey: string,
    signMessage: ControlSign,
    label?: string | null
  ): Promise<boolean> {
    this.ensureInitialized();
    const storedLabel = ownerKeyLabel(label);
    return await this.mutateCadrePeer('owner-key-add', async () => {
      if (await this.liveOwnerKeyStamp(key) !== null) {
        log('insertOwnerKeyVouched: %s is already an owner; nothing written', key);
        return false;
      }
      const stampId = generateStampId(this.config.libp2pNode.peerId.toString());
      const signature = await signMessage(ownerKeyAddMessage(this.config.partyId, key, storedLabel, stampId));
      await this.execOwnerKeyVouchedInsert({ key, label: storedLabel, stampId }, ownerKey, signature);
      log('Owner key %s added (vouched by %s)', key, ownerKey);
      return true;
    });
  }

  /**
   * The stamp of `key`'s live `OwnerKey` row here, or null when this node holds none: the
   * insert-if-absent read of {@link insertOwnerKeyVouched} and {@link redeemOwnerGrant}. Inside
   * the locked body (both reads `retry: false`; see queryStampId's NOTE).
   *
   * NOTE: re-adding a removed owner from a machine that still holds its retired physical row
   * is refused here by name: `OwnerKey` is not reaped, so a machine that received the
   * tombstone without the delete (see {@link getOwnerKeys}) keeps the row, and an insert there
   * would collide on the primary key. Re-add from the machine that removed the key, or any
   * machine the delete reached; if re-adding removed owners becomes routine, the fix is an
   * `OwnerKey` reap branch, gated so it can never take the table below `MinOneOwner`.
   *
   * @throws when this node holds `key`'s row under a retired stamp (above).
   */
  private async liveOwnerKeyStamp(key: string): Promise<string | null> {
    const heldStamp = await this.queryStampId('OwnerKey', key, false);
    if (heldStamp === null) {
      return null;
    }
    if ((await this.queryRevokedStamps('OwnerKey', false)).has(heldStamp)) {
      throw new Error(
        `Cannot re-add owner key ${key} here: this node still holds the row it was removed under ` +
        '(OwnerKey rows are not reaped); re-add it from the machine that removed it'
      );
    }
    return heldStamp;
  }

  /**
   * The signed-add statement of {@link insertOwnerKeyVouched} and {@link revouchOwnerKey}, the
   * stored voucher being the signing pair. Bare `exec`: callers hold the write lock, which is
   * NOT re-entrant.
   */
  private async execOwnerKeyVouchedInsert(
    row: { key: string; label: string | null; stampId: string },
    ownerKey: string,
    signature: string
  ): Promise<void> {
    await this.db!.exec(`
      insert into CadreControl.OwnerKey (Key, Label, StampId, VouchOwner, VouchSig)
        with context OwnerKey = ?, Signature = ?
        values (?, ?, ?, ?, ?)
    `, [ownerKey, signature, row.key, row.label, row.stampId, ownerKey, signature]);
  }

  /**
   * Owner-signed removal of one `OwnerKey` row plus the `Revocation` tombstone retiring its
   * stamp, notifying the membership listener once it has committed. The remove branch of
   * `OwnerKey.Authorized` requires a signer other than the removed key, and `MinOneOwner`
   * keeps the table from emptying; both are refused by name here first, so a caller gets a clear
   * error rather than a constraint failure.
   *
   * Both rules count this node's rows, and two machines each removing the other's key would both
   * pass them. So every removal also files a second signed `Revocation` row under the next removal
   * number ({@link nextOwnerRemovalStamp}). Two removals made from the same state claim the same
   * number, the one that commits second is refused with nothing stored, and
   * {@link OWNER_REMOVAL_RETRY_POLICY} runs this body again over the first one's result. The
   * number and the tombstone are rows of one collection, so whoever sees the number taken also
   * sees which owner went. The number names no row's stamp: to every reader of tombstones it is a
   * second tombstone of the same key.
   *
   * NOTE: three races remain. A release before control schema version 7 claims no number; two
   * machines that cannot reach each other both commit; and a commit that lands in `OwnerKey` but
   * is refused in `Revocation` (a `CoordinatorPartialCommitError`, possible only when the cohort
   * could not commit the collections as one request) leaves the delete standing without its number.
   *
   * Through {@link mutateCadrePeer}, the membership hub, which notifies whenever the body
   * resolves, the absent-key answer included.
   *
   * @returns `true` when the row was removed, `false` when `key` is not a live owner here
   *   (nothing written, no tombstone).
   * @throws when `key` is `ownerKey`.
   * @throws {OwnerKeyRemovalRefusedError} `'not-an-owner'` when `ownerKey` is no longer an owner,
   *   `'last-owner'` when `key` is the only one; either can be another machine's doing since the
   *   caller planned.
   */
  async deleteOwnerKey(
    key: string,
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<boolean> {
    if (key === ownerKey) {
      throw new Error(`Cannot remove owner key ${key}: an owner cannot remove itself`);
    }
    return await this.mutateCadrePeer('owner-key-remove', async () => {
      // Both through storage, not the views: a re-run must see the removal that beat it. The
      // tombstones first, so a re-vouch landing between the two reads cannot make an owner look
      // removed. retry: false — inside the locked write body (see queryStampId's NOTE).
      const retired = (await this.readRevocationRowsOrNone(false, 'fresh'))
        .filter(row => row.TableName === 'OwnerKey')
        .map(row => row.StampId as string);
      const owners = new Set(this.liveOwnerKeyRows(await this.ownerKeyView.readThrough(false), new Set(retired)).map(row => row.key));
      if (!owners.has(key)) {
        log('deleteOwnerKey: %s is not a live owner here (already absent)', key);
        return false;
      }
      if (owners.size <= 1) {
        throw new OwnerKeyRemovalRefusedError(key, 'last-owner');
      }
      if (!owners.has(ownerKey)) {
        throw new OwnerKeyRemovalRefusedError(key, 'not-an-owner');
      }
      const claim: RevokedRowRef = { tableName: 'OwnerKey', rowKey: key, stampId: nextOwnerRemovalStamp(retired) };
      const claimSignature = await signMessage(revocationTombstoneMessage(this.config.partyId, claim));
      const removed = await this.deleteGuardedRow('OwnerKey', key, ownerKey, signMessage,
        () => this.execTombstone(claim, claimSignature, ownerKey));
      if (removed) {
        this.notifyGuardedDelete(claim);
      }
      return removed;
    }, OWNER_REMOVAL_RETRY_POLICY);
  }

  /**
   * Re-vouch a live `OwnerKey` row under this owner's signature: in ONE transaction, the
   * current row's guarded delete plus tombstone ({@link deleteOwnerKey}'s body) and an insert
   * of the same key and label under a fresh stamp, signed by `ownerKey`
   * ({@link insertOwnerKeyVouched}'s body), as {@link rewritePendingJoin} re-seats a request. `OwnerKey` has `NoUpdate`, so
   * this is the only way to rebind a row's voucher; the anchor derivation lets the re-add
   * under a fresh stamp beat the older tombstone (`deriveOwnerAnchor`). For
   * `CadreNode.removeOwner`: the owners a key being removed had added keep their anchor place
   * everywhere once their row stands on a remaining owner's signature.
   *
   * Through {@link mutateCadrePeer}, the membership hub. The row read runs inside the locked
   * body; a row whose stamp is already retired (held without its delete) is reported as absent
   * rather than tombstoned twice.
   *
   * @returns `true` when the row was re-vouched, `false` when `key` is not a live owner here.
   * @throws when `key` is `ownerKey` (an owner cannot sign its own row's removal).
   */
  async revouchOwnerKey(
    key: string,
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<boolean> {
    if (key === ownerKey) {
      throw new Error(`Cannot re-vouch owner key ${key}: an owner cannot re-vouch itself`);
    }
    return await this.mutateCadrePeer('owner-key-revouch', async () => {
      // retry: false — inside the locked write body (see queryStampId's NOTE).
      const live = (await this.queryOwnerKeyRows(false)).find((row) => row.key === key);
      if (live === undefined) {
        log('revouchOwnerKey: %s is not a live owner here (nothing to re-vouch)', key);
        return false;
      }
      const removal = await signGuardedRemoval(this.config.partyId, 'OwnerKey', key, live.stampId, signMessage);
      const stampId = generateStampId(this.config.libp2pNode.peerId.toString());
      const signature = await signMessage(ownerKeyAddMessage(this.config.partyId, key, live.label, stampId));
      await this.inTransaction('revouch OwnerKey', async () => {
        await this.execGuardedRemoval(removal, ownerKey);
        await this.execOwnerKeyVouchedInsert({ key, label: live.label, stampId }, ownerKey, signature);
      });
      log('Owner key %s re-vouched by %s (stamp %s retired)', key, ownerKey, live.stampId);
      this.notifyGuardedDelete(removal.ref);
      return true;
    });
  }

  /**
   * Remove one machine completely, in ONE transaction: its `CadrePeer` row and its
   * `DeviceToken` row when it has one, each with the `Revocation` tombstone retiring its stamp
   * ({@link deleteGuardedRow}'s statement pair, composed bare as {@link deleteStrandAndPartyKey}
   * composes it), plus a withdrawal tombstone for every `CadreInvite` in `target.inviteKeys`
   * that is still live here ({@link withdrawCadreInvite}'s body), plus, for every strand in
   * `target.pendingPartyKeys`, a `PendingStrandPartyKey` row holding the key the party moves
   * to there (`strand-party-key-rotation.ts` moves it). One transaction so no reader sees the
   * machine half removed: a row gone but its push token resolvable, an invitation it could
   * redeem again still open, or its tombstone without the intent to rotate, which the strand
   * membership reconciler reads as "no rotation" and would then clear the binding the rotation
   * means to orphan (`strand-membership-reconciler.ts` → "Binding the party's other machines").
   * Owner keys are never touched: they are the person's, and removing one is
   * {@link deleteOwnerKey}.
   *
   * A strand that already holds a pending row gets it replaced: the stored row is retired
   * ({@link signPendingKeyRetirement}) and the fresh row's `Superseded` carries the replaced
   * key's public half after the stored row's own list, because the replaced key may already
   * have reached the machine being removed, and a seat it holds must be revoked. A stored row
   * whose stamp is already retired (held without its delete) is replaced the same way, with
   * no second tombstone. The caller seals each fresh key to the machines that remain
   * ({@link PendingPartyKeyEntry}); this writer never sees a pending key in the clear.
   *
   * Through {@link mutateCadrePeer}, the membership hub. Every stamp is read inside the locked
   * body, and a row whose stamp is already retired (held without its delete) is skipped rather
   * than tombstoned twice. Nothing to remove writes nothing, pending rows included, and returns
   * all false: the machine was removed elsewhere, and that removal wrote the rotation rows.
   *
   * Opted into {@link LOST_UPDATE_RETRY_POLICY} for the reason on {@link deleteCadrePeer}: every
   * stamp and signature is minted inside the body, and the invitation keys come from the
   * caller's plan, which a self-publish does not touch (a withdrawal of an invitation withdrawn
   * since collides on `Revocation`'s primary key — a constraint failure, never retried, as
   * before). A lost update after a sibling tree of the transaction already synced arrives as a
   * partial commit and stays declined.
   *
   * The caller decides which invitations the machine could use and which strands to rotate,
   * from its plan (`CadreNode.planMachineRemoval`).
   */
  async removeMachine(
    target: { peerId: string; inviteKeys: readonly string[]; pendingPartyKeys?: readonly PendingPartyKeyEntry[] },
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<MachineRemovalWrites> {
    return await this.mutateCadrePeer('machine-remove', async () => {
      const retired = await this.retiredStampsByTable();
      const removals = await this.signMachineRemovals(target.peerId, retired, signMessage);
      const withdrawals = await this.signWithdrawals('CadreInvite', target.inviteKeys, signMessage);
      if (removals.length === 0 && withdrawals.length === 0) {
        log('removeMachine: nothing live names %s here (already removed)', target.peerId);
        return { removedPeer: false, removedDeviceToken: false, withdrawnInvitations: [] };
      }
      const rotations = await this.signPendingPartyKeyReplacements(target.pendingPartyKeys ?? [], retired('PendingStrandPartyKey'), ownerKey, signMessage);
      await this.inTransaction('remove machine', async () => {
        for (const removal of removals) {
          await this.execGuardedRemoval(removal, ownerKey);
        }
        for (const withdrawal of withdrawals) {
          await this.execTombstone(withdrawal.ref, withdrawal.signature, ownerKey);
        }
        for (const rotation of rotations) {
          if (rotation.retirement !== null) {
            await this.execRowRetirement(rotation.retirement, ownerKey);
          }
          await this.db!.exec(rotation.insert.sql, rotation.insert.params);
        }
      });
      const removed = new Set<RemovableTable>(removals.map((removal) => removal.ref.tableName));
      log('Machine %s removed: %s; %d invitation(s) withdrawn; %d strand party key rotation(s) recorded',
        target.peerId, [...removed].join(', ') || 'no row', withdrawals.length, rotations.length);
      for (const removal of removals) {
        this.notifyGuardedDelete(removal.ref);
      }
      for (const withdrawal of withdrawals) {
        this.notifyGuardedDelete(withdrawal.ref);
      }
      for (const rotation of rotations) {
        this.notifyRowRetirement(rotation.retirement);
      }
      return {
        removedPeer: removed.has('CadrePeer'),
        removedDeviceToken: removed.has('DeviceToken'),
        withdrawnInvitations: withdrawals.map((withdrawal) => withdrawal.ref.rowKey),
      };
    }, LOST_UPDATE_RETRY_POLICY);
  }

  /**
   * Every retired stamp held here, by table, from ONE `Revocation` scan inside a locked body
   * (`retry: false`), for a writer that checks several rows' stamps before one transaction.
   */
  private async retiredStampsByTable(): Promise<(table: RevocableTable) => ReadonlySet<string>> {
    const retiredByTable = new Map<RevocableTable, Set<string>>();
    for (const tombstone of await this.queryRevocations(false)) {
      const stamps = retiredByTable.get(tombstone.tableName) ?? new Set<string>();
      stamps.add(tombstone.stampId);
      retiredByTable.set(tombstone.tableName, stamps);
    }
    return (table) => retiredByTable.get(table) ?? new Set<string>();
  }

  /**
   * The guarded removals {@link removeMachine} runs, signed over each row's current stamp:
   * the `CadrePeer` row and the `DeviceToken` row, each when present. Inside the locked body
   * (every read `retry: false`); `retired` is the body's one `Revocation` scan.
   */
  private async signMachineRemovals(
    peerId: string,
    retired: (table: RevocableTable) => ReadonlySet<string>,
    signMessage: ControlSign
  ): Promise<GuardedRemoval[]> {
    const liveStamp = async (table: RemovableTable, keyValue: string): Promise<string | null> => {
      const stampId = await this.queryStampId(table, keyValue, false);
      return stampId !== null && !retired(table).has(stampId) ? stampId : null;
    };
    const removals: GuardedRemoval[] = [];
    for (const table of ['CadrePeer', 'DeviceToken'] as const) {
      const stampId = await liveStamp(table, peerId);
      if (stampId !== null) {
        removals.push(await signGuardedRemoval(this.config.partyId, table, peerId, stampId, signMessage));
      }
    }
    return removals;
  }

  /**
   * The `PendingStrandPartyKey` writes {@link removeMachine} runs for `entries`: per strand, the
   * retirement of the row it already holds, if any, and the insert of the fresh key, whose
   * `Superseded` extends the stored row's list with the stored key's public half, read from the
   * row in the clear, so a remover that cannot open the stored row still replaces it. Signed
   * inside the locked body, before the transaction.
   *
   * NOTE: two owners removing different machines while partitioned each seal their fresh key to
   * the machine the other removed, and the row that survives the merge names it as a recipient;
   * the removed machine is then cut by the strand's rows alone, as before sealing. Revisit if a
   * partitioned double removal is seen to hand a removed machine a key it uses.
   */
  private async signPendingPartyKeyReplacements(
    entries: readonly PendingPartyKeyEntry[],
    retiredPendingStamps: ReadonlySet<string>,
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<PendingPartyKeyReplacement[]> {
    const replacements: PendingPartyKeyReplacement[] = [];
    for (const entry of entries) {
      const stored = await this.readStoredPendingPartyKey(entry.strandId, retiredPendingStamps);
      const superseded = stored === null ? [] : [...new Set([...stored.superseded, stored.publicKey])];
      replacements.push({
        retirement: stored === null ? null : await this.signPendingKeyRetirement(entry.strandId, stored, signMessage),
        insert: await this.signPendingStrandPartyKeyInsert(entry.strandId, entry, superseded, ownerKey, signMessage),
      });
    }
    return replacements;
  }

  /**
   * The `PendingStrandPartyKey` row physically stored for `strandId`, retired or not, or null.
   * For a locked write body (`retry: false`): the public reader
   * ({@link queryPendingStrandPartyKey}) hides a retired row, and a writer replacing the row has
   * to remove the physical one either way.
   */
  private async readStoredPendingPartyKey(strandId: string, retiredPendingStamps: ReadonlySet<string>): Promise<StoredPendingPartyKey | null> {
    const rows = await this.readRows(PENDING_PARTY_KEY_SELECT, [strandId], 'pending-strand-party-key-stored', false);
    const row = rows[0];
    if (row === undefined) {
      return null;
    }
    const pending = pendingPartyKeyOfRow(row);
    return { ...pending, retired: retiredPendingStamps.has(pending.stampId) };
  }

  /**
   * The owner-signed removal of a stored `PendingStrandPartyKey` row ({@link RowRetirement}): with
   * its tombstone when the row is live, as every guarded removal; without one when its stamp is
   * already retired (the tombstone reached this node without the delete; the table has no reap
   * branch, so a second tombstone would collide on `Revocation`'s key and leave the row).
   */
  private async signPendingKeyRetirement(strandId: string, stored: StoredPendingPartyKey, signMessage: ControlSign): Promise<RowRetirement> {
    return {
      removal: await signGuardedRemoval(this.config.partyId, 'PendingStrandPartyKey', strandId, stored.stampId, signMessage),
      filesTombstone: !stored.retired,
    };
  }

  /**
   * Run one {@link RowRetirement} inside the caller's transaction: the guarded statement pair,
   * or the signed delete alone when the tombstone already exists.
   */
  private async execRowRetirement(retirement: RowRetirement, ownerKey: string): Promise<void> {
    if (retirement.filesTombstone) {
      await this.execGuardedRemoval(retirement.removal, ownerKey);
    } else {
      await this.execSignedDelete(retirement.removal, ownerKey);
    }
  }

  /** Fire the guarded-delete listener for a {@link RowRetirement} that filed a tombstone; a null or tombstone-less one fires nothing. */
  private notifyRowRetirement(retirement: RowRetirement | null): void {
    if (retirement?.filesTombstone) {
      this.notifyGuardedDelete(retirement.removal.ref);
    }
  }

  /**
   * Insert a strand into the control database using an owner signature.
   *
   * Fails with a `Strand.Id` uniqueness violation when the id is already seated — the
   * caller decides whether that is a duplicate of its own earlier write (idempotent) or a
   * genuine conflict; see {@link isStrandIdConflict} and `CadreNode.publishStrand`.
   *
   * The owner signs the canonical row-bound authorization message (see
   * {@link buildAuthorizationMessage}) — NOT a bare stamp — so the signature is bound to
   * this strand's contents and cannot be transplanted onto an attacker-chosen row. The
   * StampId is persisted as a unique column for single-use anti-replay.
   *
   * @param strandId - Unique identifier for the strand
   * @param type - Strand type: 'o' for open, 'c' for closed
   * @param ownerKey - Public key of the authorizing owner
   * @param signMessage - Function that ed25519-signs the raw message bytes (no pre-hash)
   *   with the owner's private key, returning a base64url signature
   * @param memberPrivateKey - Optional private key for membership in closed strands
   */
  async insertStrand(
    strandId: string,
    type: 'o' | 'c',
    ownerKey: string,
    signMessage: ControlSign,
    memberPrivateKey?: string
  ): Promise<void> {
    this.ensureInitialized();
    log('Inserting strand: %s (type: %s)', strandId, type);
    const insert = await this.signStrandInsert(strandId, type, ownerKey, signMessage, memberPrivateKey);
    await this.execWrite(insert.sql, insert.params, 'strand-insert');
    log('Strand inserted: %s', strandId);
  }

  /** The stamped, owner-signed `Strand` insert that {@link insertStrand} and {@link insertFoundingRows} run. */
  private async signStrandInsert(
    strandId: string,
    type: 'o' | 'c',
    ownerKey: string,
    signMessage: ControlSign,
    memberPrivateKey?: string
  ): Promise<SignedInsert> {
    // Generate a unique stamp ID using the peer ID for distributed uniqueness
    const peerId = this.config.libp2pNode.peerId.toString();
    const stampId = generateStampId(peerId);

    // Field order MUST match the schema's Strand `AuthorizedInsert` verify:
    // Id, Type, MemberPrivateKey ('' when null), FounderPeerId, StampId. FounderOwnerKey is
    // deliberately NOT in the digest — the schema binds it by equality to the
    // verified context.OwnerKey instead (see the constraint's comment).
    const message = buildAuthorizationMessage('CadreControl.Strand', 'add', this.config.partyId, [strandId, type, memberPrivateKey ?? '', peerId, stampId]);
    const signature = await signMessage(message);

    // StampId is a real, unique column (single-use anti-replay), no longer a context value.
    // FounderOwnerKey must equal the signing owner or the constraint rejects the row.
    return {
      sql: `
        insert into CadreControl.Strand (Id, Type, MemberPrivateKey, StampId, FounderOwnerKey, FounderPeerId)
          with context OwnerKey = ?, Signature = ?
          values (?, ?, ?, ?, ?, ?)
      `,
      params: [ownerKey, signature, strandId, type, memberPrivateKey ?? null, stampId, ownerKey, peerId],
    };
  }

  /**
   * Insert one founding's control rows — the `Strand` row, a closed strand's `StrandPartyKey`
   * row, and a formation invitation bound to the strand — in ONE transaction: one commit, and
   * never a strand row without the key or invitation written beside it.
   *
   * Each row is stamped and signed exactly as its single-row writer ({@link insertStrand},
   * {@link insertStrandPartyKey}, {@link insertFormationInvite}) does it, and all of that — the
   * invitation's {@link canonicalDatetime} read included — happens BEFORE the write lock is
   * taken: signing may prompt the user, and the lock held across a prompt would stall every
   * other control write. A {@link lockedWithRetry} re-run re-presents the same signed rows.
   *
   * No row's `AuthorizedInsert` reads another of these rows (`StrandPartyKey` and
   * `FormationInvite` check only `OwnerKey` and `Revocation`), so their order is free; the
   * `Strand` row goes first, so a founding repeated over a stored row is refused on `Strand.Id`.
   *
   * A uniqueness rejection rolls the whole transaction back. The caller resolves it and writes
   * again: a `Strand.Id` conflict is another founder's row, a `StrandPartyKey.Id` conflict a key
   * stored with no strand row ({@link isStrandIdConflict}; see `CadreNode.publishStrand`).
   */
  async insertFoundingRows(rows: FoundingRows, ownerKey: string, signMessage: ControlSign, options?: ControlWriteOptions): Promise<void> {
    this.ensureInitialized();
    const { strand, partyKey, formationInvite } = rows;
    log('Inserting founding rows: strand %s (type: %s, party key: %s, invitation: %s)',
      strand.id, strand.type, partyKey !== undefined, formationInvite !== undefined);
    const inserts = [await this.signStrandInsert(strand.id, strand.type, ownerKey, signMessage, strand.memberPrivateKey)];
    if (partyKey !== undefined) {
      inserts.push(await this.signStrandPartyKeyInsert(strand.id, partyKey, ownerKey, signMessage));
    }
    if (formationInvite) {
      const { token, sAppId, ...options } = formationInvite;
      inserts.push(await this.signFormationInviteInsert(token, sAppId, ownerKey, signMessage, { ...options, strandId: strand.id }));
    }
    // Bare `exec`: the lock is held, and `execWrite` would take it again and self-deadlock.
    await this.lockedWithRetry(() => this.inTransaction('found strand', async () => {
      for (const insert of inserts) {
        await this.db!.exec(insert.sql, insert.params);
      }
    }), {}, 'strand-found', options);
    log('Founding rows inserted: strand %s', strand.id);
  }

  /**
   * Delete a strand from the control database using an owner signature.
   *
   * Mirrors {@link insertStrand}'s row-bound approach for the delete half: the owner
   * signs the canonical `'remove'`-tagged authorization message over (Id, StampId) — the
   * schema's `Strand.AuthorizedDelete` verifies this DISTINCT digest, so the insert
   * approval (which never expires) can never be replayed as a removal. The delete and
   * the `Revocation` tombstone retiring the row's StampId commit in ONE transaction —
   * `Strand.RevocationRecorded` refuses a bare delete, and without the tombstone the
   * stamp would free up and the original formation approval could re-seat the strand.
   * Body shared with every other guarded delete via {@link deleteGuardedRow}.
   *
   * The remove digest binds only (Id, StampId) — not Type/MemberPrivateKey — so this
   * works identically for open and closed strands.
   *
   * When the strand has a `StrandPartyKey` row (this party's own membership identity for
   * the strand — minted at publish for closed strands), it is deleted IN THE SAME
   * transaction, with its own `'remove'`-tagged signature and its own `Revocation`
   * tombstone, so a re-published strand always mints fresh identity and no crash window
   * can orphan the key row. The party-key delete happens ONLY alongside an actual strand
   * row delete: a `StrandPartyKey` row with no local `Strand` row is a JOINER's identity
   * (the joiner never holds the strand row) and is not this method's to destroy — that
   * is {@link deleteStrandPartyKey}'s.
   *
   * A no-op (no throw, no tombstone) when the row does not exist — `false` then, `true`
   * when a row was actually removed.
   */
  deleteStrand(
    strandId: string,
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<boolean> {
    return this.lockedWithRetry(() => this.deleteStrandAndPartyKey(strandId, ownerKey, signMessage), {}, 'strand-delete');
  }

  /**
   * The locked body of {@link deleteStrand}: the `Strand` delete + tombstone, plus — when
   * one exists — the strand's `StrandPartyKey` delete + tombstone, all in ONE
   * transaction. A two-table sibling of {@link deleteGuardedRow} (see that method for the
   * per-clause security rationale: stamp read inside the locked body, `'remove'`-tagged
   * digests, mandatory same-transaction tombstones). Both sign through
   * {@link signGuardedRemoval} and run {@link execGuardedRemoval}, so a change to the digest
   * shape or the statement pair reaches this body; only the stamp reads and the companion-row
   * branch are its own, because no other guarded table has a companion row.
   *
   * Not wrapped in {@link withWriteLock} — the caller holds the (non-re-entrant) lock.
   */
  private async deleteStrandAndPartyKey(
    strandId: string,
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<boolean> {
    this.ensureInitialized();
    // retry: false — these reads run inside the locked write body (see queryStampId's NOTE).
    const strandStamp = await this.queryStampId('Strand', strandId, false);
    if (strandStamp === null) {
      log('delete Strand: no row for %s (already absent)', strandId);
      return false;
    }
    const partyKeyStamp = await this.queryStampId('StrandPartyKey', strandId, false);
    // A rotation still pending for the strand goes with the party key: the row holds a private
    // key for a strand the party no longer has, nothing else removes it, and the table has no
    // reap branch (`strand-party-key-rotation.ts`).
    const pending = await this.readStoredPendingPartyKey(strandId, await this.queryRevokedStamps('PendingStrandPartyKey', false));

    const strandRemoval = await signGuardedRemoval(this.config.partyId, 'Strand', strandId, strandStamp, signMessage);
    const partyKeyRemoval = partyKeyStamp === null
      ? null
      : await signGuardedRemoval(this.config.partyId, 'StrandPartyKey', strandId, partyKeyStamp, signMessage);
    const pendingRetirement = pending === null ? null : await this.signPendingKeyRetirement(strandId, pending, signMessage);

    await this.inTransaction('delete Strand', async () => {
      await this.execGuardedRemoval(strandRemoval, ownerKey);
      if (partyKeyRemoval !== null) {
        await this.execGuardedRemoval(partyKeyRemoval, ownerKey);
      }
      if (pendingRetirement !== null) {
        await this.execRowRetirement(pendingRetirement, ownerKey);
      }
    });

    log('Strand deleted: %s (stamp retired%s%s)', strandId,
      partyKeyRemoval === null ? '' : '; party key deleted, stamp retired',
      pendingRetirement === null ? '' : '; pending party key deleted');
    this.notifyGuardedDelete(strandRemoval.ref);
    if (partyKeyRemoval !== null) {
      this.notifyGuardedDelete(partyKeyRemoval.ref);
    }
    this.notifyRowRetirement(pendingRetirement);
    return true;
  }

  /**
   * Insert this party's own strand membership identity key (`StrandPartyKey` row) using
   * an owner signature.
   *
   * Mirrors {@link insertStrand}: the owner signs the canonical row-bound authorization
   * message over (Id, PrivateKey, StampId) — binding the key material means a captured
   * approval can only ever reproduce the exact key it approved — and the StampId is
   * persisted as a unique column for single-use anti-replay.
   *
   * @param strandId - The strand this key is the party's identity for.
   * @param privateKey - The party's ed25519 strand member private key, base64 protobuf
   *   (same encoding as `Strand.MemberPrivateKey`; mint with `generateStrandMemberKey`).
   * @param ownerKey - Public key of the authorizing owner.
   * @param signMessage - Function that ed25519-signs the raw message bytes (no pre-hash)
   *   with the owner's private key, returning a base64url signature.
   */
  async insertStrandPartyKey(
    strandId: string,
    privateKey: string,
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<void> {
    this.ensureInitialized();
    log('Inserting strand party key for strand: %s', strandId);
    const insert = await this.signStrandPartyKeyInsert(strandId, privateKey, ownerKey, signMessage);
    await this.execWrite(insert.sql, insert.params, 'strand-party-key-insert');
    log('Strand party key inserted for strand: %s', strandId);
  }

  /** The stamped, owner-signed `StrandPartyKey` insert that {@link insertStrandPartyKey} and {@link insertFoundingRows} run. */
  private async signStrandPartyKeyInsert(
    strandId: string,
    privateKey: string,
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<SignedInsert> {
    const stampId = generateStampId(this.config.libp2pNode.peerId.toString());

    // Field order MUST match the schema's StrandPartyKey `AuthorizedInsert` verify:
    // Id, PrivateKey, StampId.
    const message = buildAuthorizationMessage('CadreControl.StrandPartyKey', 'add', this.config.partyId, [strandId, privateKey, stampId]);
    const signature = await signMessage(message);

    return {
      sql: `
        insert into CadreControl.StrandPartyKey (Id, PrivateKey, StampId)
          with context OwnerKey = ?, Signature = ?
          values (?, ?, ?)
      `,
      params: [ownerKey, signature, strandId, privateKey, stampId],
    };
  }

  /**
   * Owner-signed removal of one `StrandPartyKey` row — the party's own membership
   * identity for that strand, stored nowhere else, so this is as destructive as
   * {@link deleteStrand} on a closed strand. {@link deleteStrand} already removes the
   * founder's row alongside the `Strand` row in one transaction; this standalone form
   * exists for a party-key row with NO local `Strand` row (a joiner's identity — the
   * shape the formation tickets build on).
   *
   * Mirrors {@link deleteValidationKey}: `'remove'`-tagged digest over (Id, StampId),
   * `Revocation` tombstone in the same transaction. A no-op (no throw, no tombstone)
   * when the row does not exist — `false` then, `true` when a row was actually removed.
   */
  deleteStrandPartyKey(
    strandId: string,
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<boolean> {
    return this.lockedWithRetry(() => this.deleteGuardedRow('StrandPartyKey', strandId, ownerKey, signMessage), {}, 'strand-party-key-delete');
  }

  /**
   * Insert the key this party is moving to in one strand (`PendingStrandPartyKey` row), under an
   * owner signature, before the strand is touched.
   *
   * @param strandId - The strand whose party key is being replaced.
   * @param key - The new key: its public half (base64url) and its private half sealed to the
   *   machines that may drive the move (`sealPartyKey` in `sealed-party-key.ts`).
   * @param superseded - Public keys (base64url) of earlier pending keys this row replaces.
   * @param ownerKey - Public key of the authorizing owner.
   * @param signMessage - Signs the raw message bytes with that owner's private key.
   */
  async insertPendingStrandPartyKey(
    strandId: string,
    key: SealedPendingPartyKey,
    superseded: readonly string[],
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<void> {
    this.ensureInitialized();
    const insert = await this.signPendingStrandPartyKeyInsert(strandId, key, superseded, ownerKey, signMessage);
    await this.execWrite(insert.sql, insert.params, 'pending-strand-party-key-insert');
    log('Pending strand party key inserted for strand: %s', strandId);
  }

  /**
   * The stamped, owner-signed `PendingStrandPartyKey` insert. Apart from
   * {@link insertPendingStrandPartyKey} so a writer can run it inside a larger transaction, as
   * {@link signStrandPartyKeyInsert} is. The public half and each superseded key must be a
   * well-formed public key: `Superseded` is comma-joined, base64url is what keeps the join
   * reversible, and the public half is what a later removal copies into it.
   */
  private async signPendingStrandPartyKeyInsert(
    strandId: string,
    key: SealedPendingPartyKey,
    superseded: readonly string[],
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<SignedInsert> {
    const fields = {
      strandId,
      publicKey: requireEd25519PublicKeyB64(key.publicKey, 'pending party key'),
      sealedKey: key.sealedKey,
      superseded: superseded.length === 0
        ? null
        : superseded.map((key) => requireEd25519PublicKeyB64(key, 'superseded party key')).join(','),
      stampId: generateStampId(this.config.libp2pNode.peerId.toString()),
    };
    const message = buildAuthorizationMessage('CadreControl.PendingStrandPartyKey', 'add', this.config.partyId, pendingStrandPartyKeyRowFields(fields));
    return {
      sql: `
        insert into CadreControl.PendingStrandPartyKey (Id, PublicKey, SealedKey, Superseded, StampId)
          with context OwnerKey = ?, Signature = ?
          values (?, ?, ?, ?, ?)
      `,
      params: [ownerKey, await signMessage(message), fields.strandId, fields.publicKey, fields.sealedKey, fields.superseded, fields.stampId],
    };
  }

  /**
   * Owner-signed removal of one `PendingStrandPartyKey` row with its tombstone, as
   * {@link deleteStrandPartyKey}. A no-op when the row does not exist — `false` then, `true`
   * when a row was actually removed.
   */
  deletePendingStrandPartyKey(
    strandId: string,
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<boolean> {
    return this.lockedWithRetry(() => this.deleteGuardedRow('PendingStrandPartyKey', strandId, ownerKey, signMessage), {}, 'pending-strand-party-key-delete');
  }

  /**
   * Move this party's membership key in each of `entries`' strands from `oldKey` to `newKey` in
   * the control record, in ONE transaction: per strand, the `StrandPartyKey` row's guarded
   * removal and a fresh insert naming `newKey` ({@link revouchOwnerKey}'s delete-and-re-add
   * idiom, under the same owner approval), and the retirement of the strand's
   * `PendingStrandPartyKey` row when its public half is `newKey`'s. The last step of a party key
   * rotation (`strand-party-key-rotation.ts`): the strand's rows already name `newKey` as the
   * party's member, so a reader that sees the new control row sees a key that counts.
   *
   * NOTE: the swapped `StrandPartyKey` row holds `newKey` in the clear and replicates to every
   * party machine, as it always has, since a machine admitted later has to read it; the pending
   * row is sealed, this one is not. The removed machine could receive it only from a sibling that
   * holds the swap but not yet the tombstone, and the swap runs strictly after the removal
   * committed; the `machine-removal-rotates-party-key` scenario asserts the removed machine stays
   * on the old key. Sealing this row too would mean re-sealing it at every admission. Revisit if
   * that assertion fails or such a sibling is observed.
   *
   * Decided inside the locked body, per strand, over the rows as stored (every read
   * `retry: false`): a row already naming `newKey` was swapped by another machine's driver and
   * is skipped; a row naming neither key, or no row at all (the strand left the party), is left
   * alone with a log, since the driver re-plans from the rows it finds; a pending row naming
   * another key (a later removal replaced it) stays, because that key is the next rotation's,
   * which the driver runs from `newKey`. A stale `StrandPartyKey` or pending row (stamp already
   * retired) is removed without a second tombstone ({@link RowRetirement}).
   *
   * @returns The strand ids whose control row was swapped here.
   */
  async swapStrandPartyKeys(
    entries: readonly StrandPartyKeySwap[],
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<string[]> {
    this.ensureInitialized();
    return await this.lockedWithRetry(async () => {
      const retired = await this.retiredStampsByTable();
      const swaps: { strandId: string; keyRetirement: RowRetirement; insert: SignedInsert; pendingRetirement: RowRetirement | null }[] = [];
      for (const entry of entries) {
        const stored = await this.readStoredPartyKey(entry.strandId);
        if (stored === null || stored.privateKey === entry.newKey || stored.privateKey !== entry.oldKey) {
          log('swapStrandPartyKeys: strand %s %s; nothing to swap', entry.strandId,
            stored === null ? 'has no party key row here' : stored.privateKey === entry.newKey ? 'already names the new key' : 'names a key this swap did not start from');
          continue;
        }
        const pending = await this.readStoredPendingPartyKey(entry.strandId, retired('PendingStrandPartyKey'));
        const newPublicKey = strandMemberKeyPair(entry.newKey).publicKeyB64;
        swaps.push({
          strandId: entry.strandId,
          keyRetirement: {
            removal: await signGuardedRemoval(this.config.partyId, 'StrandPartyKey', entry.strandId, stored.stampId, signMessage),
            filesTombstone: !retired('StrandPartyKey').has(stored.stampId),
          },
          insert: await this.signStrandPartyKeyInsert(entry.strandId, entry.newKey, ownerKey, signMessage),
          pendingRetirement: pending !== null && pending.publicKey === newPublicKey
            ? await this.signPendingKeyRetirement(entry.strandId, pending, signMessage)
            : null,
        });
      }
      if (swaps.length === 0) {
        return [];
      }
      // Bare `exec` for the insert: the lock is held, and `execWrite` would take it again.
      await this.inTransaction('swap strand party keys', async () => {
        for (const swap of swaps) {
          await this.execRowRetirement(swap.keyRetirement, ownerKey);
          await this.db!.exec(swap.insert.sql, swap.insert.params);
          if (swap.pendingRetirement !== null) {
            await this.execRowRetirement(swap.pendingRetirement, ownerKey);
          }
        }
      });
      for (const swap of swaps) {
        log('Strand party key swapped for %s (old stamp retired%s)', swap.strandId,
          swap.pendingRetirement === null ? '' : '; pending row deleted');
        this.notifyRowRetirement(swap.keyRetirement);
        this.notifyRowRetirement(swap.pendingRetirement);
      }
      return swaps.map((swap) => swap.strandId);
    }, {}, 'strand-party-key-swap');
  }

  /** The `StrandPartyKey` row stored for `strandId` with its stamp, for a locked write body (`retry: false`), or null. */
  private async readStoredPartyKey(strandId: string): Promise<{ privateKey: string; stampId: string } | null> {
    const rows = await this.readRows(
      'select PrivateKey, StampId from CadreControl.StrandPartyKey where Id = ?',
      [strandId],
      'strand-party-key-stored',
      false
    );
    const row = rows[0];
    return row === undefined ? null : { privateKey: row.PrivateKey as string, stampId: row.StampId as string };
  }

  /**
   * Publish this machine's peer id in one strand, and whether it serves the strand (`StrandPeer`
   * row), signed by this machine's own identity key in the form its role selects
   * (`strandPeerRowFields`). Insert-if-absent: `true` when a row was written, `false` when this
   * machine already has one for the strand. The row is immutable, so a held row stands even when
   * its role differs from `row.role`; that case is logged ({@link logHeldStrandPeer}). The schema
   * refuses the insert while this node does not hold the machine's `CadrePeer` row, and that
   * rejection propagates.
   *
   * @param row - The strand, this machine's peer id in it (`strandTransportKey`), and its role
   *   there: `'client'` when it stores none of the strand, null when it serves it.
   * @param sign - Signs the raw message bytes with the identity key behind this machine's
   *   control peer id. A callback for the reason {@link updateSelfPeerRecord} takes one: this
   *   class holds no private key.
   */
  async insertStrandPeer(row: Omit<StrandPeerSignedFields, 'peerId'>, sign: ControlSign): Promise<boolean> {
    this.ensureInitialized();
    const peerId = this.config.libp2pNode.peerId.toString();
    const fields: StrandPeerSignedFields = { strandId: row.strandId, peerId, strandPeerId: row.strandPeerId, role: row.role };
    return this.lockedWithRetry(async () => {
      // retry: false — this guard runs inside the locked write body (see queryStampId's NOTE).
      const held = (await this.readStrandPeerRows(row.strandId, false)).find((stored) => stored.peerId === peerId);
      if (held !== undefined) {
        logHeldStrandPeer(held, row.role);
        return false;
      }
      const sig = await sign(buildAuthorizationMessage('CadreControl.StrandPeer', 'add', this.config.partyId, strandPeerRowFields(fields)));
      // Bare `exec`: already inside the write lock, which is NOT re-entrant.
      await this.db!.exec(
        `insert into CadreControl.StrandPeer (${STRAND_PEER_COLUMNS}) values (?, ?, ?, ?, ?)`,
        [fields.strandId, fields.peerId, fields.strandPeerId, fields.role, sig]
      );
      return true;
    }, {}, 'strand-peer-insert');
  }

  /**
   * Record, party-wide, a strand this party joined from another party (`JoinedStrand` row),
   * using an owner signature.
   *
   * Mirrors {@link insertStrand}: the owner signs the canonical row-bound authorization
   * message over (Id, Type, MemberPrivateKey, StampId) — binding the read secret, so a
   * captured approval can only reproduce the row it approved — and the StampId is persisted
   * as a unique column for single-use anti-replay.
   *
   * Fails with a `JoinedStrand.Id` uniqueness violation when the id is already recorded;
   * `isStrandIdConflict(error, 'JoinedStrand')` identifies that case.
   */
  async insertJoinedStrand(
    row: Pick<StrandRow, 'Id' | 'Type' | 'MemberPrivateKey'>,
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<void> {
    this.ensureInitialized();
    log('Inserting joined strand: %s (type: %s)', row.Id, row.Type);

    const stampId = generateStampId(this.config.libp2pNode.peerId.toString());

    // Field order MUST match the schema's JoinedStrand `AuthorizedInsert` verify:
    // Id, Type, MemberPrivateKey ('' when null), StampId.
    const message = buildAuthorizationMessage('CadreControl.JoinedStrand', 'add', this.config.partyId, [row.Id, row.Type, row.MemberPrivateKey ?? '', stampId]);
    const signature = await signMessage(message);

    await this.execWrite(`
      insert into CadreControl.JoinedStrand (Id, Type, MemberPrivateKey, StampId)
        with context OwnerKey = ?, Signature = ?
        values (?, ?, ?, ?)
    `, [ownerKey, signature, row.Id, row.Type, row.MemberPrivateKey, stampId], 'joined-strand-insert');

    log('Joined strand inserted: %s', row.Id);
  }

  /**
   * Owner-signed removal of one `JoinedStrand` row. Mirrors {@link deleteStrandPartyKey}:
   * `'remove'`-tagged digest over (Id, StampId), `Revocation` tombstone in the same
   * transaction. A no-op (no throw, no tombstone) when the row does not exist — `false`
   * then, `true` when a row was actually removed.
   */
  deleteJoinedStrand(
    strandId: string,
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<boolean> {
    return this.lockedWithRetry(() => this.deleteGuardedRow('JoinedStrand', strandId, ownerKey, signMessage), {}, 'joined-strand-delete');
  }

  /**
   * Record, party-wide, a join this party asked for: a `JoinRequest` row under a fresh stamp,
   * owner-signed over every column. Returns the pending join as written.
   *
   * Fails with a `JoinRequest.Id` uniqueness violation when the party already holds a request
   * for this invitation; {@link isPendingJoinConflict} identifies that case.
   */
  async insertJoinRequest(
    request: JoinRequestFields,
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<PendingJoin> {
    this.ensureInitialized();
    const { written, insert } = await this.signJoinRequestInsert(request, ownerKey, signMessage);
    await this.execWrite(insert.sql, insert.params, 'join-request-insert');
    log('Join request inserted: %s', request.Id);
    return { ...written, outcome: null };
  }

  /**
   * Record the outcome of the pending join `expected`: its owner-signed `JoinSuccess` /
   * `JoinFailure` row, keyed by the request's stamp. A join recorded over a failure deletes the
   * failure row in the same transaction (the schema authorizes that delete by the join, and
   * leaves the one-outcome rule in that direction to this writer). Returns the pending join as
   * written.
   *
   * The live join must still be what the caller read: the same request incarnation with the
   * same outcome kind. Otherwise this throws {@link PendingJoinChangedError} and writes nothing.
   * That check is local; a sibling machine's write landing between it and the commit fails the
   * transaction instead (its outcome row collides on the primary key, or its tombstone retires
   * the stamp), and the caller re-reads either way.
   */
  async recordJoinOutcome(
    expected: PendingJoin,
    outcome: JoinOutcome,
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<PendingJoin> {
    this.ensureInitialized();
    const insert = await signJoinOutcomeInsert(this.config.partyId, expected.StampId, outcome, ownerKey, signMessage);
    return this.lockedWithRetry(async () => {
      const live = await this.readPendingJoin(expected.Id, false);
      if (live === null || live.StampId !== expected.StampId || live.outcome?.kind !== expected.outcome?.kind) {
        throw new PendingJoinChangedError(expected.Id, live);
      }
      await this.inTransaction('record join outcome', async () => {
        if (live.outcome?.kind === 'failed') {
          await this.deleteJoinOutcome('JoinFailure', expected.StampId);
        }
        await this.db!.exec(insert.sql, insert.params);
      });
      log('Join outcome recorded: %s (%s)', expected.Id, outcome.kind);
      return { ...live, outcome };
    }, {}, 'join-outcome-record');
  }

  /**
   * Re-write the pending join `next` (request and outcome) under a fresh stamp, retiring the
   * live request incarnation `expectedStampId`: how a finished request is asked for again, and
   * how a join written while this machine was alone is re-broadcast. One locked transaction
   * deletes the outcome row and the request (owner-signed `'remove'` digest, with its
   * `Revocation` tombstone) and inserts the successors, so no reader ever sees the id missing in
   * between. Throws {@link PendingJoinChangedError} and writes nothing when the live request is
   * not `expectedStampId`.
   *
   * Signatures and the new stamp are minted before the lock, so a retried attempt re-presents
   * the same signed messages (the contract on {@link withWriteLock}). A retry after an attempt
   * that committed but reported failure throws {@link PendingJoinChangedError} whose live join
   * carries the returned stamp, so a caller that re-reads finds its write.
   */
  async rewritePendingJoin(
    expectedStampId: string,
    next: PendingJoinFields,
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<PendingJoin> {
    this.ensureInitialized();
    const { outcome, ...request } = next;
    const removal = await signGuardedRemoval(this.config.partyId, 'JoinRequest', next.Id, expectedStampId, signMessage);
    const { written, insert } = await this.signJoinRequestInsert(request, ownerKey, signMessage);
    const outcomeInsert = outcome === null ? null : await signJoinOutcomeInsert(this.config.partyId, written.StampId, outcome, ownerKey, signMessage);

    return this.lockedWithRetry(async () => {
      // retry: false — this runs inside the locked write body (see queryStampId's NOTE).
      const liveStampId = await this.queryStampId('JoinRequest', next.Id, false);
      if (liveStampId !== expectedStampId) {
        throw new PendingJoinChangedError(next.Id, await this.readPendingJoin(next.Id, false));
      }
      await this.inTransaction('rewrite pending join', async () => {
        await this.deleteJoinOutcomes(expectedStampId);
        await this.execGuardedRemoval(removal, ownerKey);
        await this.db!.exec(insert.sql, insert.params);
        if (outcomeInsert !== null) {
          await this.db!.exec(outcomeInsert.sql, outcomeInsert.params);
        }
      });
      log('Pending join rewritten: %s (%s; stamp retired)', next.Id, outcome?.kind ?? 'pending');
      this.notifyGuardedDelete(removal.ref);
      return { ...written, outcome };
    }, {}, 'pending-join-rewrite');
  }

  /**
   * Owner-signed removal of one pending join, as {@link deleteJoinedStrand} removes its row:
   * `'remove'`-tagged digest over (Id, StampId), `Revocation` tombstone in the same transaction,
   * and the request's outcome row with it. A no-op (no throw, no tombstone) when there is no
   * request — `false` then, `true` when one was actually removed.
   */
  deletePendingJoin(
    id: string,
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<boolean> {
    return this.lockedWithRetry(
      () => this.deleteGuardedRow('JoinRequest', id, ownerKey, signMessage, (stampId) => this.deleteJoinOutcomes(stampId)),
      {}, 'pending-join-delete');
  }

  /**
   * Mint a fresh stamp for `request` and the owner signature `JoinRequest.AuthorizedInsert`
   * verifies, returning the row as it will be written and its insert.
   */
  private async signJoinRequestInsert(
    request: JoinRequestFields,
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<{ written: JoinRequestRow; insert: SignedStatement }> {
    const written: JoinRequestRow = { ...request, StampId: generateStampId(this.config.libp2pNode.peerId.toString()) };
    const signature = await signMessage(buildAuthorizationMessage('CadreControl.JoinRequest', 'add', this.config.partyId, joinRequestAddFields(written)));
    const params = [ownerKey, signature, written.Id, written.Invitation, written.Disclosure, written.RequestedAt, written.ExpiresAt, written.StampId];
    return { written, insert: { sql: JOIN_REQUEST_INSERT_SQL, params } };
  }

  /**
   * Remove the outcome row of the request incarnation `requestStampId`, whichever table holds
   * it. Unsigned: the schema authorizes the delete by the tombstone retiring that stamp, filed
   * in the same transaction or already committed (a reap).
   */
  private async deleteJoinOutcomes(requestStampId: string): Promise<void> {
    await this.deleteJoinOutcome('JoinSuccess', requestStampId);
    await this.deleteJoinOutcome('JoinFailure', requestStampId);
  }

  /** One unsigned outcome delete (see {@link deleteJoinOutcomes}; a failure's is also authorized by the join superseding it). */
  private async deleteJoinOutcome(table: 'JoinSuccess' | 'JoinFailure', requestStampId: string): Promise<void> {
    await this.db!.exec(`
      delete from CadreControl.${table}
        with context OwnerKey = null, Signature = null
        where RequestStampId = ?
    `, [requestStampId]);
  }

  /**
   * Insert a validation key into the control database using an owner signature.
   *
   * Mirrors {@link insertStrand}: the owner signs the canonical row-bound
   * authorization message over (Key, StampId), and the StampId is persisted as a unique
   * column for single-use anti-replay. A `ValidationKey` authorizes verifying strand
   * formation disclosures.
   *
   * @param key - The validation public key to enroll
   * @param ownerKey - Public key of the authorizing owner
   * @param signMessage - Function that ed25519-signs the raw message bytes (no pre-hash)
   *   with the owner's private key, returning a base64url signature
   */
  async insertValidationKey(
    key: string,
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<void> {
    this.ensureInitialized();
    log('Inserting validation key: %s', key);

    const peerId = this.config.libp2pNode.peerId.toString();
    const stampId = generateStampId(peerId);

    // Field order MUST match the schema's ValidationKey `AuthorizedInsert` verify: Key, StampId.
    const message = buildAuthorizationMessage('CadreControl.ValidationKey', 'add', this.config.partyId, [key, stampId]);
    const signature = await signMessage(message);

    await this.execWrite(`
      insert into CadreControl.ValidationKey (Key, StampId)
        with context OwnerKey = ?, Signature = ?
        values (?, ?)
    `, [ownerKey, signature, key, stampId], 'validation-key-insert');

    log('Validation key inserted: %s', key);
  }

  /**
   * Delete a validation key from the control database using an owner signature.
   *
   * Mirrors {@link insertValidationKey}'s row-bound approach for the delete half: the
   * owner signs the canonical `'remove'`-tagged authorization message over (Key,
   * StampId) — the schema's `ValidationKey.AuthorizedDelete` verifies this DISTINCT
   * digest, so the enrollment approval (which never expires) can never be replayed as a
   * removal. The delete and the `Revocation` tombstone retiring the row's StampId commit
   * in ONE transaction — `ValidationKey.RevocationRecorded` refuses a bare delete, and
   * without the tombstone the stamp would free up and the original enrollment approval
   * could re-seat the key. Body shared with every other guarded delete via
   * {@link deleteGuardedRow}.
   *
   * A no-op (no throw, no tombstone) when the row does not exist — `false` then, `true`
   * when a row was actually removed.
   */
  deleteValidationKey(
    key: string,
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<boolean> {
    return this.lockedWithRetry(() => this.deleteGuardedRow('ValidationKey', key, ownerKey, signMessage), {}, 'validation-key-delete');
  }

  /**
   * Record that this party has installed one extension — a private set of tables held in
   * collections of this party's control network (`connectToExtension` in
   * `@serfab/quereus-plugin-sereus`) — using an owner signature.
   *
   * Mirrors {@link insertValidationKey}: a fresh single-use `StampId` is minted and the owner
   * signs the canonical row-bound `'add'` message over (Id, InstalledVersion, StampId), which the
   * schema's `Extension.AuthorizedInsert` verifies. `installedVersion` is in the digest and in the
   * row as provenance — what the party consented to at install, never what a machine runs; the
   * schema comment on the column says why it is never updated. It must be a positive safe
   * INTEGER, as every other schema version in the project is (`schema-verification.ts`,
   * `app-schema.ts`), and that is refused HERE rather than left to the schema: the SQL side
   * digests `cast(new.InstalledVersion as text)` over the stored column, so a fractional value
   * renders differently on the two sides and the row comes back as an `AuthorizedInsert`
   * failure — a signature complaint for an argument mistake.
   *
   * The id is NOT validated here, for the reason the schema comment on `Extension.Id` gives:
   * `assertExtensionId` guards the seams that turn an id into a schema name, a collection-id
   * segment and a journal label, which is where an invalid one does harm. Nor is reachability
   * checked: this is the plain signed writer, as every other one on this class is, and whether an
   * owner alone may install is `CadreNode`'s question.
   *
   * @param id - The extension id to record as installed
   * @param installedVersion - The extension's own schema version at install
   * @param ownerKey - Public key of the authorizing owner
   * @param signMessage - Function that ed25519-signs the raw message bytes (no pre-hash)
   *   with the owner's private key, returning a base64url signature
   */
  async insertExtension(
    id: string,
    installedVersion: number,
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<void> {
    this.ensureInitialized();
    if (!Number.isSafeInteger(installedVersion) || installedVersion < 1) {
      throw new Error(`An extension's installed version must be a whole number of at least 1 (received ${String(installedVersion)})`);
    }
    log('Recording extension %s installed at schema version %d', id, installedVersion);

    const stampId = generateStampId(this.config.libp2pNode.peerId.toString());
    // Field order MUST match the schema's Extension `AuthorizedInsert` verify: Id,
    // cast(InstalledVersion as text), StampId. Signed OUTSIDE execWrite's locked body, so a
    // transient-failure re-run re-presents the same bytes (the contract at lockedWithRetry).
    const signature = await signMessage(buildAuthorizationMessage(
      'CadreControl.Extension', 'add', this.config.partyId, [id, String(installedVersion), stampId]
    ));

    await this.execWrite(`
      insert into CadreControl.Extension (Id, InstalledVersion, StampId)
        with context OwnerKey = ?, Signature = ?
        values (?, ?, ?)
    `, [ownerKey, signature, id, installedVersion, stampId], 'extension-insert');

    log('Extension recorded: %s', id);
  }

  /**
   * Remove this party's record of one installed extension, using an owner signature.
   *
   * The guarded removal every owner-signed delete runs ({@link deleteGuardedRow}): the owner
   * signs the `'remove'`-tagged digest over (Id, StampId), and the delete and the `Revocation`
   * tombstone retiring the row's stamp commit in ONE transaction, so the never-expiring install
   * approval cannot re-seat the row. Installing the same extension again mints a fresh stamp and
   * a fresh signature, which `Extension.NotRevoked` requires.
   *
   * Removes only the party's record. The extension's own tables and their collections are
   * untouched — re-recording the install reaches the same data, which is the behaviour a user
   * who removes an extension by mistake needs.
   *
   * A no-op (no throw, no tombstone) when the row does not exist — `false` then, `true` when a
   * row was actually removed.
   */
  removeExtension(
    id: string,
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<boolean> {
    return this.lockedWithRetry(() => this.deleteGuardedRow('Extension', id, ownerKey, signMessage), {}, 'extension-delete');
  }

  /**
   * The extensions this party has installed: every live `CadreControl.Extension` row, in id
   * order, with whether the read reached an answer at all.
   *
   * Rows whose `StampId` is retired in `Revocation` are excluded, as {@link queryCadrePeers}
   * excludes a removed machine's row: a replayed install approval planted at a retired stamp must
   * not read as installed on a machine that holds the tombstone.
   *
   * `read: 'failed'` rather than an empty list when no machine could answer. On a party founded
   * before control schema version 6 nothing holds this table's collection until an owner installs
   * something, so the first read asks the cohort to prove the block absent and fails while no
   * sibling is reachable (`backlog/feat-strand-tables-added-by-a-later-schema-get-their-collection`
   * carries the gap and the reason a machine must not commit the missing collection itself). A
   * caller cannot distinguish that from "nothing installed" by looking at an empty array, and
   * acting on the wrong one of those would re-install or hide a party's extensions, so this read
   * says which it was. Only that failure class ({@link isCohortUnreachableRead}) is reported;
   * every other error throws, since it means something other than an unanswerable read.
   *
   * Sorted in TypeScript rather than SQL, as {@link queryValidationKeys} is: the order is then
   * stable whatever the storage order, and a party installs a handful of extensions.
   */
  async queryExtensions(retry = true): Promise<InstalledExtensions> {
    this.ensureInitialized();
    const revoked = await this.queryRevokedStamps('Extension', retry);
    const rows = await this.readExtensionRowsOrNone(retry);
    if (rows === null) {
      return { extensions: [], read: 'failed' };
    }
    const extensions = rows
      .filter((row) => !revoked.has(row.StampId as string))
      .map((row) => ({ id: row.Id as string, installedVersion: (row.InstalledVersion as number | null) ?? 0 }))
      .sort(byExtensionId);
    return { extensions, read: 'answered' };
  }

  /**
   * The `Extension` rows behind {@link queryExtensions}, or null when no cohort member could
   * answer the read ({@link isCohortUnreachableRead}). Separate from
   * {@link readRevocationRowsOrNone} because that one answers "no revocations known" — a
   * deliberate fail-open on a security-relevant table — where this one answers "I do not know",
   * which is the whole point of {@link InstalledExtensions.read}.
   */
  private async readExtensionRowsOrNone(retry: boolean): Promise<readonly Record<string, SqlValue>[] | null> {
    try {
      return await this.readRows('select Id, InstalledVersion, StampId from CadreControl.Extension', undefined, 'extensions', retry);
    } catch (error) {
      if (!isCohortUnreachableRead(error)) {
        throw error;
      }
      log('extensions: no cohort member reachable and this party has no Extension block; reporting the read as failed: %s', error);
      return null;
    }
  }

  /**
   * Owner-vouched INSERT of one `CadrePeer` membership row, notifying the membership
   * listener once it has committed.
   *
   * Mints a fresh single-use `StampId` and signs the `'vouch'`-tagged authorization
   * message over (PeerId, StampId) — see {@link buildAuthorizationMessage} — satisfying
   * the schema's `CadrePeer.AuthorizedInsert`. Binding the peer id to the nonce means a
   * captured insert approval cannot be replayed (live rows are blocked by the unique
   * `StampId` column, removed rows by `Revocation` retirement via `CadrePeer.NotRevoked`)
   * and cannot be repurposed as a delete (which signs a distinct `'remove'`-tagged digest).
   *
   * The owner signature does NOT cover the address columns — those are vouched only as far
   * as the owner asserts them, and a peer's own `Sig` (when present) is what makes the row
   * resolvable.
   *
   * The {@link mutateCadrePeer} wrapper lives here rather than in the caller so no
   * `CadrePeer` inserter can forget it — the write itself is what lets the admitted peer's
   * traffic in.
   *
   * Idempotent on an already-present row: two writers can legitimately race the SAME peer's
   * first row — the node's own background self-publish ({@link CadreNode.registerSelf})
   * against a foreground {@link SeedBootstrapService.authorizePeer} of that node's id — and
   * the write lock only serializes them; the loser would hit the `CadrePeer.PeerId` UNIQUE
   * constraint. The existence check runs INSIDE the locked body, so it sees the winner's
   * committed row (a pre-lock check would re-open the read-then-insert window). The existing
   * row — voucher, addresses, self-`Sig` — is left untouched; re-touching a live row is
   * {@link reauthorizeCadrePeer}'s job.
   *
   * @param row - the membership row's columns; `multiaddr` is the comma-joined address list.
   * @param ownerKey - public key of the vouching owner, persisted into `VouchOwner`.
   * @param signMessage - ed25519-signs the raw message bytes (no pre-hash) with that owner's
   *   private key, returning a base64url signature.
   * @returns `true` when this call performed the INSERT, `false` when the in-lock existence
   *   check found the row already seated. The loser needs to know: an authorize seats a row
   *   with a null `Sig`, so a self-publish that lost the race must fall through to a
   *   self-update or its record never lands.
   */
  async insertCadrePeer(
    row: {
      peerId: string;
      publicKey: string | null;
      multiaddr: string;
      updatedAt: number;
      sig: string | null;
      profile: PublishedProfile | null;
    },
    ownerKey: string,
    signMessage: ControlSign,
    options?: ControlWriteOptions
  ): Promise<boolean> {
    this.ensureInitialized();
    // Stamp is minted from the ADMITTED peer's id, not this node's — the nonce names the
    // row it vouches.
    const stampId = generateStampId(row.peerId);
    const signature = await signMessage(
      buildAuthorizationMessage('CadreControl.CadrePeer', 'vouch', this.config.partyId, [row.peerId, stampId])
    );
    return await this.mutateCadrePeer('peer-insert', async () => {
      // retry: false — this guard runs inside the locked write body (see queryStampId's NOTE).
      if (await this.queryStampId('CadrePeer', row.peerId, false) !== null) {
        log('CadrePeer row already present for %s; insert skipped (already a member)', row.peerId);
        return false;
      }
      // Bare `exec`: already inside the write lock, which is NOT re-entrant (see the NOTE
      // on withWriteLock — re-entry via execWrite hangs silently and permanently).
      //
      // Persist the vouching (owner, signature) onto the row (VouchOwner/VouchSig) —
      // identical to the context pair, which the AuthorizedInsert constraint binds — so a
      // reader can later re-check the voucher against its node-local trusted-owner anchor.
      await this.db!.exec(`
        insert into CadreControl.CadrePeer (PeerId, PublicKey, Multiaddr, UpdatedAt, Sig, Profile, StampId, VouchOwner, VouchSig)
          with context OwnerKey = ?, Signature = ?
          values (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [ownerKey, signature, row.peerId, row.publicKey, row.multiaddr, row.updatedAt, row.sig, row.profile, stampId, ownerKey, signature]);
      return true;
    }, {}, options);
  }

  /**
   * Owner "re-touch" of an existing `CadrePeer` membership row: rewrite `VouchOwner`/`VouchSig`
   * (and, re-broadcasting, bump `UpdatedAt`) under the owner branch of
   * `CadrePeer.AuthorizedUpdate` — a signature over the SAME `'vouch'`-tagged digest
   * {@link insertCadrePeer} builds — so the row is re-emitted as a fresh, broadcasting
   * transaction, or stands on a different owner's voucher.
   *
   * Re-broadcasting is the write-while-alone re-replication primitive: a membership row that
   * committed local-only (its block's cluster ≤1 at insert) is pushed to the cohort once it
   * grows, by re-issuing this monotonic bump. It is an UPDATE (not the original INSERT) because
   * the row already exists locally; a re-INSERT would hit the `PeerId` PK. Only the freshness
   * stamp and voucher change — `PublicKey` / `Multiaddr` / `Sig` / `Profile` are left intact
   * (the owner branch requires them kept: they are the machine's own claim) — so it is safe
   * over a row whose peer has not self-published (`Sig` null), and this method itself skips a
   * row that already carries a self-`Sig` (that row is the owning peer's to refresh, and
   * bumping `UpdatedAt` without re-signing would invalidate its self-signature).
   *
   * The two modes ({@link CadrePeerRetouchMode}) differ in what they write: `'rebroadcast'`
   * bumps `UpdatedAt` to `max(now, current + 1)` from the row read inside the body and writes
   * only while the row's `Sig` is null; `'revouch'` leaves `UpdatedAt` out of the `set` list and
   * writes whether or not the machine has self-published (the owner branch has no monotonic
   * rule, so the column simply keeps its value).
   *
   * The row read (stamp, `Sig`, `UpdatedAt`), the mode's decision and the signature over the
   * row's CURRENT `StampId` (unchanged by the re-touch) all run INSIDE the locked body, which is
   * what lets both modes opt into {@link LOST_UPDATE_RETRY_POLICY}: the row's other writer is
   * the machine's own publish ({@link updateSelfPeerRecord}), and the drain's re-broadcast fires
   * at the moment that publish does. A re-run after losing to it reads the self-signed row and
   * reports `'self-published'` instead of writing the owner branch over it — which would rewrite
   * `UpdatedAt` under a `Sig` signed over the old value and make the record unverifiable to
   * resolvers until the machine's next heartbeat. The decision has to be the body's for that;
   * a caller's pre-check outside the lock is only a fast path (see below).
   *
   * An absent row — none, or its stamp retired, or a stampless row no writer produces — is
   * `'absent'`. Checked once outside the lock too, as `'self-published'` is: the common case
   * writes nothing, takes no lock and does NOT notify, so an absent target stays quiet
   * ({@link SeedBootstrapService.removePeer} keeps the same gate for the same reason). The
   * in-body re-check covers the race; a no-write outcome reached there notifies spuriously,
   * which only re-reads the member set.
   *
   * Notifies like the insert/remove paths even though this is "only" a re-touch: it rewrites
   * VouchOwner/VouchSig, which the authorized-membership predicate judges on, so it CAN
   * change the member set. Keeping the rule uniform ("every CadrePeer mutator notifies")
   * beats a per-method exception the next reader has to relearn.
   *
   * Also clears `VouchUsage`: a row carries exactly one proof (the owner branch of
   * `AuthorizedUpdate` requires it null), so re-vouching an invitation-admitted row moves it
   * onto the signature and its invitation is no longer consulted for it — the way an owner
   * retires a device's dependency on an invitation it may later withdraw.
   *
   * NOTE: this rebinds VouchOwner to the CALLING owner's key, and the authorized-membership
   * predicate (`CadreNode.listAuthorizedMembers`) now judges rows by that column against each
   * reader's node-local anchor. The two callers rebind on purpose: the write-while-alone drain
   * re-touches solely rows this node itself authored (`pendingPeerWrites`), so the voucher is
   * rewritten to the key that already signed it, and `CadreNode.removeOwner` moves rows off a
   * key it is about to remove. A new caller that re-touches a row a DIFFERENT owner vouched
   * flips the voucher silently: readers that anchor the original owner but not this one would
   * drop a legitimate member. It must re-vouch deliberately (or preserve the existing
   * VouchOwner/VouchSig) rather than inherit this rebinding.
   *
   * @param peerId - the membership row to re-touch.
   * @param mode - re-broadcast or re-vouch ({@link CadrePeerRetouchMode}).
   * @param ownerKey - public key of the re-vouching owner, rewritten into `VouchOwner`.
   * @param signMessage - ed25519-signs the raw message bytes with that owner's private key;
   *   called inside the lock, once per attempt (the NOTE on {@link ControlSign}).
   * @returns what was found and done ({@link CadrePeerRetouchOutcome}).
   */
  async reauthorizeCadrePeer(
    peerId: string,
    mode: CadrePeerRetouchMode,
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<CadrePeerRetouchOutcome> {
    this.ensureInitialized();
    const outside = retouchTarget(await this.findCadrePeerRow(peerId, true), mode);
    if (typeof outside === 'string') {
      log('reauthorizeCadrePeer(%s): %s for %s (nothing to write)', mode, outside, peerId);
      return outside;
    }
    return await this.mutateCadrePeer('peer-reauthorize', async () => {
      // retry: false — inside the locked write body (see queryStampId's NOTE).
      const target = retouchTarget(await this.findCadrePeerRow(peerId, false), mode);
      if (typeof target === 'string') {
        log('reauthorizeCadrePeer(%s): %s for %s since the pre-check (nothing to write)', mode, target, peerId);
        return target;
      }
      const signature = await signMessage(
        buildAuthorizationMessage('CadreControl.CadrePeer', 'vouch', this.config.partyId, [peerId, target.stampId])
      );
      // Bare `exec` — inside the non-re-entrant write lock (see insertCadrePeer).
      if (mode === 'rebroadcast') {
        await this.db!.exec(`
          update CadreControl.CadrePeer
            with context OwnerKey = ?, Signature = ?
            set UpdatedAt = ?, VouchOwner = ?, VouchSig = ?, VouchUsage = null
            where PeerId = ?
        `, [ownerKey, signature, Math.max(Date.now(), target.updatedAt + 1), ownerKey, signature, peerId]);
      } else {
        await this.db!.exec(`
          update CadreControl.CadrePeer
            with context OwnerKey = ?, Signature = ?
            set VouchOwner = ?, VouchSig = ?, VouchUsage = null
            where PeerId = ?
        `, [ownerKey, signature, ownerKey, signature, peerId]);
      }
      return 'retouched';
    }, LOST_UPDATE_RETRY_POLICY);
  }

  /**
   * Owner-signed removal of one `CadrePeer` membership row, notifying the membership
   * listener once it has committed.
   *
   * Mirrors {@link deleteStrand} for the membership table: the owner signs the DISTINCT
   * `'remove'`-tagged digest over (PeerId, StampId), so the row's stored `VouchSig` can
   * never be replayed to delete it, and the `Revocation` tombstone retiring the stamp
   * lands in the SAME transaction — `CadrePeer.RevocationRecorded` refuses a bare delete,
   * and without the tombstone the never-expiring admission approval (which the removed
   * peer holds a copy of) could re-seat the row.
   *
   * The {@link mutateCadrePeer} wrapper lives here rather than in the caller so no
   * `CadrePeer` remover can forget it. It notifies whenever the body resolves, including
   * the absent-row no-op below — a caller that must not notify for an already-absent peer
   * gates on {@link queryCadrePeerStampId} first (see
   * {@link SeedBootstrapService.removePeer}).
   *
   * A no-op (no throw, no tombstone) when the row does not exist — `false` then, `true`
   * when a row was actually removed.
   *
   * Opted into {@link LOST_UPDATE_RETRY_POLICY}: the row's machine may publish its own record
   * at the moment of the removal (its first publish lands about a second after it starts, or once
   * it reaches a sibling), and
   * the removal that loses is refused as a lost update. {@link deleteGuardedRow} reads the stamp
   * and signs inside the body, and a self-publish never changes the stamp the `'remove'` digest
   * binds, so the re-run reads the published row and removes it.
   */
  deleteCadrePeer(
    peerId: string,
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<boolean> {
    return this.mutateCadrePeer('peer-remove', () =>
      this.deleteGuardedRow('CadrePeer', peerId, ownerKey, signMessage), LOST_UPDATE_RETRY_POLICY);
  }

  /**
   * Owner-signed removal of one peer's `DeviceToken` row (logout / token invalidation).
   *
   * Mirrors {@link deleteStrand}: the owner signs the DISTINCT `'remove'`-tagged digest
   * over (PeerId, StampId), so the insert approval can never be replayed to clear a token,
   * and the `Revocation` tombstone retiring the stamp lands in the SAME transaction —
   * `DeviceToken.RevocationRecorded` refuses a bare delete, and without the tombstone the
   * never-expiring insert approval (which the cleared device holds a copy of) could
   * re-seat the token.
   *
   * A no-op (no throw, no tombstone) when the row does not exist — `false` then, `true`
   * when a row was actually removed.
   */
  deleteDeviceToken(
    peerId: string,
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<boolean> {
    return this.lockedWithRetry(() => this.deleteGuardedRow('DeviceToken', peerId, ownerKey, signMessage), {}, 'device-token-delete');
  }

  /**
   * Owner-signed delete of one guarded row plus the `Revocation` tombstone retiring its
   * stamp, in ONE transaction. The single body behind EVERY guarded delete —
   * {@link deleteStrand}, {@link deleteValidationKey}, {@link deleteCadrePeer},
   * {@link deleteDeviceToken}, {@link deleteOwnerKey}; see any of them for the per-table
   * security rationale. Each of those is a thin named wrapper, so callers never pass a
   * table name and this generic shape stays off the public surface.
   *
   * The row's CURRENT stamp is read first and signed over, so the remove digest binds to
   * this exact row instance. A no-op (no throw, no tombstone) when the row is absent —
   * reported as `false` so a caller can tell "removed" from "was never there" without a
   * second read (e.g. {@link CadreNode.unpublishStrand}'s committed-while-alone warning,
   * which must not fire for a no-op).
   *
   * `alongside`, when given, runs inside the transaction before the removal, for a table whose
   * row has dependants the schema requires removed with it ({@link deletePendingJoin}).
   *
   * NOTE: the stamp read is outside the transaction. A concurrent writer that removes
   * the row in between makes the signature bind a stamp that is no longer live; the
   * delete then matches nothing and the tombstone insert collides with the other
   * writer's on `Revocation`'s (TableName, StampId) primary key, so the transaction
   * fails rather than silently half-applying. If concurrent owner-device removals ever
   * become routine, fold the stamp read into the transaction instead.
   *
   * Deliberately NOT wrapped in {@link withWriteLock}: every public entry point already
   * holds the (non-re-entrant) lock, so taking it again here would self-deadlock.
   */
  private async deleteGuardedRow(
    table: RemovableTable,
    keyValue: string,
    ownerKey: string,
    signMessage: ControlSign,
    alongside?: (stampId: string) => Promise<void>
  ): Promise<boolean> {
    this.ensureInitialized();
    // retry: false — this runs inside the locked write body (see queryStampId's NOTE).
    const stampId = await this.queryStampId(table, keyValue, false);
    if (stampId === null) {
      log('delete %s: no row for %s (already absent)', table, keyValue);
      return false;
    }

    const removal = await signGuardedRemoval(this.config.partyId, table, keyValue, stampId, signMessage);
    await this.inTransaction(`delete ${table}`, async () => {
      await alongside?.(stampId);
      await this.execGuardedRemoval(removal, ownerKey);
    });

    log('%s deleted: %s (stamp retired)', table, keyValue);
    this.notifyGuardedDelete(removal.ref);
    return true;
  }

  /**
   * Delete the row incarnation `removal` names and file its tombstone — the statement pair
   * every owner removal of a guarded row runs ({@link deleteGuardedRow},
   * {@link deleteStrandAndPartyKey}, {@link rewritePendingJoin}). The caller supplies the
   * transaction: the schema's `RevocationRecorded` check refuses the delete unless the
   * tombstone commits with it.
   *
   * The delete matches the stamp as well as the key, so it can only ever remove the
   * incarnation the signature names.
   *
   * `tableName` and its {@link GUARDED_KEY_COLUMN} column are interpolated into the SQL; both
   * come from closed literal unions — no caller-supplied string reaches the statement.
   */
  private async execGuardedRemoval(removal: GuardedRemoval, ownerKey: string): Promise<void> {
    await this.execSignedDelete(removal, ownerKey);
    await this.execTombstone(removal.ref, removal.revocationSignature, ownerKey);
  }

  /**
   * The delete half of {@link execGuardedRemoval}, alone: for a row whose stamp a committed
   * tombstone already retires ({@link RowRetirement} with no tombstone to file). The table's
   * `RevocationRecorded` check is met by that tombstone, and `AuthorizedDelete` by the owner
   * signature here, which the reap branch other tables carry does not exist for the key tables.
   */
  private async execSignedDelete(removal: GuardedRemoval, ownerKey: string): Promise<void> {
    const { tableName, rowKey, stampId } = removal.ref;
    await this.db!.exec(`
      delete from CadreControl.${tableName}
        with context OwnerKey = ?, Signature = ?
        where ${GUARDED_KEY_COLUMN[tableName]} = ? and StampId = ?
    `, [ownerKey, removal.signature, rowKey, stampId]);
  }

  /**
   * File the owner-signed `Revocation` tombstone retiring one row incarnation — the second
   * statement of every guarded removal ({@link execGuardedRemoval}) and the whole of an
   * issued row's withdrawal ({@link withdrawIssuedRow}), whose row stays. The caller
   * supplies the lock and, where one is needed, the transaction.
   *
   * `ReissuedAt` is named explicitly at 0 (the only value `FreshTombstone` accepts) rather
   * than leaning on the column default — the seat-at-zero rule is load-bearing for
   * {@link reissueRevocations}' monotonic bump, so state it at the write site.
   *
   * `SignerKey` / `SignerSig` store the context pair (`Revocation.Authorized` pins them
   * equal), so a node that receives the row by replication can tell which owner filed it.
   */
  private async execTombstone(ref: RevokedRowRef, revocationSignature: string, ownerKey: string): Promise<void> {
    await this.db!.exec(`
      insert into CadreControl.Revocation (TableName, RowKey, StampId, ReissuedAt, SignerKey, SignerSig)
        with context OwnerKey = ?, Signature = ?
        values (?, ?, ?, 0, ?, ?)
    `, [ownerKey, revocationSignature, ref.tableName, ref.rowKey, ref.stampId, ownerKey, revocationSignature]);
  }

  /**
   * Fire the guarded-delete listener for one committed tombstone, swallowing (and
   * logging) a listener throw — a committed delete never fails because bookkeeping did.
   * Shared by {@link deleteGuardedRow} and {@link deleteStrandAndPartyKey} (which files
   * up to two tombstones per transaction).
   */
  private notifyGuardedDelete(revocation: RevokedRowRef): void {
    if (!this.guardedDeleteListener) {
      return;
    }
    try {
      this.guardedDeleteListener(revocation);
    } catch (error) {
      log('guarded-delete listener threw (committed delete unaffected): %o', error);
    }
  }

  /**
   * Delete one guarded row that an ALREADY-COMMITTED `Revocation` tombstone retires —
   * the local catch-up for a node that converged on a removal's tombstone while still
   * holding the removed row. That live-row-plus-tombstone state is reachable only by
   * replication merge (local writes cannot build it: `Revocation.RowIsGone` refuses a
   * tombstone while the row is live), and replication cannot carry the delete itself —
   * replaying a delete of a row that is already gone locally is a no-op — so without
   * this the stale row is permanent garbage on every node that held it at revocation
   * time. Authorized by the REAP branch of the table's `AuthorizedDelete`: the
   * tombstone is itself owner-signed (`Revocation.Authorized`), so no owner key is
   * needed HERE — any node holding row + tombstone may reap, drones included.
   *
   * Returns whether a row was removed: `false` without writing when the row is absent
   * locally (the common case on most nodes), or when its live stamp is not `stampId`
   * (a fresh incarnation the owner re-seated, which the old tombstone must not touch).
   *
   * The delete's WHERE clause binds `StampId` too — required, not belt-and-braces: an
   * owner may re-seat the row (fresh stamp) between the stamp read below and the
   * statement, and without the clause the reap would delete the owner's brand-new row.
   * With it the statement matches nothing and the reap is a silent no-op (the schema
   * branch would also refuse that delete, but as a constraint error thrown into a
   * background sweep — matched-nothing is the better failure mode). A race lost AFTER the
   * guard still returns `true` here (unlike {@link reauthorizeCadrePeer}, which reads inside
   * its lock and reports what it found); harmless — nothing was deleted, and the next sweep
   * re-reads.
   *
   * Writes NOTHING to `Revocation`: `RevocationRecorded` is satisfied by the same
   * committed tombstone that authorizes the reap, so a reap files no second tombstone.
   * It therefore does NOT fire the guarded-delete listener either — that seam exists to
   * queue a tombstone for re-issue when it committed while alone, and a reap has no
   * tombstone of its own to re-issue. A reap that commits while alone needs no
   * re-replication at all: every OTHER node either already lacks the row, or holds the
   * same committed tombstone and reaps its own copy.
   *
   * NOTE: the reap delete is keyed on the primary key; the `StampId` predicate is applied
   * where the statement runs. If a reap on one node ever has to be reconciled against an
   * owner re-seat of the same key that landed on another node, whether the delete or the
   * re-seat wins is decided by the collection's merge order, not by this clause — the same
   * ordering question the owner-signed delete path already carries
   * (`tickets/blocked/forked-control-collection-sync-livelocks.md`). Only matters once a
   * sweep drives this automatically on connected nodes; if that reconcile ever drops a
   * freshly re-seated row, this is the site.
   *
   * `table` and its {@link GUARDED_KEY_COLUMN} column come from closed literal unions —
   * no caller-supplied string reaches the statement (same injection-surface discipline
   * as {@link deleteGuardedRow}). The `with context` clause is PRESENT and bound to
   * nulls, never omitted: Quereus cannot resolve `context.OwnerKey` at plan time when
   * the clause is absent while a constraint references `context.*` (nulls through a
   * present clause are the shape {@link redeemInvitation}'s consent-branch insert ships).
   *
   * Driven automatically by {@link reapRevokedRows}, which the periodic control-cohort
   * reconcile pass runs while a sibling is reachable (`CadreNode.hasReachableControlSibling`).
   */
  async reapRevokedRow(table: ReapableTable, rowKey: string, stampId: string): Promise<boolean> {
    this.ensureInitialized();
    const liveStamp = await this.queryStampId(table, rowKey);
    if (liveStamp === null) {
      log('reap %s: no row for %s (nothing to reap)', table, rowKey);
      return false;
    }
    if (liveStamp !== stampId) {
      log('reap %s: %s holds a fresh incarnation (live stamp differs from the tombstoned one); leaving it', table, rowKey);
      return false;
    }
    const sql = `
      delete from CadreControl.${table}
        with context OwnerKey = null, Signature = null
        where ${GUARDED_KEY_COLUMN[table]} = ? and StampId = ?
    `;
    if (table === 'CadrePeer') {
      // Through mutateCadrePeer so the "EVERY CadrePeer writer goes through here"
      // invariant keeps holding with no new documented exception. The membership
      // snapshot cannot actually change — queryCadrePeers already dropped this row via
      // the retired-stamp gate — so the notify is a redundant refresh. Bare exec:
      // already inside the non-re-entrant write lock (see insertCadrePeer).
      //
      // NOTE: reapRevokedRows calls this in a loop, so a sweep that clears K CadrePeer
      // rows fires K redundant gate refreshes (two table scans each), awaited serially.
      // Harmless today — K is the backlog of unreaped rows, which a party burns down to
      // 0 on its first connected tick and holds there. If a party ever reaps many rows
      // in one pass, hoist the notify to one refresh after the sweep instead.
      await this.mutateCadrePeer('peer-reap', () => this.db!.exec(sql, [rowKey, stampId]));
    } else if (table === 'JoinRequest') {
      // The request's outcome row goes with it; the committed tombstone authorizes that delete
      // too. An outcome row held for a request this node never received (the request was
      // written alone and its outcome connected, before the growth-edge re-issue) is left: it
      // is unreadable, since every reader starts from the request.
      await this.lockedWithRetry(() => this.inTransaction('reap JoinRequest', async () => {
        await this.deleteJoinOutcomes(stampId);
        await this.db!.exec(sql, [rowKey, stampId]);
      }), {}, 'reap-JoinRequest');
    } else {
      await this.execWrite(sql, [rowKey, stampId], `reap-${table}`);
    }
    // A row leaving the control plane without an owner signature at the write site
    // should be visible in a log.
    log('REAPED %s row %s (stamp %s): committed tombstone authorized local removal, no owner signature', table, rowKey, stampId);
    return true;
  }

  /**
   * Sweep every locally-held `Revocation` tombstone and {@link reapRevokedRow} the guarded
   * row each one retires, returning how many rows were actually removed.
   *
   * This is the enumeration half of the reap: replication carries the tombstone but cannot
   * carry the delete (replaying a delete of an already-absent row is a no-op), so a node
   * that converged on a removal while holding the removed row keeps that row as inert
   * garbage until something walks the tombstones and drops it. `CadreNode`'s periodic
   * control-cohort reconcile pass is that something, gated on a sibling being reachable
   * (a reap is a write, and a write committed alone is local-only).
   *
   * Enumerated UNLOCKED, deleted per-row LOCKED: {@link reapRevokedRow} takes the write
   * lock itself (via {@link mutateCadrePeer} / {@link execWrite}) and the lock is not
   * re-entrant, so this loop must not hold it. Same structure as
   * `CadreNode.reissueAuthoredMembershipRows`.
   *
   * Two rows are deliberately left alone:
   *
   * - **Tables outside {@link REAPABLE_TABLES}** (`Strand`, `StrandPartyKey`, `PendingStrandPartyKey`, `OwnerKey`)
   *   — no reap branch exists on their `AuthorizedDelete`, so the delete would throw
   *   rather than no-op.
   * - **This node's OWN `CadrePeer` / `DeviceToken` row** (`selfPeerId`). Reaping it would
   *   fight this node's own re-registration: `registerSelf` / `retouchSelfDeviceToken` run
   *   on the heartbeat and the growth drain, and after a self-reap their insert-if-absent
   *   guard takes the INSERT path — which needs an owner signature `NotRevoked` refuses for
   *   a retired stamp, and which a revoked drone cannot produce at all. The trade is
   *   recurring failure noise every cycle against removing the one stale row nobody else
   *   reads from this node (every other node already filters it by tombstone). A revoked
   *   node therefore keeps its own copy of its own row; learning that it was removed is a
   *   separate behaviour (`CadreNode.removedFromCadre`, the `cadre:removed` event).
   *   `ValidationKey`, `JoinedStrand` and `JoinRequest` have no self notion and are not
   *   special-cased.
   *
   * A per-row failure is logged and skipped rather than aborting the sweep: an abort would
   * starve every tombstone after the failing one on every subsequent pass, and each row is
   * independent. Returns the count so far if the database is closed mid-sweep.
   *
   * `selfPeerId` is a parameter rather than read from the injected libp2p node so the
   * skip-self rule is exercisable without one.
   *
   * NOTE: cost is O(tombstones), not O(live rows) — one {@link queryRevocations} scan plus
   * one {@link queryStampId} point lookup per tombstone, and the empty early return makes
   * the common case (a party that has never revoked anyone) a single scan per pass, served
   * from the `Revocation` membership view
   * ({@link readMembershipRows}) unless the table changed since the last read.
   * But `Revocation` is append-only and unbounded, so this is O(all tombstones ever) point
   * lookups on every connected reconcile pass. Fine while revocations stay rare for a cadre-sized
   * party; if the table ever grows, persist a node-local high-water mark of what has
   * already been reaped instead of re-scanning everything (the same bound the sweep in
   * `CadreNode.drainPendingRevocations` wants).
   */
  async reapRevokedRows(selfPeerId: string): Promise<number> {
    this.ensureInitialized();
    const held = await this.queryRevocations();
    if (held.length === 0) {
      return 0;
    }
    let reaped = 0;
    for (const tombstone of held) {
      // Teardown guard, per row: close() can land mid-sweep (the reconcile pass that
      // drives this outlives no node, but it does not hold the node's lifecycle either).
      if (!this.initialized || !this.db) {
        return reaped;
      }
      if (!isReapableTable(tombstone.tableName)) {
        continue;
      }
      if (tombstone.rowKey === selfPeerId
        && (tombstone.tableName === 'CadrePeer' || tombstone.tableName === 'DeviceToken')) {
        continue;
      }
      try {
        if (await this.reapRevokedRow(tombstone.tableName, tombstone.rowKey, tombstone.stampId)) {
          reaped++;
        }
      } catch (error) {
        log('reap sweep: %s row %s (stamp %s) failed (continuing): %o',
          tombstone.tableName, tombstone.rowKey, tombstone.stampId, error);
      }
    }
    return reaped;
  }

  /**
   * Owner-signed re-issue of a batch of `Revocation` tombstones: bump each row's
   * `ReissuedAt` to `reissuedAt` in ONE transaction. Re-writing the row is what makes
   * the storage layer re-broadcast it — a tombstone that committed while the node was
   * alone is local-only, and unlike an insert a delete cannot be replayed (the guarded
   * row is already gone locally), so the tombstone is the half of a removal that can
   * still carry it to the rest of the party.
   *
   * One transaction, not one per row: a sweep may cover every tombstone in the table,
   * and each separate commit is a separate round of network work. One owner signature
   * per row: `AuthorizedReissue`'s digest binds (TableName, RowKey, StampId,
   * ReissuedAt). `reissuedAt` must be STRICTLY above every affected row's current
   * value (`ReissueOnly`); callers derive it as `Math.max(Date.now(), max(existing) + 1)`,
   * mirroring {@link CadreNode.reissuePeerAuthorize}'s monotonic bump. Re-issuing a
   * tombstone whose guarded row was never present locally is the normal case (a node
   * that converged on the tombstone but never held the row) — a re-issue files no
   * delete, so `RowIsGone` / `RevocationRecorded` are not involved.
   *
   * A constraint failure on any row rolls the WHOLE batch back and propagates —
   * {@link lockedWithRetry}'s classifier only re-presents transient cluster failures,
   * so a real refusal (non-owner signer, or a stale counter when two owner devices
   * sweep concurrently and the loser's `ReissueOnly` CHECK fails) surfaces to the
   * caller, which retries with a fresh counter on its next sweep. A row whose
   * `StampId` matches nothing locally is a silent no-op statement; callers enumerate
   * via {@link queryRevocations} first, so they only name stamps they hold.
   *
   * Returns how many UPDATE statements ran (`rows.length` on success).
   */
  async reissueRevocations(
    rows: readonly RevocationRow[],
    reissuedAt: number,
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<number> {
    this.ensureInitialized();
    // Signatures minted OUTSIDE the locked body: a retried attempt must re-present the
    // exact signed message, never re-mint (the contract on withWriteLock). ReissuedAt
    // rides in the digest as a string — SQL-side it is cast(new.ReissuedAt as text),
    // and every digest field is TEXT on both sides (see buildAuthorizationMessage).
    const signed: Array<{ row: RevocationRow; signature: string }> = [];
    for (const row of rows) {
      signed.push({
        row,
        signature: await signMessage(buildAuthorizationMessage(
          'CadreControl.Revocation', 'reissue', this.config.partyId,
          [row.tableName, row.rowKey, row.stampId, String(reissuedAt)]
        )),
      });
    }
    return await this.lockedWithRetry(async () => {
      // Counter lives INSIDE the locked body so a lockedWithRetry re-run (which
      // re-executes the whole body) starts from zero instead of double-counting.
      let executed = 0;
      await this.inTransaction('reissue revocations', async () => {
        for (const { row, signature } of signed) {
          // Keyed on StampId ALONE, deliberately. Equality on every column of the
          // composite primary key (TableName, StampId) makes the optimystic vtab claim
          // the predicate as a point lookup with no engine-side re-check, and that
          // descent has been observed returning zero rows for a row that provably
          // exists (tickets/backlog/debt-composite-pk-point-lookup-unreliable-untracked).
          // A re-issue that silently matched nothing would report success and
          // replicate nothing — the exact failure this path exists to remove. StampId
          // alone is a non-leading subset of the key, which the module declines, so
          // the read is a scan the engine filters; a StampId is 128 bits of CSPRNG
          // output minted per row incarnation (generateStampId), so it identifies one
          // row across all TableName values. Do NOT "fix" this by adding TableName to
          // the where clause.
          await this.db!.exec(`
            update CadreControl.Revocation
              with context OwnerKey = ?, Signature = ?
              set ReissuedAt = ?
              where StampId = ?
          `, [ownerKey, signature, reissuedAt, row.stampId]);
          executed++;
        }
      });
      log('Reissued %d revocation tombstone(s) at %d', executed, reissuedAt);
      return executed;
    }, {}, 'revocation-reissue');
  }

  /**
   * Run `body` between `beginTransaction` and `commit`, rolling back on failure.
   *
   * A failed `commit()` has already torn the transaction down, so the `rollback()` in
   * the failure path would itself throw "No transaction active" and mask the real
   * cause — that secondary throw is logged and swallowed, and the original error always
   * propagates.
   *
   * It opens a transaction unconditionally (Quereus hard-throws on a nested
   * `beginTransaction`), so a caller already inside one must not call it. A `CadrePeer`
   * write nests this INSIDE {@link mutateCadrePeer}, never the reverse — see
   * {@link assertCommitBoundary}.
   *
   * Private: every multi-statement control write lives in this class (the owner-signed
   * delete/tombstone pairs all go through {@link deleteGuardedRow}), so needing to widen
   * this is a sign the writer that wants it belongs in here too.
   *
   * Deliberately NOT wrapped in {@link withWriteLock}: callers already hold the
   * (non-re-entrant) lock, so taking it again here would self-deadlock.
   *
   * @param label - What the transaction was doing, for the rollback log line.
   */
  private async inTransaction(label: string, body: () => Promise<void>): Promise<void> {
    this.ensureInitialized();
    await this.db!.beginTransaction();
    try {
      await body();
      await this.db!.commit();
    } catch (error) {
      try {
        await this.db!.rollback();
      } catch (rollbackError) {
        log('Rollback after %s failure was a no-op: %s', label, rollbackError);
      }
      throw error;
    }
  }

  /**
   * Wire (or clear, with null) the single listener notified after every committed
   * `CadreControl.CadrePeer` row write.
   *
   * At most one listener: a ControlDatabase instance belongs to exactly one
   * {@link CadreNode}, which wires this in `start()` and clears it on teardown. A
   * second call replaces the first rather than fanning out, so a stale node can
   * never keep receiving notifications for a database it no longer owns.
   *
   * Only this database's own writes notify here, awaited inside the write so the gate is
   * current before the write returns. A membership change replicated in from another
   * machine reaches the gate through the subscription `CadreNode.start` takes on the
   * membership tables ({@link watchTables}), a coalesced run up to 50 ms after the change
   * lands in storage; one storage never hears of waits for the reconcile pass's backstop.
   */
  setMembershipChangeListener(listener: MembershipChangeListener | null): void {
    this.membershipListener = listener;
  }

  /**
   * Subscribe `onChange` to changes in control tables (`'CadreControl.Strand'`, …): commits
   * made here and changes replicated into this node's storage alike, on the single-flight
   * schedule `table-change-watch.ts` describes. {@link close} disposes every subscription
   * still live before it drains the write queue.
   */
  watchTables(tables: readonly string[], onChange: () => Promise<void>, options: TableChangeWatchOptions): TableChangeWatch {
    this.ensureInitialized();
    return this.tableWatches.watch(this.db!, tables, onChange, options);
  }

  /**
   * Wire (or clear, with null) the single listener notified after every committed
   * guarded-table delete. Same ownership contract as
   * {@link setMembershipChangeListener}: one CadreNode, one listener, a second
   * call replaces the first.
   */
  setGuardedDeleteListener(listener: GuardedDeleteListener | null): void {
    this.guardedDeleteListener = listener;
  }

  /**
   * Wire (or clear, with null) the single listener notified when {@link lockedWithRetry}
   * ABANDONS a control write. Same ownership contract as
   * {@link setMembershipChangeListener}: one CadreNode, wired in `start()` and cleared on
   * teardown, and a second call replaces the first rather than fanning out.
   *
   * Covers every write that reaches the funnel, foreground and background alike. A
   * foreground caller also sees the rethrown error; a background one often does not, which
   * is the whole reason this exists.
   */
  setControlWriteAbandonedListener(listener: ControlWriteAbandonedListener | null): void {
    this.controlWriteAbandonedListener = listener;
  }

  /**
   * Run a membership-relevant mutation and notify the membership listener once it has
   * COMMITTED.
   *
   * Covers every write that can change who is a member or an owner: EVERY `CadrePeer`
   * writer, with one documented exception ({@link updateSelfPeerRecord}, which cannot
   * change the snapshot), the `OwnerKey` writers ({@link insertOwnerKeyVouched},
   * {@link deleteOwnerKey}), the invitation redemption ({@link redeemCadreInvite}), which
   * seats both, and the owner-grant redemption ({@link redeemOwnerGrant}). That is what
   * makes the party-membership snapshot refresh automatic
   * rather than a caller obligation. The name predates the `OwnerKey` writers. A
   * writer necessarily holds the target node's ControlDatabase (the `SeedBootstrapService`'s
   * event callbacks are NOT a viable seam: the temp service `CadreNode.applySeed`
   * builds, and services constructed outside `CadreNode` entirely, never get
   * callbacks wired), so this is the one point on the write path that cannot be bypassed.
   *
   * `body` owns its own transaction if it needs one and must COMMIT before returning, so
   * the notification never makes the listener read uncommitted state. A throwing `body`
   * propagates and does NOT notify: nothing changed.
   *
   * That contract is enforced, not merely documented — see {@link assertCommitBoundary}.
   *
   * Runs under {@link withWriteLock}, notification included: with the lock held through
   * the notify, no other local writer can have a transaction open while the listener
   * reads, so the listener always sees exactly the committed state it was told about.
   * The listener itself only READS (it re-materializes the membership snapshot) — a
   * listener that wrote through a locked method would deadlock.
   *
   * Reaches the lock through {@link lockedWithRetry}, so after a transient cluster
   * failure the WHOLE locked body re-runs — `body` must be atomic and re-runnable (the
   * contract on {@link withWriteLock}). The notify sits after a successful `body` inside
   * the same attempt and a throwing attempt never reaches it, so a retried mutation
   * still notifies exactly once: on the attempt that commits, and not at all on
   * exhaustion.
   *
   * @param reason - Label for the log line only (e.g. `'peer-insert'`).
   * @param policy - The retry policy, default unless the body has earned a wider one: the three
   *   `CadrePeer` writers whose bodies re-read the row and decide inside pass
   *   `LOST_UPDATE_RETRY_POLICY` (its `NOTE:` names them and the rule), and
   *   {@link deleteOwnerKey} passes `OWNER_REMOVAL_RETRY_POLICY`.
   */
  async mutateCadrePeer<T>(
    reason: string,
    body: () => Promise<T>,
    policy: ControlWriteRetryOptions = {},
    options?: ControlWriteOptions
  ): Promise<T> {
    this.ensureInitialized();
    return this.lockedWithRetry(async () => {
      this.assertCommitBoundary(reason, 'on entry to');
      const result = await body();
      this.assertCommitBoundary(reason, 'on return from');
      await this.notifyMembershipChanged(reason);
      return result;
    }, policy, reason, options);
  }

  /**
   * Run one local write under the database-wide write lock, serializing it against
   * every other local writer on this ControlDatabase.
   *
   * Quereus tracks transaction state per `Database` (`getAutocommit()`), and a write
   * statement's implicit transaction stays open across the awaits inside `exec`. Two
   * local writers interleaving mid-statement therefore either trip
   * {@link assertCommitBoundary} (any `CadrePeer` path) or silently join each other's
   * open transaction — a torn commit if either side rolls back. This lock closes that
   * class: every public write method of this class runs its statement(s) under it, and
   * `SeedBootstrapService` reaches it through {@link execWrite} rather than touching the
   * `Database` directly, so it is covered too. The race is
   * real, not theoretical: the background self-record publish when a sibling becomes
   * reachable (`CadreNode.drainPendingControlReplication` → `registerSelf`) collided with
   * a foreground `authorizePeer` — both `CadrePeer` inserts — and tripped the boundary
   * assert.
   *
   * Reads are deliberately not locked: they take no transaction of their own, and
   * serializing them here would let a listener that reads during a notify (see
   * {@link mutateCadrePeer}) deadlock. The lock is NOT re-entrant — a locked writer's
   * body must never call another locked public method; the private bodies it composes
   * ({@link deleteGuardedRow}, {@link inTransaction}) stay bare for exactly that reason.
   *
   * NOTE: re-entry fails SILENTLY and PERMANENTLY. A locked body that calls another
   * locked public method (including a {@link mutateCadrePeer} body, which runs an
   * arbitrary caller-supplied callback) queues behind its own tail and never resolves —
   * no error, and it strands the whole write queue, not only that call. There is no
   * cheap fail-fast: a "held" flag cannot tell re-entry from a legitimately queued
   * concurrent writer. Compose bare private bodies instead.
   *
   * A locked body must also be ATOMIC and RE-RUNNABLE: the public write surface reaches
   * this lock through {@link lockedWithRetry}, which re-runs the WHOLE body after a
   * transient cluster failure. Atomic holds for every body today — one statement, or
   * wrapped in {@link inTransaction} — so a failed attempt leaves nothing half-applied;
   * re-runnable means a retry re-runs the body's reads too, which is what makes it safe.
   * Signatures and stamp ids minted OUTSIDE the body are deliberately NOT re-minted per
   * attempt: a retry re-presents the exact signed message the first attempt presented.
   * A body opted into `LOST_UPDATE_RETRY_POLICY` is the exception, and must mint INSIDE:
   * its re-run is a re-decision over a row another writer changed, not a re-presentation of
   * the same write, so its read of the row, its decision and its signature all run in the
   * body ({@link updateSelfPeerRecord}, {@link reauthorizeCadrePeer}, {@link deleteGuardedRow}
   * under {@link deleteCadrePeer}, {@link removeMachine}).
   */
  async withWriteLock<T>(fn: () => Promise<T>, { actionIds = [] }: ControlWriteOptions = {}): Promise<T> {
    // Chain behind the current tail regardless of how it settled, then park a
    // swallowed copy as the new tail so one failed write never poisons the queue.
    const body = () => this.runWriteBody(fn, actionIds);
    const run = this.writeQueue.then(body, body);
    this.writeQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * Run one locked body, counted in {@link runningWriteBodies} from the moment it takes
   * the lock until it settles — so an unlocked read routes around it even while its
   * first statement is still waiting for the database's exec mutex, before
   * `getAutocommit()` can show it (see {@link readRowsOnce}). Its commits count toward `actionIds`.
   */
  private async runWriteBody<T>(fn: () => Promise<T>, actionIds: readonly string[]): Promise<T> {
    this.runningWriteBodies++;
    this.currentActions = actionIds;
    try {
      return await fn();
    } finally {
      this.currentActions = [];
      this.runningWriteBodies--;
    }
  }

  /**
   * {@link withWriteLock} plus the bounded transient-failure retry
   * ({@link retryControlWrite}) — the wrapper the whole public write surface goes
   * through, so a control write that failed because the cluster cohort did not answer is
   * re-presented a moment later instead of surfacing to ~19 callers that are not
   * uniformly written to retry.
   *
   * The retry wraps the LOCK, it does not live inside it: each attempt takes and
   * releases the lock, and the backoff sleeps with NO lock held, so a write parked in
   * backoff never stalls the other local writers queued behind it. Safe because every
   * locked body is atomic and re-runnable (the contract on {@link withWriteLock}).
   *
   * Also carries {@link applyControlSchema}'s distributed DDL, the one caller that runs BEFORE
   * `initialized` is set — so it reaches this method directly rather than through
   * {@link execWrite}, whose {@link ensureInitialized} would reject it. The write queue is
   * necessarily empty at that point, so the lock is uncontended there; it is taken anyway
   * rather than carving out a lockless path.
   *
   * Three policies reach here besides the default: `SCHEMA_INIT_RETRY_POLICY` from that one
   * call site, `OWNER_REMOVAL_RETRY_POLICY` from {@link deleteOwnerKey}, and `LOST_UPDATE_RETRY_POLICY` from the `CadrePeer` writers that re-read the
   * row inside their body ({@link updateSelfPeerRecord} directly; {@link reauthorizeCadrePeer},
   * {@link deleteCadrePeer} and {@link removeMachine} through {@link mutateCadrePeer}'s
   * policy parameter). Everything else takes the default, whose classifier and attempt count
   * are unchanged by those call sites existing.
   *
   * `label` names the operation in this loop's debug lines and nothing else
   * ({@link ControlWriteRetryOptions.label}). Every call site in this class supplies one:
   * several writes retry CONCURRENTLY in a real party, so an unlabelled line cannot be
   * attributed to a write — keep new call sites labelled. It is also the only thing that
   * attributes an abandonment reported through {@link setControlWriteAbandonedListener}.
   *
   * The abandonment observer lands LAST, after both the policy and the spec-injected
   * pacing, so this class's single listener is the one seam for it — a caller that
   * smuggled its own in through `policy` would be displaced here rather than fanning out.
   */
  private lockedWithRetry<T>(fn: () => Promise<T>, policy: ControlWriteRetryOptions = {}, label?: string, options?: ControlWriteOptions): Promise<T> {
    // The label lands LAST so a call site's own name survives both the policy and the
    // spec-injected pacing; it changes log attribution only, never behaviour.
    return retryControlWrite(
      () => this.withWriteLock(fn, options),
      {
        ...policy,
        ...this.controlWriteRetryPacing,
        ...(label !== undefined ? { label } : {}),
        // Read through the field, not captured: a listener wired (or cleared) while a write
        // is already in backoff still governs that write's abandonment.
        onAbandon: (abandonment) => this.controlWriteAbandonedListener?.(abandonment)
      }
    );
  }

  /**
   * One-statement local write, serialized by {@link withWriteLock} and retried on a
   * transient cluster failure via {@link lockedWithRetry}. Prefer this over a bare
   * `getDatabase().exec` so a new writer cannot forget the lock — the hazard
   * {@link assertCommitBoundary} can only catch after the fact.
   *
   * Public so `SeedBootstrapService`'s direct `CadrePeer`/`DeviceToken` SQL writes go
   * through the same seam. Must NOT be called from inside an already-locked body (the
   * lock is not re-entrant); such a caller uses a bare `getDatabase().exec` instead.
   *
   * `label` names the write in the retry loop's debug lines (see {@link lockedWithRetry});
   * optional only because it is log-only, but every caller in this repo passes one.
   */
  execWrite(sql: string, params?: SqlParameters, label?: string, options?: ControlWriteOptions): Promise<void> {
    this.ensureInitialized();
    return this.lockedWithRetry(() => this.db!.exec(sql, params), {}, label, options);
  }

  /**
   * Throw unless the database sits at a committed boundary — `getAutocommit()` is false
   * exactly while a transaction is open.
   *
   * Both ends of a {@link mutateCadrePeer} body are checked, because either open
   * transaction would notify a listener that then reads PRE-commit state and materializes
   * a membership snapshot silently missing the write it was told about:
   *
   * - open on entry: the wrapper sits INSIDE an enclosing transaction and must be moved
   *   out to enclose that outer commit.
   * - open on return: the body opened a transaction and never committed it.
   *
   * Neither is reachable from today's callers, so this is a fail-fast guard on a future
   * mistake rather than a live code path.
   *
   * NOTE: `getAutocommit()` reports the whole `Database`, not this call. Local writers
   * serialize through {@link withWriteLock}, so with every writer locked this can only
   * trip on the two misuses above. A writer that bypasses the lock (a new method that
   * forgets it, or raw `getDatabase().exec` outside a locked wrapper) re-opens the
   * concurrent-writer window, and this assert is what catches it — it throws instead of
   * silently joining the other write's transaction.
   */
  private assertCommitBoundary(reason: string, where: string): void {
    if (this.db!.getAutocommit()) {
      return;
    }
    throw new Error(
      `mutateCadrePeer(${reason}): a transaction is open ${where} the mutation body — a ` +
      'membership write must commit before the membership listener runs; move the ' +
      'mutateCadrePeer wrapper out to enclose the commit'
    );
  }

  /**
   * Best-effort notify. A listener that throws is logged and swallowed: the write has
   * already committed, and it must never be reported as failed because a downstream
   * snapshot refresh did. A null listener (no `CadreNode` attached — e.g. the service
   * unit tests drive a bare control DB) is a silent no-op.
   */
  private async notifyMembershipChanged(reason: string): Promise<void> {
    if (!this.membershipListener) {
      return;
    }
    try {
      await this.membershipListener(reason);
    } catch (error) {
      log('Membership change listener failed (%s): %s', reason, error);
    }
  }

  /**
   * Insert an owner-signed `FormationInvite` (open invitation token).
   *
   * The invite is the on-network record that later authorizes an
   * owner-signature-FREE `Strand` creation: an invited cadre peer redeems it
   * by inserting a matching `FormationUsage` row (see {@link redeemInvitation}),
   * which satisfies the consent branch of `Strand.AuthorizedInsert`.
   *
   * Like {@link insertStrand}/{@link insertValidationKey}, the owner signs the
   * canonical row-bound authorization message (see {@link buildAuthorizationMessage})
   * over (Token, sAppId, ExpiresAt, TotalUses, ValidationUrl, StrandId, StampId) — NOT a
   * bare stamp — so the signature is bound to this invite's contents and cannot be
   * transplanted onto an attacker-chosen row. The StampId is persisted as a unique
   * column for single-use anti-replay. `FormationInvite.AuthorizedInsert` gates insert
   * over an `'add'`-tagged digest; deletes verify a DISTINCT `'remove'`-tagged digest
   * (`AuthorizedDelete`), so this insert approval can never be replayed as a revocation.
   *
   * `StrandId` binds the invite to a pre-existing host strand (provision-then-record):
   * when set, a responder redeeming this token records a `FormationUsage` against that
   * strand and returns it (see {@link ControlFormationUsageRecorder.resolveStrand}); a
   * null `StrandId` (the default) takes the unbound responder-provisions path: the
   * responder provisions a fresh open strand and atomically records its one consent row.
   * Like ValidationUrl it is a nullable bound field, signed as `''` when absent.
   *
   * The ExpiresAt and TotalUses message fields must byte-match what the (auto-deferred,
   * because it has a subquery) CHECK sees AFTER column coercion: TotalUses becomes a
   * decimal string (`String(totalUses)` ⇔ `cast(new.TotalUses as text)`) and ExpiresAt
   * becomes the engine's canonical `PlainDateTime` string — sourced here from
   * {@link canonicalDatetime} (a `select datetime(?)` round-trip) rather than a hand-rolled
   * ISO formatter, so signer and verifier agree exactly. A null ExpiresAt / TotalUses /
   * ValidationUrl signs as `''`, matching the schema's `coalesce(..., '')`.
   *
   * @param token - Invitation token (the `FormationInvite` primary key)
   * @param sAppId - The sApp a redeemed strand will use
   * @param ownerKey - Public key of the authorizing owner
   * @param signMessage - ed25519-signs the raw message bytes (no pre-hash),
   *   returning a base64url signature — the same callback shape {@link insertStrand} uses
   * @param options - Optional `expiresAtMs` (epoch ms), `totalUses`, `validationUrl`,
   *   `strandId` (bind to a pre-existing host strand for provision-then-record)
   * @param write - The actions the row's commit counts toward
   */
  async insertFormationInvite(
    token: string,
    sAppId: string,
    ownerKey: string,
    signMessage: ControlSign,
    options: { expiresAtMs?: number; totalUses?: number; validationUrl?: string; strandId?: string } = {},
    write?: ControlWriteOptions
  ): Promise<void> {
    this.ensureInitialized();
    log('Inserting formation invite: tag=%s', secretTag(token));
    const insert = await this.signFormationInviteInsert(token, sAppId, ownerKey, signMessage, options);
    await this.execWrite(insert.sql, insert.params, 'formation-invite-insert', write);
    log('Formation invite inserted: tag=%s', secretTag(token));
  }

  /**
   * The stamped, owner-signed `FormationInvite` insert that {@link insertFormationInvite} and
   * {@link insertFoundingRows} run. Reads the engine once, for the canonical `ExpiresAt`.
   */
  private async signFormationInviteInsert(
    token: string,
    sAppId: string,
    ownerKey: string,
    signMessage: ControlSign,
    options: { expiresAtMs?: number; totalUses?: number; validationUrl?: string; strandId?: string }
  ): Promise<SignedInsert> {
    const stampId = generateStampId(this.config.libp2pNode.peerId.toString());

    // Build each bound field exactly as the deferred CHECK sees it post-coercion:
    //   - ExpiresAt: engine-canonical datetime string (or '' when absent), sourced from
    //     the engine so it byte-matches the column's stored/coerced form.
    //   - TotalUses: decimal string via String(...) (⇔ cast(new.TotalUses as text)), '' when absent.
    //   - ValidationUrl: the url or '' when absent.
    //   - StrandId: the host strand id or '' when absent (text column, no coercion).
    const expiresAtCanonical = options.expiresAtMs == null
      ? null
      : await canonicalDatetime(this.db!, options.expiresAtMs);
    const expiresAtField = expiresAtCanonical ?? '';
    const totalUsesField = options.totalUses == null ? '' : String(options.totalUses);
    const validationUrlField = options.validationUrl ?? '';
    const strandIdField = options.strandId ?? '';

    // Field order MUST match the schema's FormationInvite `AuthorizedInsert` verify:
    // Token, sAppId, ExpiresAt, TotalUses, ValidationUrl, StrandId, StampId.
    const message = buildAuthorizationMessage('CadreControl.FormationInvite', 'add', this.config.partyId, [
      token, sAppId, expiresAtField, totalUsesField, validationUrlField, strandIdField, stampId,
    ]);
    const signature = await signMessage(message);

    // Persist the canonical ExpiresAt string (datetime parse is idempotent on it) so the
    // signed source-of-truth and the stored value are produced once. StampId is a real,
    // unique column (single-use anti-replay), no longer a context value.
    return {
      sql: `
        insert into CadreControl.FormationInvite (Token, sAppId, ExpiresAt, TotalUses, ValidationUrl, StrandId, StampId)
          with context OwnerKey = ?, Signature = ?
          values (?, ?, ?, ?, ?, ?, ?)
      `,
      params: [
        ownerKey, signature,
        token, sAppId,
        expiresAtCanonical,
        options.totalUses ?? null,
        options.validationUrl ?? null,
        options.strandId ?? null,
        stampId,
      ],
    };
  }

  /**
   * Redeem a `FormationInvite` by inserting the `Strand` row and a matching
   * `FormationUsage` row **atomically, in one transaction**.
   *
   * The two CHECK constraints are mutually circular under immediate evaluation:
   * `Strand.AuthorizedInsert`'s consent branch requires a `FormationUsage` row naming
   * this strand's `(Id, StampId)`, while `FormationUsage.StrandExists` requires a
   * `Strand` row matching that same pair — the ONE freshly-minted `strandStampId` below
   * satisfies both, which is what binds the consent record to this specific strand ROW
   * (so a later owner-signed, tombstoned removal cannot be undone by re-inserting the
   * id with a fresh stamp). Both CHECKs contain
   * subqueries, so Quereus auto-defers them to transaction commit — wrapping both
   * inserts in a single explicit `begin … commit` lets both deferred CHECKs see
   * both rows at commit. The strand is authorised WITHOUT an owner signature
   * (the `FormationUsage` branch of `Strand.AuthorizedInsert`) but still gets a fresh,
   * unique `StampId` column to satisfy the not-null/unique anti-replay column.
   *
   * The seated strand is always open (`'o'`) and keyless — the consent branch of
   * `Strand.AuthorizedInsert` accepts nothing else, the invite must be UNBOUND
   * (`FormationInvite.StrandId` null; a bound invite's host strand is owner-provisioned
   * and only ever record-only, see {@link recordFormationUsage}), and a given strand id
   * may be consent-seated once, EVER: after an owner-signed removal, re-joining that id
   * takes an owner re-seat ({@link insertStrand}) plus a bound invite, never another
   * redemption.
   *
   * The usage row is keyed by the joiner's own nonce (`UsageStampId` is the primary key), so
   * concurrent redemptions of one token never contend for a shared row key — there is no
   * lost race to retry and no second trip through the approval hook. The invite's seat
   * budget is checked by COUNT ({@link assertSeatRemains}) inside the write lock, ahead of
   * the write, so a spent invite is refused by name (`InvitationExhaustedError`) instead of
   * as the schema cap clause's generic `Authorized` CHECK failure.
   */
  async redeemInvitation(params: {
    token: string;
    strandId: string;
    /** The joining peer's own ed25519 public key. Required: it is inside BOTH signed digests (see {@link formationVouchMessage} / {@link formationConsentMessage}). */
    peerKey: string;
    disclosure?: string;
    /** Single-use nonce for this redemption, minted by the JOINER; both signed digests cover it. */
    usageStampId: string;
    /** The joiner's signature over the `'consent'` digest — verified by the `PeerConsented` CHECK. */
    peerSignature: string;
    nowMs?: number;
    validationKey?: string;
    validationSignature?: string;
    /**
     * Aborted when the caller has given up. Checked once PER ATTEMPT, inside the write lock,
     * before that attempt's transaction is opened — never between the two inserts — throwing
     * {@link FormationAbortedError} with the invite unspent.
     */
    signal?: AbortSignal;
    /**
     * The invite's seat budget, when the caller already has it in hand (e.g. it already read
     * the `FormationInvite` row to get here). Passed through to {@link assertSeatRemains} so
     * the seat check needs no extra read. `undefined` falls back to a fresh
     * {@link queryFormationInvite} read; `null` means "no invite row" / unlimited.
     */
    totalUses?: number | null;
  }): Promise<FormationUsageResult> {
    this.ensureInitialized();
    const {
      token, strandId, disclosure = '',
      peerKey, peerSignature, usageStampId,
      nowMs, validationKey, validationSignature, signal, totalUses,
    } = params;
    log('Redeeming invitation tag=%s -> strand %s', secretTag(token), strandId);

    const localPeerId = this.config.libp2pNode.peerId.toString();
    // A failed attempt rolls its whole transaction back, so nothing was ever persisted under
    // this stamp, and it is deliberately not part of the approver's signed digest.
    const strandStampId = generateStampId(localPeerId);

    // Ordering inside the locked body is contractual: the abort check, then the seat check,
    // then the write — FormationAbortedError may only ever be thrown before the write is
    // issued, and a transient-failure retry (lockedWithRetry re-runs the whole body) must
    // re-check both before re-presenting the write.
    await this.lockedWithRetry(async () => {
      // Inside the lock: a write still parked behind another writer when the caller's
      // budget expired is abandoned rather than executed.
      if (signal?.aborted) {
        throw new FormationAbortedError(token, 'redemption');
      }
      await this.assertSeatRemains(token, totalUses);
      await this.inTransaction('redemption', async () => {
        // 1. Strand row — authorised by the FormationUsage branch (no owner sig),
        //    still carrying a fresh unique StampId for the anti-replay column.
        //    Hard-coded open + keyless + explicit null founder columns: the
        //    consent branch admits no other shape (no signature means no
        //    trustworthy founder machine to record — see the schema's comment).
        await this.db!.exec(`
          insert into CadreControl.Strand (Id, Type, MemberPrivateKey, StampId, FounderOwnerKey, FounderPeerId)
            with context OwnerKey = null, Signature = null
            values (?, 'o', null, ?, null, null)
        `, [strandId, strandStampId]);

        // 2. FormationUsage row — authorised by the matching FormationInvite, and
        //    carrying the strand's stamp so it authorizes THIS row and no other.
        await this.execFormationUsageInsert({
          token, usageStampId, disclosure, strandId, strandStampId,
          peerKey, peerSignature, nowMs: nowMs ?? Date.now(),
          validationKey: validationKey ?? null, validationSignature: validationSignature ?? null,
        });
      });
    }, {}, 'formation-usage');

    log('Redeemed invitation tag=%s -> strand %s (stamp %s)', secretTag(token), strandId, usageStampId);
    return { usageStampId };
  }

  /**
   * Record a `FormationUsage` against an **already-existing** `Strand` (no strand
   * insert). This is the redemption path when the strand was provisioned
   * separately (e.g. owner-signed) and the consent record is added after the
   * fact: the single insert auto-commits, and the deferred `StrandExists` CHECK
   * is satisfied by the pre-existing committed strand row. Echoes back the
   * redemption's `usageStampId` (the row's primary key).
   *
   * Use {@link redeemInvitation} instead when the strand must be created by
   * consent atomically with the usage.
   *
   * The strand's live `StampId` is written onto the usage row:
   * `FormationUsage.StrandExists` matches the (id, stamp) PAIR, and
   * `Strand.AuthorizedInsert`'s consent branch reads the same pair back, so a consent
   * record authorizes exactly the strand ROW it was recorded against. A caller that already
   * read the stamp passes it (`strandStampId`); otherwise it is read here first, and a
   * missing strand THROWS {@link MissingHostStrandError} rather than being left to the
   * deferred `StrandExists` CHECK.
   *
   * The row is keyed by the joiner's own nonce (`UsageStampId` is the primary key), so this
   * path — the one production actually races on (a bound invite published by `cadre-web` /
   * `cadre-phone` is always record-only) — never contends with another redemption for a
   * shared row key: there is no lost race to retry and no second trip through the approval
   * hook. The invite's seat budget is checked by COUNT ({@link assertSeatRemains}) inside
   * the write lock, ahead of the write.
   */
  async recordFormationUsage(params: {
    token: string;
    strandId: string;
    /** The joining peer's own ed25519 public key. Required: it is inside BOTH signed digests (see {@link formationVouchMessage} / {@link formationConsentMessage}). */
    peerKey: string;
    disclosure?: string;
    /** Single-use nonce for this redemption, minted by the JOINER; both signed digests cover it. */
    usageStampId: string;
    /** The joiner's signature over the `'consent'` digest — verified by the `PeerConsented` CHECK. */
    peerSignature: string;
    nowMs?: number;
    validationKey?: string;
    validationSignature?: string;
    /**
     * Aborted when the caller has given up. Checked inside the write lock, before the insert
     * is issued, throwing {@link FormationAbortedError} with the invite unspent. Never
     * checked once the insert has been issued.
     */
    signal?: AbortSignal;
    /**
     * The invite's seat budget, when the caller already has it in hand (e.g. it already read
     * the `FormationInvite` row to get here). Passed through to {@link assertSeatRemains} so
     * the seat check needs no extra read. `undefined` falls back to a fresh
     * {@link queryFormationInvite} read; `null` means "no invite row" / unlimited.
     */
    totalUses?: number | null;
    /**
     * The host strand's `StampId`, when the caller already read the row
     * ({@link queryStrandWithStamp}); `undefined` reads it here. A stamp is fixed for the life
     * of its row, so one read earlier is the stamp `StrandExists` compares, unless the row was
     * removed (and re-seated) in between, which that CHECK refuses at commit.
     */
    strandStampId?: string;
  }): Promise<FormationUsageResult> {
    this.ensureInitialized();
    const {
      token, strandId, disclosure = '',
      peerKey, peerSignature, usageStampId, nowMs, validationKey, validationSignature, signal,
      totalUses,
    } = params;

    // The host strand is pre-existing and owner-signed; its stamp names the strand ROW the
    // consent record authorizes.
    const strandStampId = params.strandStampId ?? await this.queryStrandStampId(strandId);
    if (strandStampId === null) {
      throw new MissingHostStrandError(strandId, token);
    }

    // Ordering inside the locked body is contractual — abort check, seat check, write — see
    // the matching note in redeemInvitation.
    await this.lockedWithRetry(async () => {
      if (signal?.aborted) {
        throw new FormationAbortedError(token, 'usage recording');
      }
      await this.assertSeatRemains(token, totalUses);
      await this.execFormationUsageInsert({
        token, usageStampId, disclosure, strandId, strandStampId,
        peerKey, peerSignature, nowMs: nowMs ?? Date.now(),
        validationKey: validationKey ?? null, validationSignature: validationSignature ?? null,
      });
    }, {}, 'formation-usage');

    log('Recorded formation usage: token tag=%s strand=%s (stamp %s)', secretTag(token), strandId, usageStampId);
    return { usageStampId };
  }

  /**
   * Refuse a redemption that would consume a seat the invite does not have.
   *
   * The schema's count-based cap clause (`FormationUsage.Authorized`) refuses an over-limit
   * write at the database anyway — but it fails as a generic `CHECK constraint failed:
   * Authorized`, which the formation manager answers `'token-unknown'`, sending the joiner to
   * the next machine. Catching it here as {@link InvitationExhaustedError} lets the joiner be
   * told the invitation is spent instead of being sent around a loop that can never close. Runs inside the write lock, so on a
   * same-node race the loser reads the winner's committed row and is refused by name.
   *
   * `knownTotalUses` lets a caller that already read the `FormationInvite` row (both
   * production callers in `ControlFormationUsageRecorder` do) skip a second read on the common,
   * non-racing path. `undefined` falls back to a fresh read here.
   *
   * NOTE: a passed-in budget is a value read BEFORE the write lock (and, for a validating
   * invite, before an outbound approval call). Safe today because `FormationInvite` is
   * insert/delete only (its `Immutable` constraint), so the only way to stale it is an owner
   * revoking the token and re-issuing it with MORE seats mid-redemption; if invites ever gain
   * an update path, drop the parameter and read here instead.
   */
  private async assertSeatRemains(
    token: string,
    knownTotalUses: number | null | undefined,
  ): Promise<void> {
    // A missing invite is left to `Authorized` — it is not an exhaustion, and the CHECK's
    // rejection is already the right, non-retryable answer for it. That fallback is also what
    // makes this read's failure mode safe: it is a full-primary-key point lookup
    // (`FormationInvite where Token = ?`), the shape whose reliability on a networked strand
    // is still open (tracked by `debt-composite-pk-point-lookup-unreliable-untracked`). A
    // spurious empty result only costs the attempt its NAMED exhaustion error, reverting it to
    // today's generic `Authorized` refusal — never a seat the invite does not have.
    // Both reads pass retry: false — assertSeatRemains only ever runs inside the locked
    // write bodies of redeemInvitation / recordFormationUsage, where a read retrying its
    // own backoff would sleep holding the write lock and the write funnel re-runs these
    // reads anyway (see the NOTE on readRows).
    const totalUses = knownTotalUses !== undefined
      ? knownTotalUses
      : (await this.queryFormationInvite(token, false))?.totalUses ?? null;
    if (totalUses == null) {
      return;
    }
    const used = await this.countFormationUsage(token, false);
    if (used >= totalUses) {
      throw new InvitationExhaustedError(token, used, totalUses);
    }
  }

  /** Parameterised `FormationUsage` insert shared by redeem + record paths. */
  private async execFormationUsageInsert(opts: {
    token: string;
    /** Single-use nonce bound into the approver's signed digest; the row's primary key, so one approval spends once. */
    usageStampId: string;
    disclosure: string;
    strandId: string;
    /** The live `Strand.StampId` this consent record authorizes (`StrandExists` matches the pair). */
    strandStampId: string;
    peerKey: string;
    peerSignature: string;
    nowMs: number;
    validationKey: string | null;
    validationSignature: string | null;
  }): Promise<void> {
    // Derive `context.Now` through the same `canonicalDatetime` transform that
    // produced the stored `ExpiresAt`, so the deferred CHECK's `FI.ExpiresAt >
    // context.Now` compares two byte-identical engine-`datetime` strings. The
    // previous `new Date(nowMs).toISOString()` form differed only by a trailing
    // `.000Z` (the engine `datetime()` separator is `T`, not a space), which never
    // flipped the strict `>` against a second-granular `ExpiresAt` — so this is a
    // robustness/consistency change, matching the strand layer's `consumeInvite`,
    // not a fix for an observable mis-ordering.
    const nowCanonical = await canonicalDatetime(this.db!, opts.nowMs);
    await this.db!.exec(`
      insert into CadreControl.FormationUsage (Token, UsageStampId, PeerKey, PeerSig, Disclosure, StrandId, StrandStampId)
        with context Now = ?, ValidationKey = ?, ValidationSignature = ?
        values (?, ?, ?, ?, ?, ?, ?)
    `, [
      nowCanonical, opts.validationKey, opts.validationSignature,
      opts.token, opts.usageStampId, opts.peerKey,
      opts.peerSignature, opts.disclosure, opts.strandId, opts.strandStampId,
    ]);
  }

  /**
   * Read a `FormationInvite` row by token, or null when absent. `expiresAtMs` is
   * the parsed epoch-ms of the stored `datetime` (null when the invite never
   * expires); the caller compares it against the wall clock for freshness.
   *
   * `retry: false` is passed only by {@link assertSeatRemains}, which runs INSIDE a
   * locked write body — same per-call opt-out, and for the same reason, as
   * {@link queryStampId}'s. Every unlocked caller keeps the default retried path.
   */
  async queryFormationInvite(token: string, retry = true): Promise<FormationInviteRow | null> {
    this.ensureInitialized();
    const rows = await this.readRows(`${FORMATION_INVITE_SELECT_SQL} where Token = ?`, [token], 'formation-invite', retry);
    return rows.length === 0 ? null : formationInviteRowOf(rows[0]!);
  }

  /**
   * Every `FormationInvite` row, expired and spent ones included, in the shape
   * {@link queryFormationInvite} returns one. Read by a strand move
   * (`exportStrandBundle`), which decides per row what is still redeemable.
   */
  async queryFormationInvites(): Promise<FormationInviteRow[]> {
    this.ensureInitialized();
    const rows = await this.readRows(FORMATION_INVITE_SELECT_SQL, undefined, 'formation-invites');
    return rows.map(formationInviteRowOf);
  }

  /**
   * Count `FormationUsage` rows recorded against a token (uses consumed so far).
   *
   * Served by a seek through the `FormationUsageByToken` index rather than a full scan of
   * the table, which is append-only and grows for the life of the party.
   *
   * This read is NOT the seat cap. The authoritative cap is the deferred `Authorized` CHECK
   * in `schemas/control.qsql` — `FI.TotalUses > (select count(1) from
   * committed.FormationUsage U where U.Token = new.Token)` — evaluated by the validating
   * cohort against the committed snapshot at commit time. Every caller of this method is a
   * permissive PRE-check that runs ahead of it, and a transiently short read costs each of
   * them only a worse outcome for the ATTEMPT, never a seat the invitation did not pay for:
   * {@link assertSeatRemains} loses its named exhaustion error and falls back to the CHECK's
   * generic refusal; `ControlFormationUsageRecorder.readToken` reports a seat free and lets
   * the redemption proceed to the CHECK, which decides; {@link hasOutstandingFormationInvite}
   * holds the stranger-admission door open slightly longer.
   *
   * NOTE: index convergence still gates the cap — just at the CHECK, not here, since the
   * CHECK's own count is served by the same `FormationUsageByToken` index. That convergence
   * failed from 2026-08-04 to 2026-08-25: a descent on a second machine returned only the
   * rows that machine had written, and the index was removed until the engine was fixed
   * upstream (re-measured 2026-09-17, `complete/restore-formation-usage-token-index`). The
   * live guard is the integration-tests scenario `strand-formation-concurrent-redemption`,
   * which asserts both machines' views of a raced redemption. If it fails on BOTH views
   * again, index convergence has regressed — fix the engine or take this read off the index,
   * and do not weaken that scenario's assertions to get a green run. A failure on ONE view is
   * NOT automatically that scenario being slow: one-way convergence lag, and the 2026-08 defect
   * itself, both present that way whenever only the sibling node wrote the rows. What separates
   * them is the failure message, which prints both nodes' rows and counts — a sibling holding
   * rows the failing view is missing is a convergence problem, not a slow run.
   *
   * `retry: false` is passed only by {@link assertSeatRemains}, which runs INSIDE a
   * locked write body — same per-call opt-out, and for the same reason, as
   * {@link queryStampId}'s. Every unlocked caller keeps the default retried path.
   */
  async countFormationUsage(token: string, retry = true): Promise<number> {
    this.ensureInitialized();
    const sql = 'select count(1) as Count from CadreControl.FormationUsage where Token = ?';
    for (const row of await this.readRows(sql, [token], 'formation-usage-count', retry)) {
      return (row.Count as number) ?? 0;
    }
    return 0;
  }

  /**
   * Is any `FormationInvite` row still redeemable — unexpired AND with usage
   * below its `TotalUses`? A null `ExpiresAt` never expires and a null
   * `TotalUses` is unlimited, matching the per-token semantics of `classifyTokenRead`
   * (`formation-token.ts`).
   *
   * Answers the control-network connection gate's coarse "does this node expect
   * a stranger?" question, which has no token to ask about. The expiry
   * comparison is `expiresAtMs <= now` — identical to `isInviteExpired`'s — so an
   * invite the formation handler would reject can never hold the gate open.
   *
   * The scan is deliberately not pushed into SQL: nothing else here compares a
   * stored `datetime` with an inequality, so the parse stays in JS via the
   * shared {@link parseNullableStoredDatetimeMs}. Only invites that are
   * unexpired AND use-metered cost a {@link countFormationUsage} read, and an
   * unlimited-use invite anywhere in the scan short-circuits all of them.
   */
  async hasOutstandingFormationInvite(nowMs: number = Date.now()): Promise<boolean> {
    this.ensureInitialized();
    // NOTE: scans every FormationInvite row (expired ones included) on the
    // stranger path of an inbound connection. Cadre-scale invite counts make
    // that free today; if a long-lived cadre accumulates thousands of expired
    // invites and inbound upgrades slow down, add an expiry-ordered index or
    // prune redeemed/expired rows.
    const metered: Array<{ token: string; totalUses: number }> = [];
    let unlimitedOutstanding = false;
    for (const row of await this.readRows(
      'select Token, ExpiresAt, TotalUses from CadreControl.FormationInvite',
      undefined,
      'outstanding-invites'
    )) {
      const expiresAtMs = parseNullableStoredDatetimeMs(row.ExpiresAt as string | number | null);
      if (expiresAtMs !== null && expiresAtMs <= nowMs) {
        continue;
      }
      const totalUses = (row.TotalUses as number | null) ?? null;
      if (totalUses === null) {
        unlimitedOutstanding = true;
      } else {
        metered.push({ token: row.Token as string, totalUses });
      }
    }
    if (unlimitedOutstanding) {
      return true;
    }
    // NOTE: this loop issues one retried read per metered invite, each carrying its own
    // CONTROL_READ_RETRY_BUDGET_MS, on a path the inbound admission gate awaits under a
    // 2 s FAIL-OPEN deadline — so with N unexpired metered invites the worst case is
    // (1 + N) budgets, not one. Fine while a cadre holds a couple of live invites and
    // transient read failures are rare; if a party ever keeps many metered invites open,
    // give this whole method one shared deadline rather than raising the per-read budget.
    for (const invite of metered) {
      if (await this.countFormationUsage(invite.token) < invite.totalUses) {
        return true;
      }
    }
    return false;
  }

  // ── Cadre invitations (CadreInvite / CadreInviteUsage) ─────────────────────────────────

  /**
   * Mint and insert an owner-signed `CadreInvite`: an invitation to join THIS cadre that any
   * member machine can later redeem on the owner's behalf ({@link redeemCadreInvite}).
   *
   * The owner signs the whole row ({@link cadreInviteAddMessage}) — `ExpiresAt` through
   * {@link canonicalDatetime} so the signed segment byte-matches the stored `datetime`, as
   * {@link insertFormationInvite} does — and the stored `IssuerKey`/`IssuerSig` are pinned to
   * that signer by `CadreInvite.AuthorizedInsert`. The signature is part of the row because
   * the row travels: the returned {@link CadreInviteRow} is what the invitation bundle
   * carries to the holder, and {@link seatCadreInvite} re-inserts it verbatim on a member
   * that has not received it by replication.
   *
   * `key` is the invitation's ed25519 PUBLIC key; the caller minted the pair and hands the
   * private half to the invitee out of band. It is never stored here (`Strand.Invite` has the
   * same shape).
   *
   * @returns the row as stored, `expiresAt` in its canonical form
   */
  async insertCadreInvite(invite: CadreInviteFields, ownerKey: string, signMessage: ControlSign): Promise<CadreInviteRow> {
    const row = await this.signCadreInvite(invite, ownerKey, signMessage);
    await this.lockedWithRetry(() => this.execCadreInviteInsert(row), {}, 'cadre-invite-insert');
    log('Cadre invitation inserted: %s (peer=%s)', row.key, row.peerId ?? 'any');
    return row;
  }

  /**
   * Build and owner-sign a `CadreInvite` row WITHOUT inserting it: the signing half of
   * {@link insertCadreInvite}, which `CadreNode.joinWithOwnerGrant` uses alone for the
   * invitation a node issues to itself, since a store that holds no `OwnerKey` row for the
   * issuer would refuse the local insert and the row is seated at a member from the bundle
   * instead. `ExpiresAt` is canonicalized by this database's engine, which is a format, not a
   * store, so the row reads the same wherever it is seated.
   */
  async signCadreInvite(invite: CadreInviteFields, ownerKey: string, signMessage: ControlSign): Promise<CadreInviteRow> {
    this.ensureInitialized();
    const key = requireEd25519PublicKeyB64(invite.key, 'cadre invitation key');
    const signed: CadreInviteSignedFields = {
      key,
      peerId: invite.peerId ?? null,
      expiresAt: invite.expiresAtMs == null ? null : await canonicalDatetime(this.db!, invite.expiresAtMs),
      totalUses: invite.totalUses ?? null,
      stampId: generateStampId(this.config.libp2pNode.peerId.toString()),
    };
    return {
      ...signed,
      issuerKey: ownerKey,
      issuerSig: await signMessage(cadreInviteAddMessage(this.config.partyId, signed)),
    };
  }

  /**
   * Seat an owner-signed `CadreInvite` row received inside an invitation bundle, under its own
   * stored `IssuerKey`/`IssuerSig` as the write context — insert-if-absent, so a member that
   * already holds the row (by replication, or from an earlier redemption attempt) is a no-op,
   * and so is one whose insert the cohort refuses because a member there holds it.
   *
   * @returns `true` when this call inserted the row, `false` when it was already present.
   * @throws {CadreInviteIssuerUnknownError} when `CadreInvite.AuthorizedInsert` refuses it: the
   *   issuer is not an owner on this node (not replicated yet, or removed), or the signature does
   *   not verify. {@link IssuedRowNotHereYetError} when the cohort holds the row and this node
   *   cannot read it yet. Every other refusal (a withdrawn stamp, `NotRevoked`) propagates as is.
   */
  async seatCadreInvite(row: CadreInviteRow): Promise<boolean> {
    return this.seatIssuedRow('CadreInvite', row.key, () => this.execCadreInviteInsert(row),
      cause => new CadreInviteIssuerUnknownError(row.key, row.issuerKey, { cause }));
  }

  /**
   * Insert-if-absent of an issued row from a bundle's copy, under the write lock: the body of
   * {@link seatCadreInvite} and {@link seatOwnerGrant}. `exec` runs the bare insert under the
   * row's own stored issuer pair.
   *
   * @returns `true` when this call inserted the row, `false` when it was already present —
   *   here, or at the cohort member that refused the insert for holding it
   *   ({@link adoptCohortHeldRow}).
   * @throws `refuse(cause)` when the table's `AuthorizedInsert` refuses the row;
   *   {@link IssuedRowNotHereYetError} when the cohort holds the row and this node still cannot
   *   read it; every other refusal (a withdrawn stamp, `NotRevoked`) propagates as is.
   */
  private async seatIssuedRow(table: IssuedTable, key: string, exec: () => Promise<void>, refuse: (cause: unknown) => Error): Promise<boolean> {
    this.ensureInitialized();
    try {
      return await this.lockedWithRetry(async () => {
        // retry: false — inside the locked write body (see queryStampId's NOTE).
        if (await this.queryStampId(table, key, false) !== null) {
          log('%s %s already seated; seat skipped', table, key);
          return false;
        }
        await exec();
        log('%s seated from its bundle: %s', table, key);
        return true;
      }, {}, `${ISSUED_TABLE_REASON[table]}-seat`);
    } catch (error) {
      if (errorChainMatches(error, ISSUER_UNAUTHORIZED)) {
        throw refuse(error);
      }
      if (isIssuedRowKeyConflict(error, table)) {
        return await this.adoptCohortHeldRow(table, key, error);
      }
      throw error;
    }
  }

  /**
   * The seat's insert was refused because a cohort member already holds a row under `key`, which
   * this node's guard read missed because its store lags the cohort. A bundle's copy is verbatim
   * and every column is under the issuer's signature, so the held row is this one: it counts as
   * seated once a refreshing read (unlocked, so retried as any read) finds it here.
   *
   * @throws {IssuedRowNotHereYetError} when the read still does not find it.
   */
  private async adoptCohortHeldRow(table: IssuedTable, key: string, conflict: unknown): Promise<false> {
    // NOTE: while another locked body runs here, this read takes readRowsOnce's committed path,
    // which does not refresh from the cohort, so it can miss the row and refuse a retryable
    // `conflict`; if that refusal shows up in practice, wait for the running body before reading.
    if (await this.queryStampId(table, key) === null) {
      throw new IssuedRowNotHereYetError(table, key, { cause: conflict });
    }
    log('%s %s is held by the cohort; seat skipped', table, key);
    return false;
  }

  /** Bare `CadreInvite` insert shared by {@link insertCadreInvite} and {@link seatCadreInvite}; the caller holds the lock. */
  private async execCadreInviteInsert(row: CadreInviteRow): Promise<void> {
    await this.db!.exec(`
      insert into CadreControl.CadreInvite (Key, PeerId, ExpiresAt, TotalUses, IssuerKey, IssuerSig, StampId)
        with context OwnerKey = ?, Signature = ?
        values (?, ?, ?, ?, ?, ?, ?)
    `, [
      row.issuerKey, row.issuerSig,
      row.key, row.peerId, row.expiresAt, row.totalUses,
      row.issuerKey, row.issuerSig, row.stampId,
    ]);
  }

  /**
   * Read one `CadreInvite` row by key, or null when absent. Withdrawn rows are returned too —
   * the row is the holder's proof and never goes away; liveness is {@link hasLiveCadreInvite}'s
   * question, and `CadreInviteUsage.Authorized`'s at redemption.
   *
   * A redemption reads the row once, before its write, and carries it into
   * {@link isCadreInviteLive} and {@link redeemCadreInvite}. `retry: false` is passed by
   * {@link redeemCadreInvite} when it was handed none and reads INSIDE its locked write body —
   * the same per-call opt-out, for the same reason, as {@link queryStampId}'s.
   */
  async queryCadreInvite(key: string, retry = true): Promise<CadreInviteRow | null> {
    this.ensureInitialized();
    for (const row of await this.readRows(`${CADRE_INVITE_SELECT_SQL} where Key = ?`, [key], 'cadre-invite', retry)) {
      return cadreInviteRowOf(row);
    }
    return null;
  }

  /**
   * Every `CadreInvite` row this node holds, withdrawn and expired ones included (see
   * {@link queryCadreInvite}). Read by the membership predicate when at least one `CadrePeer`
   * row is invitation-admitted; `retry: false` is forwarded from
   * {@link CadreNode.listAuthorizedMembers} on the membership-gate refresh path for
   * {@link queryCadrePeers}' reason.
   */
  async queryCadreInvites(retry = true): Promise<CadreInviteRow[]> {
    return (await this.readMembershipRows(this.cadreInviteView, retry)).map(cadreInviteRowOf);
  }

  /**
   * Every `CadreInviteUsage` row this node holds — the redemption records the membership
   * predicate verifies invitation-admitted rows against. Same `retry` contract as
   * {@link queryCadreInvites}; both come from their membership views ({@link readMembershipRows}).
   */
  async queryCadreInviteUsages(retry = true): Promise<CadreInviteUsageRow[]> {
    return (await this.readMembershipRows(this.cadreInviteUsageView, retry)).map(cadreInviteUsageRowOf);
  }

  /**
   * How many times a cadre invitation has been redeemed (its `CadreInviteUsage` rows), served
   * through the `CadreInviteUsageByInvite` index. As {@link countFormationUsage}: a permissive
   * PRE-check, not the cap — the cap is `CadreInviteUsage.Authorized`'s own committed count.
   *
   * `retry: false` is passed by {@link assertCadreInviteSeatRemains}, inside the locked body.
   */
  async countCadreInviteUsage(key: string, retry = true): Promise<number> {
    return this.countUsageRows('select count(1) as Count from CadreControl.CadreInviteUsage where InviteKey = ?', key, 'cadre-invite-usage-count', retry);
  }

  /** The one-row count read behind {@link countCadreInviteUsage} and {@link countOwnerGrantUsage}. */
  private async countUsageRows(sql: string, key: string, label: string, retry: boolean): Promise<number> {
    this.ensureInitialized();
    for (const row of await this.readRows(sql, [key], label, retry)) {
      return (row.Count as number) ?? 0;
    }
    return 0;
  }

  /**
   * Is any cadre invitation still redeemable — not withdrawn, unexpired, with uses below its
   * `TotalUses`, and issued by a current owner? The conditions `CadreInviteUsage.Authorized`
   * applies, read ahead of time so the control-network connection gate can answer "does this
   * node expect a stranger?" with no key to ask about, exactly as
   * {@link hasOutstandingFormationInvite} answers it for strand formation. The expiry
   * comparison is `expiresAtMs <= now`, so an invitation the redemption would refuse never
   * holds the gate open.
   *
   * Withdrawal is read through {@link queryRevokedStamps}, the per-table retired-stamp seam
   * every other revocation-aware reader uses (and the one an isolated node can still answer).
   */
  async hasLiveCadreInvite(nowMs: number = Date.now()): Promise<boolean> {
    this.ensureInitialized();
    // NOTE: getOwnerKeys reads the retired OwnerKey stamps first, so this gate path scans
    // Revocation twice (once per table, the two in parallel). If the stranger path's decision
    // ever nears the admission gate's 2 s deadline, read the retired stamps once for both.
    const [withdrawn, owners] = await Promise.all([this.queryRevokedStamps('CadreInvite'), this.getOwnerKeys()]);
    // NOTE: scans every CadreInvite row (expired and withdrawn ones included, since rows are
    // never deleted) on the stranger path of an inbound connection. Cadre-scale invitation
    // counts make that free today; if a long-lived cadre accumulates thousands and inbound
    // upgrades slow down, add an expiry-ordered index or prune withdrawn/expired rows (which
    // first needs every device they admitted re-vouched, so the chain no longer needs them).
    // NOTE: this scan reaches storage while queryCadreInvites serves the same rows from the
    // membership view; if the stranger path's reads ever near the gate's 2 s deadline, walk
    // queryCadreInvites() here instead.
    const metered: Array<{ key: string; totalUses: number }> = [];
    let unlimitedLive = false;
    for (const row of await this.readRows(
      'select Key, ExpiresAt, TotalUses, IssuerKey, StampId from CadreControl.CadreInvite',
      undefined,
      'live-cadre-invites'
    )) {
      const open = issuedRowStillOpen(
        { stampId: row.StampId as string, issuerKey: row.IssuerKey as string, expiresAt: (row.ExpiresAt as string | null) ?? null },
        withdrawn, owners, nowMs
      );
      if (!open) {
        continue;
      }
      const totalUses = (row.TotalUses as number | null) ?? null;
      if (totalUses === null) {
        unlimitedLive = true;
      } else {
        metered.push({ key: row.Key as string, totalUses });
      }
    }
    if (unlimitedLive) {
      return true;
    }
    // NOTE: one retried read per metered invitation, each with its own read budget, on a path
    // the admission gate awaits under a 2 s fail-open deadline — the same shape and the same
    // revisit condition as hasOutstandingFormationInvite's loop.
    for (const invite of metered) {
      if (await this.countCadreInviteUsage(invite.key) < invite.totalUses) {
        return true;
      }
    }
    return false;
  }

  /**
   * Is this one cadre invitation still redeemable here — the conditions
   * {@link hasLiveCadreInvite} applies, for one invitation? The row judged is `held`, the one this
   * node holds under `invite.key` ({@link queryCadreInvite}, read by the caller); when it holds
   * none, `invite` itself (a bundle's copy, not seated yet), but only if its issuer signature
   * verifies, because an unsigned copy would otherwise be judged by whichever owner it names as
   * issuer. A permissive pre-check like {@link countCadreInviteUsage}: {@link seatCadreInvite}
   * and the redemption's own write are what enforce every condition.
   *
   * The use count read here is read again inside the redemption's write lock
   * ({@link assertCadreInviteSeatRemains}), on purpose: this one decides whether the device is
   * pushed the control store before the write, so the holder of a spent invitation is refused
   * without being sent anything; the in-lock one decides the seat, against a concurrent redemption.
   */
  async isCadreInviteLive(invite: CadreInviteRow, held: CadreInviteRow | null, nowMs: number = Date.now()): Promise<boolean> {
    this.ensureInitialized();
    const row = held ?? (verifyCadreInviteRow(this.config.partyId, invite) ? invite : null);
    return this.issuedRowLive('CadreInvite', row, nowMs, key => this.countCadreInviteUsage(key));
  }

  /**
   * The body of {@link isCadreInviteLive} and {@link isOwnerGrantLive}: is `row` (the one held,
   * or a verified bundle copy; null for neither) still open and under its use cap?
   */
  private async issuedRowLive(
    table: IssuedTable,
    row: { key: string; stampId: string; issuerKey: string; expiresAt: string | null; totalUses: number | null } | null,
    nowMs: number,
    countUsage: (key: string) => Promise<number>
  ): Promise<boolean> {
    if (row === null) {
      return false;
    }
    const [withdrawn, owners] = await Promise.all([this.queryRevokedStamps(table), this.getOwnerKeys()]);
    if (!issuedRowStillOpen(row, withdrawn, owners, nowMs)) {
      return false;
    }
    return row.totalUses === null || await countUsage(row.key) < row.totalUses;
  }

  /**
   * Every `CadreInvite` row this node holds with its standing: how many redemptions are
   * recorded, whether it is withdrawn, and whether it is still redeemable — the same
   * conditions {@link hasLiveCadreInvite} applies, answered per row for an owner's listing
   * rather than short-circuited. One usage count per row, so this is the owner's
   * occasional read, not a gate's.
   */
  async listCadreInviteStatuses(nowMs: number = Date.now()): Promise<CadreInviteStatus[]> {
    const standings = await this.issuedRowStandings('CadreInvite', await this.queryCadreInvites(), nowMs, key => this.countCadreInviteUsage(key));
    return standings.map(({ row, ...standing }) => ({ invite: row, ...standing }));
  }

  /**
   * The body of {@link listCadreInviteStatuses} and {@link listOwnerGrantStatuses}: each of
   * `rows` with its withdrawal, its recorded uses and whether it is still redeemable.
   */
  private async issuedRowStandings<Row extends { key: string; stampId: string; issuerKey: string; expiresAt: string | null; totalUses: number | null }>(
    table: IssuedTable,
    rows: readonly Row[],
    nowMs: number,
    countUsage: (key: string) => Promise<number>
  ): Promise<Array<IssuedRowStanding<Row>>> {
    this.ensureInitialized();
    const [withdrawnStamps, owners] = await Promise.all([this.queryRevokedStamps(table), this.getOwnerKeys()]);
    const standings: Array<IssuedRowStanding<Row>> = [];
    // NOTE: one retried count read per row, withdrawn and expired rows included, since rows
    // are never deleted; if a long-lived cadre's listing ever shows as slow, group the usage
    // counts in one statement or skip the count for rows that are no longer open.
    for (const row of rows) {
      const usesRecorded = await countUsage(row.key);
      const withdrawn = withdrawnStamps.has(row.stampId);
      const live = issuedRowStillOpen(row, withdrawnStamps, owners, nowMs)
        && (row.totalUses === null || usesRecorded < row.totalUses);
      standings.push({ row, live, withdrawn, usesRecorded });
    }
    return standings;
  }

  /**
   * Owner-signed WITHDRAWAL of a cadre invitation: file the `Revocation` tombstone retiring its
   * stamp, with the row kept. The row stays because every device the invitation admitted
   * proves its membership through it (`CadrePeer.AuthorizedInsert`'s consent branch,
   * `verifyInvitationAdmission`); `CadreInvite.NoDelete` refuses a delete, and
   * `Revocation.RowIsGone` admits a `'CadreInvite'` tombstone while the row lives. Afterwards
   * `CadreInviteUsage.Authorized` refuses every further redemption, and `CadreInvite.NotRevoked`
   * refuses re-seating the row from the holder's signed copy on any node holding the
   * tombstone.
   *
   * Idempotent: a no-op (no throw, nothing written) when the row is absent locally or already
   * withdrawn — `false` then, `true` when this call filed the tombstone. The owner must hold the
   * row to withdraw it, since the tombstone names the row's stamp.
   *
   * Fires the guarded-delete listener like a removal does, so a withdrawal committed while the
   * node was alone is queued for re-issue on cohort growth ({@link CadreNode.noteGuardedDelete}).
   */
  async withdrawCadreInvite(
    key: string,
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<boolean> {
    return this.withdrawIssuedRow('CadreInvite', key, ownerKey, signMessage);
  }

  /**
   * The body of {@link withdrawCadreInvite} and {@link withdrawOwnerGrant}: under the write
   * lock, file the owner-signed tombstone retiring the row's stamp with the row kept, and fire
   * the guarded-delete listener for it (so a withdrawal made while alone is re-issued).
   */
  private async withdrawIssuedRow(table: IssuedTable, key: string, ownerKey: string, signMessage: ControlSign): Promise<boolean> {
    this.ensureInitialized();
    const filed = await this.lockedWithRetry(async (): Promise<RevokedRowRef | null> => {
      const [withdrawal] = await this.signWithdrawals(table, [key], signMessage);
      if (withdrawal === undefined) {
        return null;
      }
      await this.execTombstone(withdrawal.ref, withdrawal.signature, ownerKey);
      return withdrawal.ref;
    }, {}, `${ISSUED_TABLE_REASON[table]}-withdraw`);
    if (filed === null) {
      return false;
    }
    log('%s withdrawn: %s (stamp %s retired, row kept)', table, key, filed.stampId);
    this.notifyGuardedDelete(filed);
    return true;
  }

  /**
   * The withdrawal tombstones for the `table` rows among `keys` that are held here and not
   * yet withdrawn, signed and ready for {@link execTombstone}: the body
   * {@link withdrawIssuedRow} files one of and {@link removeMachine} files several of in one
   * transaction. Inside the locked body (every read `retry: false`); an absent or already
   * withdrawn key is logged and left out.
   */
  private async signWithdrawals(
    table: IssuedTable,
    keys: readonly string[],
    signMessage: ControlSign
  ): Promise<Array<{ ref: RevokedRowRef; signature: string }>> {
    if (keys.length === 0) {
      return [];
    }
    const withdrawn = await this.queryRevokedStamps(table, false);
    const withdrawals: Array<{ ref: RevokedRowRef; signature: string }> = [];
    for (const key of keys) {
      const stampId = await this.queryStampId(table, key, false);
      if (stampId === null) {
        log('withdraw %s: no row for %s (nothing to withdraw)', table, key);
        continue;
      }
      if (withdrawn.has(stampId)) {
        log('withdraw %s: %s already withdrawn (stamp %s retired)', table, key, stampId);
        continue;
      }
      const ref: RevokedRowRef = { tableName: table, rowKey: key, stampId };
      withdrawals.push({ ref, signature: await signMessage(revocationTombstoneMessage(this.config.partyId, ref)) });
    }
    return withdrawals;
  }

  /**
   * Redeem a seated `CadreInvite` on the owner's behalf: admit `peerId` as a cadre member —
   * with NO owner signature, and as a machine only (ownership is {@link redeemOwnerGrant}'s).
   * One transaction writes the `CadrePeer` row (consent branch of `AuthorizedInsert`) and then
   * the `CadreInviteUsage` row that authorizes it; the usage row's own check (`PeerExists`)
   * reads the peer row back, so the two are mutually bound to this exact redemption and
   * neither can be held in reserve. The invitation must already be committed
   * ({@link seatCadreInvite}): the consent branch reads `committed.CadreInvite`.
   *
   * The two signatures are the holder's and the device's, minted on the device over
   * {@link cadreInviteRedeemMessage} / {@link cadreInviteConsentMessage}; this machine only
   * verifies them (by writing the row). `peerId` must be the identity multihash of `peerKey`:
   * the schema cannot derive it, so a writer asserts the pair and every reader re-derives it
   * (`verifyInvitationAdmission`) — a mismatched pair is written and then never trusted.
   *
   * Idempotent for a retry after a dropped reply: when the device's row is already present
   * nothing is written and no seat is spent — `alreadyMember: true`. The seat check
   * ({@link assertCadreInviteSeatRemains}) runs after that, so the retry of a single-use
   * redemption is answered `alreadyMember` rather than refused as exhausted.
   *
   * Through {@link mutateCadrePeer}, so the membership hub is notified; inside the locked body
   * every read passes `retry: false` and every stamp is minted per attempt, so a
   * {@link lockedWithRetry} re-run starts clean.
   *
   * @throws {InvitationExhaustedError} when the invitation's seats are all spent (by name,
   *   ahead of the schema's generic `Authorized` refusal — see {@link assertSeatRemains});
   *   {@link IssuedRowNotHereYetError} when no `CadreInvite` row is readable here.
   */
  async redeemCadreInvite(params: {
    inviteKey: string;
    /**
     * The row this node holds under `inviteKey`, read before the call ({@link queryCadreInvite});
     * omitted, it is read inside the locked body. Never a bundle's copy: the requester chooses a
     * copy's `TotalUses` and `IssuerKey`, and the seat check must judge the stored cap. The
     * schema refuses every update and delete of the row (`NoUpdate`, `NoDelete`), so the earlier
     * read is the row a locked read would return; withdrawal is a `Revocation` row, which the schema's
     * `NotRevoked` and `Authorized` checks still read at commit.
     */
    held?: CadreInviteRow;
    peerId: string;
    /** The device's ed25519 public key (base64url); `peerId` is its identity multihash. */
    peerKey: string;
    /** The device's dialable addresses, if known; stored comma-joined as `authorizePeer` does. */
    multiaddrs?: string[];
    /**
     * The rest of the device's own signed address record over `multiaddrs`, already verified by
     * the caller (`admittedRecord` in `cadre-invite-protocol.ts`): stored as the row's
     * `UpdatedAt`, `Sig` and `Profile`, so the row resolves to the device's addresses from its
     * admission. Omitted, the row is written unsigned, `UpdatedAt` at this machine's clock.
     */
    record?: Pick<PeerAddressRecord, 'updatedAt' | 'profile' | 'sig'>;
    /** Single-use nonce minted by the device; both signatures cover it. */
    usageStampId: string;
    /** The holder's signature with the invitation private key over the `'redeem'` digest. */
    inviteSig: string;
    /** The device's signature with its own key over the `'consent'` digest. */
    peerSig: string;
    nowMs?: number;
  }): Promise<CadreInviteRedemptionResult> {
    this.ensureInitialized();
    const { inviteKey, peerId, peerKey, record, usageStampId, inviteSig, peerSig } = params;
    const nowMs = params.nowMs ?? Date.now();
    const multiaddr = params.multiaddrs?.length ? params.multiaddrs.join(',') : '';
    log('Redeeming cadre invitation %s for %s', inviteKey, peerId);

    return this.mutateCadrePeer('cadre-invite-redeem', async () => {
      const invite = params.held ?? await this.queryCadreInvite(inviteKey, false);
      if (invite === null) {
        throw new IssuedRowNotHereYetError('CadreInvite', inviteKey);
      }
      // A raw stamp read (queryStampId), so a physically present row counts; inside the locked
      // body, so never retried.
      const seatedPeerStampId = await this.queryStampId('CadrePeer', peerId, false);
      if (seatedPeerStampId !== null) {
        log('redeemCadreInvite: %s already admitted; nothing written', peerId);
        return { alreadyMember: true, peerStampId: seatedPeerStampId };
      }
      await this.assertCadreInviteSeatRemains(invite);

      // The stamp is minted from the ADMITTED device's id, as insertCadrePeer does: the nonce
      // names the row it seats. Minted inside the body, so a re-run mints afresh over a
      // rolled-back attempt rather than re-presenting a stamp the usage row may already name.
      const peerStampId = generateStampId(peerId);
      const nowCanonical = await canonicalDatetime(this.db!, nowMs);
      await this.inTransaction('cadre-invite-redeem', async () => {
        await this.db!.exec(`
          insert into CadreControl.CadrePeer (PeerId, PublicKey, Multiaddr, UpdatedAt, Sig, Profile, StampId, VouchOwner, VouchSig, VouchUsage)
            with context OwnerKey = null, Signature = null
            values (?, ?, ?, ?, ?, ?, ?, ?, null, ?)
        `, [peerId, peerKey, multiaddr, record?.updatedAt ?? nowMs, record?.sig ?? null, record?.profile ?? null,
          peerStampId, invite.issuerKey, usageStampId]);
        await this.db!.exec(`
          insert into CadreControl.CadreInviteUsage (UsageStampId, InviteKey, PeerId, PeerKey, PeerStampId, InviteSig, PeerSig)
            with context Now = ?
            values (?, ?, ?, ?, ?, ?, ?)
        `, [nowCanonical, usageStampId, inviteKey, peerId, peerKey, peerStampId, inviteSig, peerSig]);
      });
      log('Redeemed cadre invitation %s: %s admitted (usage %s)', inviteKey, peerId, usageStampId);
      return { alreadyMember: false, peerStampId };
    });
  }

  /**
   * Refuse a redemption that would consume a seat the cadre invitation does not have, by
   * name ({@link InvitationExhaustedError}) — the cadre-invitation twin of
   * {@link assertSeatRemains}, for the same reason: the schema's cap clause refuses as a
   * generic `Authorized` failure a caller would otherwise report as retryable. Reads the
   * committed count inside the locked body, so on a same-node race the loser is refused here.
   */
  private assertCadreInviteSeatRemains(invite: CadreInviteRow): Promise<void> {
    return this.assertIssuedSeatRemains(invite, key => this.countCadreInviteUsage(key, false));
  }

  /** The body of {@link assertCadreInviteSeatRemains} and {@link assertOwnerGrantSeatRemains}; `countUsage` reads inside the locked body. */
  private async assertIssuedSeatRemains(row: { key: string; totalUses: number | null }, countUsage: (key: string) => Promise<number>): Promise<void> {
    if (row.totalUses === null) {
      return;
    }
    const used = await countUsage(row.key);
    if (used >= row.totalUses) {
      throw new InvitationExhaustedError(row.key, used, row.totalUses);
    }
  }

  // ── Owner grants (OwnerGrant / OwnerGrantUsage) ─────────────────────────────────────────

  /**
   * Mint and insert an owner-signed `OwnerGrant`: a grant of ownership to whoever holds the
   * grant's private half, redeemable through any member machine ({@link redeemOwnerGrant})
   * to seat an owner key the holder generates or already holds. No machine is admitted and no
   * peer id is named. The grant twin of {@link insertCadreInvite}: the owner signs the whole
   * row ({@link ownerGrantAddMessage}), `ExpiresAt` through {@link canonicalDatetime}, and
   * the returned row is what the grant bundle carries, re-inserted verbatim by
   * {@link seatOwnerGrant} on a member that has not received it by replication.
   *
   * @param grant.key - the grant's ed25519 PUBLIC key (base64url), the row's primary key; the
   *   caller minted the pair and hands the private half to the holder out of band
   * @param grant.label - the label every key this grant seats will carry
   *   ({@link ownerKeyLabel}'s rule: trimmed, at most 64 characters, blank meaning none); the
   *   issuer's choice, which the holder cannot change
   * @param grant.expiresAtMs - epoch ms after which it cannot be redeemed; omit or null for
   *   never. The short default lifetime is the node API's to apply, not this writer's.
   * @param grant.totalUses - how many redemptions it allows; omit for unlimited
   * @returns the row as stored, `expiresAt` in its canonical form
   */
  async insertOwnerGrant(
    grant: { key: string; label?: string | null; expiresAtMs?: number | null; totalUses?: number | null },
    ownerKey: string,
    signMessage: ControlSign
  ): Promise<OwnerGrantRow> {
    this.ensureInitialized();
    const key = requireEd25519PublicKeyB64(grant.key, 'owner grant key');
    const signed: OwnerGrantSignedFields = {
      key,
      label: ownerKeyLabel(grant.label),
      expiresAt: grant.expiresAtMs == null ? null : await canonicalDatetime(this.db!, grant.expiresAtMs),
      totalUses: grant.totalUses ?? null,
      stampId: generateStampId(this.config.libp2pNode.peerId.toString()),
    };
    const row: OwnerGrantRow = {
      ...signed,
      issuerKey: ownerKey,
      issuerSig: await signMessage(ownerGrantAddMessage(this.config.partyId, signed)),
    };
    await this.lockedWithRetry(() => this.execOwnerGrantInsert(row), {}, 'owner-grant-insert');
    log('Owner grant inserted: %s (label=%s)', key, row.label ?? 'none');
    return row;
  }

  /**
   * Seat an owner-signed `OwnerGrant` row received inside a grant bundle, under its own stored
   * `IssuerKey`/`IssuerSig` as the write context — insert-if-absent, as {@link seatCadreInvite}.
   *
   * @returns `true` when this call inserted the row, `false` when it was already present.
   * @throws {OwnerGrantIssuerUnknownError} when `OwnerGrant.AuthorizedInsert` refuses it: the
   *   issuer is not an owner on this node (not replicated yet, or removed), or the signature does
   *   not verify. {@link IssuedRowNotHereYetError} when the cohort holds the row and this node
   *   cannot read it yet. Every other refusal (a withdrawn stamp, `NotRevoked`) propagates as is.
   */
  async seatOwnerGrant(row: OwnerGrantRow): Promise<boolean> {
    return this.seatIssuedRow('OwnerGrant', row.key, () => this.execOwnerGrantInsert(row),
      cause => new OwnerGrantIssuerUnknownError(row.key, row.issuerKey, { cause }));
  }

  /** Bare `OwnerGrant` insert shared by {@link insertOwnerGrant} and {@link seatOwnerGrant}; the caller holds the lock. */
  private async execOwnerGrantInsert(row: OwnerGrantRow): Promise<void> {
    await this.db!.exec(`
      insert into CadreControl.OwnerGrant (Key, Label, ExpiresAt, TotalUses, IssuerKey, IssuerSig, StampId)
        with context OwnerKey = ?, Signature = ?
        values (?, ?, ?, ?, ?, ?, ?)
    `, [
      row.issuerKey, row.issuerSig,
      row.key, row.label, row.expiresAt, row.totalUses,
      row.issuerKey, row.issuerSig, row.stampId,
    ]);
  }

  /**
   * Read one `OwnerGrant` row by key, or null when absent. Withdrawn rows are returned too,
   * as {@link queryCadreInvite} returns them: the row is the holder's proof and never goes
   * away. Read once per redemption and carried into {@link isOwnerGrantLive} and
   * {@link redeemOwnerGrant}; `retry: false` is passed by {@link redeemOwnerGrant} when it was
   * handed none and reads inside its locked body.
   */
  async queryOwnerGrant(key: string, retry = true): Promise<OwnerGrantRow | null> {
    this.ensureInitialized();
    for (const row of await this.readRows(`${OWNER_GRANT_SELECT_SQL} where Key = ?`, [key], 'owner-grant', retry)) {
      return ownerGrantRowOf(row);
    }
    return null;
  }

  /**
   * Every `OwnerGrant` row this node holds, withdrawn and expired ones included. Read by the
   * anchor sync when at least one `OwnerKey` row is consent-seated (`CadreNode.loadOwnerGrantChain`);
   * `retry: false` is forwarded from the membership-gate refresh for {@link queryCadrePeers}' reason.
   */
  async queryOwnerGrants(retry = true): Promise<OwnerGrantRow[]> {
    return (await this.readMembershipRows(this.ownerGrantView, retry)).map(ownerGrantRowOf);
  }

  /** Every `OwnerGrantUsage` row this node holds — the redemption records a grant-seated `OwnerKey` row is verified against. Same `retry` contract as {@link queryOwnerGrants}; both come from their membership views ({@link readMembershipRows}). */
  async queryOwnerGrantUsages(retry = true): Promise<OwnerGrantUsageRow[]> {
    return (await this.readMembershipRows(this.ownerGrantUsageView, retry)).map(ownerGrantUsageRowOf);
  }

  /**
   * How many times an owner grant has been redeemed (its `OwnerGrantUsage` rows), served
   * through the `OwnerGrantUsageByGrant` index. A permissive PRE-check like
   * {@link countCadreInviteUsage}: the cap is `OwnerGrantUsage.Authorized`'s own committed count.
   */
  async countOwnerGrantUsage(key: string, retry = true): Promise<number> {
    return this.countUsageRows('select count(1) as Count from CadreControl.OwnerGrantUsage where GrantKey = ?', key, 'owner-grant-usage-count', retry);
  }

  /**
   * Is this one owner grant still redeemable here — not withdrawn, unexpired, uses left, issuer
   * still an owner — judged as {@link isCadreInviteLive} judges an invitation: by `held`, the row
   * this node holds under `grant.key` ({@link queryOwnerGrant}, read by the caller), else by
   * `grant` itself (a bundle's copy, not seated yet) when its issuer signature verifies. A
   * permissive pre-check; {@link seatOwnerGrant} and the redemption's own write enforce every
   * condition. Its use count is read again inside the write lock, for
   * {@link isCadreInviteLive}'s reason.
   */
  async isOwnerGrantLive(grant: OwnerGrantRow, held: OwnerGrantRow | null, nowMs: number = Date.now()): Promise<boolean> {
    this.ensureInitialized();
    const row = held ?? (verifyOwnerGrantRow(this.config.partyId, grant) ? grant : null);
    return this.issuedRowLive('OwnerGrant', row, nowMs, key => this.countOwnerGrantUsage(key));
  }

  /**
   * Every `OwnerGrant` row this node holds with its standing — recorded redemptions, withdrawal,
   * and whether it is still redeemable — for an owner's listing, as {@link listCadreInviteStatuses}.
   */
  async listOwnerGrantStatuses(nowMs: number = Date.now()): Promise<OwnerGrantStatus[]> {
    const standings = await this.issuedRowStandings('OwnerGrant', await this.queryOwnerGrants(), nowMs, key => this.countOwnerGrantUsage(key));
    return standings.map(({ row, ...standing }) => ({ grant: row, ...standing }));
  }

  /**
   * Owner-signed WITHDRAWAL of an owner grant: file the `Revocation` tombstone retiring its
   * stamp, with the row kept, exactly as {@link withdrawCadreInvite} withdraws an invitation
   * and for the same reason (every key the grant seated proves itself through the row;
   * `OwnerGrant.NoDelete`, `Revocation.RowIsGone`). Afterwards `OwnerGrantUsage.Authorized`
   * refuses every further redemption and `OwnerGrant.NotRevoked` refuses re-seating the
   * holder's copy on any node holding the tombstone. Keys already seated stay owners;
   * removing one is {@link deleteOwnerKey}.
   *
   * Idempotent: `false` (nothing written) when the row is absent here or already withdrawn,
   * `true` when this call filed the tombstone. Fires the guarded-delete listener, so a
   * withdrawal committed while alone is re-issued on cohort growth.
   */
  async withdrawOwnerGrant(key: string, ownerKey: string, signMessage: ControlSign): Promise<boolean> {
    return this.withdrawIssuedRow('OwnerGrant', key, ownerKey, signMessage);
  }

  /**
   * Redeem a seated `OwnerGrant` on the issuer's behalf: seat `seatedKey` as an owner with NO
   * owner signature. One transaction writes the `OwnerKey` row (the grant branch of
   * `Authorized`: `VouchOwner` the issuer, `VouchSig` null, `VouchUsage` the usage stamp,
   * `Label` the grant's) and then the `OwnerGrantUsage` row that authorizes it; the usage
   * row's `SeatedExists` reads the owner row back, so the two are bound to this exact
   * redemption and neither can be held in reserve. The grant must already be committed
   * ({@link seatOwnerGrant}): both consent reads are of `committed.OwnerGrant`. No machine is
   * admitted and no peer id is named.
   *
   * The two signatures are minted where the private keys are (the grant's and the seated
   * key's), over {@link ownerGrantRedeemMessage} / {@link ownerGrantConsentMessage}; this
   * machine only verifies them, by writing the row.
   *
   * Idempotent, and a no-op for a key that is already an owner: when `seatedKey` has a live
   * `OwnerKey` row here nothing is written and no use is spent — `alreadyOwner: true` with
   * that row's stamp. The seat check ({@link assertOwnerGrantSeatRemains}) runs after that, so
   * the retry of a single-use redemption is answered `alreadyOwner` rather than refused as
   * exhausted. A key removed earlier is seated afresh under a new stamp (`NotRevoked` passes),
   * except on a machine that still holds its retired row, which refuses by name
   * ({@link liveOwnerKeyStamp}).
   *
   * Through {@link mutateCadrePeer}, so the membership hub is notified and the anchors follow;
   * inside the locked body every read passes `retry: false` and the stamp is minted per
   * attempt, so a {@link lockedWithRetry} re-run starts clean.
   *
   * @throws {InvitationExhaustedError} when the grant's uses are all spent (by name, ahead of
   *   the schema's generic `Authorized` refusal); its `token` is the grant key.
   *   {@link IssuedRowNotHereYetError} when no `OwnerGrant` row is readable here.
   */
  async redeemOwnerGrant(params: {
    grantKey: string;
    /** The row this node holds under `grantKey`, read before the call; omitted, it is read inside the locked body. Never a bundle's copy, for {@link redeemCadreInvite}'s reason. */
    held?: OwnerGrantRow;
    /** The owner key to seat (base64url ed25519): the holder generated it, or already holds it. */
    seatedKey: string;
    /** Single-use nonce minted by the holder; both signatures cover it. */
    usageStampId: string;
    /** The holder's signature with the grant private key over the `'redeem'` digest. */
    grantSig: string;
    /** The seated key's signature over the `'consent'` digest. */
    ownerSig: string;
    nowMs?: number;
  }): Promise<OwnerGrantRedemptionResult> {
    this.ensureInitialized();
    const { grantKey, seatedKey, usageStampId, grantSig, ownerSig } = params;
    const nowMs = params.nowMs ?? Date.now();
    log('Redeeming owner grant %s for %s', grantKey, seatedKey);

    return this.mutateCadrePeer('owner-grant-redeem', async () => {
      const grant = params.held ?? await this.queryOwnerGrant(grantKey, false);
      if (grant === null) {
        throw new IssuedRowNotHereYetError('OwnerGrant', grantKey);
      }
      const heldStamp = await this.liveOwnerKeyStamp(seatedKey);
      if (heldStamp !== null) {
        log('redeemOwnerGrant: %s is already an owner; nothing written', seatedKey);
        return { alreadyOwner: true, seatedStampId: heldStamp };
      }
      await this.assertOwnerGrantSeatRemains(grant);

      // Minted inside the body, so a re-run mints afresh over a rolled-back attempt rather
      // than re-presenting a stamp the usage row may already name.
      const seatedStampId = generateStampId(this.config.libp2pNode.peerId.toString());
      const nowCanonical = await canonicalDatetime(this.db!, nowMs);
      await this.inTransaction('owner-grant-redeem', async () => {
        await this.db!.exec(`
          insert into CadreControl.OwnerKey (Key, Label, StampId, VouchOwner, VouchSig, VouchUsage)
            with context OwnerKey = null, Signature = null
            values (?, ?, ?, ?, null, ?)
        `, [seatedKey, grant.label, seatedStampId, grant.issuerKey, usageStampId]);
        await this.db!.exec(`
          insert into CadreControl.OwnerGrantUsage (UsageStampId, GrantKey, SeatedKey, SeatedStampId, GrantSig, OwnerSig)
            with context Now = ?
            values (?, ?, ?, ?, ?, ?)
        `, [nowCanonical, usageStampId, grantKey, seatedKey, seatedStampId, grantSig, ownerSig]);
      });
      log('Redeemed owner grant %s: %s seated as an owner (usage %s)', grantKey, seatedKey, usageStampId);
      return { alreadyOwner: false, seatedStampId };
    });
  }

  /** {@link assertCadreInviteSeatRemains} for an owner grant: refuse an exhausted grant by name, ahead of the write. */
  private assertOwnerGrantSeatRemains(grant: OwnerGrantRow): Promise<void> {
    return this.assertIssuedSeatRemains(grant, key => this.countOwnerGrantUsage(key, false));
  }

  /**
   * Close the database and cleanup resources.
   *
   * Disposes every {@link watchTables} subscription before anything else, so a commit that
   * lands while the write chain drains schedules no run, and again before dropping the handle.
   *
   * Then drains the local-write chain: {@link withWriteLock} can park a write behind
   * others across an await, and a queued closure evaluates `this.db!` only when it
   * finally runs — so nulling the handle out from under it would throw a TypeError on a
   * null handle instead of committing. The tail never rejects (it swallows both
   * outcomes), so the bare await is safe.
   *
   * Then closes the Quereus `Database` and waits for it, and only then shuts the collection
   * factory down (which stops the control node): Quereus's close stops every running
   * statement and open iterator and resolves once nothing reads or writes, so no statement
   * reaches stopped storage. The handle stays set across the awaits, so a second, concurrent
   * close awaits the same teardown (Quereus returns the first call's promise) rather than
   * skipping ahead to the storage shutdown. A rejected Quereus close is logged and the
   * teardown goes on, because callers stop storage once this resolves.
   *
   * NOTE: this makes `close()` wait on a stuck write, and on a statement in a network wait
   * (a control read the local replica could not answer), the latter bounded by Optimystic's
   * RPC deadlines. Acceptable today — every locked body is a bounded local `exec`, and control
   * reads answer from the local replica — but revisit (bounded drain, or abort in-flight
   * collection work before closing Quereus) if a write can ever hang or node stops show up slow.
   */
  async close(): Promise<void> {
    this.tableWatches.disposeAll();
    await this.writeQueue;
    if (this.db) {
      try {
        await this.db.close();
      } catch (err) {
        log('Closing the control Quereus database failed; shutting storage down anyway: %O', err);
      }
    }
    // Not before the drain above: a write that commits during it must still count toward its action.
    this.unsubscribeCommits?.();
    this.unsubscribeCommits = null;
    if (this.collectionFactory) {
      await this.collectionFactory.shutdown();
      this.collectionFactory = null;
    }
    this.txnBridge = null;
    // Again: a subscription taken during the awaits above would keep its timers past close.
    this.tableWatches.disposeAll();
    // Here, not first: a read started during the awaits above must not install either.
    this.invalidateMembershipViews();
    this.db = null;
    this.initialized = false;
    log('ControlDatabase closed');
  }

  private ensureInitialized(): void {
    if (!this.initialized || !this.db) {
      throw new ControlDatabaseNotInitializedError();
    }
  }
}

