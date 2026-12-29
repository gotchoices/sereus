// @ts-nocheck
// NOTE: the `@ts-nocheck` is load-bearing only for `createLibp2p({ privateKey })`: npm resolves a
// second, nested `@libp2p/interface` under `@multiformats/dns`, so the key types are nominally
// incompatible. Everything else in this file type-checks clean with the directive removed - if a
// future dependency bump collapses that duplicate, drop it rather than keeping the whole file
// unchecked.
import fs from 'node:fs/promises'
import path from 'node:path'

import { createLibp2p } from 'libp2p'
import { tcp } from '@libp2p/tcp'
import { webSockets } from '@libp2p/websockets'
import { noise } from '@chainsafe/libp2p-noise'
import { yamux } from '@chainsafe/libp2p-yamux'
import { identify } from '@libp2p/identify'
import { ping } from '@libp2p/ping'
import { circuitRelayServer } from '@libp2p/circuit-relay-v2'
import { generateKeyPair, privateKeyFromProtobuf, privateKeyToProtobuf } from '@libp2p/crypto/keys'

import { isWebRtcDirectAddr, isWebSocketAddr, parseBooleanEnv, parseListenAddrs, parsePositiveIntEnv, parseStunPort, resolveAnnounce } from './env.js'
import { startStunServer } from './stun.js'
import { loadOrCreateCertificate } from './webrtc-direct.js'

// This image runs a libp2p Circuit Relay v2 hop plus a STUN responder (`stun.ts`), so one
// process both relays traffic and helps peers upgrade to a direct WebRTC connection.
// Sereus has no global DHT to bootstrap — each strand is its own FRET ring, and nodes are
// reached by dialing a known participating node directly or through a relay like this one.
// (The former kad-DHT `bootstrap` role was removed once cadre-core replaced kad-DHT with FRET.)

// `/data` is the container volume; override when running the process directly on a
// workstation. The identity key is stored here, so a stable DATA_DIR means a stable peer
// id across restarts — which matters because clients pin the relay's /p2p/<peerId>.
const DATA_DIR = (process.env.DATA_DIR ?? '').trim() || '/data'
const KEY_FILE = path.join(DATA_DIR, 'libp2p-private.key.pb')

async function loadOrCreatePrivateKey () {
  await fs.mkdir(DATA_DIR, { recursive: true })
  const stored = await readKeyFile()
  if (stored) return decodeKey(stored)
  const pk = await generateKeyPair('Ed25519')
  await fs.writeFile(KEY_FILE, privateKeyToProtobuf(pk))
  console.log(`generated a new identity key: ${KEY_FILE}`)
  return pk
}

/** The stored bytes as a key — a damaged file names itself rather than surfacing as a protobuf error. */
function decodeKey (raw: Uint8Array) {
  try {
    return privateKeyFromProtobuf(raw)
  } catch (err) {
    throw new Error(`Identity key ${KEY_FILE} is not a valid key file: ${err?.message ?? err}. Restore it from backup (ops/docs/keys.md); deleting it would change this node's peer id.`, { cause: err })
  }
}

/**
 * The stored identity key, or `undefined` when there is none yet.
 *
 * Only a missing file means "generate one" — `ops/docs/keys.md` says the key is created on
 * first start *if missing*, and every other read failure (a permission problem, a bad
 * sector, a volume that did not mount) has to stay fatal. Generating over one of those
 * would hand the node a new peer id, which every client pins as `/p2p/<peerId>` and no
 * operator would be told about.
 */
async function readKeyFile () {
  try {
    return await fs.readFile(KEY_FILE)
  } catch (err) {
    if (err?.code === 'ENOENT') return undefined
    throw new Error(`Cannot read identity key ${KEY_FILE}: ${err?.message ?? err}. Refusing to generate a new one - that would change this node's peer id.`, { cause: err })
  }
}

const listen = parseListenAddrs()
const { addrs: announce, source: announceSource } = resolveAnnounce(listen)
const stunPort = parseStunPort()

