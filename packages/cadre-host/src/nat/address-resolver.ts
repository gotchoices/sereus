/**
 * Build the public multiaddrs of one hosted node from the host's current
 * understanding of its dialable surface.
 *
 * Pure so it's trivial to unit-test, and so `NatService` is the only place
 * that turns settings and routes into addresses. The addresses carry no
 * `/p2p/` suffix: the node appends its own (cadre-core `normalizeSelfAddrs`,
 * libp2p for announce addresses). The node's own LAN addresses are not here
 * either — libp2p reports those itself.
 */

import type { PortRoute } from './types.js';
import type { TlsFront } from './tls-front.js';

/** What {@link publicHost} needs: where the machine is reachable, with no port in it. */
export interface PublicHostInput {
  ddnsHostname: string | null;
  /** Last known public IPv4; null when unknown. */
  externalIp: string | null;
}

export interface PublicAddressInput extends PublicHostInput {
  cgnatDetected: boolean;
  tcp: PortRoute;
  ws: PortRoute | null;
  /** The TLS front of the control WebSocket port; null when none is declared. */
  wsTls: TlsFront | null;
}

/**
 * The control ports' addresses at the machine's own host, then the TLS front's. The front
 * needs no known host and holds under CGNAT, but has nothing to lead to without a WebSocket
 * port.
 */
export function buildPublicAddresses(input: PublicAddressInput): string[] {
  const out = hostAddresses(input);
  // Spelled as the node announces it (cadre-core `tlsFrontAddrs`), or a claim code, which
  // merges both lists, would carry the address twice.
  if (input.ws && input.wsTls) out.push(`${tlsFrontAddress(input.wsTls)}/tls/ws`);
  return out;
}

function hostAddresses(input: PublicAddressInput): string[] {
  const host = publicHost(input);
  if (!host) return [];
  const out: string[] = [];
  const tcpPort = routedPort(input.tcp, input.cgnatDetected);
  if (tcpPort !== null) out.push(`${host}/tcp/${tcpPort}`);
  const wsPort = input.ws ? routedPort(input.ws, input.cgnatDetected) : null;
  if (wsPort !== null) out.push(`${host}/tcp/${wsPort}/ws`);
  return out;
}

/** A TLS front as cadre-core's port map takes it (`PortReach.tls`): no transport after the port. */
export function tlsFrontAddress(front: TlsFront): string {
  return `/dns4/${front.name}/tcp/${front.port}`;
}

/**
 * `/dns4/<hostname>` when a DDNS hostname is configured (externally managed
 * included), else `/ip4/<externalIp>` when that is a public IPv4, else none.
 *
 * A hostname that is not a DNS name is skipped rather than used: the host part reaches
 * each node as `CADRE_PUBLIC_HOSTS`, a comma-separated list that cadre-core validates at
 * start, so one bad entry (a pasted URL, a comma) would stop every hosted node from
 * starting.
 *
 * Exported beside {@link buildPublicAddresses} because it is useful on its own: with no
 * port appended it is a `CADRE_PUBLIC_HOSTS` entry, which every node a child runs — its
 * strand nodes included — expands against the ports it bound itself. Only
 * {@link buildPublicAddresses} is about the two FIXED ports the host maps.
 */
export function publicHost(input: PublicHostInput): string | null {
  if (input.ddnsHostname && isDnsHostname(input.ddnsHostname)) return `/dns4/${input.ddnsHostname}`;
  if (input.externalIp && isPublicIpv4(input.externalIp)) return `/ip4/${input.externalIp}`;
  return null;
}

/** One RFC 1123 label: letters, digits and inner hyphens, 1–63 characters. */
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/** True for a hostname of dot-separated RFC 1123 labels, at most 253 characters. */
export function isDnsHostname(s: string): boolean {
  return s.length <= 253 && s.split('.').every((label) => DNS_LABEL.test(label));
}

/**
 * The port one route is reached at from outside, or null when it is reached at none: a
 * route with no source or no external port is not reachable, and under CGNAT neither is a
 * UPnP route, whose mapping is on a carrier-private address. A manual route still is, since
 * the user asserted the forward (the CGNAT check can misfire).
 *
 * The one rule for "this port works from outside, under this number", so that the addresses
 * built here and the port map `NatService.publicReachFor` hands each node cannot disagree.
 */
export function routedPort(route: PortRoute, cgnatDetected: boolean): number | null {
  if (route.externalPort === null || route.source === null) return null;
  if (cgnatDetected && route.source === 'upnp') return null;
  return route.externalPort;
}

/** Private, carrier-grade, loopback, link-local, multicast and reserved IPv4 ranges. */
const NON_PUBLIC_IPV4: ReadonlyArray<[number, number]> = [
  [0x00000000, 8],  // 0.0.0.0/8
  [0x0a000000, 8],  // 10.0.0.0/8
  [0x64400000, 10], // 100.64.0.0/10 (carrier-grade NAT)
  [0x7f000000, 8],  // 127.0.0.0/8
  [0xa9fe0000, 16], // 169.254.0.0/16
  [0xac100000, 12], // 172.16.0.0/12
  [0xc0a80000, 16], // 192.168.0.0/16
  [0xe0000000, 4],  // 224.0.0.0/4 (multicast)
  [0xf0000000, 4],  // 240.0.0.0/4 (reserved, broadcast)
];

/**
 * True for a dotted-quad IPv4 outside every non-public range above.
 *
 * NOTE: libp2p's own `isPrivateIp` disagrees on the documentation ranges (`192.0.2.0/24`,
 * `198.51.100.0/24`, `203.0.113.0/24`), which it calls private and this calls public. It
 * costs nothing in production — no machine holds one — but it is a trap for a test that
 * reaches for a documentation address as a stand-in for a public one and then watches
 * libp2p treat it as a LAN address. Use a genuinely routable address in such a test.
 */
export function isPublicIpv4(s: string): boolean {
  const octets = parseIpv4(s);
  if (!octets) return false;
  const value = ((octets[0]! << 24) | (octets[1]! << 16) | (octets[2]! << 8) | octets[3]!) >>> 0;
  return !NON_PUBLIC_IPV4.some(([base, prefix]) => (value >>> (32 - prefix)) === (base >>> (32 - prefix)));
}

function parseIpv4(s: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const octets = m.slice(1).map(Number);
  return octets.every((n) => n >= 0 && n <= 255) ? octets : null;
}
