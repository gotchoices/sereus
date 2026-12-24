/**
 * The few host globals this package relies on, which every runtime it targets provides
 * (Hermes/React Native, browsers, Node, NativeScript). Declared here rather than pulling
 * in the DOM or Node type libraries, so a browser-only or Node-only API cannot slip in
 * unnoticed.
 */
declare function setTimeout(handler: () => void, ms?: number): unknown;
declare function clearTimeout(handle: unknown): void;

declare const console: {
	info(...args: unknown[]): void;
	warn(...args: unknown[]): void;
	error(...args: unknown[]): void;
};

/** Text to bytes, for hashing an affinity key and a machine id together (`rank.ts`), and for messages (`peers.ts`). */
declare class TextEncoder {
	encode(input?: string): Uint8Array;
}
/** Bytes to text, for messages from other machines (`peers.ts`). */
declare class TextDecoder {
	decode(input?: Uint8Array): string;
}

/** Random bytes, for a machine id a package mints when its host gives it none (`node/`). */
declare const crypto: { getRandomValues<T extends Uint8Array>(array: T): T };

/** Stopping a runner, and telling a running handler to stop. */
declare interface AbortSignal {
	readonly aborted: boolean;
	readonly reason: unknown;
	addEventListener(type: 'abort', listener: () => void, options?: { once?: boolean }): void;
	removeEventListener(type: 'abort', listener: () => void): void;
}
declare class AbortController {
	readonly signal: AbortSignal;
	abort(reason?: unknown): void;
}
