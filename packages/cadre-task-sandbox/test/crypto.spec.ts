import { afterAll, describe, expect, it } from 'vitest';
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { createSandbox, cryptoHostFunctions, memoryKeyStore, type SandboxValue } from '../src/index.js';

const sandbox = createSandbox({ workers: 1 });
afterAll(() => sandbox.close());

const identitySecret = ed25519.utils.randomSecretKey();
const identity = { publicKey: ed25519.getPublicKey(identitySecret), sign: (message: Uint8Array) => ed25519.sign(message, identitySecret) };

function run(body: string, input: SandboxValue = null, keys = memoryKeyStore()): Promise<SandboxValue> {
	return sandbox.call({
		code: `register({ run: async (input, host) => { ${body} } });`,
		handler: 'run',
		input,
		host: cryptoHostFunctions({ keys, identity }),
	});
}

describe('crypto host functions', () => {
	it('hashes bytes and text', async () => {
		const result = await run(`return [await host.sha256('abc'), await host.sha256(new Uint8Array([1, 2]))];`);
		expect(result).toEqual([sha256(new TextEncoder().encode('abc')), sha256(new Uint8Array([1, 2]))]);
	});

	it('verifies a good signature and refuses a bad or malformed one', async () => {
		const signature = ed25519.sign(new TextEncoder().encode('chit'), identitySecret);
		const result = await run(`
			const { publicKey, signature } = input;
			const bad = signature.slice(); bad[0] ^= 1;
			return [
				await host.ed25519Verify(publicKey, 'chit', signature),
				await host.ed25519Verify(publicKey, 'chit', bad),
				await host.ed25519Verify(new Uint8Array(3), 'chit', signature),
			];
		`, { publicKey: identity.publicKey, signature });
		expect(result).toEqual([true, false, false]);
	});

	it('makes a key, signs with it by handle, and deletes it, without the private key entering the sandbox', async () => {
		const keys = memoryKeyStore();
		const result = await run(`
			const { handle, publicKey } = await host.keyCreate();
			const signature = await host.keySign(handle, 'lift 7');
			const samePublic = await host.keyPublicKey(handle);
			await host.keyDelete(handle);
			let afterDelete = '';
			try { await host.keySign(handle, 'x'); } catch (e) { afterDelete = e.message; }
			return { publicKey, samePublic, signature, afterDelete };
		`, null, keys) as { publicKey: Uint8Array; samePublic: Uint8Array; signature: Uint8Array; afterDelete: string };
		expect(result.samePublic).toEqual(result.publicKey);
		expect(ed25519.verify(result.signature, new TextEncoder().encode('lift 7'), result.publicKey)).toBe(true);
		expect(result.afterDelete).toMatch(/no key/);
	});

	it('signs with the machine identity key', async () => {
		const result = await run(`return { publicKey: await host.identityPublicKey(), signature: await host.identitySign('pledge') };`) as { publicKey: Uint8Array; signature: Uint8Array };
		expect(result.publicKey).toEqual(identity.publicKey);
		expect(ed25519.verify(result.signature, new TextEncoder().encode('pledge'), identity.publicKey)).toBe(true);
	});

	it('rejects an argument of the wrong type', async () => {
		expect(await run(`try { await host.ed25519Verify('key', 'm', 'sig'); return 'ran'; } catch (e) { return e.message; }`)).toMatch(/must be a Uint8Array/);
	});
});
