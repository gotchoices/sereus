/**
 * Make a node advertise the address it is actually reachable at from outside the machine.
 *
 * libp2p does not publish a node's public address until something confirms it. A bound
 * address whose host is private is trusted on sight; any other is held at
 * `verified: false`, and `getMultiaddrs()` returns only verified addresses (libp2p's
 * `address-manager/transport-addresses.ts` and `address-manager/index.ts` →
 * `getAddresses`). The confirmation it waits for is AutoNAT's, which needs four
 * independent peers to dial the address back (`REQUIRED_SUCCESSFUL_DIALS` in
 * `@libp2p/autonat`) — a number a strand of two or three parties never reaches. So a
 * machine on the open internet publishes its private and loopback addresses, which no
 * other party can dial, and withholds the one that works
 * (`docs/network/strand-addressing.md` → "A node's own public address").
 *
 * This module is the answer: the OPERATOR or the HOST settles what is reachable, not
 * AutoNAT. Two arms, both applied to the control node and to every strand node, because
 * the withholding is not specific to either:
 *
 * - **Arm 1, {@link publicTransportAddrs}** — a bound address whose host is a public IP
 *   is vouched for as-is. No configuration, and it alone fixes a VPS that holds its
 *   public address on an interface. The port map below does not narrow this arm: such a
 *   machine is on the open internet, and its ports are reached at their own numbers.
 * - **Arm 2, {@link expandPublicHostAddrs}** — {@link PublicReach.hosts}, host-only
 *   multiaddr prefixes such as `/dns4/server.example.com`, expanded against the ports
 *   this node's own transports bound. Covers what arm 1 cannot see: a DNS name, and a
 *   machine reached at an address no interface of it holds (one-to-one NAT, as on EC2).
 *   Naming no port is what makes the setting inheritable by every node on the machine,
 *   which `announceAddrs` / `appendAnnounceAddrs` are not (`strand-network-config.ts`).
 *   The same arm produces the address of every TLS front the port map names
 *   ({@link PortReach.tls}), with or without a declared host.
 *
 * ### Which ports a declared host actually reaches
 *
 * A declared host alone says nothing about PORTS, and expanding it against every bound
 * port advertises addresses nothing outside can dial: a strand node's direct TCP port is
 * chosen by the operating system, so no router entry and no published container port ever
 * covers it. {@link PublicReach.ports} is how a manager says which of them are reachable
 * and under which outside number — the one thing a router's port translation and Docker's
 * `-p 30000:4001` both need, and the one thing a port-less host prefix cannot carry.
 *
 * Absent means "no restriction", which is every configuration that declares no map: a
 * standalone `cadre-cli`, a browser, a React Native embedder. An empty map means "no port is
 * reachable", so nothing is expanded — a manager that has not mapped anything yet says so,
 * rather than advertising addresses it knows are dead.
 *
 * ### TLS fronts
 *
 * A page served over HTTPS may open only encrypted connections, and a node speaks plain
 * WebSocket: it never handles TLS or a certificate. A **TLS front** is a reverse proxy the
 * operator runs that answers `wss://<name>:<port>`, ends the TLS connection, and passes the
 * WebSocket on to one plain `/ws` port of this machine with the request path kept — the path
 * is what names the strand node behind the shared WebSocket port. An entry of the map lists
 * the fronts for its port, and {@link tlsFrontAddrs} turns each into the address to announce.
 * Those addresses are part of the declared set like any other, so a front that is taken away
 * is withdrawn by the mechanism below.
 *
 * ### How an address gets published, and unpublished
 *
 * libp2p has no public API for adding an advertised address after start, and a strand
 * node's ports are only known once it has bound them, so the announce options a node is
 * constructed with cannot carry them. {@link vouchPublicAddrs} therefore calls
 * `addressManager.confirmObservedAddr` — the same entry point AutoNAT uses — with the
 * channel each arm belongs to: `transport` for an address this node's own transports
 * reported (which lifts the withholding rather than inventing an entry), `observed` for a
 * declared host, the channel that accepts an address no transport reports.
 *
 * A reach can be REPLACED on a running node, so the addresses it no longer produces have to
 * come back off. Each node is remembered in {@link confirmedDeclared} — what arm 2 last
 * confirmed on it — and the difference is withdrawn before the new set is confirmed. Only
 * arm 2 is remembered: libp2p's observed list also holds addresses peers reported, which
 * AutoNAT may confirm on its own, and withdrawing one of those would undo a confirmation
 * this module never made.
 *
 * **Withdrawal is two calls, not one.** Confirming an `observed` address whose host is a
 * public IPv4 does not leave it in the observed list: on a node with exactly one listener of
 * that transport, libp2p's `maybeUpgradeToIPMapping` turns it into an "IP mapping" instead
 * (`address-manager/index.js` and `address-manager/ip-mappings.js` in `libp2p@3.3.11`).
 * `removeObservedAddr` only marks such a mapping unverified, and `IPMappings.confirm` matches
 * on the external IP ALONE — so the next confirmation of any address at that IP, which the
 * reconcile pass issues at least every two minutes, re-verifies the stale mapping and the old
 * port is advertised again. `removePublicAddressMapping` deletes by external IP, port and
 * protocol, which is what actually retires it; a `/dns4/` host is never upgraded and needs
 * only `removeObservedAddr`.
 *
 * `components` is a field on libp2p's concrete node class, not on the `Libp2p` interface
 * `@libp2p/interface` exports and `types.ts` declares, so this reaches past the declared
 * type through {@link NodeWithAddressManager} and feature-checks what it finds: a future
 * libp2p that drops it gets one log line and today's behaviour, not a failed node start.
 * The two withdrawal methods are checked SEPARATELY from the two confirmation ones, so a
 * libp2p that can confirm but not withdraw keeps publishing and loses only the withdrawal.
 * Asking `@optimystic/db-p2p` to expose the address manager instead is not an option —
 * `../optimystic` is a read-only sibling repository (`tickets/rules/sibling-repos.md`).
 *
 * Confirming or withdrawing an address fires libp2p's own peer-store update, which re-signs
 * the node's self record; FRET forwards that record through the strand, so the change reaches
 * members this node never met rather than only the party that formed with it. On the control
 * node it also raises `self:peer:update`, which republishes the `CadrePeer` row and triggers
 * a reconcile pass (`cadre-node.ts` → `startRecordRefresh`), so a replaced reach reaches the
 * party's other machines with no wiring of its own.
 *
 * Re-applying is idempotent and cheap, and the control-cohort reconcile pass does it
 * beside `refreshStrandPeerAddrs`. That is insurance against AutoNAT: once a
 * confirmation's lifetime lapses AutoNAT re-tests the address, and eight failed
 * verifications make it call `removeObservedAddr` on it.
 */

