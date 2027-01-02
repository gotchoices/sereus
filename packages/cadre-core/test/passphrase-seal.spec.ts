import { describe, expect, it } from 'vitest';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { checkPassphraseSealed, openWithPassphrase, PassphraseSealError, sealWithPassphrase, setPassphraseScrypt } from '../src/passphrase-seal.js';

const PLAIN = new TextEncoder().encode('sereus-owner-grant:1.secret');
const LIMIT = { maxSealedBytes: 1024 };

async function refusalCode(run: () => unknown): Promise<string> {
	try {
		await run();
	} catch (error) {
		if (error instanceof PassphraseSealError) return error.code;
		throw error;
	}
	throw new Error('expected a PassphraseSealError');
}

describe('passphrase seal', () => {
	it('opens with the passphrase it was sealed with, and carries no plaintext', async () => {
		const sealed = await sealWithPassphrase(PLAIN, 'plum tree');
		expect(JSON.stringify(sealed)).not.toContain('secret');
		expect(checkPassphraseSealed(sealed, LIMIT)).toBe(sealed);
		expect(await openWithPassphrase(sealed, 'plum tree', LIMIT)).toEqual(PLAIN);
	});

	it('refuses a wrong passphrase and an altered nonce as wrong-passphrase', async () => {
		const sealed = await sealWithPassphrase(PLAIN, 'plum tree');
		expect(await refusalCode(() => openWithPassphrase(sealed, 'pear tree', LIMIT))).toBe('wrong-passphrase');
		const nonce = sealed.nonce.replace(/^./, c => (c === 'A' ? 'B' : 'A'));
		expect(await refusalCode(() => openWithPassphrase({ ...sealed, nonce }, 'plum tree', LIMIT))).toBe('wrong-passphrase');
	});

	it('refuses a cost over the cap and a malformed envelope before deriving', async () => {
		const sealed = await sealWithPassphrase(PLAIN, 'plum tree');
		expect(await refusalCode(() => checkPassphraseSealed({ ...sealed, kdf: { ...sealed.kdf, N: 2 ** 22 } }, LIMIT))).toBe('cost-too-high');
		expect(await refusalCode(() => checkPassphraseSealed({ ...sealed, kdf: { ...sealed.kdf, name: 'argon2' } }, LIMIT))).toBe('malformed');
		expect(await refusalCode(() => checkPassphraseSealed(sealed, { maxSealedBytes: 20 }))).toBe('malformed');
		expect(await refusalCode(() => checkPassphraseSealed('text', LIMIT))).toBe('malformed');
	});

	it('refuses an empty passphrase when sealing', async () => {
		expect(await refusalCode(() => sealWithPassphrase(PLAIN, ''))).toBe('malformed');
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
