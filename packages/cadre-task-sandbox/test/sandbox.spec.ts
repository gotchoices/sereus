import { afterAll, describe, expect, it } from 'vitest';
import {
	createSandbox,
	SandboxAbortedError,
	SandboxCodeError,
	SandboxMemoryError,
	SandboxTimeoutError,
	type SandboxCall,
	type SandboxValue,
} from '../src/index.js';

const sandbox = createSandbox({ workers: 2 });
afterAll(() => sandbox.close());

/** Code that registers one handler, `run`, whose body is `body` with `input` and `host` in scope. */
function code(body: string): string {
	return `register({ run: async (input, host) => { ${body} } });`;
}

function call(body: string, extra: Partial<SandboxCall> = {}): Promise<SandboxValue> {
	return sandbox.call({ code: code(body), handler: 'run', input: null, host: {}, ...extra });
}

describe('the sandbox runs a handler', () => {
	it('returns what the handler returns, given its input', async () => {
		expect(await call('return { doubled: input.n * 2, bytes: new Uint8Array([1, 2]) };', { input: { n: 21 } }))
			.toEqual({ doubled: 42, bytes: new Uint8Array([1, 2]) });
	});

	it('calls host functions and gets their answers, and their throws as rejections', async () => {
		const seen: SandboxValue[][] = [];
		const result = await call(
			`const a = await host.add(2, 3);
			let refused = '';
			try { await host.refuse(); } catch (e) { refused = e.message; }
			return { a, refused };`,
			{
				host: {
					add: (args) => { seen.push([...args]); return (args[0] as number) + (args[1] as number); },
					refuse: () => { throw new Error('not allowed'); },
				},
			},
		);
		expect(result).toEqual({ a: 5, refused: 'not allowed' });
		expect(seen).toEqual([[2, 3]]);
	});

	it('passes bytes to a host function and back as Uint8Array', async () => {
		const result = await call(
			`const back = await host.reverse(new Uint8Array([1, 2, 3]));
			return { back, isBytes: back instanceof Uint8Array };`,
			{ host: { reverse: ([bytes]) => (bytes as Uint8Array).slice().reverse() } },
		);
		expect(result).toEqual({ back: new Uint8Array([3, 2, 1]), isBytes: true });
	});

	it('offers base64 and random bytes', async () => {
		const result = await call(
			`const random = crypto.getRandomValues(new Uint8Array(16));
			return { b64: btoa('hi'), text: atob('aGk='), randomLength: random.length, nonZero: random.some((b) => b !== 0) };`,
		);
		expect(result).toEqual({ b64: 'aGk=', text: 'hi', randomLength: 16, nonZero: true });
	});

	it('reports a handler that throws, with the error the code threw', async () => {
		const error = await call('throw new RangeError("out of range");').catch((e: unknown) => e);
		expect(error).toBeInstanceOf(SandboxCodeError);
		expect(error).toMatchObject({ message: 'out of range', codeErrorName: 'RangeError' });
	});

	it('reports code that registers no handler by the name called', async () => {
		const error = await sandbox.call({ code: code('return 1;'), handler: 'other', input: null, host: {} }).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(SandboxCodeError);
		expect((error as Error).message).toMatch(/no handler named other/);
	});

	it('passes the code console to the log', async () => {
		const lines: string[] = [];
		await call('console.log("hello", { a: 1 }); console.warn(2n); return null;', { log: (level, text) => lines.push(`${level}:${text}`) });
		expect(lines).toEqual(['log:hello {"a":1}', 'warn:"2n"']);
	});
});

describe('the code reaches nothing of the machine', () => {
	it.each([
		['process', 'typeof process'],
		['require', 'typeof require'],
		['fetch', 'typeof fetch'],
		['setTimeout', 'typeof setTimeout'],
		['the worker port', 'typeof parentPort'],
		['globals through Function', 'typeof Function("return globalThis")().process'],
	])('%s is not there', async (_name, expression) => {
		expect(await call(`return ${expression};`)).toBe('undefined');
	});

	it('cannot load a module', async () => {
		const error = await call('return await import("node:fs");').catch((e: unknown) => e);
		expect(error).toBeInstanceOf(Error);
	});

	it('cannot change the shared built-ins', async () => {
		expect(await call(`try { Object.prototype.polluted = 1; } catch { } try { Array.prototype.push = null; } catch { }
			return [({}).polluted === undefined, typeof [].push];`)).toEqual([true, 'function']);
	});

	it('reaches only the host functions this call offers', async () => {
		expect(await call('return Object.keys(host);', { host: { a: () => 1 } })).toEqual(['a']);
		expect(await call('return Object.isFrozen(host);', { host: { a: () => 1 } })).toBe(true);
	});
});

describe('nothing one call leaves reaches the next', () => {
	it('starts each call with fresh globals', async () => {
		const once = new Sandbox1();
		try {
			await once.call('globalThis.kept = 7; return 1;');
			expect(await once.call('return typeof globalThis.kept;')).toBe('undefined');
		} finally {
			await once.close();
		}
	});
});

describe('the limits', () => {
	it('stops a handler that runs past its time, and the next call still runs', async () => {
		const error = await call('for (;;) {}', { limits: { timeMs: 300 } }).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(SandboxTimeoutError);
		expect(await call('return "after";')).toBe('after');
	});

	it('stops a handler that uses more memory than its limit', async () => {
		const error = await call('const keep = []; for (;;) keep.push(new Array(1e5).fill(keep.length));', { limits: { memoryMb: 32, timeMs: 20_000 } })
			.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(SandboxMemoryError);
		expect(await call('return "after";')).toBe('after');
	}, 30_000);

	it('stops a handler when its signal aborts', async () => {
		const controller = new AbortController();
		const running = call('await new Promise(() => {});', { signal: controller.signal });
		setTimeout(() => controller.abort(), 100);
		await expect(running).rejects.toBeInstanceOf(SandboxAbortedError);
	});

	it('runs more calls than workers by queueing them', async () => {
		const results = await Promise.all([1, 2, 3, 4, 5].map((n) => call('return input * 10;', { input: n })));
		expect(results).toEqual([10, 20, 30, 40, 50]);
	});
});

/** A sandbox of one worker, so two calls in a row are sure to share it. */
class Sandbox1 {
	private readonly inner = createSandbox({ workers: 1 });

	call(body: string): Promise<SandboxValue> {
		return this.inner.call({ code: code(body), handler: 'run', input: null, host: {} });
	}

	close(): Promise<void> {
		return this.inner.close();
	}
}