// @libp2p/circuit-relay-v2 defaults to applyDefaultLimit: true, which stamps every
// reservation with a ~128 KiB / 2 min cap and marks the resulting connection "limited" -
// libp2p then refuses newStream()/inbound streams on it unless BOTH sides opt in with
// runOnLimitedConnection. Only the sereus strand wake/addr protocols opt in; db-p2p's four
// database services (repo, cluster, sync, block-transfer) register their handlers without it,
// as does seed delivery, so their relayed streams are aborted outright - and even the
// opted-in protocols still die once a relayed connection crosses the cap.
// This relay is unauthenticated, so lifting the cap trades a bandwidth brake for usable
// relayed traffic; RELAY_APPLY_DEFAULT_LIMIT=true restores libp2p's default for a public
// deployment that wants the brake back.
const RELAY_APPLY_DEFAULT_LIMIT = parseBooleanEnv('RELAY_APPLY_DEFAULT_LIMIT', false)
// NOTE: 500 slots is sized well past any cadre this repo describes, and the store is one Map
// entry per peer, so the cost is negligible. Two conditions would make it worth revisiting:
// a party relay whose members exhaust 500 slots (raise this), or sustained circuit setup past
// circuitRelayServer's maxOutboundStopStreams default of 300 - that cap is on concurrent
// connection SETUP, not on held reservations, so it only bites if hundreds of clients dial
// through at the same instant.
const RELAY_MAX_RESERVATIONS = parsePositiveIntEnv('RELAY_MAX_RESERVATIONS', 500)

// libp2p's own limits are sized for one ordinary node, and refuse clients long before the slots
// above run out (gotchoices/sereus#104). A refused client sees only a closed connection.
//
// - MAX_CONNECTIONS (default 300): each reservation holds a connection, so this must exceed the
//   slots, with room for clients that only dial through.
// - INBOUND_PER_SECOND (default 5, for each remote address): people on one Wi-Fi share an address,
//   and so does everyone behind a TLS proxy. The matching limit on connections still being set up
//   (default 10) is checked just before it, so it has to rise too.
// - MAX_INBOUND_HOP_STREAMS (default 32, for each connection): one client holds a stream for each
//   peer it reaches through this relay, so this is the largest group one client can link to.
const MAX_CONNECTIONS = Math.max(1_000, 2 * RELAY_MAX_RESERVATIONS)
const INBOUND_PER_SECOND = 500
const MAX_INBOUND_HOP_STREAMS = 300

const services: Record<string, any> = {
  identify: identify(),
  // The handler that answers OTHER nodes' pings, kept strictly above the monitor deadline below.
  // `@libp2p/ping` aborts an inbound ping stream when its own timer fires (10 s unless set), and
  // the pinging node's monitor treats that reset as a failed ping and aborts the connection,
  // whatever deadline it was given. So this timer, not the client's 30 s deadline, would decide
  // when a slow client's connection to this relay dies, and every circuit over it with it
  // (measured on cadre nodes, whose handler had the same default until Optimystic 1.16.0 derived
  // it the same way: `tickets/complete/optimystic-ping-handler-timeout-below-the-monitor-deadline.md`). The timer
  // only frees a stream whose dialer went silent, and that dialer's own deadline already resets
  // it, so twice the deadline costs nothing.
  ping: ping({ timeout: 60_000 }),
  relay: circuitRelayServer({
    maxInboundHopStreams: MAX_INBOUND_HOP_STREAMS,
    reservations: {
      applyDefaultLimit: RELAY_APPLY_DEFAULT_LIMIT,
      maxReservations: RELAY_MAX_RESERVATIONS
    }
  })
}

// Loaded only when a listener asks for it: `@libp2p/webrtc` brings a native addon
// (`node-datachannel`) that throws on a platform it has no prebuilt binary for, and a relay
// without this listener must still start there.
async function webRtcDirectTransports () {
  if (!listen.some(isWebRtcDirectAddr)) return []
  const { webRTCDirect } = await import('@libp2p/webrtc')
  return [webRTCDirect({ certificate: await loadOrCreateCertificate(DATA_DIR) })]
}

