/**
 * Runs app code's handlers in worker threads locked down with SES (docs/design/cadre-task.md →
 * "What runs in the sandbox"). Each call gets a fresh compartment in a worker that runs one call
 * at a time, so nothing one call leaves in memory reaches the next. The workers are kept between
 * calls, because starting one and locking it down costs several times what a call's own
 * compartment does; a worker that ran past its limits is stopped and replaced.
 */
import { Worker } from 'node:worker_threads';
import type { CrossedError, FromWorker, SandboxValue, ToWorker } from './protocol.js';
import { SandboxAbortedError, SandboxCodeError, SandboxCrashedError, SandboxMemoryError, SandboxTimeoutError } from './errors.js';

/**
 * A function the machine offers the code. It runs on the machine's own thread, outside the
 * sandbox, with the arguments the code passed and the call's context.
 */
export type HostFunction = (args: readonly SandboxValue[], context: HostCallContext) => SandboxValue | Promise<SandboxValue>;

export interface HostCallContext {
	/** Aborted when the sandbox call ends for any reason, so work the code started stops with it. */
	readonly signal: AbortSignal;
}

export interface SandboxLimits {
	/** Wall-clock time for one call, host function calls included. */
	readonly timeMs: number;
	/** The worker's heap for one call. */
	readonly memoryMb: number;
	/** The worker's stack. Parsing a large bundle needs more than Node's default of 4 MB. */
	readonly stackMb: number;
}

export const SANDBOX_DEFAULTS: SandboxLimits & { readonly workers: number } = {
	timeMs: 30_000,
	memoryMb: 128,
	stackMb: 8,
	/** Calls beyond this many at once wait for a worker. */
	workers: 2,
};

export interface SandboxCall {
	/** The app's code: a script that calls `register({ <handler>: async (input, host) => result })`. */
	readonly code: string;
	readonly handler: string;
	readonly input: SandboxValue;
	/** What the code may call, as `host.<name>(...)`. Nothing else of the machine is reachable. */
	readonly host: Readonly<Record<string, HostFunction>>;
	readonly limits?: Partial<SandboxLimits>;
	/** Stops the call, and the worker running it, when aborted. */
	readonly signal?: AbortSignal;
	/** Where the code's console goes. Defaults to dropping it. */
	readonly log?: (level: 'log' | 'warn' | 'error', text: string) => void;
}

export interface Sandbox {
	/** Runs one handler and returns what it returned, or throws one of the sandbox errors. */
	call(call: SandboxCall): Promise<SandboxValue>;
	/** Stops every worker. A call still running fails with {@link SandboxAbortedError}. */
	close(): Promise<void>;
}

export interface SandboxOptions {
	readonly workers?: number;
	/** Limits for a call that sets none. */
	readonly limits?: Partial<SandboxLimits>;
}

interface Slot {
	readonly worker: Worker;
	/** The limits the worker was started with; a call with others gets another worker. */
	readonly size: string;
	readonly ready: Promise<void>;
}

/** The worker's file: `src/worker.ts` when this module runs from source, `dist/worker.js` when built. */
const WORKER_URL = new URL(import.meta.url.endsWith('.ts') ? './worker.ts' : './worker.js', import.meta.url);

export function createSandbox(options: SandboxOptions = {}): Sandbox {
	const defaults: SandboxLimits = { ...SANDBOX_DEFAULTS, ...options.limits };
	const maxWorkers = options.workers ?? SANDBOX_DEFAULTS.workers;
	const idle: Slot[] = [];
	const running = new Set<Slot>();
	const waiting: Array<() => void> = [];
	let closed = false;

	async function acquire(limits: SandboxLimits): Promise<Slot> {
		while (running.size >= maxWorkers) await new Promise<void>((resolve) => waiting.push(resolve));
		if (closed) throw new SandboxAbortedError('the sandbox is closed');
		const index = idle.findIndex((slot) => slot.size === slotSize(limits));
		const slot = index >= 0 ? idle.splice(index, 1)[0]! : startSlot(limits, forget);
		running.add(slot);
		return slot;
	}

	/** A worker that exits while idle is dropped, so no call is sent to it. */
	function forget(worker: Worker): void {
		const index = idle.findIndex((slot) => slot.worker === worker);
		if (index >= 0) idle.splice(index, 1);
	}

	function release(slot: Slot, keep: boolean): void {
		running.delete(slot);
		if (keep && !closed) idle.push(slot);
		else void slot.worker.terminate();
		waiting.shift()?.();
	}

	async function call(request: SandboxCall): Promise<SandboxValue> {
		const limits: SandboxLimits = { ...defaults, ...request.limits };
		request.signal?.throwIfAborted();
		const slot = await acquire(limits);
		let keep = false;
		try {
			await slot.ready;
			const outcome = await runOn(slot.worker, request, limits);
			keep = outcome.keep;
			return outcome.value;
		} finally {
			release(slot, keep);
		}
	}

	async function close(): Promise<void> {
		closed = true;
		for (const resolve of waiting.splice(0)) resolve();
		const all = [...idle.splice(0), ...running];
		await Promise.all(all.map((slot) => slot.worker.terminate()));
	}

	return { call, close };
}

