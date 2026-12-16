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

/** Text to bytes and back (app-link codecs). */
declare class TextEncoder {
	encode(input?: string): Uint8Array;
}
declare class TextDecoder {
	constructor(label?: string, options?: { fatal?: boolean });
	decode(input?: Uint8Array): string;
}

/** Random bytes (a link request's nonce). React Native gets it from `react-native-get-random-values`. */
declare const crypto: { getRandomValues<T extends Uint8Array>(array: T): T };

/** HTTP, for a notice sent to a notification service (`service.ts`). */
declare function fetch(url: string, init?: {
	method?: string;
	headers?: Record<string, string>;
	body?: string;
	redirect?: 'error' | 'follow' | 'manual';
	signal?: AbortSignal;
}): Promise<{
	ok: boolean;
	status: number;
	text(): Promise<string>;
}>;

/** Ending a send that takes too long, or whose sender is stopping (`service.ts`). */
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

/** Reading a notice's address the way `fetch` will (`address.ts`). */
declare class URL {
	constructor(url: string, base?: string);
	readonly protocol: string;
	readonly hostname: string;
}
