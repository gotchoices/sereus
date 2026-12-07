import { describe, it, expect } from 'vitest';
import { multiaddr, type Multiaddr } from '@multiformats/multiaddr';
import { webSockets } from '@libp2p/websockets';
import { defaultLogger } from '@libp2p/logger';
import { transportSymbol, type Transport } from '@libp2p/interface';
import { withHttpPathDialing } from '../src/http-path-transport.js';

/**
 * Which addresses a widened transport will dial and listen on.
 *
 * The behaviour under test is one question with real branching — the widening admits an address
 * the transport refuses, while leaving its answer for every address in use today exactly as it
 * was — so it is one spec. Asserted over the REAL `@libp2p/websockets` transport rather than a
 * stand-in, because the whole design is "ask the inner transport about the stripped address": a
 * fake filter would only prove the wrapper calls what it was given, not that libp2p's own matcher
 * answers the way `http-path-transport.ts` claims it does.
 *
 * The refusal the widening exists to undo is pinned too (`the stock transport refuses …`). When
 * `@multiformats/multiaddr-matcher` learns `/http-path`, that assertion is the one that fails, and
 * it is the signal that the whole module can be deleted.
 */

const PEER = '12D3KooWGDEYt1bLhqHRZCNt1Kka4rWJe3NgPCh5pSkMV3xhWMGY';

/** The address shape one machine publishes per strand when all of them share a WebSocket port. */
const PATH_WS = multiaddr(`/ip4/192.168.1.9/tcp/21000/ws/http-path/${PEER}`);
/** The same address without the path — every WebSocket listener shipped before the shared port. */
const PLAIN_WS = multiaddr('/ip4/192.168.1.9/tcp/21000/ws');
/** Another transport's address: nothing about the widening may start claiming it. */
const TCP = multiaddr('/ip4/192.168.1.9/tcp/21000');
/**
 * Nothing but a path. Stripping leaves the empty multiaddr, which no transport matches — the
 * answer we want, and the reachable stand-in for "an address whose components cannot be rebuilt":
 * a `MultiaddrFilter` is only ever handed addresses that have already parsed.
 */
const PATH_ONLY = multiaddr(`/http-path/${PEER}`);

/**
 * Build the one factory in `transports`, as libp2p does in its constructor. The cast is the local
 * idiom (`node-transports.spec.ts`): libp2p's own `Components` carries a node's whole service map,
 * and `@libp2p/websockets` dereferences exactly one field of it.
 */
function build(transports: ReturnType<typeof withHttpPathDialing>): Transport {
	expect(transports).toHaveLength(1);
	const factory = transports[0] as unknown as (components: unknown) => Transport;
	return factory({ logger: defaultLogger() });
}

/** Whether `transport` would dial, and would listen on, `addr`. */
function admits(transport: Transport, addr: Multiaddr): { dial: boolean; listen: boolean } {
	return {
		dial: transport.dialFilter([addr]).length === 1,
		listen: transport.listenFilter([addr]).length === 1
	};
}

describe('withHttpPathDialing over the WebSocket transport', () => {
	const stock = build([webSockets()] as ReturnType<typeof withHttpPathDialing>);
	const widened = build(withHttpPathDialing([webSockets()]));

	it('the stock transport refuses a path-bearing address, which is why the widening exists', () => {
		expect(admits(stock, PATH_WS)).toEqual({ dial: false, listen: false });
		expect(admits(stock, PLAIN_WS)).toEqual({ dial: true, listen: true });
	});

	it('admits a path-bearing address for both dialing and listening', () => {
		expect(admits(widened, PATH_WS)).toEqual({ dial: true, listen: true });
	});

	/** The case that matters most: the wrapper must not change today's answer for any address. */
	it('leaves the answer for an address carrying no path exactly as it was', () => {
		expect(admits(widened, PLAIN_WS)).toEqual(admits(stock, PLAIN_WS));
		expect(admits(widened, TCP)).toEqual(admits(stock, TCP));
		expect(admits(widened, TCP)).toEqual({ dial: false, listen: false });
	});

	it('refuses an address that is nothing but a path', () => {
		expect(admits(widened, PATH_ONLY)).toEqual({ dial: false, listen: false });
	});

	/**
	 * The transport is written over, not proxied: libp2p's `isTransport` reads `transportSymbol`,
	 * and the transport manager keys its listener map off the tag. A wrapper that returned an
	 * object of its own would pass every assertion above and still not be registered as a transport.
	 */
	it('keeps the transport\'s own identity', () => {
		expect(widened[transportSymbol]).toBe(true);
		expect(widened[Symbol.toStringTag]).toBe('@libp2p/websockets');
	});
});
