/**
 * Counts the bytes this process receives and sends on the WebSockets it DIALS, per remote port.
 *
 * The figure is WebSocket payload: what libp2p handed to `send` and what arrived in `message`
 * events, so Noise and yamux framing are included and WebSocket, TCP and IP headers are not.
 *
 * Only the dialing side is seen. `@libp2p/websockets` dials through the global constructor, which
 * this replaces; an accepted socket comes from the server's own library and is never counted. A
 * scenario that wants everything between two nodes must therefore make sure that the counted node
 * opened every connection between them, for example by giving it no listen address.
 *
 * Sockets are told apart by the port in the dialed URL, which is how a scenario separates one
 * node's traffic from another's when both live in this process. `counting-proxy.ts` is the
 * instrument for a link through a relay, where the port names the relay and not the peer.
 */

import { wsDataByteLength, type WsSendData } from './ws-latency.js';

export interface WsByteCount {
	/** Sockets dialed to the port since the install. */
	readonly sockets: number;
	readonly received: number;
	readonly sent: number;
}

export interface WsByteCounter {
	/** Totals since the install for sockets dialed to `port`; all zero when none was. */
	read(port: number): WsByteCount;
	/** Put back the constructor that was installed before. Sockets already open keep counting. */
	restore(): void;
}

function dialedPort(url: string | URL): number {
	const { port, protocol } = new URL(url);
	if (port !== '') return Number(port);
	return protocol === 'wss:' ? 443 : 80;
}

/**
 * Start counting. Install before any node dials: a socket opened earlier is not counted. Wraps
 * whatever constructor is in place, so it composes with an active `ws-latency.ts` shim.
 */
export function countDialedWsBytes(): WsByteCounter {
	const Previous = globalThis.WebSocket;
	const byPort = new Map<number, { sockets: number; received: number; sent: number }>();

	class CountingWebSocket extends Previous {
		readonly #tally: { sockets: number; received: number; sent: number };

		constructor(...args: ConstructorParameters<typeof Previous>) {
			super(...args);
			const port = dialedPort(args[0]);
			const tally = byPort.get(port) ?? { sockets: 0, received: 0, sent: 0 };
			byPort.set(port, tally);
			tally.sockets++;
			this.#tally = tally;
			this.addEventListener('message', (event) => { tally.received += wsDataByteLength(event.data as WsSendData); });
		}

		override send(data: WsSendData): void {
			this.#tally.sent += wsDataByteLength(data);
			super.send(data);
		}
	}

	globalThis.WebSocket = CountingWebSocket;
	return {
		read: (port) => ({ sockets: 0, received: 0, sent: 0, ...byPort.get(port) }),
		restore: () => {
			if (globalThis.WebSocket === CountingWebSocket) globalThis.WebSocket = Previous;
			else if (globalThis.WebSocket !== Previous) console.warn('[ws-byte-counter] global WebSocket was replaced after install; leaving it alone');
		},
	};
}
