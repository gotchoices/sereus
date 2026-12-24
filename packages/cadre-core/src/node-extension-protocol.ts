/**
 * The protocol seam for a node-loaded extension package: the two halves nothing else may do —
 * minting the protocol id, and framing one request/response exchange on it.
 *
 * ## The id is built here, never supplied
 *
 * {@link extensionProtocolId} is the only thing that can produce a `/sereus/ext/` protocol id, and
 * it builds one from a checked extension id and a checked name, so the result reads like every
 * other control protocol (`/sereus/strand-addr/1.0.0`). A package therefore cannot register a
 * protocol id that collides with a core protocol or with another extension's: the extension id is
 * in the id, and no core protocol's second segment is `ext` — which
 * `control-protocol-guard.spec.ts` asserts over `controlProtocolClasses` rather than leaving to
 * inspection.
 *
 * `control-protocol-guard.ts` classes every id under this prefix as `members`, so only an
 * authorized member of the party can open a stream on one.
 *
 * ## The package never touches a stream
 *
 * {@link answerExtensionRequest} reads the request to end-of-stream through
 * {@link readStreamToEnd}, hands the bytes to the package, writes the reply and closes. Third-party
 * code sees `Uint8Array` in and `Uint8Array` out and nothing else, which is what keeps it clear of
 * the libp2p 3.3.11 trap the guard's `members` branch warns about: the guard awaits a live
 * membership read before dispatching, by which time the peer has usually half-closed, and a plain
 * `for await` over such a stream never ends (see `collect` in `control-stream.ts`).
 *
 * The reply is RAW BYTES, so it does not go through `replyAndClose`, which writes a
 * length-prefixed JSON frame: an extension's payload is opaque to the node, and JSON-encoding it
 * would corrupt it. Both sides read to end-of-stream, so no length prefix is needed — the close is
 * what delimits the reply, and it is also what releases the sender.
 */

import debug from 'debug';
import type { Libp2p } from '@libp2p/interface';
import { assertExtensionId } from '@serfab/quereus-plugin-sereus';
import { type ControlStream, readStreamToEnd, withDeadline } from './control-stream.js';
import { describeThrown, toError } from './describe-thrown.js';
import type { NodeExtensionRequestHandler } from './node-extension.js';

const log = debug('sereus:cadre:node-extension-protocol');

/**
 * The prefix every extension protocol id starts with. No core protocol's second segment is `ext`,
 * which is what makes a collision impossible rather than unlikely.
 */
export const EXTENSION_PROTOCOL_PREFIX = '/sereus/ext/';

/**
 * The shape of the `name` half of an extension protocol id: one lowercase segment, then a
 * three-part version — `notify/1.0.0`. A second slash, a `.` segment, an empty segment, uppercase,
 * or a version that is not three dot-separated numbers is refused, so the whole id stays within
 * one shape and an extension cannot reach outside its own prefix.
 */