import debug from 'debug';
import type { Libp2p } from '@libp2p/interface';
import { multiaddr, type Component } from '@multiformats/multiaddr';
import { classifyDialAddress } from './node-claim-payload.js';
import type { NetworkConfig } from './types.js';

const log = debug('sereus:cadre:public-address');

/** The config field named in every host validation failure, so an operator can find it. */
const PUBLIC_HOSTS_FIELD = 'network.publicHosts';

/** The config field named in every port-map validation failure, for the same reason. */
const PUBLIC_PORTS_FIELD = 'network.publicPorts';

/** The highest port number a {@link PublicReach.ports} key or value may name. */
const MAX_PORT = 65535;

/**
 * The multiaddr components that name a HOST and nothing else — what a
 * {@link PublicReach.hosts} entry may consist of, and what is stripped off a bound
 * address to leave its port-and-transport suffix.
 */
const HOST_COMPONENTS = new Set(['ip4', 'ip6', 'ip6zone', 'dns', 'dns4', 'dns6', 'dnsaddr']);

/**
 * The components a {@link PortReach.tls} entry may name its host with. `dnsaddr` is not one: it
 * resolves to whole addresses, so a port after it means nothing.
 */
const DNS_NAME_COMPONENTS = new Set(['dns', 'dns4', 'dns6']);

/** What a {@link PortReach.tls} entry must be, as every refusal of one words it. */
const TLS_FRONT_SHAPE = 'a DNS name and a TCP port in 1..65535, such as /dns4/node.example/tcp/443';

/** The components that make a suffix a WebSocket one; whatever follows is the request path. */
const WEBSOCKET_COMPONENTS = new Set(['ws', 'wss']);

/** What a TLS front adds between its own port and the request path. */
const TLS_WEBSOCKET = multiaddr('/tls/ws').getComponents();

/**
 * How one bound port is reached from outside. A bare number `N` in {@link PublicReach.ports}
 * is short for `{ port: N }`. At least one of the two is named.
 */
export interface PortReach {
  /** The number {@link PublicReach.hosts} reach this port at. Absent: those hosts do not reach it. */
  port?: number;
  /**
   * TLS fronts for this port (module doc → "TLS fronts"), each a DNS name and a TCP port:
   * `/dns4/node.example/tcp/443`. Announced as `…/tls/ws` plus whatever followed `/ws` in the
   * bound address, whether or not {@link PublicReach.hosts} is empty. A port that carries no
   * WebSocket gains nothing from one.
   *
   * A DNS name (`dns4`, `dns6` or `dns`) and never an IP. A certificate normally names a DNS
   * name; and libp2p matches a confirmed public-IPv4 address on its external IP alone (module
   * doc → "Withdrawal is two calls, not one"), so a TLS and a plain address at one IP would be
   * confused with each other.
   */
  tls?: string[];
}

/**
 * Where this machine is reachable from outside — the one value every node on it vouches for
 * itself with, and the one value a manager replaces when the machine's reachability changes
 * (`CadreNode.setPublicReach`).
 */
