/**
 * The member-backup file: `sereus-member-backup:1.` and base64url of the canonical JSON of an
 * envelope sealed under the person's passphrase, around the payload
 * (docs/design/cadre-client-member-backup.md → "The file"). There is no plain form: the payload
 * holds private keys.
 *
 * SECURITY: never log the text, the payload or the passphrase.
 */
import { canonicalJson, type ExtensionBundle, type StrandBundle } from '@serfab/cadre-core';
import { fromString, toString } from 'uint8arrays';
import type { BackupMode, MemberBackupSummary } from '../../member-backup.js';
import { CadreFailure } from '../../result.js';
import { openWithPassphrase, PassphraseSealError, sealWithPassphrase } from '../../passphrase-seal.js';

export const MEMBER_BACKUP_PREFIX = 'sereus-member-backup:1.';
/** The largest sealed payload a restore opens: strand bundles with their routing tables. */
const MAX_SEALED_BYTES = 8 * 1024 * 1024;
/** What fits one QR code (binary mode, low error correction). */
const QR_MAX_CHARS = 2900;

/** Version 1 of the payload; every section but `party` optional, with one way back in required. */
export interface MemberBackupPayload {
	format: 'sereus-member-backup';
	version: 1;
	createdAt: number;
	createdBy: { peerId: string; app?: { id: string; name: string } };
	party: {
		partyId: string;
		ownerKeys: string[];
		machines: { peerId: string; addrs: string[]; alwaysOn: boolean; name?: string }[];
		relays: string[];
	};
	credentials: { backupOwnerKey?: string; ownerGrant?: string; ownerGrantKey?: string };
	strandLayer?: { strands: StrandBundle; extensions: ExtensionBundle; apps: Record<string, string> };
	device?: { identityKey: string };
	preferences?: { cadronNames: Record<string, string>; preferred: string[] };
}

const invalid = (reason: string, message: string) => new CadreFailure('backup-invalid', message, { reason });

/** Seal a payload into the file's text. */
export async function encodeBackup(payload: MemberBackupPayload, passphrase: string): Promise<string> {
	if (passphrase.length === 0) throw new CadreFailure('not-supported', 'A backup needs a passphrase');
	const sealed = await sealWithPassphrase(new TextEncoder().encode(canonicalJson(payload)), passphrase);
	return MEMBER_BACKUP_PREFIX + toString(new TextEncoder().encode(canonicalJson({ v: 1, ...sealed })), 'base64url');
}

/** Whether the text fits one QR code. */
export const fitsQr = (text: string) => text.length <= QR_MAX_CHARS;

/** The envelope inside the text, before the passphrase. */
function envelopeOf(text: string): unknown {
	const trimmed = text.trim();
	if (!trimmed.startsWith(MEMBER_BACKUP_PREFIX)) {
		throw trimmed.startsWith('sereus-member-backup:')
			? invalid('version-unsupported', 'This backup was made by a newer version of the app; update this app to read it')
			: invalid('not-a-backup', 'This is not a member backup');
	}
	try {
		const envelope = JSON.parse(new TextDecoder().decode(fromString(trimmed.slice(MEMBER_BACKUP_PREFIX.length), 'base64url'))) as unknown;
		if (typeof envelope !== 'object' || envelope === null || (envelope as { v?: unknown }).v !== 1) throw new Error('shape');
		return envelope;
	} catch {
		throw invalid('damaged', 'This backup is damaged');  // no cause: the parser's message can quote the text
	}
}

/** Open the file with its passphrase and check the payload's shape. */
export async function openBackup(text: string, passphrase: string): Promise<MemberBackupPayload> {
	const envelope = envelopeOf(text);
	let plain: Uint8Array;
	try {
		plain = await openWithPassphrase(envelope, passphrase, { maxSealedBytes: MAX_SEALED_BYTES });
	} catch (err) {
		if (!(err instanceof PassphraseSealError)) throw err;
		throw err.code === 'malformed' ? invalid('damaged', 'This backup is damaged') : invalid(err.code, err.message);
	}
	let payload: unknown;
	try {
		payload = JSON.parse(new TextDecoder().decode(plain));
	} catch {
		throw invalid('damaged', 'This backup is damaged');
	}
	return checkPayload(payload);
}

const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isTexts = (v: unknown): v is string[] => Array.isArray(v) && v.every(isText);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The payload's shape: the fields a restore reads, and one way back in. The bundles are checked by cadre-core when adopted. */
function checkPayload(value: unknown): MemberBackupPayload {
	const damaged = () => invalid('damaged', 'This backup is damaged');
	if (!isObject(value) || value.format !== 'sereus-member-backup') throw damaged();
	if (value.version !== 1) throw invalid('version-unsupported', 'This backup was made by a newer version of the app; update this app to read it');
	const { party, credentials, createdBy } = value;
	if (typeof value.createdAt !== 'number' || !isObject(createdBy) || !isText(createdBy.peerId)) throw damaged();
	if (!isObject(party) || !isText(party.partyId) || !isTexts(party.ownerKeys) || !isTexts(party.relays) || !Array.isArray(party.machines)) throw damaged();
	if (!party.machines.every(m => isObject(m) && isText(m.peerId) && isTexts(m.addrs))) throw damaged();
	if (!isObject(credentials)) throw damaged();
	if (!isText(credentials.backupOwnerKey) && !isText(credentials.ownerGrant)) throw invalid('no-way-in', 'This backup holds neither an owner key nor a grant');
	if (value.strandLayer !== undefined && !(isObject(value.strandLayer) && isObject(value.strandLayer.strands) && isObject(value.strandLayer.extensions))) throw damaged();
	return value as unknown as MemberBackupPayload;
}

/** The modes a payload holds. */
export function modesOf(payload: MemberBackupPayload): BackupMode[] {
	const modes: BackupMode[] = [];
	if (payload.credentials.backupOwnerKey) modes.push('backup-owner-key');
	if (payload.strandLayer) modes.push('strand-layer');
	if (payload.credentials.ownerGrant) modes.push('owner-grant');
	if (payload.device) modes.push('device-identity');
	if (payload.preferences) modes.push('preferences');
	return modes;
}

/** What a payload holds, for the person to see before it is used. */
export function summaryOf(payload: MemberBackupPayload): MemberBackupSummary {
	const names = payload.preferences?.cadronNames ?? {};
	return {
		createdAt: payload.createdAt,
		createdBy: payload.createdBy.peerId,
		partyId: payload.party.partyId,
		modes: modesOf(payload),
		machines: payload.party.machines.map(m => ({ ...m, ...(m.name ?? names[m.peerId] ? { name: m.name ?? names[m.peerId] } : {}) })),
		strands: (payload.strandLayer?.strands.strands ?? []).map(e => ({
			strandId: e.row.Id, type: e.row.Type === 'c' ? 'c' : 'o',
			...(payload.strandLayer?.apps[e.row.Id] ? { sAppId: payload.strandLayer.apps[e.row.Id] } : {}),
		})),
		extensions: (payload.strandLayer?.extensions.extensions ?? []).map(e => e.id),
	};
}
