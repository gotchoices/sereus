/**
 * The ONE WebSocket port every strand node of a cadre node publishes on, routed by the node's
 * peer id in the HTTP path (`docs/network/strand-addressing.md` → "Where the port comes from").
 *
 * A machine runs one libp2p node per strand, and that separation is load-bearing: the
 * unnamespaced admission and change-notification protocols rely on it for isolation, closed-strand
 * admission is decided per connection, and hibernation stops the strand's node. So each strand
 * node binds its own ports, and a manager that wants them reachable opens one router entry per
 * bound port per strand — a home router's mapping table commonly holds 32 to 128 entries, so a
 * machine runs out of router entries at roughly that many open strands. One shared port removes
 * that ceiling: one entry, forwarded once, whatever strands come and go.
 *
 * Nothing at the start of a libp2p TCP connection says which peer it is for — before encryption
 * is agreed there is only multistream-select, and the dialer's first Noise message carries a
 * temporary key. A WebSocket connection starts with an HTTP upgrade request, which carries a
 * path. So one HTTP server reads the path and hands each connection to the right strand node, and
 * the path is that node's peer id, which the dialer already holds from the `/p2p/` component of
 * the address it is dialing. Nothing new has to be distributed.
 *
 * This module is PURE and in the main graph: the interface the Node host implements, the two
 * derivations, and every refusal. The server itself names `node:http` and lives behind the
 * `@serfab/cadre-core/strand-shared-ws` subpath (`strand-shared-ws.ts`).
 *
 * PER NODE, NOT PER MACHINE. cadre-host runs several node processes on one machine, so sharing
 * one port across a whole machine would mean routing across processes — a proxy, with its own
 * lifecycle and its own failure mode. One port per cadre node is what this builds; a manager then
 * opens one router entry per node it runs rather than one per node per strand, which is the
 * reduction that matters.
 *
 * NOTE: accepted tradeoff — sharing is per cadre node, not per machine, so a machine running N
 * node processes still needs N router entries. Weighed against a cross-process proxy and kept;
 * revisit only if a deployment runs enough nodes per machine for N itself to approach a router's
 * mapping table.
 */

import type { Libp2pTransports } from '@optimystic/db-p2p';
import { multiaddr, type Component } from '@multiformats/multiaddr';
import { isListenPort, localListenPort, withListenPort } from './strand-listen-ports.js';
import type { NetworkConfig } from './types.js';

/** The config field a port refusal names, so an operator reads the key they wrote. */
const PORT_FIELD = 'network.strandWsPort';
/** The field naming the implementation only a Node host can supply. */
const LISTENER_FIELD = 'network.strandWsListener';

/**
 * The shared WebSocket listener a Node host injects as {@link NetworkConfig.strandWsListener},
 * from `@serfab/cadre-core/strand-shared-ws` (`createSharedStrandWsListener`). One per cadre
 * node: {@link start} is called once at node start and {@link wrap} once per strand node.
 */
export interface StrandWsListener {
  /**
   * Bind the shared port. Called once, at node start — before any strand launches, so a manager
   * can map the port and have every strand that later opens be reachable immediately.
   *
   * @param listenAddr the address to bind, from {@link sharedStrandWsListenAddr}.
   * @throws naming {@link PORT_FIELD} when the port cannot be bound.
   */
  start(listenAddr: string): Promise<void>;
  /** The port the server bound, or `undefined` before {@link start} and after a failed bind. */
  boundPort(): number | undefined;
  /**
   * `transports` with its WebSocket listener redirected onto the shared server: it registers
   * under this node's own peer id and publishes the shared address. Applied per strand node.
   */
  wrap(transports: Libp2pTransports): Libp2pTransports;
  /** Close the server and drop every path. Called at node stop. */
  stop(): Promise<void>;
}

