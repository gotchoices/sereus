/**
 * Getting back in with a backup owner key: the restoring device mints, offline, a one-use owner
 * grant signed by the backup key, and joins with it like any grant (docs/design/cadre-client-member-backup.md
 * → "Restore through a surviving machine"). A machine of the cadre seats the grant's row from the
 * bundle under the backup key's signature, which it checks against the owner keys it holds, then
 * seats this device's own key as an owner. The backup key itself never goes into the device's owner
 * slot and stays the person's backup.
 *
 * The message signed is cadre-core's (`ownerGrantAddMessage`); only the Ed25519 signature and the
 * stamp are made here. NOTE: a candidate for cadre-core to export as one call, as it does the seal.
 *
 * SECURITY: the backup key and the grant seed stay in memory; nothing here logs either.
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { randomBytes } from '@noble/hashes/utils.js';
import {
	CADRE_INVITATION_MAX_ADDRS, decodeOwnerKeyExport, ed25519PublicKeyFromPrivate, encodeOwnerGrant, ownerGrantAddMessage,
	type OwnerGrantSignedFields,
} from '@serfab/cadre-core';
import { fromString, toString } from 'uint8arrays';
import { CadreFailure } from '../../result.js';
import type { MemberBackupPayload } from './file.js';

const b64 = (bytes: Uint8Array) => toString(bytes, 'base64url');

/** A stamp as cadre-core makes one: 16 bytes of the peer id's hash, then 16 random bytes. */
function stampFor(peerId: string): string {
	const stamp = new Uint8Array(32);
	stamp.set(sha256(new TextEncoder().encode(peerId)).slice(0, 16), 0);
	stamp.set(randomBytes(16), 16);
	return b64(stamp);
}

/** The addresses to dial, always-on machines first, as many as a bundle names. */
const membersOf = (party: MemberBackupPayload['party']) =>
	[...party.machines].sort((a, b) => Number(b.alwaysOn) - Number(a.alwaysOn)).flatMap(m => m.addrs).slice(0, CADRE_INVITATION_MAX_ADDRS);

/** A one-use owner grant for this device, signed by the backup owner key in `payload`. */
export function selfGrant(payload: MemberBackupPayload, devicePeerId: string): string {
	const exported = payload.credentials.backupOwnerKey;
	if (!exported) throw new CadreFailure('backup-invalid', 'This backup holds no owner key', { reason: 'no-way-in' });
	const owner = decodeOwnerKeyExport(exported);
	if (owner.locked) throw new CadreFailure('backup-invalid', 'This backup is damaged', { reason: 'damaged' });
	const grantSeed = b64(randomBytes(32));
	const signed: OwnerGrantSignedFields = {
		key: ed25519PublicKeyFromPrivate(grantSeed), label: 'Restored from a backup', expiresAt: null, totalUses: 1, stampId: stampFor(devicePeerId),
	};
	const issuerSig = b64(ed25519.sign(ownerGrantAddMessage(payload.party.partyId, signed), fromString(owner.privateKeyB64, 'base64url')));
	return encodeOwnerGrant({
		v: 1, partyId: payload.party.partyId, grantPrivateKey: grantSeed,
		grant: { ...signed, issuerKey: owner.publicKey, issuerSig },
		ownerKeys: [...new Set([...payload.party.ownerKeys, owner.publicKey])],
		members: membersOf(payload.party),
	});
}
