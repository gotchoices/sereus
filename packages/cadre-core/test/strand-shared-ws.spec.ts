import { describe, it, expect, afterEach } from 'vitest';
import { createServer } from 'node:net';
import { request } from 'node:http';
import { createLibp2p, type Libp2p } from 'libp2p';
import { webSockets } from '@libp2p/websockets';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@chainsafe/libp2p-yamux';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import type { PrivateKey } from '@libp2p/interface';
import { multiaddr, type Multiaddr } from '@multiformats/multiaddr';
import { withHttpPathDialing } from '../src/http-path-transport.js';
import { createSharedStrandWsListener } from '../src/strand-shared-ws.js';
import type { StrandWsListener } from '../src/strand-shared-ws-port.js';

/**
 * The claim the shared strand WebSocket port exists for, checked against a real HTTP server and
 * real libp2p nodes rather than asserted: two nodes behind ONE port, each reached at its own peer
 * id in the request path, with the path deciding which node answers and the peer id still deciding
 * whether the connection stands.
 *
 * Deliberately plain libp2p nodes rather than `CadreNode`s — the contended resource is an HTTP
 * upgrade, and a cadre node would drag a control database into a question that is entirely about
 * routing. The same posture `strand-listen-port-collision.spec.ts` takes.
 */

/** A protocol with no behaviour, so a stream opening on a connection proves the connection works. */
const PROBE_PROTOCOL = '/sereus/shared-ws-probe/1.0.0';

const nodes: Libp2p[] = [];
const listeners: StrandWsListener[] = [];

afterEach(async () => {
  await Promise.all(nodes.splice(0).map((node) => node.stop()));
  await Promise.all(listeners.splice(0).map((listener) => listener.stop()));
});

describe('strand nodes published on one shared WebSocket port', () => {
  it('reaches two nodes behind one port, each at its own path', async () => {
    const { listener, port } = await sharedPort();
    const served = await servedNode(listener, port);
    const other = await servedNode(listener, port);
    const dialer = await dialingNode();

    const toServed = await dialer.dial(sharedAddr(port, served.peerId.toString()));
    const toOther = await dialer.dial(sharedAddr(port, other.peerId.toString()));

    expect(toServed.remotePeer.toString()).toBe(served.peerId.toString());
    expect(toOther.remotePeer.toString()).toBe(other.peerId.toString());
    // The connection names the path it took, so a peer that re-advertises what it dialed
    // re-advertises a usable address.
    expect(toServed.remoteAddr.toString()).toContain(`/http-path/${served.peerId.toString()}`);
    expect(toOther.remoteAddr.toString()).toContain(`/http-path/${other.peerId.toString()}`);
    // And this is the address each node publishes, which is what a peer would be told.
    expect(served.getMultiaddrs().map(String)).toEqual([
      `/ip4/127.0.0.1/tcp/${port}/ws/http-path/${served.peerId.toString()}/p2p/${served.peerId.toString()}`
    ]);
  });

  /**
   * The path decides which node answers; the peer id still decides whether the connection stands.
   *
   * Dialed from a node holding NO connection to the impersonated peer, because libp2p hands a
   * `dial` an existing connection to that peer id without touching the network — reuse, not
   * impersonation, and it would hide what this case is about.
   */
  it('refuses one node\'s peer id dialed at another node\'s path', async () => {
    const { listener, port } = await sharedPort();
    const served = await servedNode(listener, port);
    const other = await servedNode(listener, port);
    const dialer = await dialingNode();

    const refusal = await dialRefusal(dialer, multiaddr(
      `/ip4/127.0.0.1/tcp/${port}/ws/http-path/${other.peerId.toString()}/p2p/${served.peerId.toString()}`
    ));

    expect(refusal).toMatch(/does not match expected remote identity key/);
  });

  /** What a closed port already does, and the right answer: nothing here wakes a strand. */
  it('refuses an upgrade on a path no node holds', async () => {
    const { listener, port } = await sharedPort();
    await servedNode(listener, port);
    const dialer = await dialingNode();
    const unserved = peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toString();

    expect(await dialRefusal(dialer, sharedAddr(port, unserved))).not.toBeNull();
    expect(await upgradeStatus(port, unserved)).toBe(404);
  });

  /**
   * Deliberately not a degradation to per-strand ports: an operator who configured the port, and
   * a manager that opened it, have both been told a number.
   */
  it('refuses to start when another socket holds the shared port', async () => {
    const taken = createServer();
    const port = await freePort();
    await new Promise<void>((resolve, reject) => {
      taken.on('error', reject);
      taken.listen(port, '127.0.0.1', () => { resolve(); });
    });
    const listener = createSharedStrandWsListener();
    listeners.push(listener);

    try {
      await expect(listener.start(`/ip4/127.0.0.1/tcp/${port}/ws`))
        .rejects.toThrow(/network\.strandWsPort.*could not be bound.*EADDRINUSE/s);
      expect(listener.boundPort()).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => { taken.close(() => { resolve(); }); });
    }
  });

  it('frees a path when the node closes and re-registers it for the same peer id', async () => {
    const { listener, port } = await sharedPort();
    const key = await generateKeyPair('Ed25519');
    const stays = await servedNode(listener, port);
    const goes = await servedNode(listener, port, key);
    const dialer = await dialingNode();
    const neighbour = await dialingNode();
    const goesId = goes.peerId.toString();
    // A live, usable connection to the OTHER node behind the same port. Releasing a path destroys
    // the sockets upgraded onto THAT path — the stock listener's own `close()` behaviour, which
    // the shared server has to reproduce for it — so this connection must survive.
    await stays.handle(PROBE_PROTOCOL, (stream: { close(): Promise<void> }) => { void stream.close(); });
    const toStays = await neighbour.dial(sharedAddr(port, stays.peerId.toString()));

    await goes.stop();

    await expect(toStays.newStream(PROBE_PROTOCOL)).resolves.toBeDefined();
    // Its path is gone, and the other node behind the same port is still dialable.
    expect(await dialRefusal(dialer, sharedAddr(port, goesId))).not.toBeNull();
    expect(await upgradeStatus(port, goesId)).toBe(404);
    const reached = await dialer.dial(sharedAddr(port, stays.peerId.toString()));
    expect(reached.remotePeer.toString()).toBe(stays.peerId.toString());

    // A wake rebuilds the node with the same derived peer id, so the path has to be claimable
    // again — a listener that leaked it would refuse the registration.
    const woken = await servedNode(listener, port, key);
    expect(woken.peerId.toString()).toBe(goesId);
    const toWoken = await (await dialingNode()).dial(sharedAddr(port, goesId));
    expect(toWoken.remotePeer.toString()).toBe(goesId);
  });
});

