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
 *   public address on an interface.
 * - **Arm 2, {@link expandPublicHostAddrs}** — {@link NetworkConfig.publicHosts}, host-only
 *   multiaddr prefixes such as `/dns4/server.example.com`, expanded against the ports
 *   this node's own transports bound. Covers what arm 1 cannot see: a DNS name, and a
 *   machine reached at an address no interface of it holds (one-to-one NAT, as on EC2).
 *   Naming no port is what makes the setting inheritable by every node on the machine,
 *   which `announceAddrs` / `appendAnnounceAddrs` are not (`strand-network-config.ts`).
 *
 * ### How an address gets published
 *
 * libp2p has no public API for adding an advertised address after start, and a strand
 * node's ports are only known once it has bound them, so the announce options a node is
 * constructed with cannot carry them. {@link vouchPublicAddrs} therefore calls
 * `addressManager.confirmObservedAddr` — the same entry point AutoNAT uses — with the
 * channel each arm belongs to: `transport` for an address this node's own transports
 * reported (which lifts the withholding rather than inventing an entry), `observed` for a
 * declared host, the channel that accepts an address no transport reports.
 *
 * `components` is a field on libp2p's concrete node class, not on the `Libp2p` interface
 * `@libp2p/interface` exports and `types.ts` declares, so this reaches past the declared
 * type through {@link NodeWithAddressManager} and feature-checks what it finds: a future
 * libp2p that drops it gets one log line and today's behaviour, not a failed node start.
 * Asking `@optimystic/db-p2p` to expose the address manager instead is not an option —
 * `../optimystic` is a read-only sibling repository (`tickets/rules/sibling-repos.md`).
 *
 * Confirming an address fires libp2p's own peer-store update, which re-signs the node's
 * self record; FRET forwards that record through the strand, so a vouched address reaches
 * members this node never met rather than only the party that formed with it.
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

/** The config field named in every validation failure, so an operator can find it. */
const PUBLIC_HOSTS_FIELD = 'network.publicHosts';

/**
 * The multiaddr components that name a HOST and nothing else — what a
 * {@link NetworkConfig.publicHosts} entry may consist of, and what is stripped off a bound
 * address to leave its port-and-transport suffix.
 */
const HOST_COMPONENTS = new Set(['ip4', 'ip6', 'ip6zone', 'dns', 'dns4', 'dns6', 'dnsaddr']);

/** The addresses {@link vouchPublicAddrs} confirms, split by the channel each is confirmed in. */
export interface PublicVouch {
  /** Arm 1: bound transport addresses whose host is a public IP, confirmed as `transport`. */
  transport: string[];
  /** Arm 2: declared hosts expanded against the bound ports, confirmed as `observed`. */
  observed: string[];
}

/**
 * The validated {@link NetworkConfig.publicHosts} entries, or `undefined` when the operator
 * configured none — empty means unset, matching `announce-addrs.ts`.
 *
 * Fail-fast at node start, as `relayCircuitAddrs` and `resolveAnnounceAddrs` already are:
 * an entry that does not parse, names nothing, or names anything but a host (a port above
 * all — the whole point of the field is that it names none) throws here rather than
 * silently contributing no address at first use.
 */
export function resolvePublicHosts(network: NetworkConfig | undefined): string[] | undefined {
  const hosts = network?.publicHosts;
  if (!hosts || hosts.length === 0) {
    return undefined;
  }
  return hosts.map(validatedHost);
}

