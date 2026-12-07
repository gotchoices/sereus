import { describe, it, expect } from 'vitest';
import { multiaddr } from '@multiformats/multiaddr';
import { webSockets } from '@libp2p/websockets';
import { defaultLogger } from '@libp2p/logger';
import type { Transport } from '@libp2p/interface';
import type { Libp2pTransports } from '@optimystic/db-p2p';
import { nodeTransportsOption } from '../src/node-transports.js';
import { DEFAULT_RELAY_RESERVE_TIMEOUT_MS } from '../src/relay-reservation.js';
import type { ListenTransportOptions } from '../src/relay-addrs.js';
import type { NetworkConfig } from '../src/types.js';

/**
 * WHOSE transport list a node is built from, and that whichever one wins comes back able to dial a
 * path-bearing WebSocket address.
 *
 * Both halves are load-bearing. The precedence decides which transports a node has at all — the
 * embedder's list, else the injected Node list, else db-p2p's own. The widening decides whether
 * the node can reach a machine that serves several strands on one WebSocket port: without it the
 * address is dropped before the dial and the node reports `NoValidAddressesError`
 * (`http-path-transport.ts`).
 *
 * The injected arm is the one that CHANGED here: it used to be taken only by a node whose relay
 * slots cadre supervises or whose listen entries named `/webrtc`, and every other node inherited
 * db-p2p's list unwidened. It is the same list db-p2p would have built, so taking it always costs
 * nothing and buys the widening.
 *
 * A node that supplies neither field still comes back with no `transports` at all, and cannot dial
 * a path-bearing address — see `resolveTransportList` for why cadre-core cannot substitute a list
 * of its own there.
 */

const PEER = '12D3KooWGDEYt1bLhqHRZCNt1Kka4rWJe3NgPCh5pSkMV3xhWMGY';
/** What a machine serving several strands on one port publishes for one of them. */
const PATH_WS = multiaddr(`/ip4/192.168.1.9/tcp/21000/ws/http-path/${PEER}`);

/**
 * Build factory `index` of the returned list, as libp2p does in its constructor. The cast is the
 * local idiom: libp2p's `Components` carries a node's whole service map, and the transports built
 * here dereference one field of it.
 */
function build(option: { transports?: Libp2pTransports }, index: number): Transport {
	const factories = option.transports;
	expect(factories).toBeDefined();
	const factory = factories![index] as unknown as (components: unknown) => Transport;
	return factory({ logger: defaultLogger() });
}

/** Whether factory `index` of the returned list would dial a path-bearing WebSocket address. */
function dialsPathAddr(option: { transports?: Libp2pTransports }, index = 0): boolean {
	return build(option, index).dialFilter([PATH_WS]).length === 1;
}

describe('nodeTransportsOption precedence', () => {
	it("takes the embedder's own list first, and widens it", () => {
		const network: NetworkConfig = {
			transports: [webSockets()] as Libp2pTransports,
			defaultTransports: () => [] as unknown as Libp2pTransports
		};
		const option = nodeTransportsOption(network, {}, false);
		expect(option.transports).toHaveLength(1);
		expect(build(option, 0)[Symbol.toStringTag]).toBe('@libp2p/websockets');
		expect(dialsPathAddr(option)).toBe(true);
	});

	/**
	 * The composition, not either wrapper: the relay wrappers are written over the list the path
	 * widening already produced, so a reorder or a dropped inner call leaves a node that holds a
	 * relay reservation and still cannot dial the shared-port machine behind it. That is the node
	 * most dependent on reaching one, and nothing in the type system says the three compose.
	 */
	it('keeps the widening on a node whose relay slots are supervised', () => {
		const network: NetworkConfig = { transports: [webSockets()] as Libp2pTransports };
		expect(dialsPathAddr(nodeTransportsOption(network, {}, true))).toBe(true);
	});

	it('takes the injected Node list next, handing it what the listen entries implied', () => {
		const seen: ListenTransportOptions[] = [];
		const defaultTransports: NetworkConfig['defaultTransports'] = (listen) => {
			seen.push(listen);
			return [webSockets()] as Libp2pTransports;
		};
		const option = nodeTransportsOption({ defaultTransports }, { wsPort: 0, webrtcIceServers: [] }, false);
		expect(seen).toEqual([{ wsPort: 0, webrtcIceServers: [] }]);
		expect(dialsPathAddr(option)).toBe(true);
	});

	/**
	 * The arm that changed: an unsupervised node with nothing but a `/ws` listen entry used to
	 * inherit db-p2p's list, which carries the STOCK WebSocket transport and refuses a path-bearing
	 * address. Pinned because the old narrowness was deliberate and reads like something to restore.
	 */
	it('takes the injected list even with no relay slots to supervise and no /webrtc entry', () => {
		const defaultTransports: NetworkConfig['defaultTransports'] = () => [webSockets()] as Libp2pTransports;
		expect(dialsPathAddr(nodeTransportsOption({ defaultTransports }, { wsPort: 0 }, false))).toBe(true);
		expect(dialsPathAddr(nodeTransportsOption({ defaultTransports }, {}, false))).toBe(true);
	});

	/**
	 * db-p2p builds the list for this node, so cadre-core has nothing to widen — and cannot
	 * substitute a list of its own, because any list built in this module graph would be WebSocket
	 * and circuit-relay only and would take TCP away from a node dialing over it. See
	 * `resolveTransportList`.
	 */
	it('leaves transports off for a node that supplied neither field', () => {
		expect(nodeTransportsOption(undefined, {}, false)).toEqual({});
		expect(nodeTransportsOption({}, { wsPort: 0 }, true)).toEqual({});
	});
});

