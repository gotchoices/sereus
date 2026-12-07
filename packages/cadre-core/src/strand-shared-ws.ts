/**
 * Node-only: the ONE HTTP server every strand node of this cadre node is published behind, routing
 * each WebSocket upgrade to the strand node whose peer id the request path names.
 *
 * A subpath module (`@serfab/cadre-core/strand-shared-ws`), like `node-default-transports.ts`,
 * because it names `node:http`. `strand-shared-ws-port.ts` beside it carries the interface this
 * implements, the two pure derivations and every config refusal — read that module first for WHY
 * one port is shared and why the path is the peer id.
 *
 * What this module does, in the order it happens:
 *
 * 1. {@link createSharedStrandWsListener}'s `start` binds the shared port once, at node start, and
 *    answers `404` for every path and every plain HTTP request until a strand registers.
 * 2. `wrap` is applied to each strand node's transport list. It writes over the WebSocket
 *    transport's `createListener`, and over the listener that returns, so a `listen()` on the
 *    shared port registers a path here instead of binding a port of its own.
 * 3. Each registered strand's listener publishes `/ip4/<host>/tcp/<shared>/ws/http-path/<peer id>`,
 *    which every node in this repository can dial (`http-path-transport.ts`).
 * 4. A strand that hibernates, stops or is unpublished closes its listener, which frees its path
 *    and destroys the sockets upgraded onto THAT path and no other's. A wake re-registers the same
 *    path, because a strand node's peer id is derived from the machine's identity key and the
 *    strand id and does not change.
 *
 * WHY THE INNER LISTENER IS MUTATED IN PLACE rather than wrapped in a new object: its events, its
 * `Symbol.toStringTag` and its identity stay the inner listener's, so nothing here has to
 * re-implement an event target, and libp2p's transport manager — which subscribes to `listening`
 * and `close` on the object it was handed — keeps working untouched. The same shape, and for the
 * same reason, as `withHttpPathDialing` (`http-path-transport.ts`) and `withoutRelayDiscovery`
 * (`relay-reservation.ts`).
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import debug from 'debug';
import { getNetConfig, getThinWaistAddresses } from '@libp2p/utils';
import { multiaddr, type Multiaddr } from '@multiformats/multiaddr';
import type { CreateListenerOptions, Listener } from '@libp2p/interface';
import type { Libp2pTransports } from '@optimystic/db-p2p';
import { describeThrown } from './describe-thrown.js';
import { localListenPort } from './strand-listen-ports.js';
import { isSharedStrandWsListenEntry, type StrandWsListener } from './strand-shared-ws-port.js';

const log = debug('sereus:cadre:strand-shared-ws');

/** The config field a refusal names, so an operator reads the key they wrote. */
const PORT_FIELD = 'network.strandWsPort';

/**
 * What the inner listener binds for its own bookkeeping: an ephemeral loopback port.
 *
 * `@libp2p/websockets`' listener needs a COMPLETED `listen()` — its `ws` server, its upgrader,
 * its shutdown controller and its `close()` all depend on one, and `onWsServerConnection` refuses
 * every inbound connection while its own server has no address. Loopback and ephemeral so the
 * bind cannot fail for a reason an operator would have to read about, and invisible to libp2p
 * because {@link SharedStrandWsListener} overrides `getAddrs()`.
 *
 * NOTE: one loopback listener, and so a few file descriptors, per strand node this machine runs —
 * the price of reusing `@libp2p/websockets`' listener rather than re-implementing it.
 * `WebSocketListenerInit` declares a `server` field that would make this unnecessary, but the
 * listener's constructor never reads it and builds its own `net` server regardless. If a machine
 * ever runs enough strands for the descriptor count to matter, the way out is to get that field
 * honored upstream.
 */
const BOOKKEEPING_LISTEN_ADDR = '/ip4/127.0.0.1/tcp/0/ws';

/** The upgrade handler shape `@libp2p/websockets`' listener exposes as `onUpgrade`. */
type UpgradeHandler = (req: http.IncomingMessage, socket: Duplex, head: Buffer) => void;

/** One registered strand node: where its upgrades go, and the live sockets it has been handed. */
interface ServedPath {
  readonly onUpgrade: UpgradeHandler;
  /** So releasing one path destroys its own sockets and no other path's. */
  readonly sockets: Set<Duplex>;
}

/**
 * The shared WebSocket listener for one cadre node: one `http.Server`, one table of served paths.
 *
 * Inject it as `NetworkConfig.strandWsListener` beside `network.strandWsPort`; `CadreNode` starts
 * it at node start and stops it at node stop.
 */
