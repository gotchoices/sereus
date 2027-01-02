/**
 * Sealing bytes under a passphrase: scrypt derives a 32-byte key from the passphrase, then
 * XChaCha20-Poly1305 seals the bytes. The envelope carries its own scrypt parameters, so a later
 * default still opens an old one, and the opener caps them before deriving, so a hostile envelope
 * cannot keep a device busy for minutes.
 *
 * Used by the locked owner-key export (`owner-key-export.ts`) and exported for apps that seal
 * their own secrets the same way, such as cadre-client's password-sealed join grant in the Sereus
 * folder. No error carries the passphrase or the plaintext. `@noble/hashes` and `@noble/ciphers`
 * are pure JS and random bytes come from `crypto.getRandomValues`, so this loads on React Native
 * and in the browser.
 */
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { randomBytes } from '@noble/hashes/utils.js';
import { fromString as uint8ArrayFromString, toString as uint8ArrayToString } from 'uint8arrays';

/** A sealed envelope, as JSON carries it; every binary field is base64url. */
export interface PassphraseSealed {
	kdf: { name: 'scrypt'; N: number; r: number; p: number; salt: string };
	nonce: string;
	sealed: string;
}

export type PassphraseSealErrorCode =
	/** The envelope is not well formed, or the passphrase given to seal is empty. */
	| 'malformed'
	/** The passphrase does not open the envelope, or the envelope was altered. */
	| 'wrong-passphrase'
	/** The envelope asks for more scrypt work than {@link MAX_SCRYPT_N} and {@link MAX_SCRYPT_R_TIMES_P} allow. */
	| 'cost-too-high';

export class PassphraseSealError extends Error {
	readonly code: PassphraseSealErrorCode;

	constructor(code: PassphraseSealErrorCode, message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = 'PassphraseSealError';
		this.code = code;
	}
}

interface ScryptCost {
	N: number;
	r: number;
	p: number;
}

/**
 * The sealer's scrypt cost: about 140 ms and 64 MiB on Node 24 (x64, measured with
 * `scryptAsync`). In pure JavaScript under Hermes one derivation took about 34 s on a Galaxy S20, and
 * about 140 ms through react-native-quick-crypto's native scrypt, so a phone installs a native one
 * ({@link setPassphraseScrypt}).
 */
const DEFAULT_SCRYPT_COST: ScryptCost = { N: 2 ** 16, r: 8, p: 1 };

/**
 * The most scrypt work the opener runs, checked before deriving: N at most 2^20 and r·p at most 8,
 * sixteen times the default's work. At the cap scrypt takes about 2.5 s and 1 GiB on Node 24.
 * NOTE: unmeasured on Hermes; if a device run shows the cap runs for minutes or exhausts memory,
 * lower these two.
 */
export const MAX_SCRYPT_N = 2 ** 20;
export const MAX_SCRYPT_R_TIMES_P = 8;

/** noble's `maxmem` for {@link MAX_SCRYPT_N}: its default (1 GiB + 1 KiB) is below what the cap itself needs, `128·r·(N + p + 1)` bytes. */
const SCRYPT_MAXMEM = 128 * MAX_SCRYPT_R_TIMES_P * (MAX_SCRYPT_N + MAX_SCRYPT_R_TIMES_P + 1);

const SCRYPT_SALT_BYTES = 16;
const MAX_SCRYPT_SALT_BYTES = 64;
const XCHACHA_NONCE_BYTES = 24;
const POLY1305_TAG_BYTES = 16;

/** An envelope read and checked, its binary fields decoded. */
interface OpenableEnvelope extends ScryptCost {
	salt: Uint8Array;
	nonce: Uint8Array;
	sealed: Uint8Array;
}

/**
 * Seal `plain` under a non-empty `passphrase`.
 *
 * @throws {PassphraseSealError} `malformed` for an empty passphrase.
 */
export async function sealWithPassphrase(plain: Uint8Array, passphrase: string): Promise<PassphraseSealed> {
	if (passphrase.length === 0) {
		throw new PassphraseSealError('malformed', 'A passphrase must not be empty');
	}
	const salt = randomBytes(SCRYPT_SALT_BYTES);
	const nonce = randomBytes(XCHACHA_NONCE_BYTES);
	const key = await deriveKey(passphrase, DEFAULT_SCRYPT_COST, salt);
	return {
		kdf: { name: 'scrypt', ...DEFAULT_SCRYPT_COST, salt: toBase64url(salt) },
		nonce: toBase64url(nonce),
		sealed: toBase64url(xchacha20poly1305(key, nonce).encrypt(plain)),
	};
}

/**
 * Check an envelope's shape and scrypt cost without deriving a key, so a caller refuses a hostile
 * one before asking for the passphrase. `maxSealedBytes` bounds what the opener would decrypt.
 *
 * @throws {PassphraseSealError} `malformed` or `cost-too-high`.
 */
