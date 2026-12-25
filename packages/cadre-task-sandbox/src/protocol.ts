/**
 * The messages between a sandbox's worker thread (`worker.ts`) and the machine's thread that owns
 * it (`sandbox.ts`). Types only: the worker imports this file with `import type`, so it stays a
 * single file Node can load on its own.
 */

/**
 * A value that crosses into or out of the sandbox: structured-cloneable data with no functions,
 * class instances or prototypes the code could reach through.
 */
export type SandboxValue =
	| null
	| undefined
	| boolean
	| number
	| string
	| bigint
	| Uint8Array
	| readonly SandboxValue[]
	| { readonly [key: string]: SandboxValue };

/** An error as it crosses between threads: its name and message, and a stack when one is kept. */
export interface CrossedError {
	readonly name: string;
	readonly message: string;
	readonly stack?: string;
}

/** Run one handler of `code` with `input`, offering it the host functions `hostNames`. */
export interface RunMessage {
	readonly kind: 'run';
	readonly code: string;
	readonly handler: string;
	readonly input: SandboxValue;
	readonly hostNames: readonly string[];
}

/** The answer to one host function call the code made. */
export type ReplyMessage =
	| { readonly kind: 'reply'; readonly callId: number; readonly ok: true; readonly value: SandboxValue }
	| { readonly kind: 'reply'; readonly callId: number; readonly ok: false; readonly error: CrossedError };

export type ToWorker = RunMessage | ReplyMessage;

export type FromWorker =
	/** Locked down and waiting for a run. */
	| { readonly kind: 'ready' }
	/** The code called a host function. */
	| { readonly kind: 'host'; readonly callId: number; readonly name: string; readonly args: readonly SandboxValue[] }
	/** The code wrote to its console. */
	| { readonly kind: 'log'; readonly level: 'log' | 'warn' | 'error'; readonly text: string }
	/** The handler returned. */
	| { readonly kind: 'done'; readonly ok: true; readonly value: SandboxValue }
	/** The code could not be loaded, named no such handler, or the handler threw. */
	| { readonly kind: 'done'; readonly ok: false; readonly error: CrossedError };