export interface PublicReach {
  /**
   * Host-only multiaddr prefixes naming NO port — `/dns4/server.example.com`,
   * `/ip4/198.18.7.4`. What `network.publicHosts` holds; empty means the machine declares
   * none, and then only the TLS fronts in {@link ports} add to arm 1 of the module doc.
   */
  hosts: string[];
  /**
   * Which bound ports are reachable, and how: key = the port this machine bound, value = the
   * port number those hosts reach it at, or a {@link PortReach} that can also name TLS fronts.
   * The two numbers differ whenever a router or a container publishes an inside port under
   * another number.
   *
   * **Absent and empty differ.** Absent means no restriction — every bound port, at its own
   * number, which is what every configuration that declares no map gets. Present but empty
   * means NO port is reachable, so nothing is expanded. A present map restricts, so naming a
   * front for one port leaves out every bound port the map does not also list.
   */
  ports?: PortMap;
}

/** What {@link PublicReach.ports} holds once it is present. */
type PortMap = Record<number, number | PortReach>;

/** The addresses {@link vouchPublicAddrs} confirms, split by the channel each is confirmed in. */
export interface PublicVouch {
  /** Arm 1: bound transport addresses whose host is a public IP, confirmed as `transport`. */
  transport: string[];
  /** Arm 2: declared hosts and TLS fronts carried onto the reachable bound ports, confirmed as `observed`. */
  observed: string[];
}

/**
 * The validated {@link PublicReach} a node built from `network` starts with:
 * `network.publicHosts` and `network.publicPorts` together.
 *
 * Fail-fast at node start, as `relayCircuitAddrs` and `resolveAnnounceAddrs` already are. A
 * host entry that does not parse, names nothing, or names anything but a host (a port above
 * all — the whole point of the field is that it names none) throws here rather than silently
 * contributing no address at first use, and so does a port-map entry that is not on
 * {@link validatedPorts}' terms.
 *
 * An empty `publicHosts` is "unset" and resolves to `[]`, matching `announce-addrs.ts`. An
 * empty `publicPorts` is NOT unset — see {@link PublicReach.ports}.
 */
export function resolvePublicReach(network: NetworkConfig | undefined): PublicReach {
  return validatePublicReach({
    hosts: network?.publicHosts ?? [],
    ...(network?.publicPorts !== undefined && { ports: network.publicPorts })
  });
}

/**
 * `reach` validated on the same terms as {@link resolvePublicReach}, as a NEW value — so no
 * caller keeps a handle on what a node has in force, and an already-valid reach passes
 * through this as a copy. The port map comes back in one canonical form: an entry that names
 * no TLS front is a bare number, however it was written.
 *
 * Throws before anything is stored, which is what lets `CadreNode.setPublicReach` leave the
 * value in force untouched when a replacement is malformed.
 */
export function validatePublicReach(reach: PublicReach): PublicReach {
  if (!Array.isArray(reach?.hosts)) {
    throw new Error(`${PUBLIC_HOSTS_FIELD} must be an array of host-only multiaddrs`);
  }
  return {
    hosts: reach.hosts.map(validatedHost),
    ...(reach.ports !== undefined && { ports: validatedPorts(reach.ports) })
  };
}

/**
 * Whether `a` and `b` say the same thing: the same hosts in any order, and the same port map
 * entry for entry, TLS fronts in any order. An ABSENT map equals only another absent one — it
 * means "no restriction", which an empty map is the opposite of.
 *
 * One definition because two programs compare reaches to decide whether to re-apply one
 * (`cadre-cli` and `cadre-host`), and two spellings of "same" would disagree. Neither side has
 * to be in {@link validatePublicReach}'s canonical form: `{ port: N }` equals `N`, because a
 * wrong "different" makes `cadre-host` send the value again on every pass.
 */
export function samePublicReach(a: PublicReach, b: PublicReach): boolean {
  return sameEntries(a.hosts, b.hosts) && samePorts(a.ports, b.ports);
}

/** Set equality: the order hosts or fronts are declared in changes nothing about reachability. */
function sameEntries(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((entry) => right.has(entry));
}

/** Entry-for-entry equality, with absent unequal to every present map, the empty one included. */
function samePorts(a: PortMap | undefined, b: PortMap | undefined): boolean {
  if (a === undefined || b === undefined) {
    return a === b;
  }
  const keys = Object.keys(a).map(Number);
  return keys.length === Object.keys(b).length
    && keys.every((key) => key in b && samePortReach(portReachOf(a[key]), portReachOf(b[key])));
}

function samePortReach(a: PortReach, b: PortReach): boolean {
  return a.port === b.port && sameEntries(a.tls ?? [], b.tls ?? []);
}

/** `entry` in its object form, whichever of the two it was written in. */
function portReachOf(entry: number | PortReach): PortReach {
  return typeof entry === 'number' ? { port: entry } : entry;
}

/** `host` unchanged, having proved {@link hostPrefixComponents} accepts it. */
function validatedHost(host: string): string {
  hostPrefixComponents(host);
  return host;
}