/**
 * Read and validate `network.strandWsPort`; `undefined` when the operator configured none, which
 * is the pre-existing behaviour (each strand node binds a WebSocket port of its own, which
 * nothing outside the process can open in advance).
 *
 * Fail-fast, naming the field, on every way the setting can be wrong. Each refusal is a config
 * error rather than a degradation, because an operator who configured the port — and a manager
 * that opened it — have both been told a number: coming up with per-strand ports instead would
 * publish addresses that reach nothing.
 *
 * @throws when `strandWsPort` is present and unusable.
 */
export function resolveStrandWsPort(network: NetworkConfig | undefined): number | undefined {
  const configured = network?.strandWsPort;
  if (configured === undefined) {
    return undefined;
  }
  if (!isListenPort(configured)) {
    throw new Error(`${PORT_FIELD} must name a whole port in 1..65535, got ${String(configured)}`);
  }
  // Resolved for its refusals; the entry itself is only needed by `sharedStrandWsListenAddr`.
  sharedWsListenEntry(network, configured);
  refuseListenAddrOverlap(network, configured);
  refusePortRangeOverlap(network, configured);
  if (network?.strandWsListener === undefined) {
    throw new Error(
      `${PORT_FIELD} (${configured}) needs ${LISTENER_FIELD}, the shared listener a Node host `
      + 'injects (createSharedStrandWsListener from @serfab/cadre-core/strand-shared-ws). Without '
      + 'it every strand node would bind a WebSocket port of its own, which nothing outside the '
      + 'process can open in advance.'
    );
  }
  if (network.transports === undefined && network.defaultTransports === undefined) {
    throw new Error(
      `${PORT_FIELD} (${configured}) needs a transport list to serve it: set network.transports or `
      + 'network.defaultTransports. With neither, the node keeps @optimystic/db-p2p\'s own list, '
      + 'which cannot be redirected onto the shared port, so every address its strand nodes '
      + 'published would reach nothing.'
    );
  }
  return configured;
}

/**
 * The address the shared server binds: the operator's own WebSocket listen entry with its port
 * replaced by the shared port — `/ip4/0.0.0.0/tcp/<shared>/ws`.
 *
 * The interface is carried from the entry they wrote, so there is no second setting for it.
 *
 * @throws when `network.strandWsPort` is unset (nothing to bind) or unusable
 *   ({@link resolveStrandWsPort}).
 */
export function sharedStrandWsListenAddr(network: NetworkConfig | undefined): string {
  const port = resolveStrandWsPort(network);
  if (port === undefined) {
    throw new Error(`${PORT_FIELD} is not set, so there is no shared WebSocket address to bind`);
  }
  return withListenPort(sharedWsListenEntry(network, port), port);
}

/**
 * Whether `listenAddr` is the kind of entry a shared port can be served on: a PLAIN WebSocket
 * bind of ours. Read by `strand-network-config.ts` to substitute the shared port into it, and by
 * the shared listener to decide which `listen()` call takes the shared path.
 *
 * `/wss` and `/tls/ws` are deliberately not included — see {@link sharedWsListenEntry} — and
 * neither is a `/p2p-circuit` entry, whose embedded port belongs to the relay.
 */
export function isSharedStrandWsListenEntry(listenAddr: string): boolean {
  return webSocketListenKind(listenAddr) === 'ws';
}

/**
 * The one plain WebSocket entry of `network.listenAddrs`, having proved there is exactly one.
 *
 * Two refusals live here. **None** — there is no interface to carry the shared port onto and no
 * WebSocket transport switched on, so nothing would serve the port. **More than one** — one
 * shared port is one listener on one interface, and two entries would contend for it;
 * `strandNodeAddrs`' exact-string dedupe does not collapse `/ip4/0.0.0.0/tcp/0/ws` and
 * `/ip4/127.0.0.1/tcp/0/ws`, so this is reachable from a hand-written config.
 *
 * A `/wss` entry does not count as one, and the refusal says so: nothing in this repository gives
 * that listener a certificate, so it serves no peer, and guessing at TLS on a shared server would
 * be worse than refusing.
 */