export function createSharedStrandWsListener(): StrandWsListener {
  return new SharedStrandWsListener();
}

class SharedStrandWsListener implements StrandWsListener {
  private server?: http.Server;
  /** The bound port, which is also what decides whether a `listen()` takes the shared path. */
  private port?: number;
  /** Path -> the strand node serving it and the sockets upgraded onto it. */
  private readonly served = new Map<string, ServedPath>();

  async start(listenAddr: string): Promise<void> {
    if (this.server) {
      throw new Error(
        `${PORT_FIELD}: the shared strand WebSocket listener is already bound to port ${String(this.port)}`
      );
    }
    const config = netConfig(listenAddr);
    const server = http.createServer((_req, res) => {
      // A plain HTTP request gets the same answer an unregistered path does: nothing here
      // serves HTTP, and a strand is reached by upgrading.
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Only strand WebSocket connections are supported\n');
    });
    server.on('upgrade', (req, socket, head) => { this.onUpgrade(req, socket, head); });
    try {
      await bind(server, config);
    } catch (error) {
      server.close();
      throw new Error(
        `${PORT_FIELD}: the shared strand WebSocket port could not be bound at ${listenAddr}: `
        + describeThrown(error),
        { cause: error }
      );
    }
    this.server = server;
    this.port = boundPort(server);
    log('shared strand WebSocket port bound at %s (port %d)', listenAddr, this.port);
  }

  boundPort(): number | undefined {
    return this.port;
  }

  wrap(transports: Libp2pTransports): Libp2pTransports {
    return transports.map((factory) => (components) => this.shareListeners(factory(components), components));
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.port = undefined;
    // NOTE: one `http.Server` holds every strand's inbound connection on this node, so this
    // destroys connections across every path still held at once. Only reached at node stop,
    // where every strand is stopping anyway — `CadreNode.cleanup()` calls this after
    // `strandManager.stopAll()`, which has already closed each strand's own listener.
    for (const path of [...this.served.keys()]) {
      this.unregister(path);
    }
    if (!server) {
      return;
    }
    const closed = new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
    server.closeAllConnections();
    await closed;
  }

  /**
   * Write over `transport`'s `createListener`, returning the transport itself.
   *
   * A member with no `createListener` to write is left alone and logged rather than refused, on
   * the terms `http-path-transport.ts` → `admitHttpPath` argues: `@libp2p/interface`'s `Transport`
   * requires the method, so a member without it is not a transport at all, and libp2p refuses
   * that against the list itself with a better message than a throw from inside a factory would
   * give. Several specs also pass deliberate stand-ins through here.
   */
  private shareListeners<T>(transport: T, components: unknown): T {
    const candidate = transport as { createListener?: unknown };
    if (typeof candidate.createListener !== 'function') {
      log('a transport has no createListener to redirect onto the shared strand WebSocket port: %s',
        String((transport as { [Symbol.toStringTag]?: string })[Symbol.toStringTag]));
      return transport;
    }
    const inner = (candidate.createListener as (options: CreateListenerOptions) => Listener).bind(transport);
    candidate.createListener = (options: CreateListenerOptions): Listener =>
      this.shareListener(inner(options), components);
    return transport;
  }

  /**
   * `listener` with `listen`, `getAddrs` and `close` written over, each calling the original.
   *
   * `listen` with an address that is not this node's shared WebSocket entry goes straight to the
   * inner listener, so the TCP listener and a `/ws` entry on some other port are untouched.
   */
  private shareListener(listener: Listener, components: unknown): Listener {
    const innerListen = listener.listen.bind(listener);
    const innerGetAddrs = listener.getAddrs.bind(listener);
    const innerClose = listener.close.bind(listener);
    /** The path this listener holds and the addresses it publishes, while it holds one. */
    let shared: { path: string; addrs: Multiaddr[] } | undefined;

    listener.listen = async (ma: Multiaddr): Promise<void> => {
      const port = this.sharedPortFor(ma);
      if (port === undefined) {
        return innerListen(ma);
      }
      const onUpgrade = upgradeHandlerOf(listener);
      const peerId = strandNodePeerId(components);
      const path = requestPathFor(peerId);
      this.register(path, onUpgrade);
      // Set BEFORE the inner bind: the inner `listen()` dispatches `listening`, which makes
      // libp2p re-read `getAddrs()` and re-sign this node's address record. Reading the
      // bookkeeping loopback address in that window would publish — and sign — an address no
      // peer can use.
      shared = { path, addrs: publishedAddrs(ma, port, peerId) };
      try {
        await innerListen(multiaddr(BOOKKEEPING_LISTEN_ADDR));
      } catch (error) {
        this.unregister(path);
        shared = undefined;
        throw error;
      }
    };
    // The bookkeeping bind is therefore invisible to libp2p, to `boundTransportAddrs`
    // (`public-address.ts`) and to the strand port report.
    listener.getAddrs = (): Multiaddr[] => shared?.addrs ?? innerGetAddrs();
    listener.close = async (): Promise<void> => {
      if (shared) {
        this.unregister(shared.path);
        shared = undefined;
      }
      await innerClose();
    };
    return listener;
  }

