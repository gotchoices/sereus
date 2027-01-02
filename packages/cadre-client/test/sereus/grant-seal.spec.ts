import { describe, expect, it } from 'vitest';
import { openGrant, sealGrant } from '../../src/sereus/grant-seal.js';
import { CadreFailure } from '../../src/result.js';

const TEXT = 'sereus-owner-grant:1.abc';

async function refusal(p: Promise<unknown>): Promise<string | undefined> {
	try {
		await p;
	} catch (err) {
		if (err instanceof CadreFailure) return `${err.cadreError.kind}/${err.cadreError.reason}`;
		throw err;
	}
	return undefined;
}

describe('grant seal', () => {
	it('opens with the password it was sealed with', async () => {
		const locked = await sealGrant(TEXT, 'plum tree');
		expect(JSON.stringify(locked)).not.toContain('abc');
		expect(await openGrant(locked, 'plum tree')).toBe(TEXT);
	});

	it('refuses a wrong password and an altered seal as wrong-passphrase', async () => {
		const locked = await sealGrant(TEXT, 'plum tree');
		expect(await refusal(openGrant(locked, 'pear tree'))).toBe('invalid-credential/wrong-passphrase');
		const altered = { ...locked, nonce: locked.nonce.replace(/^./, c => (c === 'A' ? 'B' : 'A')) };
		expect(await refusal(openGrant(altered, 'plum tree'))).toBe('invalid-credential/wrong-passphrase');
	});

	it('refuses a cost over the cap before any work, and a damaged entry', async () => {
		const locked = await sealGrant(TEXT, 'plum tree');
		expect(await refusal(openGrant({ ...locked, kdf: { ...locked.kdf, N: 2 ** 22 } }, 'plum tree'))).toBe('invalid-credential/cost-too-high');
		expect(await refusal(openGrant({ ...locked, kdf: { ...locked.kdf, name: 'argon2' } }, 'plum tree'))).toBe('invalid-credential/damaged');
		expect(await refusal(openGrant({ ...locked, sealed: '!' }, 'plum tree'))).toBe('invalid-credential/damaged');
	});

	it('refuses an empty password when sealing', async () => {
		expect(await refusal(sealGrant(TEXT, ''))).toBe('not-supported/undefined');
	});
});
