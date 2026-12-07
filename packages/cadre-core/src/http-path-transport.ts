/**
 * Dialing and listening on a WebSocket address that carries an HTTP path:
 * `/ip4/1.2.3.4/tcp/21000/ws/http-path/<peer id>`. One HTTP server reads the path of each
 * incoming upgrade request and hands the connection to the libp2p node that serves that strand,
 * which is how a machine running one node per strand is reached on ONE port instead of one port
 * per strand (`docs/network/strand-addressing.md` → "Where the port comes from").
 *
 * `@libp2p/websockets` decides what it will dial and listen on with `WebSockets.exactMatch` /
 * `WebSocketsSecure.exactMatch` from `@multiformats/multiaddr-matcher`, and those patterns are
 * host, `/ws` (or `/wss`, or `/tls/ws`), optional `/p2p` — with no place for `/http-path`. So the
 * transport drops a path-bearing address before dialing it, and a node given only that address
 * fails with `NoValidAddressesError`. Everything else on the dialing side already works:
 * `@multiformats/multiaddr-to-uri` turns `/ws/http-path/abc` into `ws://host:port/abc`, which is
 * what the transport's own `dial` uses.
 *
 * WHY THE FILTER IS WIDENED BY ASKING THE INNER TRANSPORT, rather than by restating the matcher
 * here: each wrapped filter hands the transport the address with its `/http-path` components
 * REMOVED and takes that answer. Three consequences, all of them the point —
 *
 * - it tracks upstream exactly, so a transport that learns a new WebSocket spelling
 *   (`/tls/sni/ws`) is admitted without a change here;
 * - it is a no-op for every transport that was not going to accept the stripped address either,
 *   so a whole transport list can be wrapped without sniffing which member is the WebSocket one;
 * - when the upstream matcher is fixed this function's answer stops differing from the inner
 *   one, and the module can simply go.
 *
 * Platform-neutral on purpose, and PURE — `@libp2p/interface` and `@multiformats/multiaddr` only,
 * no `node:` import and no transport implementation (`default-web-transports.ts` owns the pair an
 * edge node is built from). Node, React Native, NativeScript and the browser all DIAL strand
 * nodes over WebSocket. Only the listener half is Node-only.
 *
 * DELETABLE AS A WHOLE once `@multiformats/multiaddr-matcher` admits `/http-path` in its WebSocket
 * patterns — reported upstream as the third arm of
 * `tickets/blocked/report-libp2p-websockets-buffered-amount`. At that point
 * {@link withHttpPathDialing} becomes a no-op and every call to it can come out.
 */

import debug from 'debug';
import { multiaddr, type Multiaddr } from '@multiformats/multiaddr';
import type { MultiaddrFilter } from '@libp2p/interface';
import type { Libp2pTransports } from '@optimystic/db-p2p';

const log = debug('sereus:cadre:http-path-transport');

/** The multiaddr component that names the HTTP path: `/http-path/<percent-encoded path>`. */
const HTTP_PATH_COMPONENT = 'http-path';

/**
 * `transports` with every member's dial AND listen filters widened to admit an `/http-path`
 * address wherever the member already admits the same address without one (see the module doc for
 * why it is phrased as a question to the inner transport).
 *
 * `dial` is NOT wrapped. The transport is handed the ORIGINAL address, path included, because its
 * URI builder needs the path and `remoteAddr` must carry it.
 *
 * Each factory is wrapped and the two fields written on the TRANSPORT it builds — not a proxy
 * object around it — so the transport keeps its own identity: its `[transportSymbol]` (which
 * libp2p's `isTransport` reads), its `Symbol.toStringTag` and its logger. The same shape, and for
 * the same reason, as `withoutRelayDiscovery` and `withReservationCompletionBudget`
 * (`relay-reservation.ts`). Because the write lands on the BUILT transport rather than on the
 * factory, a transport list an embedder shares between two nodes gives each node its own widened
 * transport, and the list handed in is never mutated.
 *
 * WHY `listenFilter` TOO, when no listen ENTRY this repository derives carries a path. A
 * cadre-built node's never can: `resolveTransportOptions` (`relay-addrs.ts`) classifies a
 * path-bearing entry as one it has no transport package for and refuses node start, and the shared
 * strand port appends the path in the listener's `getAddrs()` rather than in the address it binds
 * (`strand-nodes-publish-one-shared-websocket-port`). So what reaches a widened `listenFilter`
 * today is an address `@libp2p/websockets`' own `dialFilter` forwarded to it, and a listen entry an
 * embedder hand-wrote past that check by setting `network.transports`. Widened anyway because the
 * two filters answer one question — "is this a WebSocket address of mine" — and a module that
 * widened one would read as a bug to whoever next needed the other.
 */
