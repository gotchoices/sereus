/**
 * Owner-key export and import: the text (or QR code) a user keeps as a backup of an owner key or
 * carries to another device (`docs/cadre/owner-keys.md` → Exporting and importing an
 * owner key). Whoever holds a plain export is an owner.
 *
 * - Plain: {@link OWNER_KEY_EXPORT_PREFIX}, then base64url of the canonical JSON
 *   `{ key, label?, v: 1 }`, `key` being the 32-byte Ed25519 seed in base64url.
 * - Locked: {@link LOCKED_OWNER_KEY_EXPORT_PREFIX}, then base64url of the canonical JSON
 *   `{ kdf: { N, name: 'scrypt', p, r, salt }, nonce, sealed, v: 1 }`, `sealed` being the plain
 *   JSON sealed under the passphrase (`passphrase-seal.ts`: scrypt, then XChaCha20-Poly1305).
 *   The scrypt parameters ride in the text, so a later default still reads an old export.
 *
 * No error carries key material.
 */
import { fromString as uint8ArrayFromString, toString as uint8ArrayToString } from 'uint8arrays';
import { canonicalJson } from './canonical-json.js';
import { CADRE_INVITATION_PREFIX, CADRE_JOIN_REQUEST_PREFIX, OWNER_GRANT_PREFIX, OWNER_KEY_EXPORT_STEM } from './cadre-join-request.js';
import { NODE_CLAIM_PAYLOAD_PREFIX } from './node-claim-payload.js';
import { ed25519PublicKeyFromPrivate, requireEd25519PrivateKeyB64 } from './ed25519-key.js';
import { checkPassphraseSealed, openWithPassphrase, PassphraseSealError, sealWithPassphrase } from './passphrase-seal.js';

/** Version 1 of the plain export. */
export const OWNER_KEY_EXPORT_PREFIX = `${OWNER_KEY_EXPORT_STEM}:1.`;

/** Version 1 of the passphrase-locked export. */
export const LOCKED_OWNER_KEY_EXPORT_PREFIX = `${OWNER_KEY_EXPORT_STEM}-locked:1.`;

/** Longest label an owner key carries, the user's name for it ("phone", "paper backup"): in an export and on its `OwnerKey` row (the control schema's `LabelLength` check). */
export const OWNER_KEY_MAX_LABEL = 64;

/** A sealed plain export is under 200 bytes; this bounds what a hostile file makes the decoder decrypt. */
const MAX_SEALED_BYTES = 1024;

export type OwnerKeyExportErrorCode =
	/** Owner-key text whose body does not decode, or a version this build does not read. */
	| 'malformed'
	/** The passphrase does not open a locked export, or the locked text was altered. */
	| 'wrong-passphrase'
	/** A locked export given with no passphrase (`importOwnerKeyInto` in `owner-key-flows.ts`). */
	| 'passphrase-required'
	/** Not owner-key text; the message names an invitation, an owner grant, a join request or a join code. */
	| 'not-an-owner-key'
	/** A locked export asks for more scrypt work than `passphrase-seal.ts` allows. */
	| 'cost-too-high';

/** Every refusal from this module. The message is for the user and never includes key material. */
export class OwnerKeyExportError extends Error {
	readonly code: OwnerKeyExportErrorCode;

	constructor(code: OwnerKeyExportErrorCode, message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = 'OwnerKeyExportError';
		this.code = code;
	}
}

/** What an export holds once read. */
export interface OwnerKeyExportContents {
	/** The 32-byte Ed25519 seed, base64url: the input to `importOwnerKey`. */
	privateKeyB64: string;
	/** The matching public key, base64url: the `OwnerKey.Key` it signs for. */
	publicKey: string;
	label?: string;
}

/** {@link decodeOwnerKeyExport}'s answer: the key, or word that a passphrase is needed ({@link unlockOwnerKeyExport}). */
export type DecodedOwnerKeyExport = ({ locked: false } & OwnerKeyExportContents) | { locked: true };

export interface OwnerKeyExportInput {
	/** The 32-byte Ed25519 seed, base64url (`readOwnerPrivateKey`). */
	privateKeyB64: string;
	/** Trimmed; at most {@link OWNER_KEY_MAX_LABEL} characters; a blank one is left out. */
	label?: string;
	/** Locks the export when present; must not be empty. */
	passphrase?: string;
}