/**
 * What the supervised arm does to libp2p's circuit-relay transport, built.
 *
 * Both switches are regressions waiting to happen for the same reason: they are writes onto a
 * libp2p object after its factory ran, so nothing in the type system says they still land. The
 * reservation budget is the one with a silent failure mode — left at libp2p's flat 5 000 ms
 * default, a node on a link slower than that cannot reserve a relay slot at ANY
 * `linkRoundTripMs`, which is how `joiner-first-commit-over-slow-relay` failed intermittently in
 * `CadreNode.start()`. See `withReservationCompletionBudget` in `relay-reservation.ts`.
 */
describe('nodeTransportsOption over the circuit-relay transport', () => {
	/** The shape `@libp2p/circuit-relay-v2`'s transport presents: a reservation store, and `discovery`. */
	interface FakeCircuitRelayTransport {
		reservationStore: {
			addRelay: () => Promise<undefined>;
			hasReservation: () => boolean;
			reservationCompletionTimeout: number;
		};
		discovery?: unknown;
	}

	function fakeCircuitRelayTransport(): FakeCircuitRelayTransport {
		return {
			reservationStore: {
				addRelay: async () => undefined,
				hasReservation: () => false,
				reservationCompletionTimeout: 5_000,
			},
			discovery: { startDiscovery: () => undefined },
		};
	}

	/** Build the one factory the option came back with, as libp2p does in its constructor. */
	function buildOnly(option: { transports?: readonly unknown[] }): FakeCircuitRelayTransport {
		const factories = option.transports;
		expect(factories).toHaveLength(1);
		const factory = factories![0] as (components: unknown) => FakeCircuitRelayTransport;
		return factory({});
	}

	it('derives the reservation budget from the declared link and switches discovery off', () => {
		const transports = [(() => fakeCircuitRelayTransport()) as never];
		const built = buildOnly(nodeTransportsOption({ transports, linkRoundTripMs: 10_000 }, {}, true));
		// relayReservationBudgetMs(10_000): 4 round trips plus two admission decisions.
		expect(built.reservationStore.reservationCompletionTimeout).toBe(44_000);
		expect(built.discovery).toBeUndefined();
	});

	it('derives it from the default declaration when the node declares no link', () => {
		const transports = [(() => fakeCircuitRelayTransport()) as never];
		const built = buildOnly(nodeTransportsOption({ transports }, {}, true));
		expect(built.reservationStore.reservationCompletionTimeout).toBe(DEFAULT_RELAY_RESERVE_TIMEOUT_MS);
		// Whatever the declaration, cadre's own drive deadline has to be the one that gives up.
		expect(built.reservationStore.reservationCompletionTimeout).toBeGreaterThanOrEqual(5_000);
	});

	/** An unsupervised node drives no reservation of its own, so neither switch applies. */
	it('leaves the transport alone when the relay slots are not supervised', () => {
		const transports = [(() => fakeCircuitRelayTransport()) as never];
		const built = buildOnly(nodeTransportsOption({ transports }, {}, false));
		expect(built.reservationStore.reservationCompletionTimeout).toBe(5_000);
		expect(built.discovery).toBeDefined();
	});

	it('leaves a transport that is not the circuit-relay one untouched', () => {
		const other = { listen: () => undefined };
		const transports = [(() => other) as never];
		expect(buildOnly(nodeTransportsOption({ transports }, {}, true)) as unknown).toBe(other);
	});
});