export function withHttpPathDialing(transports: Libp2pTransports): Libp2pTransports {
	return transports.map((factory) => (components) => admitHttpPath(factory(components)));
}

/** The two filter fields of a built libp2p transport — all {@link withHttpPathDialing} writes. */
interface FilteringTransport {
	dialFilter: MultiaddrFilter;
	listenFilter: MultiaddrFilter;
}

/** Logged once per process, not per node: every node in it builds the same transport packages. */
let reportedFilterFieldMissing = false;

/**
 * Write both widened filters over `transport`, which is returned as itself.
 *
 * The two are wrapped independently even where a transport implements one in terms of the other:
 * `@libp2p/websockets`' `dialFilter` calls `this.listenFilter`, so its wrapped `dialFilter` reaches
 * the wrapped `listenFilter` and the address is stripped twice. That is harmless — stripping an
 * already-stripped address changes nothing — and the alternative, writing one shared filter over
 * both fields, would be wrong for a transport whose two answers genuinely differ.
 *
 * A member with no filter to write is left alone and logged rather than refused. This is NOT the
 * case `withoutRelayDiscovery` and `setReservationCompletionBudget` report: those duck-type the
 * circuit-relay transport FIRST, so their message means a known package's shape drifted and earns
 * a `console.warn`. This one runs over every member of the list, and `@libp2p/interface`'s
 * `Transport` requires both filters — so a member without them is not a transport at all, which
 * libp2p refuses against the list itself with a better message than a throw from inside a factory
 * would give. Several specs also pass deliberate stand-ins through here, which is the other reason
 * it stays at debug level: a warning for those would be noise rather than signal.
 */
function admitHttpPath<T extends FilteringTransport>(transport: T): T {
	if (typeof transport.dialFilter !== 'function' || typeof transport.listenFilter !== 'function') {
		if (!reportedFilterFieldMissing) {
			reportedFilterFieldMissing = true;
			log('A transport has no dialFilter/listenFilter to widen, so it will not dial or listen on ' +
				'an /http-path address: %s', String((transport as { [Symbol.toStringTag]?: string })[Symbol.toStringTag]));
		}
		return transport;
	}
	transport.dialFilter = admittingHttpPath(transport.dialFilter.bind(transport));
	transport.listenFilter = admittingHttpPath(transport.listenFilter.bind(transport));
	return transport;
}

/**
 * `inner` widened: an address is admitted exactly when `inner` admits that address with its
 * `/http-path` components stripped. Asked one address at a time, since a filter answers with the
 * subset it accepts and not with a per-address verdict.
 *
 * An address carrying no `/http-path` is passed to `inner` unchanged, so the answer for every
 * address in use today is exactly the answer it already had.
 *
 * NOTE: asking one address at a time assumes a filter's verdict on an address does not depend on
 * what else is in the set — true of `MultiaddrFilter` as `@libp2p/interface` describes it (a
 * subset of what it was given) and of every transport in use here. A transport that instead
 * chose a best address across the set, or deduplicated within it, would answer differently
 * wrapped than unwrapped; if one ever appears, strip the whole set in one call and map the
 * answer back by index.
 */
function admittingHttpPath(inner: MultiaddrFilter): MultiaddrFilter {
	return (addrs) => addrs.filter((addr) => inner([withoutHttpPath(addr)]).length === 1);
}

/**
 * `addr` with EVERY `/http-path` component removed, or `addr` unchanged when its components
 * cannot be read or rebuilt.
 *
 * Every one, so a malformed address carrying two paths is judged by what remains and the
 * transport's own dial is what fails on it — nothing here has to decide which path wins. An
 * address that is nothing BUT a path strips to the empty multiaddr (`/`), which every transport
 * refuses; that is the answer we want, so it needs no special case.
 *
 * Nothing observed throws here: a `Multiaddr` has already parsed, and the kept components were
 * valid within it. Caught anyway because the addresses a dial filter is asked about include ones a
 * REMOTE peer announced, and a throw inside a filter fails the whole dial rather than refusing the
 * one address — a peer could otherwise stop this node dialing anybody by announcing one address.
 */
function withoutHttpPath(addr: Multiaddr): Multiaddr {
	try {
		const components = addr.getComponents();
		const kept = components.filter((component) => component.name !== HTTP_PATH_COMPONENT);
		return kept.length === components.length ? addr : multiaddr(kept);
	} catch (err) {
		log('could not strip %s from %s, judging it as written: %o', HTTP_PATH_COMPONENT, addr, err);
		return addr;
	}
}