/**
 * Encode an owner key as text, locked under `passphrase` when one is given.
 *
 * @throws {OwnerKeyExportError} `malformed` for a key that is not a 32-byte seed, an over-long
 *   label or an empty passphrase.
 */
export async function encodeOwnerKeyExport(input: OwnerKeyExportInput): Promise<string> {
	const plainJson = plainExportJson(input.privateKeyB64, input.label);
	if (input.passphrase === undefined) {
		return withPrefix(OWNER_KEY_EXPORT_PREFIX, plainJson);
	}
	return withPrefix(LOCKED_OWNER_KEY_EXPORT_PREFIX, await lockedExportJson(plainJson, input.passphrase));
}

/**
 * Read owner-key text without a passphrase: a plain export's key, or `{ locked: true }` for a
 * locked one whose envelope is well formed and whose scrypt cost is within the cap, so an app
 * refuses a hostile file before asking for the passphrase.
 *
 * @throws {OwnerKeyExportError} `not-an-owner-key` (naming an invitation, an owner grant, a join
 *   request or a join code), `malformed` or `cost-too-high`.
 */
export function decodeOwnerKeyExport(text: string): DecodedOwnerKeyExport {
	const trimmed = text.trim();
	if (exportPrefix(trimmed) === LOCKED_OWNER_KEY_EXPORT_PREFIX) {
		const body = decodeBody(trimmed, LOCKED_OWNER_KEY_EXPORT_PREFIX);
		try {
			checkPassphraseSealed(body, { maxSealedBytes: MAX_SEALED_BYTES });
		} catch (error) {
			ownerKeyRefusal(error);
		}
		return { locked: true };
	}
	return { locked: false, ...exportContents(decodeBody(trimmed, OWNER_KEY_EXPORT_PREFIX)) };
}

/**
 * Read owner-key text with its passphrase. A plain export is read as {@link decodeOwnerKeyExport}
 * reads it, the passphrase unused.
 *
 * @throws {OwnerKeyExportError} as {@link decodeOwnerKeyExport}, and `wrong-passphrase` when the
 *   passphrase does not open it or the sealed part, nonce or scrypt parameters were altered.
 */
export async function unlockOwnerKeyExport(text: string, passphrase: string): Promise<OwnerKeyExportContents> {
	const trimmed = text.trim();
	const prefix = exportPrefix(trimmed);
	if (prefix === OWNER_KEY_EXPORT_PREFIX) {
		return exportContents(decodeBody(trimmed, prefix));
	}
	const body = decodeBody(trimmed, prefix);
	const plain = await openWithPassphrase(body, passphrase, { maxSealedBytes: MAX_SEALED_BYTES }).catch(ownerKeyRefusal);
	return exportContents(parseJsonObject(new TextDecoder().decode(plain)));
}

// ── Encoding ─────────────────────────────────────────────────────────────────

function plainExportJson(privateKeyB64: string, label: string | undefined): string {
	const key = requireKey(privateKeyB64);
	const trimmedLabel = label?.trim();
	return canonicalJson({ key, label: trimmedLabel ? requireLabel(trimmedLabel) : undefined, v: 1 });
}

async function lockedExportJson(plainJson: string, passphrase: string): Promise<string> {
	if (passphrase.length === 0) {
		throw new OwnerKeyExportError('malformed', 'A passphrase must not be empty; leave it out for an unlocked export');
	}
	const sealed = await sealWithPassphrase(new TextEncoder().encode(plainJson), passphrase).catch(ownerKeyRefusal);
	return canonicalJson({ ...sealed, v: 1 });
}

function withPrefix(prefix: string, json: string): string {
	return `${prefix}${toBase64url(new TextEncoder().encode(json))}`;
}

// ── Decoding ─────────────────────────────────────────────────────────────────

/** Which of the two prefixes `text` starts with; refuses, by name where it can, anything else. */
function exportPrefix(text: string): string {
	if (text.startsWith(LOCKED_OWNER_KEY_EXPORT_PREFIX)) return LOCKED_OWNER_KEY_EXPORT_PREFIX;
	if (text.startsWith(OWNER_KEY_EXPORT_PREFIX)) return OWNER_KEY_EXPORT_PREFIX;
	if (text.startsWith(OWNER_KEY_EXPORT_STEM)) {
		throw new OwnerKeyExportError('malformed', 'This owner key was exported by a newer version of the app; update this app to import it');
	}
	throw new OwnerKeyExportError('not-an-owner-key', notAnOwnerKeyMessage(text));
}