/**
 * `ports` as a new map, having proved it IS a map, that every key is a whole number in
 * 1..{@link MAX_PORT}, and that every value is one too or a valid {@link PortReach}. Port `0` is
 * refused on both sides: as a key it names no bound listener (the operating system has already
 * replaced it by the time anything is advertised), and as a value it names no port a peer could
 * dial.
 *
 * The shape is checked as well as the entries, for the reason the host list's `Array.isArray`
 * is: a reach arrives from a manager over a management API, so the static type is a claim
 * rather than a guarantee. Anything that is not a plain object — a number, an array, `null` —
 * would otherwise enumerate as no entries at all and read as "no port is reachable", silently
 * withdrawing every address the node had.
 */
function validatedPorts(ports: PortMap): PortMap {
  if (!isRecord(ports)) {
    throw new Error(`${PUBLIC_PORTS_FIELD} must be an object of bound-port to outside-port entries`);
  }
  const validated: PortMap = {};
  for (const [key, value] of Object.entries(ports)) {
    validated[validatedPort(key, `key ${JSON.stringify(key)}`)] = isRecord(value)
      ? validatedPortReach(value, key)
      : validatedPort(value, `value ${JSON.stringify(value)} for key ${JSON.stringify(key)}`);
  }
  return validated;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The object form of the entry under `key`, in canonical form: a bare number when it names no
 * TLS front. Refused when it names neither a port nor a front — an entry that makes its port
 * reachable by nothing is a mistake, and leaving the key out is how that is said — and when it
 * carries any other key, so a misspelling is reported rather than dropped.
 */
function validatedPortReach(entry: Record<string, unknown>, key: string): number | PortReach {
  const where = `for key ${JSON.stringify(key)}`;
  const { port, tls, ...unknown } = entry;
  const [misspelled] = Object.keys(unknown);
  if (misspelled !== undefined) {
    throw new Error(`${PUBLIC_PORTS_FIELD} value ${where} has an unknown key ${JSON.stringify(misspelled)}`
      + ' — it may name port and tls');
  }
  const outside = port === undefined ? undefined : validatedPort(port, `port ${JSON.stringify(port)} ${where}`);
  const fronts = tls === undefined ? [] : validatedTlsFronts(tls, where);
  if (fronts.length > 0) {
    return { ...(outside !== undefined && { port: outside }), tls: fronts };
  }
  if (outside === undefined) {
    throw new Error(`${PUBLIC_PORTS_FIELD} value ${where} names neither a port nor a TLS front`);
  }
  return outside;
}

/** `tls` as a new list, having proved every entry is a TLS front ({@link isTlsFront}). */
function validatedTlsFronts(tls: unknown, where: string): string[] {
  if (!Array.isArray(tls)) {
    throw new Error(`${PUBLIC_PORTS_FIELD} tls ${where} must be an array of ${TLS_FRONT_SHAPE}`);
  }
  return tls.map((front: unknown) => {
    if (!isTlsFront(front)) {
      throw new Error(`${PUBLIC_PORTS_FIELD} tls entry ${JSON.stringify(front)} ${where} must be ${TLS_FRONT_SHAPE}`);
    }
    return front;
  });
}

/**
 * Whether `front` is exactly one DNS name and one TCP port in 1..{@link MAX_PORT}. `unknown`
 * for the reason {@link validatedPort} takes one.
 */
function isTlsFront(front: unknown): front is string {
  if (typeof front !== 'string') {
    return false;
  }
  let components: Component[];
  try {
    components = multiaddr(front).getComponents();
  } catch {
    return false;
  }
  const [name, port] = components;
  return components.length === 2
    && DNS_NAME_COMPONENTS.has(name.name)
    && port.name === 'tcp'
    // Only zero is left to refuse: the parser accepts nothing outside 0..65535.
    && Number(port.value) > 0;
}

/**
 * One port number, or a throw naming {@link PUBLIC_PORTS_FIELD} and `what`.
 *
 * `unknown` rather than `string | number` on purpose: the keys arrive as strings and the
 * values carry only the static type, so a boolean from a parsed JSON body must be refused
 * rather than coerced — `Number(true)` is the valid-looking port 1.
 */
function validatedPort(port: unknown, what: string): number {
  const value = typeof port === 'number' ? port : typeof port === 'string' ? Number(port) : NaN;
  if (!Number.isInteger(value) || value < 1 || value > MAX_PORT) {
    throw new Error(`${PUBLIC_PORTS_FIELD} ${what} must be a whole port number in 1..${MAX_PORT}`);
  }
  return value;
}

/**
 * Arm 1: the bound addresses this node may vouch for on its own — the ones whose host is a
 * public IP. Deduplicated, in the order given.
 *
 * `classifyDialAddress` is the package's one answer to "what kind of address is this"
 * (`node-claim-payload.ts`), with `includeTcp` because a strand node speaks plain TCP as
 * well as WebSocket. It answers `relay` for a circuit address, `private` / `loopback` for
 * everything a node can already publish unaided, `name` for a DNS entry no transport
 * reports, and `undefined` for the unspecified address — so only `public` is kept.
 */
export function publicTransportAddrs(bound: readonly string[]): string[] {
  return [...new Set(bound.filter((addr) => classifyDialAddress(addr, { includeTcp: true }) === 'public'))];
}

/**
 * Arm 2: every declared host carried onto every port-and-transport suffix this node's
 * transports bound, at the port number that suffix is reachable at from outside —
 * `/dns4/server.example.com` plus a bound `/ip4/192.168.1.9/tcp/54321/ws` gives
 * `/dns4/server.example.com/tcp/54321/ws`.
 *
 * `ports` narrows and renumbers that; see {@link reachableSuffix}. Absent, every bound port
 * contributes at its own number. It also names the TLS fronts, whose addresses follow the
 * hosts' and do not depend on them: with no host at all, the fronts are the whole result
 * ({@link tlsFrontAddrs}).
 *
 * Suffixes are deduplicated before the expansion, so the several interfaces a
 * `/ip4/0.0.0.0/tcp/0` listener reports — which share one port — yield one entry per host and
 * per front rather than one per interface. A bound address that carries no local port of ours
 * contributes nothing: see {@link portSuffix}.
 *
 * `hosts` is expected to have been through {@link resolvePublicReach}; an entry that has not
 * and does not parse throws, naming the field.
 */
export function expandPublicHostAddrs(
  hosts: readonly string[],
  bound: readonly string[],
  ports?: PublicReach['ports']
): string[] {
  const suffixes = boundSuffixes(bound);
  const reachable = suffixes.map((suffix) => reachableSuffix(suffix, ports)).filter((suffix) => suffix !== undefined);
  const out = new Set<string>();
  for (const host of hosts) {
    const prefix = hostPrefixComponents(host);
    for (const suffix of reachable) {
      out.add(multiaddr([...prefix, ...suffix]).toString());
    }
  }
  for (const addr of suffixes.flatMap((suffix) => tlsFrontAddrs(suffix, ports))) {
    out.add(addr);
  }
  return [...out];
}

/** The distinct {@link portSuffix}es of `bound`, in the order given. */
function boundSuffixes(bound: readonly string[]): Component[][] {
  const suffixes = new Map<string, Component[]>();
  for (const addr of bound) {
    const suffix = portSuffix(addr);
    if (suffix) {
      suffixes.set(suffixKey(suffix), suffix);
    }
  }
  return [...suffixes.values()];
}

/**
 * `suffix` as the declared hosts reach it from outside, or `undefined` when they do not reach
 * it at all.
 *
 * With no map, every bound port is reachable at its own number — today's behaviour, and what
 * every configuration that declares no map gets. With one, the suffix's port must be a key
 * whose entry names an outside port, and that number replaces it: what a peer dials is the
 * outside number, not the one this machine bound. An entry that names only TLS fronts leaves
 * the hosts not reaching the port.
 *
 * NOTE: the map is keyed by port number alone, not by (protocol, port). Every listener a
 * cadre node binds is TCP, so there is nothing to tell apart. If a UDP transport (QUIC) is
 * ever bound, a TCP and a UDP listener that happened to share a number would share one entry
 * — key the map by protocol as well at that point.
 */
function reachableSuffix(suffix: Component[], ports: PublicReach['ports']): Component[] | undefined {
  if (!ports) {
    return suffix;
  }
  const outside = entryFor(suffix, ports)?.port;
  return outside === undefined ? undefined : [withPortValue(suffix[0], outside), ...suffix.slice(1)];
}

/**
 * The address of every TLS front `ports` names for `suffix`'s port: the front, then `/tls/ws`,
 * then whatever followed the suffix's own WebSocket component — the `/http-path/<peer id>` that
 * picks one strand node behind a shared port. None for a suffix that carries no WebSocket. A
 * listener bound as `/tls/ws` or `/wss` comes out the same, since everything up to its WebSocket
 * component is replaced.
 */
function tlsFrontAddrs(suffix: Component[], ports: PublicReach['ports']): string[] {
  const websocket = suffix.findIndex((component) => WEBSOCKET_COMPONENTS.has(component.name));
  if (!ports || websocket === -1) {
    return [];
  }
  const fronts = entryFor(suffix, ports)?.tls ?? [];
  const path = suffix.slice(websocket + 1);
  return fronts.map((front) =>
    multiaddr([...multiaddr(front).getComponents(), ...TLS_WEBSOCKET, ...path]).toString());
}

/** The entry of `ports` for the port `suffix` starts with, or `undefined` when it has none. */
function entryFor(suffix: Component[], ports: PortMap): PortReach | undefined {
  const entry = ports[Number(suffix[0].value)];
  return entry === undefined ? undefined : portReachOf(entry);
}

/**
 * `component` with its port set to `port`.
 *
 * Rebuilt field by field rather than spread, for the reason `strand-network-config.ts` →
 * `withEphemeralPort` documents: a parsed component may carry a `bytes` cache that
 * `componentsToBytes` PREFERS over `value`, so a spread would re-encode the old port.
 */
function withPortValue(component: Component, port: number): Component {
  return { code: component.code, name: component.name, value: String(port) };
}

/**
 * Per libp2p node, the declared-host (arm 2) addresses {@link vouchPublicAddrs} last
 * confirmed on it — the record a withdrawal is computed against.
 *
 * A `WeakMap` keyed by the node object covers the control node and every strand node with no
 * caller state and no lifecycle to manage: a rebuilt strand node is a new object, so it
 * starts with nothing remembered, and a stopped node's entry goes with the node.
 */
const confirmedDeclared = new WeakMap<object, readonly string[]>();

/**
 * Confirm, on `node`, every address {@link publicTransportAddrs} and
 * {@link expandPublicHostAddrs} produce for it under `reach`, so `getMultiaddrs()` publishes
 * them — and withdraw every declared-host address an earlier call confirmed that `reach` no
 * longer produces. Returns what was confirmed; `{ transport: [], observed: [] }` when there
 * was nothing to confirm or the address manager could not be reached.
 *
 * Safe to call repeatedly — a re-confirmation only pushes the address's verification
 * deadline out — and never throws: a node that cannot publish its public address is worse
 * off than one that can, not broken.
 *
 * `label` names the node in the log line (`'control'`, or a strand id).
 *
 * NOTE: a declared host adds one advertised address per reachable port-and-transport, and a TLS
 * front one more on a WebSocket port, so the count is (hosts × reachable suffixes) + fronts —
 * a handful in every configuration seen so far, and libp2p's own cap on observed addresses does not apply to a confirmed one. A formation
 * discloses at most sixteen strand addresses, relayed ones first, so a machine declaring many
 * hosts would start crowding the direct addresses out of that disclosure. If an operator ever
 * needs more than a handful, cap the expansion here.
 */
export function vouchPublicAddrs(node: Libp2p | null | undefined, reach: PublicReach, label: string): PublicVouch {
  const none: PublicVouch = { transport: [], observed: [] };
  const addressManager = node ? addressManagerOf(node) : undefined;
  if (!node || !addressManager) {
    log('%s: libp2p exposes no address manager, so no public address is vouched for', label);
    return none;
  }
  try {
    const bound = transportAddrs(addressManager);
    const vouch: PublicVouch = {
      transport: publicTransportAddrs(bound),
      observed: expandPublicHostAddrs(reach.hosts, bound, reach.ports)
    };
    // BEFORE the confirmations, not after: an IP-mapped address is re-verified by the
    // confirmation of ANY address at the same external IP, so a stale mapping left in place
    // here would come straight back (module doc → "Withdrawal is two calls, not one").
    //
    // NOTE: the withdrawal is computed from `bound`, so a pass that read an empty transport
    // list would withdraw every declared-host address and the next pass would re-confirm
    // them. libp2p reports an empty list only for a node configured with `announceAddrs`,
    // which confirms nothing to begin with, and for one whose transports have closed. If a
    // running node is ever seen reporting none transiently, skip the withdrawal on an empty
    // `bound` rather than treating it as "nothing is reachable".
    withdrawStaleDeclared(addressManager, node, vouch.observed, label);
    confirmEach(addressManager, vouch.transport, 'transport', label);
    confirmEach(addressManager, vouch.observed, 'observed', label);
    if (vouch.transport.length > 0 || vouch.observed.length > 0) {
      log('%s: vouched for public addresses (transport=%o, declared=%o)', label, vouch.transport, vouch.observed);
    }
    return vouch;
  } catch (error) {
    log('%s: vouching for public addresses failed (continuing): %o', label, error);
    return none;
  }
}

/**
 * Take off `node` every declared-host address this module confirmed on it that `current` no
 * longer holds, and remember `current` as what it now carries.
 *
 * An address that could not be withdrawn stays remembered, so the next pass tries it again
 * rather than leaving it advertised with nothing left that knows about it.
 */
function withdrawStaleDeclared(
  addressManager: AddressManagerAccess,
  node: object,
  current: readonly string[],
  label: string
): void {
  const held = new Set(current);
  const stale = (confirmedDeclared.get(node) ?? []).filter((addr) => !held.has(addr));
  if (stale.length === 0) {
    confirmedDeclared.set(node, current);
    return;
  }
  const withdrawal = withdrawalOf(addressManager);
  if (!withdrawal) {
    log('%s: libp2p exposes no address withdrawal, so %o stay advertised', label, stale);
    confirmedDeclared.set(node, [...current, ...stale]);
    return;
  }
  const withdrawn: string[] = [];
  const kept: string[] = [];
  for (const addr of stale) {
    // One try per address, as `confirmEach` does for confirmations: an entry libp2p refuses
    // must cost neither the rest of the withdrawal nor the vouch that follows it.
    try {
      withdrawal.removeObservedAddr(multiaddr(addr));
      removeIpMapping(withdrawal, addr);
      withdrawn.push(addr);
    } catch (error) {
      log('%s: withdrawing %s failed (will retry): %o', label, addr, error);
      kept.push(addr);
    }
  }
  if (withdrawn.length > 0) {
    log('%s: withdrew declared-host addresses the reach no longer produces (%o)', label, withdrawn);
  }
  confirmedDeclared.set(node, [...current, ...kept]);
}

/**
 * Delete the IP mapping libp2p may have turned `addr` into, when its host is an IP.
 *
 * `IPMappings.remove` keys on the EXTERNAL ip, port and protocol and ignores the internal
 * pair entirely, so the external values stand in for both — this module never learns which
 * local listener libp2p paired the mapping with. A host that is a DNS name is never upgraded
 * to a mapping and needs nothing here.
 */
function removeIpMapping(withdrawal: AddressWithdrawal, addr: string): void {
  const [host, port] = multiaddr(addr).getComponents();
  if (host?.name !== 'ip4' && host?.name !== 'ip6') {
    return;
  }
  if ((port?.name !== 'tcp' && port?.name !== 'udp') || host.value === undefined || port.value === undefined) {
    return;
  }
  const outside = Number(port.value);
  withdrawal.removePublicAddressMapping(host.value, outside, host.value, outside, port.name);
}

/**
 * The addresses `node`'s own transports reported they bound, verified or not — the one place
 * this package reaches past the `Libp2p` interface for them, so the feature check and the
 * `type === 'transport'` filter have a single home.
 *
 * `[]` when libp2p exposes no address manager, or when reading it throws: a caller that
 * cannot see its own bound addresses carries on with less, as {@link vouchPublicAddrs} does.
 * `label` names the node in the log line (`'control'`, or a strand id).
 *
 * Two callers, both of which need what `node.getMultiaddrs()` leaves out: the vouching above,
 * whose whole subject is the withheld public address, and `strand-listen-ports.ts`, which
 * reads back the port a strand node bound so the next build can ask for it again.
 */
export function boundTransportAddrs(node: Libp2p | null | undefined, label: string): string[] {
  const addressManager = addressManagerOf(node);
  if (!addressManager) {
    log('%s: libp2p exposes no address manager, so no bound address can be read', label);
    return [];
  }
  try {
    return transportAddrs(addressManager);
  } catch (error) {
    log('%s: reading the bound addresses failed (continuing): %o', label, error);
    return [];
  }
}

/**
 * The address manager's `transport` addresses as strings — what the transports reported,
 * verified or not.
 *
 * An `announceAddrs` config replaces this list with the operator's own entries, typed
 * `announce` and already advertised, so a node configured with one reports NOTHING here: the
 * operator's replacement stands rather than being vouched for again (`announce-addrs.ts`),
 * and no listen port is remembered for it either. A strand node never has that config —
 * `strand-network-config.ts` drops it, since the announce entries name the control node's
 * port.
 */
function transportAddrs(addressManager: AddressManagerAccess): string[] {
  return addressManager.getAddressesWithMetadata()
    .filter((address) => address.type === 'transport')
    .map((address) => address.multiaddr.toString());
}

/**
 * Confirm each address in a try of its own, so one entry libp2p refuses costs only that
 * entry. A single declared host that {@link hostPrefixComponents} accepts and libp2p cannot
 * read would otherwise cost the self-vouching arm as well — the arm that needs no
 * configuration and is what fixes the reported deployment.
 */
function confirmEach(
  addressManager: AddressManagerAccess,
  addrs: readonly string[],
  type: 'transport' | 'observed',
  label: string
): void {
  for (const addr of addrs) {
    try {
      addressManager.confirmObservedAddr(multiaddr(addr), { type });
    } catch (error) {
      log('%s: libp2p refused %s as a %s address (skipped): %o', label, addr, type, error);
    }
  }
}

/**
 * The address shape libp2p's address manager reads off its argument.
 *
 * Spelled structurally rather than as a `Multiaddr`: libp2p carries its own nested copy of
 * `@multiformats/multiaddr`, structurally a different type from this package's (see
 * `backlog/reference-app-web-libp2p-interface-dedup`), and an address built here has to pass
 * into it. The addresses this module confirms and withdraws carry no `/p2p/` suffix, so
 * libp2p's own `stripPeerId` reads their components and hands them back untouched.
 */
interface ManagedAddr {
  toString(): string;
  getComponents(): ReadonlyArray<{ code: number }>;
}

/** The two methods {@link vouchPublicAddrs} needs to publish an address at all. */
interface AddressManagerAccess {
  getAddressesWithMetadata: () => Array<{ multiaddr: { toString(): string }; type: string }>;
  confirmObservedAddr: (addr: ManagedAddr, options?: { type?: string; ttl?: number }) => void;
}

/**
 * The two methods it needs to take one back off. Kept apart from {@link AddressManagerAccess}
 * because the two pairs are feature-checked separately: a libp2p that can confirm but not
 * withdraw keeps publishing and loses only the withdrawal.
 */
interface AddressWithdrawal {
  removeObservedAddr: (addr: ManagedAddr, options?: { ttl?: number }) => void;
  removePublicAddressMapping: (
    internalIp: string,
    internalPort: number,
    externalIp: string,
    externalPort?: number,
    protocol?: 'tcp' | 'udp'
  ) => void;
}

/**
 * The slice of libp2p's internals this module needs, named structurally because
 * `components` is not on the `Libp2p` interface — see the module doc for why that is
 * reached for and why db-p2p cannot be asked to expose it instead.
 */
interface NodeWithAddressManager {
  components?: {
    addressManager?: Partial<AddressManagerAccess> & Partial<AddressWithdrawal>;
  };
}

/**
 * `node`'s address manager, or `undefined` when this libp2p does not expose one that can
 * confirm. Feature-checked rather than cast: the whole point of reaching past the declared
 * interface is that a future libp2p may move or drop it, and the caller logs and carries on.
 */
function addressManagerOf(node: unknown): AddressManagerAccess | undefined {
  const addressManager = (node as NodeWithAddressManager | null)?.components?.addressManager;
  return typeof addressManager?.getAddressesWithMetadata === 'function'
    && typeof addressManager?.confirmObservedAddr === 'function'
    ? addressManager as AddressManagerAccess
    : undefined;
}

/**
 * The same manager's withdrawal half, or `undefined` when it exposes neither method or only
 * one of them — withdrawal needs both, since an address that was upgraded to an IP mapping is
 * retired by the second alone (module doc → "Withdrawal is two calls, not one").
 */
function withdrawalOf(addressManager: AddressManagerAccess): AddressWithdrawal | undefined {
  const withdrawal = addressManager as Partial<AddressWithdrawal>;
  return typeof withdrawal.removeObservedAddr === 'function'
    && typeof withdrawal.removePublicAddressMapping === 'function'
    ? withdrawal as AddressWithdrawal
    : undefined;
}

/**
 * `host` as multiaddr components, having proved it names a host and only a host. Throws —
 * naming {@link PUBLIC_HOSTS_FIELD} and the entry — when it does not parse, names nothing
 * (`''` and `'/'` both parse into a component-less multiaddr), or carries any non-host
 * component.
 *
 * The non-host refusal is what keeps the field's promise: a port here would be one node's,
 * and the setting is read by every node on the machine. Which of those ports the hosts
 * actually reach, and under which outside number, is {@link PublicReach.ports}' job.
 */
function hostPrefixComponents(host: string): Component[] {
  let components: Component[];
  try {
    components = multiaddr(host).getComponents();
  } catch (error) {
    throw new Error(`${PUBLIC_HOSTS_FIELD} entry is not a valid multiaddr: ${host}`, { cause: error });
  }
  if (components.length === 0) {
    throw new Error(`${PUBLIC_HOSTS_FIELD} entry names no host: ${JSON.stringify(host)}`);
  }
  const extra = components.find((component) => !HOST_COMPONENTS.has(component.name));
  if (extra) {
    throw new Error(`${PUBLIC_HOSTS_FIELD} entry must name a host only, with no /${extra.name}: ${host}`
      + ` — which bound ports those hosts reach is ${PUBLIC_PORTS_FIELD}`);
  }
  return components;
}

/**
 * The components of `bound` after its host — `/tcp/54321/ws` for
 * `/ip4/192.168.1.9/tcp/54321/ws` — or `undefined` when the address carries no local port
 * this machine's declared hosts can be reached at:
 *
 * - an address that does not parse, or names a host and nothing else;
 * - a `/p2p-circuit` entry, bare or hopped: the port in it belongs to the RELAY, and a
 *   declared host of ours says nothing about reaching us there;
 * - anything naming a destination (`/p2p/…`), for the same reason — the suffix would carry
 *   another node's identity onto our host.
 */
function portSuffix(bound: string): Component[] | undefined {
  let components: Component[];
  try {
    components = multiaddr(bound).getComponents();
  } catch {
    return undefined;
  }
  // -1 means every component is a host one, so there is no suffix at all — `slice(-1)` would
  // silently take the last component instead.
  const hostEnd = components.findIndex((component) => !HOST_COMPONENTS.has(component.name));
  if (hostEnd === -1) {
    return undefined;
  }
  const suffix = components.slice(hostEnd);
  const port = suffix[0]?.name;
  if (port !== 'tcp' && port !== 'udp') {
    return undefined;
  }
  return suffix.some((component) => component.name === 'p2p' || component.name === 'p2p-circuit')
    ? undefined
    : suffix;
}

/**
 * One suffix's dedupe key. Spelled from the components rather than by stringifying a
 * multiaddr of them: a suffix on its own (`/tcp/0/ws`) is not an address, and this only has
 * to tell two suffixes apart.
 */
function suffixKey(suffix: readonly Component[]): string {
  return suffix.map((component) => `${component.name}/${component.value ?? ''}`).join('/');
}
