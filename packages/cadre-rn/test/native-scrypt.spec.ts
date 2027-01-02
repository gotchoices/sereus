/**
 * `installNativeScrypt` with `node:crypto`'s `scrypt` as the native one (the API
 * react-native-quick-crypto implements): a seal made with the pure-JavaScript scrypt opens with it.
 */
import { scrypt } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { openWithPassphrase, sealWithPassphrase, setPassphraseScrypt } from '@serfab/cadre-client/passphrase-seal';
import { installNativeScrypt, passphraseScryptOf, type NodeStyleScrypt } from '../src/native-scrypt.js';

const nodeScrypt = scrypt as unknown as NodeStyleScrypt;

describe('native scrypt', () => {
	it('derives what the pure-JavaScript scrypt derives', async () => {
		const opts = { N: 2 ** 10, r: 8, p: 1, dkLen: 32, maxmem: 2 ** 26 };
		const salt = new Uint8Array(16).fill(7);
		const password = new TextEncoder().encode('plum tree');
		expect(await passphraseScryptOf(nodeScrypt)(password, salt, opts)).toEqual(await scryptAsync(password, salt, opts));
	});

	it('opens a seal made before it was installed', async () => {
		const plain = new TextEncoder().encode('secret');
		const sealed = await sealWithPassphrase(plain, 'plum tree');
		installNativeScrypt(nodeScrypt);
		try {
			expect(await openWithPassphrase(sealed, 'plum tree', { maxSealedBytes: 1024 })).toEqual(plain);
		} finally {
			setPassphraseScrypt(scryptAsync);
		}
	});
});