const node = await createLibp2p({
  privateKey: await loadOrCreatePrivateKey(),
  addresses: {
    listen,
    ...(announce ? { announce } : {})
  },
  transports: [tcp(), webSockets(), ...await webRtcDirectTransports()],
  connectionEncrypters: [noise()],
  streamMuxers: [yamux()],
  // Tolerate peers whose event loop is saturated, without giving up on dead ones.
  //
  // libp2p pings every connection every 10 s and ABORTS it on the first ping that
  // times out. A React Native client runs Noise's crypto in pure JavaScript on an
  // engine with no JIT, so during bring-up its event loop is busy for long
  // stretches and misses a 5 s ping. The relay drops it, it redials, the redial
  // costs another handshake, and it never catches up (gotchoices/sereus#13).
  //
  // Measured on a two-party relayed bring-up at full measured device crypto cost:
  // stock 0 of 3 runs completed; pinging every 60 s 0 of 2; raising only the
  // ceiling 0 of 2; raising the floor to 30 s 2 of 3; with the clients also at
  // 30 s, 4 of 4, in about 90 s (slow but correct).
  //
  // `pingInterval` has to move WITH the deadline, and that is why the run above was
  // 2 of 3 rather than 3 of 3. The monitor opens a ping stream per connection per
  // interval whether or not the previous ping has answered, and `@libp2p/ping`
  // registers `/ipfs/ping/1.0.0` with `maxOutboundStreams: 1`; the second concurrent
  // ping therefore fails in `Connection.newStream` with
  // `TooManyOutboundProtocolStreamsError`, which the monitor catches and treats
  // exactly like a timeout. At the stock 10 s interval a 30 s deadline is really a
  // 10 s one. Verified against two local libp2p 3.1.3 nodes whose ping handler
  // answered 600 ms late: a 300 ms interval with a 900 ms deadline aborted the
  // connection, a 900 ms interval with the same deadline kept it. Keep the interval
  // strictly above the deadline. Same numbers in `@serfab/cadre-core`'s
  // DEFAULT_CONNECTION_MONITOR, which is the other end of these connections.
  //
  // The deadline is PINNED (equal floor and ceiling), so it is one value on every
  // libp2p version. On 2.10 it already is: the monitor never feeds its
  // AdaptiveTimeout (no `cleanUp()` call), so `maxTimeout` has no effect and only the
  // floor mattered above. libp2p 3.3.11 does report ping durations back, and a
  // ceiling above `pingInterval` would let the deadline climb past the interval and
  // bring the overlapping-ping abort straight back — so the ceiling stays at the
  // floor rather than at the 600 s this once carried.
  //
  // A dead peer is still reclaimed, now 30 to 65 s after it stops answering (the
  // deadline, plus up to one interval of waiting for the ping that will fail) rather
  // than the 30-40 s measured at the stock interval.
  //
  // The deadline is the pinging side's. The side being pinged has its own timer, the ping
  // handler's (`services.ping` above), and it has to stay above this deadline or it fires first.
  connectionMonitor: {
    pingInterval: 35_000,
    pingTimeout: {
      minTimeout: 30_000,
      maxTimeout: 30_000
    }
  },
  // The listener limit every cadre node runs with: `@optimystic/db-p2p` derives
  // `inboundUpgradeTimeout` as 5 link round trips from the link `@serfab/cadre-core` declares,
  // 3500 ms by default, = 17 500 ms (libp2p's own default is 10 000). Keep it in step by hand;
  // this container depends on neither package. A cadre node's own `dialTimeout` is longer
  // (`optimysticDialLimits`, 39 000 ms); this one's barely matters, because a relay serves a
  // circuit over the connection its target already holds and dials nothing.
  //
  // This relay is the LISTENER for every client's direct connection to it, which costs about
  // one link round trip to set up, so 10 s already covers the 3-second round trip sereus
  // supports. The point of matching is that no node a relayed client touches gives up on a
  // slow connection sooner than the client's own node does.
  connectionManager: {
    dialTimeout: 17_500,
    inboundUpgradeTimeout: 17_500,
    maxConnections: MAX_CONNECTIONS,
    inboundConnectionThreshold: INBOUND_PER_SECOND,
    maxIncomingPendingConnections: INBOUND_PER_SECOND
  },
  services
})

