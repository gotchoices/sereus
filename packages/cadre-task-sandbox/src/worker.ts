/**
 * The worker thread a sandbox runs app code in (docs/design/cadre-task.md → "What runs in the
 * sandbox"). It locks the thread's JavaScript down with SES, then runs each handler call in a
 * fresh compartment that holds only what this file gives it: `register`, `host`, a console, a
 * clock, text and base64 encoding, and random bytes. Nothing of Node is reachable from the
 * compartment.
 *
 * One call at a time. The owning thread (`sandbox.ts`) enforces the time and memory limits by
 * stopping this thread, so nothing here needs to guard against code that never returns.
 *
 * Self-contained on purpose: Node loads it directly, from `src` under the tests and `dist`
 * otherwise, and the only import that is not a type is `ses`.
 */
import 'ses';
import { parentPort } from 'node:worker_threads';
import type { CrossedError, FromWorker, ReplyMessage, RunMessage, SandboxValue, ToWorker } from './protocol.js';

/** A handler as app code registers it: the task's input and the host functions, to a result. */
type Handler = (input: SandboxValue, host: Readonly<Record<string, HostCall>>) => unknown;
type HostCall = (...args: SandboxValue[]) => Promise<SandboxValue>;

interface Pending {
	resolve(value: SandboxValue): void;
	reject(error: Error): void;
}

lockdown({ errorTaming: 'unsafe', overrideTaming: 'severe', consoleTaming: 'unsafe', reporting: 'none' });

const port = parentPort;
if (!port) throw new Error('worker.ts runs only as a worker thread');

const pending = new Map<number, Pending>();
let nextCallId = 0;

port.on('message', (message: ToWorker) => {
	if (message.kind === 'reply') answer(message);
	else void run(message);
});
post({ kind: 'ready' });

function post(message: FromWorker): void {
	port!.postMessage(message);
}

function answer(reply: ReplyMessage): void {
	const call = pending.get(reply.callId);
	if (!call) return;
	pending.delete(reply.callId);
	if (reply.ok) call.resolve(reply.value);
	else call.reject(rebuildError(reply.error));
}

async function run(message: RunMessage): Promise<void> {
	try {
		const handler = load(message);
		const host = hostCalls(message.hostNames);
		const value = await handler(harden(message.input), host);
		post({ kind: 'done', ok: true, value: value as SandboxValue });
	} catch (error) {
		post({ kind: 'done', ok: false, error: crossed(error) });
	}
}

/** Evaluates the code in a fresh compartment and returns the handler it registered by name. */
function load(message: RunMessage): Handler {
	const handlers = new Map<string, Handler>();
	const register = harden((registered: Record<string, unknown>): void => {
		for (const [name, fn] of Object.entries(registered)) {
			if (typeof fn !== 'function') throw new TypeError(`register: ${name} is not a function`);
			handlers.set(name, fn as Handler);
		}
	});
	const compartment = new Compartment({
		globals: {
			register,
			host: hostCalls(message.hostNames),
			console: sandboxConsole,
			now: harden(() => Date.now()),
			TextEncoder: harden(TextEncoder),
			TextDecoder: harden(TextDecoder),
			btoa: harden((text: string) => btoa(text)),
			atob: harden((text: string) => atob(text)),
			crypto: sandboxCrypto,
		},
		__options__: true,
	});
	compartment.evaluate(message.code);
	const handler = handlers.get(message.handler);
	if (!handler) throw new TypeError(`the code registered no handler named ${message.handler}`);
	return handler;
}

function hostCalls(names: readonly string[]): Readonly<Record<string, HostCall>> {
	return harden(Object.fromEntries(names.map((name) => [name, hostCall(name)])));
}

function hostCall(name: string): HostCall {
	return (...args) => new Promise<SandboxValue>((resolve, reject) => {
		const callId = nextCallId++;
		pending.set(callId, { resolve: (value) => resolve(harden(value)), reject });
		try {
			post({ kind: 'host', callId, name, args });
		} catch (error) {
			pending.delete(callId);
			reject(error instanceof Error ? error : new Error('a value passed to the host could not be sent', { cause: error }));
		}
	});
}

/** Only `getRandomValues`: hashing, signing and keys are host functions (`crypto.ts`). */
const sandboxCrypto = harden({
	getRandomValues: <T extends Uint8Array<ArrayBuffer>>(array: T): T => globalThis.crypto.getRandomValues(array),
});

const sandboxConsole = harden({
	log: (...args: unknown[]) => post({ kind: 'log', level: 'log', text: format(args) }),
	warn: (...args: unknown[]) => post({ kind: 'log', level: 'warn', text: format(args) }),
	error: (...args: unknown[]) => post({ kind: 'log', level: 'error', text: format(args) }),
});

function format(args: readonly unknown[]): string {
	return args.map((arg) => (typeof arg === 'string' ? arg : safeJson(arg))).join(' ');
}

function safeJson(value: unknown): string {
	try {
		return JSON.stringify(value, (_key, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v)) ?? String(value);
	} catch {
		return String(value);
	}
}

function crossed(error: unknown): CrossedError {
	if (error instanceof Error) return { name: error.name, message: error.message, ...(error.stack ? { stack: error.stack } : {}) };
	return { name: 'Error', message: String(error) };
}

function rebuildError(error: CrossedError): Error {
	const rebuilt = new Error(error.message);
	rebuilt.name = error.name;
	return rebuilt;
}