/** No prefix of the text is echoed: whatever was pasted may be a key in some other form. */
function notAnOwnerKeyMessage(text: string): string {
	if (text.startsWith(CADRE_INVITATION_PREFIX)) {
		return 'This is a cadre invitation, not an owner key; paste it where the app asks for an invitation';
	}
	if (text.startsWith(OWNER_GRANT_PREFIX)) {
		return 'This is an owner grant, not an owner key; paste it where the app asks for an owner grant';
	}
	if (text.startsWith(CADRE_JOIN_REQUEST_PREFIX)) {
		return 'This is a join request, not an owner key; paste it into the app that manages your cadre';
	}
	if (text.startsWith(NODE_CLAIM_PAYLOAD_PREFIX)) {
		return 'This is a machine\'s join code, not an owner key; scan it where the app adds a machine';
	}
	return `An owner key must start with "${OWNER_KEY_EXPORT_PREFIX}" or "${LOCKED_OWNER_KEY_EXPORT_PREFIX}"`;
}

function decodeBody(text: string, prefix: string): Record<string, unknown> {
	let json: string;
	try {
		json = new TextDecoder().decode(uint8ArrayFromString(text.slice(prefix.length), 'base64url'));
	} catch (error) {
		throw new OwnerKeyExportError('malformed', 'An owner key export must carry base64url after its prefix', { cause: error });
	}
	return parseJsonObject(json);
}

/** A version-1 JSON object, the shape of both the export body and a locked export's sealed plaintext. */
function parseJsonObject(json: string): Record<string, unknown> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(json);
	} catch {
		// No cause: JSON.parse's message can quote the input, which may hold the key.
		throw new OwnerKeyExportError('malformed', 'An owner key export must carry JSON after its prefix');
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		throw new OwnerKeyExportError('malformed', 'An owner key export must decode to a JSON object');
	}
	const record = parsed as Record<string, unknown>;
	if (record.v !== 1) {
		throw new OwnerKeyExportError('malformed', `An owner key export must be version 1 (this one says ${JSON.stringify(record.v)})`);
	}
	return record;
}

function exportContents(record: Record<string, unknown>): OwnerKeyExportContents {
	const { key, label } = record;
	if (typeof key !== 'string') {
		throw new OwnerKeyExportError('malformed', 'An owner key export must carry its key');
	}
	if (label !== undefined && (typeof label !== 'string' || label.trim().length === 0)) {
		throw new OwnerKeyExportError('malformed', 'An owner key export\'s label must be non-empty text');
	}
	const privateKeyB64 = requireKey(key);
	return {
		privateKeyB64,
		publicKey: ed25519PublicKeyFromPrivate(privateKeyB64),
		...(label === undefined ? {} : { label: requireLabel(label.trim()) }),
	};
}

/** A passphrase-seal refusal as this module's, in the words of an owner key; anything else rethrown. */
function ownerKeyRefusal(error: unknown): never {
	if (!(error instanceof PassphraseSealError)) throw error;
	const message = error.code === 'wrong-passphrase'
		? 'The passphrase does not unlock this owner key, or the text was altered'
		: `A locked owner key: ${error.message}`;
	throw new OwnerKeyExportError(error.code, message, { cause: error });
}

// ── Shared field rules ───────────────────────────────────────────────────────

function requireKey(privateKeyB64: string): string {
	try {
		return requireEd25519PrivateKeyB64(privateKeyB64, 'owner key');
	} catch (error) {
		throw new OwnerKeyExportError('malformed', error instanceof Error ? error.message : 'The owner key must be a 32-byte Ed25519 private key', { cause: error });
	}
}

function requireLabel(label: string): string {
	if (label.length > OWNER_KEY_MAX_LABEL) {
		throw new OwnerKeyExportError('malformed', `An owner key's label must be at most ${OWNER_KEY_MAX_LABEL} characters (this one has ${label.length})`);
	}
	return label;
}

function toBase64url(bytes: Uint8Array): string {
	return uint8ArrayToString(bytes, 'base64url');
}