await node.start()

// All interfaces: the docker stack narrows exposure with HOST_BIND_IP at the port mapping.
const STUN_BIND_IP = '0.0.0.0'
if (stunPort !== undefined) {
  try {
    await startStunServer(stunPort, STUN_BIND_IP)
  } catch (err) {
    throw new Error(`STUN could not bind udp ${STUN_BIND_IP}:${stunPort}: ${err?.message ?? err}. Free the port, set STUN_PORT, or set STUN_ENABLED=false.`, { cause: err })
  }
}

console.log(`relay peerId=${node.peerId.toString()}`)
console.log(`relay reservations: applyDefaultLimit=${RELAY_APPLY_DEFAULT_LIMIT} maxReservations=${RELAY_MAX_RESERVATIONS} maxConnections=${MAX_CONNECTIONS}`)
console.log(stunPort === undefined ? 'stun: disabled (STUN_ENABLED=false)' : `stun: answering Binding requests on udp ${STUN_BIND_IP}:${stunPort}`)
console.log(`listening on: ${listen.join(', ')}`)
console.log(`advertising (from ${announceSource}):`)
const addrs = node.getMultiaddrs().map(ma => ma.toString())
addrs.forEach(ma => console.log(`  ${ma}`))

if (announceSource === 'bound') {
  // Without PUBLIC_HOST or ANNOUNCE_ADDRS libp2p advertises what it bound. In a container that
  // is loopback and the bridge IP. Clients cannot dial them, and a NAT'd client that reserves a
  // slot here advertises a /p2p-circuit address on each of them, so its peers spend dials on
  // addresses that lead nowhere — or, for 127.0.0.1, to their own machine.
  console.warn([
    '',
    'WARNING: advertising the bound addresses above. Behind Docker or NAT no client can dial',
    'them. Set PUBLIC_HOST to the name clients reach this relay at (or ANNOUNCE_ADDRS).'
  ].join('\n'))
}

// Phones dial WebSockets, so surface those separately — this is the address a
// mobile client needs in its relay configuration.
const wsAddrs = addrs.filter(isWebSocketAddr)
if (wsAddrs.length > 0) {
  console.log('\nWebSocket addresses (for clients without raw TCP, e.g. React Native):')
  wsAddrs.forEach(ma => console.log(`  ${ma}`))
} else if (listen.some(isWebSocketAddr)) {
  // A non-empty ANNOUNCE_ADDRS REPLACES the advertised set rather than extending it, so a
  // fronted node that announces only its TCP address binds WebSockets and tells nobody.
  // That is silent: the listener is up, and the block above simply prints nothing.
  console.warn([
    '',
    'WARNING: listening on WebSockets but advertising no WebSocket address.',
    'ANNOUNCE_ADDRS replaces the advertised set, so clients without raw TCP (e.g. React',
    'Native) cannot reach this node. Add the address they should dial to ANNOUNCE_ADDRS -',
    'behind a TLS front that is /dns4/<host>/tcp/443/tls/ws.'
  ].join('\n'))
}

// Web pages served over https can dial only this one, unless there is a TLS front.
const webRtcDirectAddrs = addrs.filter(isWebRtcDirectAddr)
if (webRtcDirectAddrs.length > 0) {
  console.log('\nWebRTC-Direct addresses (for web pages served over https):')
  webRtcDirectAddrs.forEach(ma => console.log(`  ${ma}`))
} else if (listen.some(isWebRtcDirectAddr)) {
  console.warn([
    '',
    'NOTE: listening on WebRTC-Direct but advertising no address for it, so web pages served over',
    'https cannot find this relay. Its address needs an IP: set PUBLIC_IP, or add',
    `/ip4/<ip>/udp/<port>/webrtc-direct to ANNOUNCE_ADDRS. The certhash is added for you.`
  ].join('\n'))
}