function slotSize(limits: SandboxLimits): string {
	return `${limits.memoryMb}/${limits.stackMb}`;
}

function startSlot(limits: SandboxLimits, onExit: (worker: Worker) => void): Slot {
	const { memoryMb, stackMb } = limits;
	const worker = new Worker(WORKER_URL, {
		resourceLimits: { maxOldGenerationSizeMb: memoryMb, maxYoungGenerationSizeMb: Math.max(4, Math.ceil(memoryMb / 8)), stackSizeMb: stackMb },
		stdout: false,
		stderr: false,
	});
	worker.once('exit', () => onExit(worker));
	const ready = new Promise<void>((resolve, reject) => {
		const onMessage = (message: FromWorker) => {
			if (message.kind !== 'ready') return;
			worker.off('error', onError);
			resolve();
		};
		const onError = (error: Error) => reject(new SandboxCrashedError(`the sandbox worker did not start: ${error.message}`));
		worker.once('message', onMessage);
		worker.once('error', onError);
	});
	// A worker that fails to start rejects `ready`, which its first call reports; this keeps the
	// rejection from also surfacing as unhandled when no call is waiting on it yet.
	ready.catch(() => undefined);
	return { worker, size: slotSize(limits), ready };
}

interface Outcome {
	readonly value: SandboxValue;
	/** Whether the worker is fit for another call: false once it ran past a limit or crashed. */
	readonly keep: boolean;
}

/** One call on a ready worker, settled by the worker's answer, a limit, an abort or a crash. */
function runOn(worker: Worker, request: SandboxCall, limits: SandboxLimits): Promise<Outcome> {
	return new Promise<Outcome>((resolve, reject) => {
		const callEnded = new AbortController();
		const timer = setTimeout(() => fail(new SandboxTimeoutError(`the handler ran past ${limits.timeMs} ms`)), limits.timeMs);
		const onAbort = () => fail(new SandboxAbortedError('the call was stopped', { cause: request.signal?.reason }));
		const onError = (error: Error & { code?: string }) => fail(error.code === 'ERR_WORKER_OUT_OF_MEMORY'
			? new SandboxMemoryError(`the handler used more than ${limits.memoryMb} MB`)
			: new SandboxCrashedError(`the sandbox worker failed: ${error.message}`));
		const onExit = (code: number) => fail(new SandboxCrashedError(`the sandbox worker exited (${code})`));
		const onMessage = (message: FromWorker) => {
			if (message.kind === 'host') void answerHost(worker, request, message.callId, message.name, message.args, callEnded.signal);
			else if (message.kind === 'log') request.log?.(message.level, message.text);
			else if (message.kind === 'done') {
				cleanup();
				if (message.ok) resolve({ value: message.value, keep: true });
				else reject(new SandboxCodeError(message.error));
			}
		};
		function cleanup(): void {
			callEnded.abort();
			clearTimeout(timer);
			request.signal?.removeEventListener('abort', onAbort);
			worker.off('message', onMessage);
			worker.off('error', onError);
			worker.off('exit', onExit);
		}
		function fail(error: Error): void {
			cleanup();
			reject(error);
		}
		request.signal?.addEventListener('abort', onAbort, { once: true });
		worker.on('message', onMessage);
		worker.once('error', onError);
		worker.once('exit', onExit);
		const run: ToWorker = { kind: 'run', code: request.code, handler: request.handler, input: request.input, hostNames: Object.keys(request.host) };
		worker.postMessage(run);
	});
}

/** Runs one host function the code called and posts its answer back; a throw goes back as the call's rejection. */
async function answerHost(worker: Worker, request: SandboxCall, callId: number, name: string, args: readonly SandboxValue[], signal: AbortSignal): Promise<void> {
	const fn = Object.hasOwn(request.host, name) ? request.host[name] : undefined;
	let reply: ToWorker;
	try {
		if (!fn) throw new Error(`no host function ${name}`);
		reply = { kind: 'reply', callId, ok: true, value: await fn(args, { signal }) };
	} catch (error) {
		reply = { kind: 'reply', callId, ok: false, error: crossedError(error) };
	}
	try {
		worker.postMessage(reply);
	} catch (error) {
		// A value the host function returned that cannot be cloned: tell the code its call failed.
		worker.postMessage({ kind: 'reply', callId, ok: false, error: crossedError(error) } satisfies ToWorker);
	}
}

function crossedError(error: unknown): CrossedError {
	if (error instanceof Error) return { name: error.name, message: error.message };
	return { name: 'Error', message: String(error) };
}