/** A started shared listener on a free loopback port, registered for teardown. */
async function sharedPort(): Promise<{ listener: StrandWsListener; port: number }> {
  const listener = createSharedStrandWsListener();
  listeners.push(listener);
  const port = await freePort();
  await listener.start(`/ip4/127.0.0.1/tcp/${port}/ws`);
  expect(listener.boundPort()).toBe(port);
  return { listener, port };
}

/**
 * A node published behind `listener` on the shared port: the listen entry a strand node is handed
 * (`strandNodeAddrs` substitutes the shared port into the operator's WebSocket entry), over a
 * transport list wrapped exactly as `nodeTransportsOption` wraps one.
 */
async function servedNode(listener: StrandWsListener, port: number, privateKey?: PrivateKey): Promise<Libp2p> {
  return await startNode(
    [`/ip4/127.0.0.1/tcp/${port}/ws`],
    listener.wrap(withHttpPathDialing([webSockets()])),
    privateKey
  );
}

/** A node that only dials: no listener of its own, but able to dial a path-bearing address. */
async function dialingNode(): Promise<Libp2p> {
  return await startNode([], withHttpPathDialing([webSockets()]));
}

type Transports = NonNullable<Parameters<typeof createLibp2p>[0]>['transports'];

async function startNode(listen: string[], transports: Transports, privateKey?: PrivateKey): Promise<Libp2p> {
  const node = await createLibp2p({
    addresses: { listen },
    transports,
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    ...(privateKey && { privateKey })
  });
  nodes.push(node);
  return node;
}

/** The address a peer is told for a strand node on the shared port. */
function sharedAddr(port: number, peerId: string): Multiaddr {
  return multiaddr(`/ip4/127.0.0.1/tcp/${port}/ws/http-path/${peerId}/p2p/${peerId}`);
}

/**
 * Why `node` could not dial `addr`, or `null` when it could. The reason may be empty: Node's
 * built-in WebSocket reports a refused upgrade as an `ErrorEvent` with no message, so a refusal at
 * the upgrade is checked by its status with {@link upgradeStatus}, not by this text.
 *
 * Caught here rather than through `rejects.toThrow`, for two reasons: a refused WebSocket upgrade
 * rejects with an `ErrorEvent` rather than an `Error`, and a dial that unexpectedly SUCCEEDS hands
 * the assertion a libp2p `Connection`, whose `components` proxy crashes the test printer instead of
 * reporting the failure.
 */
async function dialRefusal(node: Libp2p, addr: Multiaddr): Promise<string | null> {
  try {
    await node.dial(addr);
    return null;
  } catch (error) {
    return String((error as { message?: unknown }).message ?? error);
  }
}

/** The HTTP status the shared port answers a WebSocket upgrade at `peerId`'s path with. */
function upgradeStatus(port: number, peerId: string): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port,
      path: `/${peerId}`,
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ=='
      }
    });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode ?? 0); });
    req.on('response', (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on('error', reject);
    req.end();
  });
}

/**
 * A TCP port nothing is listening on: bind `:0`, read what the OS assigned, release it, hand it
 * on. Deliberately NOT a hard-coded port — spec files run in parallel and would collide on one.
 */
function freePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      if (address === null || typeof address === 'string') {
        probe.close(() => reject(new Error('no TCP port was assigned')));
        return;
      }
      const { port } = address;
      probe.close(() => resolve(port));
    });
  });
}