  /**
   * The shared port when `ma` is the entry this node serves on it, `undefined` otherwise.
   *
   * Both halves matter. The ENTRY must be a plain WebSocket bind, so a per-strand TCP entry that
   * happened to be handed the shared port never reaches the shared path. The PORT must be the one
   * bound, so a `/ws` entry on any other port keeps its own listener — and so a `wrap` applied
   * before `start` (or after `stop`) simply leaves every listener alone.
   */
  private sharedPortFor(ma: Multiaddr): number | undefined {
    const port = this.port;
    const addr = ma.toString();
    return port !== undefined && isSharedStrandWsListenEntry(addr) && localListenPort(addr) === port
      ? port
      : undefined;
  }

  /**
   * Claim `path` for `onUpgrade`.
   *
   * Throws on a path already held rather than replacing it: a mis-routed connection must never be
   * handed to a listener that is being torn down. Reachable only from two strand nodes with the
   * same peer id, which the derivation rules out, or from a listener closed without its `close()`
   * running — so the message says what it means.
   */
  private register(path: string, onUpgrade: UpgradeHandler): void {
    if (this.served.has(path)) {
      throw new Error(
        `${PORT_FIELD}: the shared strand WebSocket port already serves ${path}, so a second `
        + 'listener cannot register it. Two strand nodes of this cadre node hold the same peer '
        + 'id, or a previous listener for it was discarded without being closed.'
      );
    }
    this.served.set(path, { onUpgrade, sockets: new Set<Duplex>() });
    log('shared strand WebSocket port serves %s (%d path(s) held)', path, this.served.size);
  }

  /**
   * Release `path` and destroy the sockets upgraded onto it.
   *
   * The destroy is what the stock listener's `close()` does with the sockets IT accepted, and the
   * shared server holds these instead: `handleUpgrade` never adds them to the `sockets` set
   * `@libp2p/websockets` keeps, and an upgraded socket is detached from `http.Server`, so
   * `closeAllConnections()` does not reach them either. Left alive, the `ws` server inside the
   * closing listener still counts each as a client, and that listener's `close()` awaits an
   * untimed `pEvent(wsServer, 'close')` which fires only once every client has gone.
   */
  private unregister(path: string): void {
    const served = this.served.get(path);
    this.served.delete(path);
    for (const socket of served?.sockets ?? []) {
      socket.destroy();
    }
    log('shared strand WebSocket port released %s (%d path(s) held)', path, this.served.size);
  }

  /**
   * Hand one upgrade to the strand node its path names.
   *
   * An unregistered path is refused with `404`, which is what a closed port already does and the
   * right answer here: the nodes cadre-host and cadre-provider run have hibernation off, so a
   * hosted machine has no hibernating strand to route to, and no wake is triggered by an inbound
   * strand dial anywhere — a wake arrives over the control network (`/sereus/strand-wake/1.0.0`)
   * or as a push.
   */
  private onUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    // An upgrade socket carries none of the server's own error handling, and an unhandled
    // 'error' event on it would take the process down.
    socket.on('error', (error: Error) => {
      log('shared strand WebSocket socket error: %s', describeThrown(error));
      socket.destroy();
    });
    const path = requestPath(req.url);
    const served = this.served.get(path);
    if (!served) {
      log('no strand node serves %s on the shared WebSocket port, refusing the upgrade', path);
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    served.sockets.add(socket);
    socket.once('close', () => { served.sockets.delete(socket); });
    served.onUpgrade(req, socket, head);
  }
}

/**
 * The `onUpgrade` of `listener`, bound to it.
 *
 * ⚠️ `WebSocketListener.onUpgrade` is declared in `@libp2p/websockets`' `.d.ts` but is not part of
 * its documented surface, so a dependency bump could rename it. Refused loudly here because the
 * alternative symptom is "no inbound strand connections": every strand would publish a
 * path-bearing address and nothing would answer it.
 */
