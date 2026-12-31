import { afterAll, describe, expect, it } from 'vitest';
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { createSandbox, cryptoHostFunctions, localKeyStore, memoryKeyStore, type KeyStore, type LocalStore, type SandboxValue } from '../src/index.js';

const sandbox = createSandbox({ workers: 1 });
afterAll(() => sandbox.close());

const otherSecret = ed25519.utils.randomSecretKey();
const otherPublic = ed25519.getPublicKey(otherSecret);

function run(body: string, input: SandboxValue = null, keys: KeyStore = memoryKeyStore()): Promise<SandboxValue> {
	return sandbox.call({
		code: `register({ run: async (input, host) => { ${body} } });`,
		handler: 'run',
		input,
		host: cryptoHostFunctions({ keys }),
	});
}

/** A node-local slot in memory, as `NodeExtensionContext.local` gives a package. */
function memoryLocal(): LocalStore & { readonly held: Map<string, string> } {
	const held = new Map<string, string>();
	return {
		held,
		get: (key) => Promise.resolve(held.get(key)),
		set: (key, value) => Promise.resolve(void held.set(key, value)),
		delete: (key) => Promise.resolve(void held.delete(key)),
	};
}

describe('crypto host functions', () => {
	it('hashes bytes and text', async () => {
		const result = await run(`return [await host.sha256('abc'), await host.sha256(new Uint8Array([1, 2]))];`);
		expect(result).toEqual([sha256(new TextEncoder().encode('abc')), sha256(new Uint8Array([1, 2]))]);
	});

	it('verifies a good signature and refuses a bad or malformed one', async () => {
		const signature = ed25519.sign(new TextEncoder().encode('chit'), otherSecret);
		const result = await run(`
			const { publicKey, signature } = input;
			const bad = signature.slice(); bad[0] ^= 1;
			return [
				await host.ed25519Verify(publicKey, 'chit', signature),
				await host.ed25519Verify(publicKey, 'chit', bad),
				await host.ed25519Verify(new Uint8Array(3), 'chit', signature),
			];
		`, { publicKey: otherPublic, signature });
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

	it('offers no signing with the machine\'s own keys', async () => {
		expect(await run(`return [typeof host.identitySign, typeof host.identityPublicKey];`)).toEqual(['undefined', 'undefined']);
	});

	it('refuses a handle keyCreate could not have made', async () => {
		const refused = await run(`
			const out = [];
			for (const handle of ['../other', 'AB'.repeat(16), 7]) {
				try { await host.keySign(handle, 'x'); out.push('signed'); } catch (e) { out.push(e.message); }
			}
			return out;
		`);
		expect(refused).toEqual(Array(3).fill('keySign: not a key handle'));
	});
});

describe('localKeyStore', () => {
	it('keeps a made key across calls and stores, as a machine restart would', async () => {
		const local = memoryLocal();
		const made = await run(`return await host.keyCreate();`, null, localKeyStore(local, 'org.example.app')) as { handle: string; publicKey: Uint8Array };
		const signature = await run(`return await host.keySign(input, 'later step');`, made.handle, localKeyStore(local, 'org.example.app')) as Uint8Array;
		expect(ed25519.verify(signature, new TextEncoder().encode('later step'), made.publicKey)).toBe(true);
		expect([...local.held.keys()]).toEqual([expect.stringMatching(new RegExp(`^made-keys/[0-9a-f]{32}/${made.handle}$`))]);
	});

	it('keeps one app\'s keys from another app\'s code', async () => {
		const local = memoryLocal();
		const made = await run(`return await host.keyCreate();`, null, localKeyStore(local, 'org.example.app')) as { handle: string };
		const other = await run(`try { await host.keySign(input, 'x'); return 'signed'; } catch (e) { return e.message; }`, made.handle, localKeyStore(local, 'org.example.other'));
		expect(other).toBe(`keySign: no key ${made.handle}`);
	});

	it('removes a deleted key from the slot', async () => {
		const local = memoryLocal();
		await run(`const { handle } = await host.keyCreate(); await host.keyDelete(handle); return null;`, null, localKeyStore(local, 'org.example.app'));
		expect(local.held.size).toBe(0);
	});

	it('rejects an argument of the wrong type', async () => {
		expect(await run(`try { await host.ed25519Verify('key', 'm', 'sig'); return 'ran'; } catch (e) { return e.message; }`)).toMatch(/must be a Uint8Array/);
	});
});
