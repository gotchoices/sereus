import { describe, it, expect } from 'vitest';
import type { ControlStream } from '../src/control-stream.js';
import {
	MAX_EXTENSION_REQUEST_BYTES,
	answerExtensionRequest,
	callExtensionProtocol,
	type ExtensionCallNode,
	extensionProtocolId,
	isValidExtensionProtocolName,
	InvalidExtensionProtocolNameError,
} from '../src/node-extension-protocol.js';

/**
 * **What this protects: the seam a third-party package's request handler sits behind
 * (`node-extension-protocol.ts`).** Two claims, and both are invisible from the package's side.
 *
 * The id a package serves on is built from its own extension id and a checked name, so a package
 * cannot register a protocol outside its own prefix or collide with a core one. The name is the one
 * half the package supplies, so every way of reaching outside that prefix is refused here rather
 * than registered.
 *
 * The exchange gives the package `Uint8Array` in and `Uint8Array` out and nothing else. What that
 * costs the node is what the cases below pin: every exchange ends in a close or a reset, since the
 * close is what releases a sender reading the reply to end-of-stream and a half-answered stream
 * would hang one of the party's own machines; and a request that is too large or a handler that
 * throws refuses that one stream WITHOUT disabling the package, because one malformed request from
 * one member is not a reason to stop serving the party.
 *
 * The caller's half is held to the same end: a call sends its request, half-closes, and returns
 * the bytes before the remote's close. It goes over an open connection only, never a new dial, and
 * it gives up at its deadline even when the dial or the reply never comes, since a package waiting
 * on a sibling that has gone would otherwise wait forever.
 */

const PROTOCOL = extensionProtocolId('notes', 'notify/1.0.0');
const PEER = '12D3KooWtest';

/** A `ControlStream` yielding a canned request and recording the reply, the close and the reset. */
class FakeStream implements ControlStream {
	readonly sent: Uint8Array[] = [];
	closed = false;
	readonly aborts: Error[] = [];

	constructor(private readonly inbound: readonly Uint8Array[]) {}

	async *[Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
		for (const chunk of this.inbound) {
			yield chunk;
		}
	}

	send(data: Uint8Array): boolean {
		this.sent.push(data);
		return true;
	}

	async close(): Promise<void> {
		this.closed = true;
	}

	abort(error: Error): void {
		this.aborts.push(error);
	}
}

describe('one request on an extension package\'s own protocol', () => {
	it('hands the package the request bytes and closes the stream behind its reply', async () => {
		const stream = new FakeStream([Uint8Array.of(1, 2), Uint8Array.of(3)]);
		const seen: Array<{ request: Uint8Array; peerId: string }> = [];

		await answerExtensionRequest(stream, PROTOCOL, PEER, (request, from) => {
			seen.push({ request, peerId: from.peerId });
			return Uint8Array.of(9);
		});

		// The chunks are assembled, so a package never sees a framing artefact of the transport.
		expect(seen).toEqual([{ request: Uint8Array.of(1, 2, 3), peerId: PEER }]);
		expect(stream.sent).toEqual([Uint8Array.of(9)]);
		// The close is what releases the sender, which reads the reply to end-of-stream.
		expect(stream.closed).toBe(true);
		expect(stream.aborts).toEqual([]);
	});

	it('closes the stream for a package that answers nothing', async () => {
		const stream = new FakeStream([Uint8Array.of(1)]);

		await answerExtensionRequest(stream, PROTOCOL, PEER, () => undefined);

		expect(stream.sent, 'answering nothing writes nothing').toEqual([]);
		expect(stream.closed, 'and still releases the sender').toBe(true);
	});

	it('resets the stream when the package\'s handler throws, and does not rethrow', async () => {
		const stream = new FakeStream([Uint8Array.of(1)]);

		// Never throws: the caller is the node's own protocol handler, and a throw escaping it would
		// surface as an unhandled rejection with nothing naming the package.
		await answerExtensionRequest(stream, PROTOCOL, PEER, () => { throw new Error('bad request'); });

		expect(stream.aborts.map((error) => error.message)).toEqual(['bad request']);
		expect(stream.sent, 'a refused request is answered with nothing').toEqual([]);
	});

	it('resets the stream for a request over the cap without calling the package', async () => {
		const stream = new FakeStream([new Uint8Array(MAX_EXTENSION_REQUEST_BYTES + 1)]);
		let called = false;

		await answerExtensionRequest(stream, PROTOCOL, PEER, () => { called = true; return undefined; });

		// The cap is what one member can make this node buffer per stream, so it is refused before
		// the package is handed anything.
		expect(called).toBe(false);
		expect(stream.aborts).toHaveLength(1);
		expect(stream.aborts[0]!.message).toContain('too large');
	});
});