function upgradeHandlerOf(listener: Listener): UpgradeHandler {
  const onUpgrade = (listener as { onUpgrade?: unknown }).onUpgrade;
  if (typeof onUpgrade !== 'function') {
    throw new Error(
      `${PORT_FIELD}: this WebSocket listener has no onUpgrade method, so an upgrade read off `
      + 'the shared port cannot be handed to it. @libp2p/websockets\' WebSocketListener.onUpgrade '
      + 'has been renamed or removed — the shared strand WebSocket port needs it.'
    );
  }
  return (onUpgrade as UpgradeHandler).bind(listener);
}

/**
 * This strand node's peer id, read off the `components` its transport factory was handed.
 *
 * libp2p declares `peerId` on the whole `Components` it passes every transport factory, but
 * `@libp2p/websockets`' own `WebSocketsComponents` declares only `logger`, `events` and `metrics`,
 * so what a future libp2p passes is not guaranteed by either type. Feature-checked for that
 * reason — the same posture `public-address.ts` takes with `components.addressManager`.
 *
 * Unlike that one it THROWS: a listener that cannot register its path would publish a
 * path-bearing address nothing answers, which is the silent-unreachability failure this whole
 * mechanism exists to avoid. Read here rather than plumbed in from the strand config, which
 * avoids depending on `StartStrandConfig.privateKey` — an optional field.
 */
function strandNodePeerId(components: unknown): string {
  const peerId = (components as { peerId?: { toString(): string } } | null)?.peerId;
  const id = peerId == null ? '' : peerId.toString();
  if (id === '') {
    throw new Error(
      `${PORT_FIELD}: this libp2p passed its transports no peerId, so a strand node cannot `
      + 'register its path on the shared WebSocket port. Every address it published would reach '
      + 'nothing.'
    );
  }
  return id;
}

/**
 * The addresses a strand node on the shared port publishes: the thin-waist expansion of its listen
 * entry at the shared port, each carrying `/ws/http-path/<peer id>`.
 *
 * `getThinWaistAddresses` is how `@libp2p/websockets`' own listener expands a wildcard bind, so a
 * `0.0.0.0` entry publishes the same host set it would have. It enumerates the machine's
 * interfaces through `node:os` at this moment, so a machine whose interfaces change while running
 * keeps the set computed here — the same behaviour the stock listener has, since it calls the same
 * function.
 *
 * A peer id is base58btc, so it needs no percent-encoding to sit in an `/http-path` component.
 */
function publishedAddrs(ma: Multiaddr, port: number, peerId: string): Multiaddr[] {
  return getThinWaistAddresses(ma, port).map((addr) => addr.encapsulate(`/ws/http-path/${peerId}`));
}

/** The HTTP request path a strand node with this peer id is reached at. */
function requestPathFor(peerId: string): string {
  return `/${peerId}`;
}

/**
 * The path of an upgrade request, with any query string dropped and percent-encoding undone, so it
 * is comparable with {@link requestPathFor}. An unparsable encoding is compared as written, which
 * matches no registered path and so is refused.
 */
function requestPath(url: string | undefined): string {
  const path = (url ?? '/').split('?')[0] ?? '/';
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** The host and port `listenAddr` names, refusing one that names no port. */
function netConfig(listenAddr: string): { host: string; port: number; ip6: boolean } {
  const config = getNetConfig(multiaddr(listenAddr));
  if (config.port === undefined) {
    throw new Error(`${PORT_FIELD}: the shared strand WebSocket address ${listenAddr} names no port`);
  }
  return { host: config.host, port: config.port, ip6: config.type === 'ip6' };
}

/** `server` listening, or a rejection carrying the bind failure. */
function bind(server: http.Server, config: { host: string; port: number; ip6: boolean }): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const settle = (): void => {
      server.removeListener('listening', onListening);
      server.removeListener('error', onError);
    };
    const onListening = (): void => { settle(); resolve(); };
    const onError = (error: Error): void => { settle(); reject(error); };
    server.addListener('listening', onListening);
    server.addListener('error', onError);
    server.listen({ host: config.host, port: config.port, ipv6Only: config.ip6 });
  });
}

/** The port `server` bound, read back off its address. */
function boundPort(server: http.Server): number | undefined {
  const address = server.address();
  return address === null || typeof address === 'string' ? undefined : (address as AddressInfo).port;
}
