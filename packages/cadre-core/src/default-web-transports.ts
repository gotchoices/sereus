/**
 * The transport list a device that binds no socket of its own needs: WebSockets to dial the
 * party's machines and relays, and the circuit-relay transport to be reachable through one.
 *
 * Its own module, and not part of `http-path-transport.ts`, for two reasons. That module declares
 * itself deletable once `@multiformats/multiaddr-matcher` admits `/http-path`, and this list is
 * not — whoever deletes it must not take this with it. And that module is otherwise pure
 * (`@libp2p/interface` and `@multiformats/multiaddr`), while this one names two transport
 * IMPLEMENTATIONS, which is the distinction `node-default-transports.ts` exists to keep.
 *
 * Deliberately no TCP: unlike `node-default-transports.ts` this is a main-graph module, reached by
 * every React Native and browser bundle, and `@libp2p/tcp` needs `net`.
 *
 * One home for the pair: the default `EdgeNodePlatform.transports` (`edge-node/edge-node.ts`),
 * exported from the package index so an app writing its own platform hook, or building a libp2p
 * node outside cadre-core, does not rebuild it. NOT a fallback for a node that named no list —
 * see `node-transports.ts`, "WHY ARM 3 IS NOT A LIST OF CADRE'S OWN": substituting this pair takes
 * TCP away from a node that was dialing over it.
 */

import { webSockets } from '@libp2p/websockets';
import { circuitRelayTransport } from '@libp2p/circuit-relay-v2';
import type { Libp2pTransports } from '@optimystic/db-p2p';

/** See the module doc: the WebSocket and circuit-relay pair, with no TCP. */
export function defaultWebTransports(): Libp2pTransports {
	return [webSockets(), circuitRelayTransport()];
}