/** `host` unchanged, having proved {@link hostPrefixComponents} accepts it. */
function validatedHost(host: string): string {
  hostPrefixComponents(host);
  return host;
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
 * transports bound — `/dns4/server.example.com` plus a bound `/ip4/192.168.1.9/tcp/54321/ws`
 * gives `/dns4/server.example.com/tcp/54321/ws`.
 *
 * Suffixes are deduplicated before the expansion, so the several interfaces a
 * `/ip4/0.0.0.0/tcp/0` listener reports — which share one port — yield one entry per host
 * rather than one per interface. A bound address that carries no local port of ours
 * contributes nothing: see {@link portSuffix}.
 *
 * `hosts` is expected to have been through {@link resolvePublicHosts}; an entry that has not
 * and does not parse throws, naming the field.
 */
export function expandPublicHostAddrs(hosts: readonly string[], bound: readonly string[]): string[] {
  const suffixes = new Map<string, Component[]>();
  for (const addr of bound) {
    const suffix = portSuffix(addr);
    if (suffix) {
      suffixes.set(suffixKey(suffix), suffix);
    }
  }
  const out = new Set<string>();
  for (const host of hosts) {
    const prefix = hostPrefixComponents(host);
    for (const suffix of suffixes.values()) {
      out.add(multiaddr([...prefix, ...suffix]).toString());
    }
  }
  return [...out];
}

/**
 * Confirm, on `node`, every address {@link publicTransportAddrs} and
 * {@link expandPublicHostAddrs} produce for it, so `getMultiaddrs()` publishes them.
 * Returns what was confirmed; `{ transport: [], observed: [] }` when there was nothing to
 * confirm or the address manager could not be reached.
 *
 * Safe to call repeatedly — a re-confirmation only pushes the address's verification
 * deadline out — and never throws: a node that cannot publish its public address is worse
 * off than one that can, not broken.
 *
 * `label` names the node in the log line (`'control'`, or a strand id).
 *
 * NOTE: a declared host adds one advertised address per port-and-transport this node bound,
 * so the count is (hosts × suffixes) — two or three in every configuration seen so far, and
 * libp2p's own cap on observed addresses does not apply to a confirmed one. A formation
 * discloses at most sixteen strand addresses, relayed ones first, so a machine declaring
 * many hosts would start crowding the direct addresses out of that disclosure. If an
 * operator ever needs more than a handful, cap the expansion here.
 */
export function vouchPublicAddrs(node: Libp2p | null | undefined, hosts: readonly string[], label: string): PublicVouch {
  const none: PublicVouch = { transport: [], observed: [] };
  const addressManager = addressManagerOf(node);
  if (!addressManager) {
    log('%s: libp2p exposes no address manager, so no public address is vouched for', label);
    return none;
  }
  try {
    const bound = transportAddrs(addressManager);
    const vouch: PublicVouch = {
      transport: publicTransportAddrs(bound),
      observed: hosts.length === 0 ? [] : expandPublicHostAddrs(hosts, bound)
    };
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
 * The slice of libp2p's internals this module needs, named structurally because
 * `components` is not on the `Libp2p` interface — see the module doc for why that is
 * reached for and why db-p2p cannot be asked to expose it instead.
 *
 * `confirmObservedAddr`'s parameter is spelled as the surface libp2p reads off an address
 * rather than as a `Multiaddr`: libp2p carries its own nested copy of
 * `@multiformats/multiaddr`, structurally a different type from this package's (see
 * `backlog/reference-app-web-libp2p-interface-dedup`), and an address built here has to pass
 * into it. The addresses this module confirms carry no `/p2p/` suffix, so libp2p's own
 * `stripPeerId` reads their components and hands them back untouched.
 */
interface NodeWithAddressManager {
  components?: {
    addressManager?: {
      getAddressesWithMetadata?: () => Array<{ multiaddr: { toString(): string }; type: string }>;
      confirmObservedAddr?: (addr: { toString(): string; getComponents(): ReadonlyArray<{ code: number }> }, options?: { type?: string; ttl?: number }) => void;
    };
  };
}

/** The same shape with both methods proved present, which is what {@link vouchPublicAddrs} uses. */
type AddressManagerAccess = Required<NonNullable<NonNullable<NodeWithAddressManager['components']>['addressManager']>>;

/**
 * `node`'s address manager, or `undefined` when this libp2p does not expose one with both
 * methods. Feature-checked rather than cast: the whole point of reaching past the declared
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
 * `host` as multiaddr components, having proved it names a host and only a host. Throws —
 * naming {@link PUBLIC_HOSTS_FIELD} and the entry — when it does not parse, names nothing
 * (`''` and `'/'` both parse into a component-less multiaddr), or carries any non-host
 * component.
 *
 * The non-host refusal is what keeps the field's promise: a port here would be one node's,
 * and the setting is read by every node on the machine.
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
      + ' — every node on this machine expands it against the ports it bound itself');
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
