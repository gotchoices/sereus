/**
 * Calling a package a cadron of this party serves (sereus `docs/cadre/extensions.md` → "One
 * request/response protocol per name"): one request, one reply, over the party's control network.
 * cadre-core builds the protocol id (`extensionProtocolId`) and frames the cadron's side; this is
 * the caller's half, as a device needs it.
 */
import { extensionProtocolId, describeThrown, type CadreNode } from '@serfab/cadre-core';

/** The libp2p 3.x stream surface used here: writes, half-close, reads to end, reset. */
interface CallStream extends AsyncIterable<Uint8Array | { subarray(): Uint8Array }> {
	send(data: Uint8Array): boolean;
	close(): Promise<void>;
	abort(err: Error): void;
}

/** A cap on a reply, well above what the notifier sends. */
const MAX_REPLY_BYTES = 64 * 1024;

/**
 * The party's machines this device is connected to right now, by peer id: the ones a call can
 * reach without dialing anyone new.
 */
export function connectedMachines(node: CadreNode): string[] {
	const control = node.getControlNode();
	if (!control) return [];
	return [...new Set(control.getConnections().map((c) => c.remotePeer.toString()))];
}

/**
 * Send `request` to the package serving `name` for `extensionId` on `peerId`, and return its
 * reply. Throws when the machine cannot be reached, does not serve the protocol (it does not run
 * the package), or does not answer within `timeoutMs`.
 */
export async function callExtension(
	node: CadreNode,
	peerId: string,
	extensionId: string,
	name: string,
	request: Uint8Array,
	timeoutMs: number,
): Promise<Uint8Array> {
	// A dial that ignores its abort signal (seen on a phone, to a peer that had gone) would hold
	// the caller forever: the call gives up at `timeoutMs` whatever the stream does.
	let timer: unknown;
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`No answer from ${peerId} within ${timeoutMs} ms`)), timeoutMs + 1_000);
	});
	try {
		return await Promise.race([exchange(node, peerId, extensionId, name, request, timeoutMs), deadline]);
	} finally {
		clearTimeout(timer);
	}
}

async function exchange(
	node: CadreNode,
	peerId: string,
	extensionId: string,
	name: string,
	request: Uint8Array,
	timeoutMs: number,
): Promise<Uint8Array> {
	const control = node.getControlNode();
	if (!control) throw new Error('The node is not running');
	const target = control.getConnections().find((c) => c.remotePeer.toString() === peerId)?.remotePeer;
	if (!target) throw new Error(`Not connected to ${peerId}`);
	// A controller and a timer, not `AbortSignal.timeout`, which not every app runtime has.
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const signal = controller.signal;
	let stream: CallStream;
	try {
		stream = await control.dialProtocol(target, extensionProtocolId(extensionId, name), {
			runOnLimitedConnection: true,
			signal,
		}) as unknown as CallStream;
	} catch (err) {
		clearTimeout(timer);
		throw err;
	}
	const onAbort = () => stream.abort(new Error(`No answer from ${peerId} within ${timeoutMs} ms`));
	signal.addEventListener('abort', onAbort, { once: true });
	try {
		stream.send(request);
		// Half-close: the end of the request; the reply follows, and its close ends it.
		await stream.close();
		const chunks: Uint8Array[] = [];
		let total = 0;
		for await (const chunk of stream) {
			const bytes = chunk instanceof Uint8Array ? chunk : chunk.subarray();
			total += bytes.length;
			if (total > MAX_REPLY_BYTES) throw new Error(`Reply from ${peerId} too large`);
			chunks.push(bytes);
		}
		if (signal.aborted) throw new Error(`No answer from ${peerId} within ${timeoutMs} ms`);
		const reply = new Uint8Array(total);
		let offset = 0;
		for (const c of chunks) { reply.set(c, offset); offset += c.length; }
		return reply;
	} catch (err) {
		try { stream.abort(err instanceof Error ? err : new Error(describeThrown(err))); } catch { /* gone */ }
		throw err;
	} finally {
		signal.removeEventListener('abort', onAbort);
		clearTimeout(timer);
	}
}