export function checkPassphraseSealed(value: unknown, opts: { maxSealedBytes: number }): PassphraseSealed {
	readEnvelope(value, opts.maxSealedBytes);
	return value as PassphraseSealed;
}

/**
 * Open an envelope with its passphrase.
 *
 * @throws {PassphraseSealError} as {@link checkPassphraseSealed}, and `wrong-passphrase` when the
 *   passphrase does not open it or the sealed part, nonce or scrypt parameters were altered.
 */
export async function openWithPassphrase(value: unknown, passphrase: string, opts: { maxSealedBytes: number }): Promise<Uint8Array> {
	const envelope = readEnvelope(value, opts.maxSealedBytes);
	const key = await deriveKey(passphrase, envelope, envelope.salt);
	try {
		return xchacha20poly1305(key, envelope.nonce).decrypt(envelope.sealed);
	} catch (error) {
		throw new PassphraseSealError('wrong-passphrase', 'The passphrase does not open this, or it was altered', { cause: error });
	}
}

/** A scrypt a platform supplies: the same inputs and output as `@noble/hashes`' `scryptAsync`. */
export type PassphraseScrypt = (password: Uint8Array, salt: Uint8Array, opts: ScryptCost & { dkLen: number; maxmem: number }) => Promise<Uint8Array>;

let scrypt: PassphraseScrypt = scryptAsync;

/**
 * Replace the pure-JavaScript scrypt with the platform's native one, for every seal and open after
 * this call (the locked owner-key export included). A phone calls it once at start.
 */
export function setPassphraseScrypt(impl: PassphraseScrypt): void {
	scrypt = impl;
}

/** scrypt's async form yields to the event loop every few milliseconds, so a phone's UI keeps drawing while it runs. */
function deriveKey(passphrase: string, cost: ScryptCost, salt: Uint8Array): Promise<Uint8Array> {
	// NFKC, so one passphrase typed on keyboards that compose its characters differently derives one key.
	const password = new TextEncoder().encode(passphrase.normalize('NFKC'));
	return scrypt(password, salt, { N: cost.N, r: cost.r, p: cost.p, dkLen: 32, maxmem: SCRYPT_MAXMEM });
}

function readEnvelope(value: unknown, maxSealedBytes: number): OpenableEnvelope {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		throw new PassphraseSealError('malformed', 'A sealed envelope must be a JSON object');
	}
	const { kdf, nonce, sealed } = value as Record<string, unknown>;
	if (typeof kdf !== 'object' || kdf === null || Array.isArray(kdf)) {
		throw new PassphraseSealError('malformed', 'A sealed envelope must name its key derivation');
	}
	const { name, N, r, p, salt } = kdf as Record<string, unknown>;
	if (name !== 'scrypt') {
		throw new PassphraseSealError('malformed', `A sealed envelope must use scrypt (this one names ${JSON.stringify(name)})`);
	}
	return {
		...requireScryptCost(N, r, p),
		salt: requireBytes(salt, 'salt', 1, MAX_SCRYPT_SALT_BYTES),
		nonce: requireBytes(nonce, 'nonce', XCHACHA_NONCE_BYTES, XCHACHA_NONCE_BYTES),
		sealed: requireBytes(sealed, 'sealed part', POLY1305_TAG_BYTES, maxSealedBytes),
	};
}

function requireScryptCost(N: unknown, r: unknown, p: unknown): ScryptCost {
	if (!isPositiveInteger(N) || N < 2 || (N & (N - 1)) !== 0 || !isPositiveInteger(r) || !isPositiveInteger(p)) {
		throw new PassphraseSealError('malformed', 'A sealed envelope\'s scrypt parameters must be positive integers, N a power of two');
	}
	if (N > MAX_SCRYPT_N || r * p > MAX_SCRYPT_R_TIMES_P) {
		throw new PassphraseSealError('cost-too-high', `This asks for more work to open than this app allows (scrypt N ${N}, r ${r}, p ${p})`);
	}
	return { N, r, p };
}

function isPositiveInteger(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function requireBytes(value: unknown, field: string, minBytes: number, maxBytes: number): Uint8Array {
	let bytes: Uint8Array | undefined;
	if (typeof value === 'string') {
		try {
			bytes = uint8ArrayFromString(value, 'base64url');
		} catch (error) {
			throw new PassphraseSealError('malformed', `A sealed envelope's ${field} must be base64url`, { cause: error });
		}
	}
	if (bytes === undefined || bytes.length < minBytes || bytes.length > maxBytes) {
		throw new PassphraseSealError('malformed', `A sealed envelope's ${field} must be ${minBytes === maxBytes ? minBytes : `${minBytes} to ${maxBytes}`} bytes of base64url`);
	}
	return bytes;
}

function toBase64url(bytes: Uint8Array): string {
	return uint8ArrayToString(bytes, 'base64url');
}
