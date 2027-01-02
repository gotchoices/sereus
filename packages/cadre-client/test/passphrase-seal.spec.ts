import { describe, expect, it } from 'vitest';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { openWithPassphrase, PassphraseSealError, sealWithPassphrase, setPassphraseScrypt } from '../src/passphrase-seal.js';

const PLAIN = new TextEncoder().encode('sereus-owner-grant:1.abc');
const LIMIT = { maxSealedBytes: 1024 };

async function refusal(run: () => Promise<unknown>): Promise<string> {
	try {
		await run();
	} catch (err) {
		if (err instanceof PassphraseSealError) return err.code;
		throw err;
	}
	throw new Error('expected a PassphraseSealError');
}

describe('passphrase seal', () => {
	it('opens with the password it was sealed with, and carries no plaintext', async () => {
		const sealed = await sealWithPassphrase(PLAIN, 'plum tree');
		expect(JSON.stringify(sealed)).not.toContain('abc');
		expect(await openWithPassphrase(sealed, 'plum tree', LIMIT)).toEqual(PLAIN);
	});

	it('refuses a wrong password and an altered nonce as wrong-passphrase', async () => {
		const sealed = await sealWithPassphrase(PLAIN, 'plum tree');
		expect(await refusal(() => openWithPassphrase(sealed, 'pear tree', LIMIT))).toBe('wrong-passphrase');
		const nonce = sealed.nonce.replace(/^./, c => (c === 'A' ? 'B' : 'A'));
		expect(await refusal(() => openWithPassphrase({ ...sealed, nonce }, 'plum tree', LIMIT))).toBe('wrong-passphrase');
	});

	it('refuses a cost over the cap before any work, and a malformed envelope', async () => {
		const sealed = await sealWithPassphrase(PLAIN, 'plum tree');
		expect(await refusal(() => openWithPassphrase({ ...sealed, kdf: { ...sealed.kdf, N: 2 ** 22 } }, 'plum tree', LIMIT))).toBe('cost-too-high');
		expect(await refusal(() => openWithPassphrase({ ...sealed, kdf: { ...sealed.kdf, name: 'argon2' } }, 'plum tree', LIMIT))).toBe('malformed');
		expect(await refusal(() => openWithPassphrase({ ...sealed, sealed: '!' }, 'plum tree', LIMIT))).toBe('malformed');
		expect(await refusal(() => openWithPassphrase(sealed, 'plum tree', { maxSealedBytes: 20 }))).toBe('malformed');
	});

	it('refuses an empty password when sealing', async () => {
		expect(await refusal(() => sealWithPassphrase(PLAIN, ''))).toBe('malformed');
	});
});

describe('a platform scrypt', () => {
	it('derives every key after it is set, and opens what the default sealed', async () => {
		const sealed = await sealWithPassphrase(PLAIN, 'plum tree');
		let calls = 0;
		setPassphraseScrypt((password, salt, opts) => { calls++; return scryptAsync(password, salt, opts); });
		try {
			expect(await openWithPassphrase(sealed, 'plum tree', LIMIT)).toEqual(PLAIN);
			expect(calls).toBe(1);
		} finally {
			setPassphraseScrypt(scryptAsync);
		}
	});
});