describe('the protocol id an extension package serves', () => {
	it('builds one id per extension and name', () => {
		expect(extensionProtocolId('notes', 'notify/1.0.0')).toBe('/sereus/ext/notes/notify/1.0.0');
	});

	// The name is the one half a package supplies, so every way of reaching outside its own prefix —
	// or of naming something that is not one protocol — is refused here rather than registered.
	it.each([
		['', 'empty'],
		['notify', 'no version'],
		['notify/1.0', 'a two-part version'],
		['notify/1.0.0.0', 'a four-part version'],
		['notify/1.0.0/extra', 'a second slash'],
		['../notify/1.0.0', 'a parent segment'],
		['./notify/1.0.0', 'a dot segment'],
		['Notify/1.0.0', 'an uppercase letter'],
		['notify/v1.0.0', 'a non-numeric version'],
		['notify/01.0.0', 'a zero-padded version'],
		['no tify/1.0.0', 'a space'],
		['notify//1.0.0', 'an empty segment'],
	])('refuses %j (%s)', (name) => {
		expect(isValidExtensionProtocolName(name)).toBe(false);
		expect(() => extensionProtocolId('notes', name)).toThrow(InvalidExtensionProtocolNameError);
	});
});

/** A control node connected to `connected`, whose dial to it opens `stream` (or never settles). */
function callNode(connected: string, stream: FakeStream | 'never'): ExtensionCallNode & { dials: string[] } {
	const dials: string[] = [];
	const node = {
		dials,
		getConnections: () => [{ remotePeer: { toString: () => connected } }],
		dialProtocol: async (_peer: unknown, protocol: string) => {
			dials.push(protocol);
			return stream === 'never' ? await new Promise<never>(() => undefined) : stream;
		},
	};
	return node as unknown as ExtensionCallNode & { dials: string[] };
}

/** A stream whose reply never ends. */
class SilentStream extends FakeStream {
	[Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
		return { next: () => new Promise<never>(() => undefined) };
	}
}

describe('a call to the same package on another machine', () => {
	it('sends the request, half-closes, and returns the reply', async () => {
		const stream = new FakeStream([Uint8Array.of(7), Uint8Array.of(8)]);
		const node = callNode(PEER, stream);

		const reply = await callExtensionProtocol(node, PEER, PROTOCOL, Uint8Array.of(1, 2), 1_000);

		expect(reply).toEqual(Uint8Array.of(7, 8));
		expect(node.dials).toEqual([PROTOCOL]);
		expect(stream.sent).toEqual([Uint8Array.of(1, 2)]);
		expect(stream.closed, 'the half-close is the end of the request').toBe(true);
		expect(stream.aborts).toEqual([]);
	});

	it('refuses a peer it holds no connection to, without dialing', async () => {
		const node = callNode('12D3KooWsomeoneelse', new FakeStream([]));

		await expect(callExtensionProtocol(node, PEER, PROTOCOL, Uint8Array.of(1), 1_000)).rejects.toThrow(/not connected/);
		expect(node.dials).toEqual([]);
	});

	it('gives up at its deadline when the dial never settles', async () => {
		const node = callNode(PEER, 'never');

		await expect(callExtensionProtocol(node, PEER, PROTOCOL, Uint8Array.of(1), 50)).rejects.toThrow(/50/);
	});

	it('gives up at its deadline when the reply never ends, and resets the stream', async () => {
		const stream = new SilentStream([]);
		const node = callNode(PEER, stream);

		await expect(callExtensionProtocol(node, PEER, PROTOCOL, Uint8Array.of(1), 50)).rejects.toThrow();
		expect(stream.aborts.length, 'the stream is not left open').toBeGreaterThan(0);
	});
});
