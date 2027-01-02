/**
 * Sealing a secret under the person's password: scrypt over the password, then XChaCha20-Poly1305,
 * the scheme and limits of a locked owner-key export (docs/cadre/owner-keys.md → "Exporting and
 * importing an owner key"). Used for the join grant left in the Sereus folder and for a member
 * backup. The envelope carries its scrypt parameters, so a later default still opens an old one,
 * and the opener caps them before deriving, so a hostile envelope cannot hold a phone busy.
 *
 * NOTE: a copy of cadre-core's private scheme, under the names cadre-core's pull request
 * gotchoices/sereus#115 exports (`sealWithPassphrase`, `openWithPassphrase`, `PassphraseSealError`);
 * once it is merged this module becomes those imports and the `@noble` dependency goes.
 *
 * A phone replaces the key derivation with a native scrypt (`setPassphraseScrypt`; on React Native
 * `@serfab/cadre-rn/polyfills/native-crypto` installs react-native-quick-crypto's): in pure
 * JavaScript under Hermes one derivation at the default cost took about 34 s on a Galaxy S20, and
 * about 140 ms natively. This module loads no cadre-core, so a boot polyfill can import it before
 * libp2p loads.
 *
 * SECURITY: no error here carries the password or the plaintext.
 */
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { randomBytes } from '@noble/hashes/utils.js';
import { fromString, toString } from 'uint8arrays';

/** A sealed envelope as JSON carries it; every binary field is base64url. */
export interface PassphraseSealed {
	kdf: { name: 'scrypt'; N: number; r: number; p: number; salt: string };
	nonce: string;
	sealed: string;
}

export type PassphraseSealErrorCode = 'malformed' | 'wrong-passphrase' | 'cost-too-high';

export class PassphraseSealError extends Error {
	constructor(readonly code: PassphraseSealErrorCode, message: string) {
		super(message);
		this.name = 'PassphraseSealError';
	}
}

interface ScryptCost { N: number; r: number; p: number }

/** The sealer's cost, the locked owner-key export's. */
const DEFAULT_COST: ScryptCost = { N: 2 ** 16, r: 8, p: 1 };
/** The most work an envelope may ask for: sixteen times the default, as for a locked owner key. */
const MAX_N = 2 ** 20;
const MAX_R_TIMES_P = 8;
const MAXMEM = 128 * MAX_R_TIMES_P * (MAX_N + MAX_R_TIMES_P + 1);
const SALT_BYTES = 16;
const NONCE_BYTES = 24;
const TAG_BYTES = 16;

const b64 = (bytes: Uint8Array) => toString(bytes, 'base64url');
const malformed = (what: string) => new PassphraseSealError('malformed', `A sealed envelope's ${what} is not usable`);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

/** A scrypt a platform supplies: the same inputs and output as `@noble/hashes`' `scryptAsync`. */
export type PassphraseScrypt = (password: Uint8Array, salt: Uint8Array, opts: ScryptCost & { dkLen: number; maxmem: number }) => Promise<Uint8Array>;

let scrypt: PassphraseScrypt = scryptAsync;

/** Replace the pure-JavaScript scrypt with the platform's native one, for every seal and open after this call. */
export function setPassphraseScrypt(impl: PassphraseScrypt): void {
	scrypt = impl;
}

function derive(password: string, cost: ScryptCost, salt: Uint8Array): Promise<Uint8Array> {
	// NFKC, so one password typed on keyboards that compose characters differently derives one key.
	const bytes = new TextEncoder().encode(password.normalize('NFKC'));
	return scrypt(bytes, salt, { ...cost, dkLen: 32, maxmem: MAXMEM });
}

/** Seal `plain` under a non-empty password. */
export async function sealWithPassphrase(plain: Uint8Array, password: string): Promise<PassphraseSealed> {
	if (password.length === 0) throw new PassphraseSealError('malformed', 'A password must not be empty');
	const salt = randomBytes(SALT_BYTES);
	const nonce = randomBytes(NONCE_BYTES);
	const key = await derive(password, DEFAULT_COST, salt);
	return { kdf: { name: 'scrypt', ...DEFAULT_COST, salt: b64(salt) }, nonce: b64(nonce), sealed: b64(xchacha20poly1305(key, nonce).encrypt(plain)) };
}

function bytesOf(value: unknown, what: string, min: number, max: number): Uint8Array {
	if (typeof value !== 'string') throw malformed(what);
	let bytes: Uint8Array;
	try {
		bytes = fromString(value, 'base64url');
	} catch {
		throw malformed(what);  // the cause could echo the field; none is kept
	}
	if (bytes.length < min || bytes.length > max) throw malformed(what);
	return bytes;
}

/** The envelope's scrypt cost, refused before any work when malformed or over the cap. */
function costOf(kdf: unknown): ScryptCost {
	if (typeof kdf !== 'object' || kdf === null) throw malformed('key derivation');
	const { name, N, r, p } = kdf as Record<string, unknown>;
	if (name !== 'scrypt' || !isCount(N) || N < 2 || (N & (N - 1)) !== 0 || !isCount(r) || !isCount(p)) throw malformed('key derivation');
	if (N > MAX_N || r * p > MAX_R_TIMES_P) throw new PassphraseSealError('cost-too-high', 'This asks for more work to open than this app allows');
	return { N, r, p };
}

/** Open an envelope. A wrong password, or an envelope altered since it was sealed, is `wrong-passphrase`. */
export async function openWithPassphrase(value: unknown, password: string, opts: { maxSealedBytes: number }): Promise<Uint8Array> {
	if (typeof value !== 'object' || value === null) throw malformed('shape');
	const { kdf, nonce, sealed } = value as Record<string, unknown>;
	const cost = costOf(kdf);
	const salt = bytesOf((kdf as Record<string, unknown>).salt, 'salt', 1, 64);
	const iv = bytesOf(nonce, 'nonce', NONCE_BYTES, NONCE_BYTES);
	const box = bytesOf(sealed, 'sealed part', TAG_BYTES, opts.maxSealedBytes);
	const key = await derive(password, cost, salt);
	try {
		return xchacha20poly1305(key, iv).decrypt(box);
	} catch {
		throw new PassphraseSealError('wrong-passphrase', 'The password does not open this, or it was altered');
	}
}