function sharedWsListenEntry(network: NetworkConfig | undefined, port: number): string {
  const entries = network?.listenAddrs ?? [];
  const plain = entries.filter((entry) => webSocketListenKind(entry) === 'ws');
  const secure = entries.filter((entry) => webSocketListenKind(entry) === 'secure');
  const first = plain[0];
  if (first === undefined) {
    throw new Error(
      `${PORT_FIELD} (${port}) needs exactly one plain WebSocket entry in network.listenAddrs to `
      + `carry it (/ip4/0.0.0.0/tcp/0/ws), and that list names none${listEntries(entries)}.`
      + (secure.length > 0
        ? ` The secure entry ${secure.join(', ')} is not one: nothing in this repository gives that `
          + 'listener a certificate, so a shared TLS port would serve no peer.'
        : '')
    );
  }
  if (plain.length > 1) {
    throw new Error(
      `${PORT_FIELD} (${port}) is one listener on one interface, but network.listenAddrs names `
      + `${plain.length} WebSocket entries (${plain.join(', ')}). Keep one.`
    );
  }
  return first;
}

/** `: a, b` for a non-empty list, `` for an empty one — the tail of the no-entry refusal. */
function listEntries(entries: readonly string[]): string {
  return entries.length === 0 ? '' : `: ${entries.join(', ')}`;
}

/**
 * Refuse a shared port that `network.listenAddrs` already names. The control node binds those
 * ports first, so the shared listener could not bind — and the operator's own WebSocket entry is
 * one of them, which is the likeliest way to write this. Worded after `listenAddrsOverlap`
 * (`strand-port-block.ts`), which refuses the same collision for the per-strand TCP range.
 */
function refuseListenAddrOverlap(network: NetworkConfig | undefined, port: number): void {
  for (const entry of network?.listenAddrs ?? []) {
    if (localListenPort(entry) === port) {
      throw new Error(
        `${PORT_FIELD} (${port}) is a port network.listenAddrs names in ${entry}. The control node `
        + 'binds that port first, so the shared strand listener could not bind — move the shared '
        + 'port, or move the listener off it.'
      );
    }
  }
}

/**
 * Refuse a shared port that lies in `network.strandPortRange`. The range hands out per-strand
 * direct TCP ports, so a strand assigned this one would fail to bind it against the shared
 * listener, fall back to an operating-system port, and do so again on the next build — a
 * degradation with a confusing symptom rather than an error.
 *
 * A malformed range is NOT refused here: `resolveStrandPortRange` owns that message, and node
 * start resolves both fields.
 */
function refusePortRangeOverlap(network: NetworkConfig | undefined, port: number): void {
  const range = network?.strandPortRange;
  if (!range || !isListenPort(range.start) || !isListenPort(range.end)) {
    return;
  }
  if (port >= range.start && port <= range.end) {
    throw new Error(
      `${PORT_FIELD} (${port}) lies in network.strandPortRange (${range.start}-${range.end}), which `
      + 'strand nodes take their direct TCP ports from. A strand handed that port could not bind '
      + 'it, since the shared listener holds it — move the shared port off the range, or the range '
      + 'off it.'
    );
  }
}

/**
 * How `listenAddr` names WebSocket, or `undefined` when it does not name it at all — an
 * unparsable entry, one with no `ws`/`wss` component, or a `/p2p-circuit` entry, whose embedded
 * WebSocket component belongs to the relay's dial prefix rather than to a bind of ours.
 *
 * `'secure'` covers both spellings libp2p accepts for a TLS listener, `/wss` and `/tls/ws`.
 */
function webSocketListenKind(listenAddr: string): 'ws' | 'secure' | undefined {
  let components: Component[];
  try {
    components = multiaddr(listenAddr).getComponents();
  } catch {
    return undefined;
  }
  const names = new Set(components.map((component) => component.name));
  if (names.has('p2p-circuit')) {
    return undefined;
  }
  if (names.has('wss')) {
    return 'secure';
  }
  if (!names.has('ws')) {
    return undefined;
  }
  return names.has('tls') ? 'secure' : 'ws';
}
