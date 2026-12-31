/**
 * Counts the libp2p streams a node OPENS, and the bytes they carry, per protocol, by wrapping
 * `connection.newStream` on every connection it holds now and every connection it
 * opens later.
 *
 * Outbound only, and deliberately: a stream is counted against the side that
 * initiated it, which is the question the relay round-trip measurements ask ("how
 * many requests does a commit cost the party that issued it?"). The receiving side's
 * handler is not instrumented, so a protocol only ever appears under the label of
 * the node that dialed it.
 *
 * Maintenance traffic — libp2p's own identify/ping/circuit protocols and FRET's ring
 * upkeep — is left out by default, because it runs on its own cadence and is not
 * caused by the operation being measured. Everything else is counted under its full
 * protocol id, so a protocol nobody anticipated still shows up rather than being
 * silently dropped.
 */

import type { Libp2p } from 'libp2p';
import type { Connection, Stream } from '@libp2p/interface';

export interface StreamTallyOptions {
	/** Return true to leave a protocol out of the counts (default {@link isMaintenanceProtocol}). */
	ignore?: (protocol: string) => boolean;
	/** Name the node a stream goes to. Its key then starts `<label>><name>` and not `<label>`. */
	remote?: (peerId: string) => string;
}

export interface StreamBytes {
	sent: number;
	received: number;
}

/**
 * `onData` is how the muxer hands a stream what arrived. It is on `AbstractMessageStream`, which
 * every libp2p stream extends, and not on the `Stream` interface. Reading it here and not from a
 * `message` listener matters: a stream keeps its data until the first such listener is added, so
 * a counting listener would take data that the protocol's own reader had not yet asked for.
 */
type MeteredStream = Stream & { onData(data: { readonly byteLength: number }): void };

function meterStream(stream: Stream, add: (direction: keyof StreamBytes, bytes: number) => void): void {
	const metered = stream as MeteredStream;
	const send = metered.send.bind(metered);
	const onData = metered.onData.bind(metered);
	metered.send = (data) => {
		add('sent', data.byteLength);
		return send(data);
	};
	metered.onData = (data) => {
		add('received', data.byteLength);
		onData(data);
	};
}

export interface StreamTally {
	/**
	 * Counts since the previous `take()`, keyed `<label> <protocol>`, and zero the
	 * tally. A window is therefore always "since the last time anybody looked", which
	 * is how an operation's own streams are separated from the settle window's.
	 */
	take(): Map<string, number>;
	/**
	 * Payload bytes since the previous `takeBytes()` on the counted streams, keyed like `take()`,
	 * seen from the node that opened the stream. Bytes are added as they move, so a stream opened
	 * in one window and used in the next counts in the next. Protocol negotiation, yamux and Noise
	 * are not included, so the sum is a little under what the socket carried.
	 */
	takeBytes(): Map<string, StreamBytes>;
	/** Stop counting and unwrap every connection wrapped so far. */
	stop(): void;
}

/** libp2p's own upkeep and FRET's ring maintenance — not caused by the measured operation. */
export function isMaintenanceProtocol(protocol: string): boolean {
	return protocol.startsWith('/ipfs/')
		|| protocol.startsWith('/libp2p/')
		// `/optimystic/<network>/fret/1.0.0/…` — neighbours, announce, leave, ping.
		|| protocol.includes('/fret/');
}

/** The network's own prefix off, so `/optimystic/strand-<id>/db-p2p/block-transfer/1.0.0` reads `block-transfer`. */
export function shortProtocol(protocol: string, strandId: string): string {
	return protocol.split('/').filter((part) => part !== '' && !part.includes(strandId) && !/^\d+\.\d+\.\d+$/.test(part)).join('/')
		.replace(/^optimystic\/(db-p2p\/)?/, '');
}

/**
 * Wrap every connection of each `[label, node]` pair. Caller owns shutdown
 * (`tally.stop()`), which must run before the nodes are stopped so the wrappers do
 * not outlive the tally they write into.
 */
export function countOutboundStreams(
	nodes: Iterable<readonly [string, Libp2p]>,
	opts: StreamTallyOptions = {}
): StreamTally {
	const { ignore = isMaintenanceProtocol, remote } = opts;
	const counts = new Map<string, number>();
	let bytes = new Map<string, StreamBytes>();
	const wrapped = new Map<Connection, Connection['newStream']>();
	const unsubscribe: Array<() => void> = [];
	let counting = true;

	const addBytes = (key: string, direction: keyof StreamBytes, count: number): void => {
		const tally = bytes.get(key) ?? { sent: 0, received: 0 };
		tally[direction] += count;
		bytes.set(key, tally);
	};

	const wrap = (label: string, connection: Connection): void => {
		if (wrapped.has(connection)) return;
		const original = connection.newStream.bind(connection);
		wrapped.set(connection, connection.newStream);
		const from = remote ? `${label}>${remote(connection.remotePeer.toString())}` : label;
		connection.newStream = async (protocols, options) => {
			const stream = await original(protocols, options);
			if (counting) {
				// The negotiated protocol, not the requested list: a caller may offer
				// several and only one is opened.
				const protocol = stream.protocol;
				if (!ignore(protocol)) {
					const key = `${from} ${protocol}`;
					counts.set(key, (counts.get(key) ?? 0) + 1);
					meterStream(stream, (direction, count) => { addBytes(key, direction, count); });
				}
			}
			return stream;
		};
	};

	for (const [label, node] of nodes) {
		for (const connection of node.getConnections()) wrap(label, connection);
		const onOpen = (event: CustomEvent<Connection>): void => { wrap(label, event.detail); };
		node.addEventListener('connection:open', onOpen);
		unsubscribe.push(() => { node.removeEventListener('connection:open', onOpen); });
	}

	return {
		take() {
			const window = new Map(counts);
			counts.clear();
			return window;
		},
		takeBytes() {
			const window = bytes;
			bytes = new Map();
			return window;
		},
		stop() {
			counting = false;
			for (const cleanup of unsubscribe) cleanup();
			unsubscribe.length = 0;
			for (const [connection, original] of wrapped) connection.newStream = original;
			wrapped.clear();
		}
	};
}
