/**
 * A DEDICATED, ungated circuit-relay server for scenarios — the loopback stand-in
 * for the standalone relay container `ops/docker/libp2p-infra` deploys
 * (`src/main.ts`, `SEREUS_ROLE=relay`). Distinct from the relay every
 * server-class `CadreNode` runs: this one is a bare libp2p node with NO
 * membership gate and NO cadre protocols, so it relays for anyone and answers no
 * strand-addr RPC — exactly the posture of the deployed infrastructure relay.
 *
 * CONFIG PARITY WITH THE OPS CONTAINER IS THE FIXTURE'S CONTRACT. The scenarios
 * built on it (`strand-circuit-same-party-e2e` first) exist to prove that cadre
 * traffic survives the relay the ops stack actually deploys, so the load-bearing
 * settings here must track `ops/docker/libp2p-infra/src/main.ts`:
 *
 * - `applyDefaultLimit: false` — WITHOUT this every reservation carries libp2p's
 *   default ~128 KiB / 2 min `Limit`, the relayed connection is marked "limited",
 *   and `@optimystic/db-p2p`'s database protocols (which do not set
 *   `runOnLimitedConnection`) are refused on it — no strand data could ever cross
 *   the circuit. The ops container ships the same `false`
 *   (`RELAY_APPLY_DEFAULT_LIMIT`).
 * - `maxReservations` raised past libp2p's default of 15 (ops default 500) — one
 *   machine costs one slot per strand it serves PLUS one for its control node,
 *   so the default exhausts fast.
 * - stock `identify()` — the deployed relay runs un-namespaced identify, which a
 *   cadre node (namespaced identify) can never speak; scenarios must not depend
 *   on identify between a cadre node and this relay working.
 * - WebSocket listener — what phones (and this suite's control nodes) dial.
 * - The connection monitor (a ping every 35 s, each given 30 s) and the 17.5 s dial and
 *   inbound-upgrade limits. A relay's monitor decides whether every circuit through it lives:
 *   aborting its connection to either end cuts the circuit for both. libp2p's stock 5 s
 *   deadline cut circuits on a slow link (`slow-relay-joiner-strand-connection-keeps-dropping`).
 * - The ping service, with the ops relay's handler timeout ({@link PING_HANDLER_TIMEOUT_MS}).
 *   The handler aborts an inbound ping stream when its timer fires, and the pinging node's
 *   monitor then aborts the connection whatever deadline it was given, so the handler timeout
 *   has to stay above every pinging node's deadline. Without the service a cadre node's ping
 *   is refused as an unsupported protocol, which its monitor counts as an answer, so the
 *   fixture would hide a handler timeout the deployed relay has. It also decides when a client
 *   learns the relay aborted its connection: the abort does not close the WebSocket
 *   (`blocked/report-libp2p-websockets-buffered-amount`), so the client finds out mostly through
 *   its own in-flight ping being reset. Without the service, clients keep connections the relay
 *   aborted until their next ping, which shortens the slow-link arms.
 *
 * Deliberate divergences from the container, none load-bearing for relaying:
 * no raw-TCP listener (every harness node dials WebSockets), no on-disk identity key
 * (`restart()` keeps the key in memory instead).
 */

import { createLibp2p, type Libp2p } from 'libp2p';
import { webSockets } from '@libp2p/websockets';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@chainsafe/libp2p-yamux';
import { identify } from '@libp2p/identify';
import { ping } from '@libp2p/ping';
import { circuitRelayServer, type CircuitRelayService } from '@libp2p/circuit-relay-v2';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { prefixLogger } from '@libp2p/logger';
import type { PrivateKey } from '@libp2p/interface';
import type { Identify } from '@libp2p/identify';
import type { Ping } from '@libp2p/ping';

/** The relay node's service map, so `services.relay` needs no cast to reach. */
interface RelayServices extends Record<string, unknown> {
  identify: Identify;
  ping: Ping;
  relay: CircuitRelayService;
}

type RelayNode = Libp2p<RelayServices>;

/**
 * Generous slot cap — the same posture as the ops container's raised default
 * (`RELAY_MAX_RESERVATIONS`, 500), sized down because no scenario runs anywhere
 * near a hundred nodes and libp2p's own default of 15 is what we must clear.
 */
const DEFAULT_MAX_RESERVATIONS = 100;

/** The ops container's ping handler timeout: twice the 30 s monitor deadline (the reason is beside it there). */
const PING_HANDLER_TIMEOUT_MS = 60_000;

export interface DedicatedRelayOptions {
  /** Concurrent reservation cap (default {@link DEFAULT_MAX_RESERVATIONS}). */
  maxReservations?: number;
}

