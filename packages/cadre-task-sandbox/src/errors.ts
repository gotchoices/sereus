import type { CrossedError } from './protocol.js';

/** The code could not be loaded, registered no handler by the name called, or the handler threw. */
export class SandboxCodeError extends Error {
	/** The name of the error the code threw, such as `TypeError`. */
	readonly codeErrorName: string;
	/** The stack inside the sandbox, when the code's error had one. */
	readonly codeStack: string | undefined;

	constructor(error: CrossedError) {
		super(error.message);
		this.name = 'SandboxCodeError';
		this.codeErrorName = error.name;
		this.codeStack = error.stack;
	}
}

/** The call ran past its time limit; its worker was stopped. */
export class SandboxTimeoutError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'SandboxTimeoutError';
	}
}

/** The call used more than its memory limit; its worker was stopped. */
export class SandboxMemoryError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'SandboxMemoryError';
	}
}

/** The call was stopped by its signal, or the sandbox was closed under it. */
export class SandboxAbortedError extends Error {
	constructor(message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = 'SandboxAbortedError';
	}
}

/** The worker running the call failed or exited for a reason that is not one of the limits. */
export class SandboxCrashedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'SandboxCrashedError';
	}
}
