/**
 * Hashing, signature checks and signing as host functions (docs/design/cadre-task.md → "Signing").
 * They run in the machine's own thread, at native speed, and a private key never enters the
 * sandbox: the code names a key it had made by a handle, and the machine signs with it.
 *
 * Bytes cross as `Uint8Array`. Where a function takes a message, a string is read as UTF-8.
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import type { HostFunction } from './sandbox.js';
import type { SandboxValue } from './protocol.js';

/**
 * Where keys the code had made are kept, by handle: on a machine, the app's node-local slot,
 * so a key never leaves the machine that made it.
 */
export interface KeyStore {
	get(handle: string): Promise<Uint8Array | undefined>;
	put(handle: string, privateKey: Uint8Array): Promise<void>;
	delete(handle: string): Promise<void>;
}

/** A key the machine holds and signs with for the code, such as its identity key. */
export interface Signer {
	readonly publicKey: Uint8Array;
	sign(message: Uint8Array): Uint8Array | Promise<Uint8Array>;
}

export interface CryptoHostOptions {
	/** Enables `keyCreate`, `keyPublicKey`, `keySign` and `keyDelete`. */
	readonly keys?: KeyStore;
	/** Enables `identityPublicKey` and `identitySign`, with the machine's identity key. */
	readonly identity?: Signer;
}

/**
 * The crypto host functions, to merge into a call's `host`:
 * - `sha256(data)` → 32 bytes.
 * - `ed25519Verify(publicKey, message, signature)` → whether the signature is good; false for
 *   one that is malformed.
 * - `keyCreate()` → `{ handle, publicKey }` of a new Ed25519 key, kept in the key store.
 * - `keyPublicKey(handle)`, `keySign(handle, message)`, `keyDelete(handle)`.
 * - `identityPublicKey()`, `identitySign(message)`.
 */
export function cryptoHostFunctions(options: CryptoHostOptions = {}): Record<string, HostFunction> {
	return {
		sha256: ([data]) => sha256(message(data, 'sha256')),
		ed25519Verify: ([publicKey, signed, signature]) => verify(bytes(publicKey, 'ed25519Verify: publicKey'), message(signed, 'ed25519Verify'), bytes(signature, 'ed25519Verify: signature')),
		...(options.keys ? keyFunctions(options.keys) : {}),
		...(options.identity ? identityFunctions(options.identity) : {}),
	};
}

function keyFunctions(keys: KeyStore): Record<string, HostFunction> {
	const privateKey = async (handle: SandboxValue, fn: string): Promise<Uint8Array> => {
		if (typeof handle !== 'string') throw new TypeError(`${fn}: the handle must be a string`);
		const key = await keys.get(handle);
		if (!key) throw new Error(`${fn}: no key ${handle}`);
		return key;
	};
	return {
		keyCreate: async () => {
			const secretKey = ed25519.utils.randomSecretKey();
			const handle = hex(crypto.getRandomValues(new Uint8Array(16)));
			await keys.put(handle, secretKey);
			return { handle, publicKey: ed25519.getPublicKey(secretKey) };
		},
		keyPublicKey: async ([handle]) => ed25519.getPublicKey(await privateKey(handle, 'keyPublicKey')),
		keySign: async ([handle, signed]) => ed25519.sign(message(signed, 'keySign'), await privateKey(handle, 'keySign')),
		keyDelete: async ([handle]) => {
			if (typeof handle !== 'string') throw new TypeError('keyDelete: the handle must be a string');
			await keys.delete(handle);
			return null;
		},
	};
}

function identityFunctions(identity: Signer): Record<string, HostFunction> {
	return {
		identityPublicKey: () => identity.publicKey,
		identitySign: async ([signed]) => await identity.sign(message(signed, 'identitySign')),
	};
}

/** A key store in memory, for tests and for code tried outside a machine. */
export function memoryKeyStore(): KeyStore {
	const held = new Map<string, Uint8Array>();
	return {
		get: (handle) => Promise.resolve(held.get(handle)),
		put: (handle, privateKey) => {
			held.set(handle, privateKey.slice());
			return Promise.resolve();
		},
		delete: (handle) => {
			held.delete(handle);
			return Promise.resolve();
		},
	};
}

/** A malformed key or signature is a bad signature, not a failure of the call. */
function verify(publicKey: Uint8Array, signed: Uint8Array, signature: Uint8Array): boolean {
	if (publicKey.length !== 32 || signature.length !== 64) return false;
	try {
		return ed25519.verify(signature, signed, publicKey);
	} catch {
		// noble throws for a point that is not on the curve: that key verifies nothing.
		return false;
	}
}

function bytes(value: SandboxValue, what: string): Uint8Array {
	if (!(value instanceof Uint8Array)) throw new TypeError(`${what} must be a Uint8Array`);
	return value;
}

function message(value: SandboxValue, fn: string): Uint8Array {
	if (typeof value === 'string') return new TextEncoder().encode(value);
	return bytes(value, `${fn}: the message`);
}

function hex(data: Uint8Array): string {
	return Array.from(data, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