const EXTENSION_PROTOCOL_NAME = /^[a-z0-9][a-z0-9-]*\/(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;

/** A protocol name an extension asked to serve that cannot be part of a protocol id. */
export class InvalidExtensionProtocolNameError extends Error {
	readonly extensionId: string;
	readonly protocolName: string;

	constructor(extensionId: string, protocolName: string) {
		super(
			`Extension ${JSON.stringify(extensionId)} cannot serve the protocol name `
			+ `${JSON.stringify(protocolName)}: a name is one lowercase segment within [a-z0-9-] and a `
			+ 'three-part version, as in "notify/1.0.0". The node builds the whole protocol id from it '
			+ `(${EXTENSION_PROTOCOL_PREFIX}<extension id>/<name>), so a name with another slash, an empty `
			+ 'segment, a dot segment, an uppercase letter or a version that is not three numbers is refused.'
		);
		this.name = 'InvalidExtensionProtocolNameError';
		this.extensionId = extensionId;
		this.protocolName = protocolName;
	}
}

/** Whether `name` is usable as the name half of an extension protocol id. */
export function isValidExtensionProtocolName(name: string): boolean {
	return EXTENSION_PROTOCOL_NAME.test(name);
}

/**
 * The libp2p protocol id an extension serves `name` on: `/sereus/ext/<extensionId>/<name>`.
 *
 * @throws InvalidExtensionIdError when `extensionId` is not a valid extension id, and
 *   {@link InvalidExtensionProtocolNameError} when `name` is not one lowercase segment and a
 *   three-part version.
 */
export function extensionProtocolId(extensionId: string, name: string): string {
	assertExtensionId(extensionId);
	if (!isValidExtensionProtocolName(name)) {
		throw new InvalidExtensionProtocolNameError(extensionId, name);
	}
	return `${EXTENSION_PROTOCOL_PREFIX}${extensionId}/${name}`;
}

/**
 * Cap on one inbound request an extension serves. Generous — a package may be handed a document —
 * but bounded, because it is what one member can make this node buffer per stream.
 */
export const MAX_EXTENSION_REQUEST_BYTES = 1024 * 1024;

/** How long the node waits for a member to finish sending one request before resetting the stream. */
// eslint-disable-next-line no-restricted-syntax -- link-independent: a receiver cap on one request on a stream the peer already opened; it bounds a member that opens a stream and never half-closes, not any dial
export const EXTENSION_REQUEST_READ_TIMEOUT_MS = 30_000;

/**
 * Answer one inbound stream on an extension's protocol: read the request, call `handler`, write
 * whatever it returned and close.
 *
 * Never throws. A request that is too large, never finishes arriving, or a handler that throws
 * resets the stream and is logged against the protocol id; the package stays active, because one
 * bad request from one member is not a reason to stop serving the party.
 */
export async function answerExtensionRequest(
	stream: ControlStream,
	protocolId: string,
	remotePeerId: string,
	handler: NodeExtensionRequestHandler,
): Promise<void> {
	let request: Uint8Array;
	try {
		request = await readStreamToEnd(stream, {
			maxBytes: MAX_EXTENSION_REQUEST_BYTES,
			timeoutMs: EXTENSION_REQUEST_READ_TIMEOUT_MS,
			label: protocolId,
		});
	} catch (error) {
		// `readStreamToEnd` resets the stream on a timeout but not on the size cap, so reset here
		// either way; a second abort on an already-reset stream is a no-op.
		resetStream(stream, protocolId, remotePeerId, error);
		return;
	}
	let reply: Uint8Array | undefined;
	try {
		reply = await handler(request, { peerId: remotePeerId });
	} catch (error) {
		log('%s: the extension\'s handler threw for %s: %s', protocolId, remotePeerId, describeThrown(error));
		resetStream(stream, protocolId, remotePeerId, error);
		return;
	}
	await sendAndClose(stream, protocolId, reply);
}

/** Write the reply bytes, if any, and close the stream. Best-effort on both: a peer that has gone cannot be answered. */
async function sendAndClose(stream: ControlStream, protocolId: string, reply: Uint8Array | undefined): Promise<void> {
	try {
		if (reply !== undefined && reply.length > 0) {
			stream.send(reply);
		}
	} catch (error) {
		log('%s: failed to write the reply: %s', protocolId, describeThrown(error));
	}
	try {
		// The close is what releases the sender, which reads the reply to end-of-stream.
		await stream.close();
	} catch (error) {
		log('%s: failed to close the stream: %s', protocolId, describeThrown(error));
	}
}

function resetStream(stream: ControlStream, protocolId: string, remotePeerId: string, cause: unknown): void {
	log('%s: resetting the stream from %s: %s', protocolId, remotePeerId, describeThrown(cause));
	try {
		stream.abort(toError(cause));
	} catch (error) {
		// Already gone; the refusal stands either way.
		log('%s: aborting the stream from %s failed: %s', protocolId, remotePeerId, describeThrown(error));
	}
}

/** Cap on one reply a caller reads: the same as a request, since either side may carry a document. */
export const MAX_EXTENSION_REPLY_BYTES = MAX_EXTENSION_REQUEST_BYTES;

/** The libp2p surface {@link callExtensionProtocol} uses. */
export type ExtensionCallNode = Pick<Libp2p, 'getConnections' | 'dialProtocol'>;

/**
 * The caller's half of {@link answerExtensionRequest}: send `request` on `protocolId` to `peerId`
 * and return the reply, which ends at the remote's close.
 *
 * Over a connection that is already open, never a new dial, so a call cannot reach a peer this
 * node did not already admit. Throws when `peerId` is not connected, does not serve the protocol,
 * resets the stream, or does not answer within `timeoutMs`; the deadline holds even when a dial
 * ignores its abort signal.
 */
export async function callExtensionProtocol(
	node: ExtensionCallNode,
	peerId: string,
	protocolId: string,
	request: Uint8Array,
	timeoutMs: number,
): Promise<Uint8Array> {
	return await withDeadline(timeoutMs, `${protocolId} to ${peerId}`, async (signal) => {
		const target = node.getConnections().find((c) => c.remotePeer.toString() === peerId)?.remotePeer;
		if (!target) {
			throw new Error(`Cannot call ${protocolId}: not connected to ${peerId}`);
		}
		// `runOnLimitedConnection`, as the serving side registers: a NAT'd sibling is reached over a
		// circuit-relay connection, which libp2p marks limited.
		const stream = await node.dialProtocol(target, protocolId, { signal, runOnLimitedConnection: true }) as unknown as ControlStream;
		const onAbort = (): void => resetStream(stream, protocolId, peerId, new Error(`No answer from ${peerId} within ${timeoutMs} ms`));
		if (signal.aborted) {
			onAbort();
		}
		signal.addEventListener('abort', onAbort, { once: true });
		try {
			stream.send(request);
			// Half-close: the end of the request. The reply follows, and the remote's close ends it.
			await stream.close();
			return await readStreamToEnd(stream, { maxBytes: MAX_EXTENSION_REPLY_BYTES, timeoutMs, label: protocolId });
		} catch (error) {
			resetStream(stream, protocolId, peerId, error);
			throw error;
		} finally {
			signal.removeEventListener('abort', onAbort);
		}
	});
}
