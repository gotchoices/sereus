/**
 * Sealing a join grant in the Sereus folder under a password
 * (docs/design/cadre-client-shared-folder.md → "Letting other apps join"): scrypt over the password,
 * then XChaCha20-Poly1305, the scheme and limits of a locked owner-key export
 * (docs/cadre/owner-keys.md → "Exporting and importing an owner key"). The scrypt parameters ride in
 * the entry, so a later default still opens an old one, and a cap on them keeps a hostile entry from
 * holding a phone busy.
 *
 * NOTE: cadre-core keeps the same scheme private to `owner-key-export.ts`. Once it exports a generic
 * passphrase seal, this module becomes a call to it.
 *
 * SECURITY: the grant text and the password are secrets; no error here carries either.
 */
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { randomBytes } from '@noble/hashes/utils.js';
import { fromString, toString } from 'uint8arrays';
import { CadreFailure } from '../result.js';
import type { FolderGrant } from '../shared-folder/entries.js';

type SealedGrant = NonNullable<FolderGrant['locked']>;

interface ScryptCost { N: number; r: number; p: number }

/** About 140 ms and 64 MiB on Node; the locked owner-key export's cost. */
const DEFAULT_COST: ScryptCost = { N: 2 ** 16, r: 8, p: 1 };
/** The most work an entry may ask for: sixteen times the default, as for a locked owner key. */
const MAX_N = 2 ** 20;
const MAX_R_TIMES_P = 8;
const MAXMEM = 128 * MAX_R_TIMES_P * (MAX_N + MAX_R_TIMES_P + 1);
const SALT_BYTES = 16;
const NONCE_BYTES = 24;

const b64 = (bytes: Uint8Array) => toString(bytes, 'base64url');

function derive(password: string, cost: ScryptCost, salt: Uint8Array): Promise<Uint8Array> {
	// NFKC, so one password typed on keyboards that compose characters differently derives one key.
	const bytes = new TextEncoder().encode(password.normalize('NFKC'));
	return scryptAsync(bytes, salt, { ...cost, dkLen: 32, maxmem: MAXMEM });
}

/** Seal grant text under a non-empty password. */
export async function sealGrant(text: string, password: string): Promise<SealedGrant> {
	if (password.length === 0) throw new CadreFailure('not-supported', 'A password must not be empty; leave it out for an open grant');
	const salt = randomBytes(SALT_BYTES);
	const nonce = randomBytes(NONCE_BYTES);
	const key = await derive(password, DEFAULT_COST, salt);
	const sealed = xchacha20poly1305(key, nonce).encrypt(new TextEncoder().encode(text));
	return { kdf: { name: 'scrypt', ...DEFAULT_COST, salt: b64(salt) }, nonce: b64(nonce), sealed: b64(sealed) };
}

const damaged = () => new CadreFailure('invalid-credential', 'The sealed join grant in the Sereus folder is damaged', { reason: 'damaged' });
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

function bytesOf(value: unknown, min: number, max: number): Uint8Array {
	if (typeof value !== 'string') throw damaged();
	let bytes: Uint8Array;
	try {
		bytes = fromString(value, 'base64url');
	} catch {
		throw damaged();  // the cause could echo the field; none is kept
	}
	if (bytes.length < min || bytes.length > max) throw damaged();
	return bytes;
}

/** The entry's scrypt cost, refused before any work when it is malformed or over the cap. */
function costOf(kdf: Record<string, unknown>): ScryptCost {
	const { name, N, r, p } = kdf;
	if (name !== 'scrypt' || !isCount(N) || N < 2 || (N & (N - 1)) !== 0 || !isCount(r) || !isCount(p)) throw damaged();
	if (N > MAX_N || r * p > MAX_R_TIMES_P) {
		throw new CadreFailure('invalid-credential', 'The sealed join grant asks for more work to open than this app allows', { reason: 'cost-too-high' });
	}
	return { N, r, p };
}

/**
 * Open a sealed grant. A wrong password, or an entry altered since it was sealed, is
 * `invalid-credential` / `wrong-passphrase`.
 */
export async function openGrant(locked: SealedGrant, password: string): Promise<string> {
	const cost = costOf(locked.kdf);
	const salt = bytesOf(locked.kdf.salt, 1, 64);
	const nonce = bytesOf(locked.nonce, NONCE_BYTES, NONCE_BYTES);
	const sealed = bytesOf(locked.sealed, 16, 16384);
	const key = await derive(password, cost, salt);
	try {
		return new TextDecoder().decode(xchacha20poly1305(key, nonce).decrypt(sealed));
	} catch {
		throw new CadreFailure('invalid-credential', 'The password does not open this join grant', { reason: 'wrong-passphrase' });
	}
}