export interface DedicatedRelay {
  /** The live relay libp2p node (rebuilt by {@link DedicatedRelay.restart}). */
  readonly node: RelayNode;
  /** The relay's peerId — stable across {@link DedicatedRelay.restart}. */
  readonly peerId: string;
  /**
   * The WebSocket dial addr INCLUDING the trailing `/p2p/<relayPeerId>` — the
   * exact string a scenario puts in `network.relayAddrs`. Stable across
   * {@link restart} (same key, same port).
   */
  readonly dialAddr: string;
  /**
   * Reservations currently held at this relay — one per reserving peerId. The
   * per-strand relay-slot cost measurement: every machine costs one slot for its
   * control node plus one per strand it serves through this relay.
   */
  reservationCount(): number;
  /**
   * Stop and re-create the relay with the SAME identity key on the SAME port —
   * the "relay restarted" fault, from a client's point of view: every held
   * reservation and every relayed connection is gone, but the address that named
   * the relay still works. Loopback-only trick: the freed port is re-bound
   * immediately, which a real deployment's supervisor does too.
   */
  restart(): Promise<void>;
  stop(): Promise<void>;
}

async function createRelayNode(
  privateKey: PrivateKey,
  listenAddr: string,
  maxReservations: number
): Promise<RelayNode> {
  return await createLibp2p<RelayServices>({
    privateKey,
    // So `DEBUG='relay:libp2p:*'` picks this node's lines out of the cadre nodes' in the same process.
    logger: prefixLogger('relay'),
    addresses: { listen: [listenAddr] },
    // The stock transport, deliberately NOT widened with `withHttpPathDialing`
    // (`cadre-core/src/http-path-transport.ts`): a relay serves a circuit over the target's own
    // reservation connection and never dials a strand node, and it listens on a plain `/ws`
    // address of its own. Same for the deployed relay in `ops/docker/libp2p-infra`.
    transports: [webSockets()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    // The deployed relay's liveness and connection limits, from `ops/docker/libp2p-infra/src/main.ts`
    // (the numbers and their measurement live there).
    connectionMonitor: {
      pingInterval: 35_000,
      pingTimeout: { minTimeout: 30_000, maxTimeout: 30_000 }
    },
    connectionManager: {
      dialTimeout: 17_500,
      inboundUpgradeTimeout: 17_500
    },
    services: {
      identify: identify(),
      ping: ping({ timeout: PING_HANDLER_TIMEOUT_MS }),
      relay: circuitRelayServer({
        reservations: {
          applyDefaultLimit: false,
          maxReservations
        }
      })
    }
  });
}

/**
 * Start a dedicated relay on an ephemeral loopback WebSocket port. Caller owns
 * shutdown (`relay.stop()`).
 */
export async function startDedicatedRelay(opts: DedicatedRelayOptions = {}): Promise<DedicatedRelay> {
  const maxReservations = opts.maxReservations ?? DEFAULT_MAX_RESERVATIONS;
  const privateKey = await generateKeyPair('Ed25519');

  let node = await createRelayNode(privateKey, '/ip4/127.0.0.1/tcp/0/ws', maxReservations);
  const peerId = node.peerId.toString();
  const dialAddr = node.getMultiaddrs().map(String).find((a) => a.includes('/ws'));
  // The OS-assigned listen entry, re-bound verbatim by restart() so dialAddr
  // stays true. dialAddr is `<listen>/p2p/<peerId>`; strip the p2p suffix
  // explicitly rather than by index, so a shape change fails loudly instead of
  // silently yielding a truncated listen addr.
  const p2pSuffix = `/p2p/${peerId}`;
  if (dialAddr === undefined || !dialAddr.endsWith(p2pSuffix)) {
    await node.stop();
    throw new Error(`dedicated relay bound no dialable WebSocket listener (addrs: ${node.getMultiaddrs().map(String).join(', ') || 'none'})`);
  }
  const listenAddr = dialAddr.slice(0, -p2pSuffix.length);

  return {
    get node() {
      return node;
    },
    peerId,
    dialAddr,
    reservationCount() {
      return node.services.relay.reservations.size;
    },
    async restart() {
      await node.stop();
      node = await createRelayNode(privateKey, listenAddr, maxReservations);
      // A restart that silently landed elsewhere would look exactly like the
      // fault the restart scenarios characterize (nobody re-reserves), so the
      // re-bind is verified rather than assumed.
      const rebound = node.getMultiaddrs().map(String);
      if (!rebound.includes(dialAddr)) {
        throw new Error(`dedicated relay restarted on a different address: expected ${dialAddr}, got ${rebound.join(', ') || 'none'}`);
      }
    },
    async stop() {
      await node.stop();
    }
  };
}
