/**
 * Make a strand node come back on the direct listen port it last bound.
 *
 * A machine runs one libp2p node per strand beside its control node, and a strand node
 * cannot inherit the control node's configured port — so `strand-network-config.ts`
 * rewrites every configured direct port to `0` and the operating system picks a free one.
 * Nothing remembered which one it picked, so a process restart (and a hibernation wake,
 * which rebuilds the runtime through the same path) moved the strand node to a different
 * port. The strand node's peer id does not change, so every address another party holds
 * for it — the record FRET forwarded, the list the formation carried, the table the saved
 * network state restores — still named the right peer at the wrong place, and the other
 * party's member redial dials those addresses and nothing else
 * (`docs/network/strand-addressing.md` → "A strand node rebinds the port it last bound").
 *
 * This module is the pure transforms that close that, the predicates the caller and the store
 * decide by, and the report type a manager reads:
 *
 * - {@link applyRememberedListenPorts} puts the remembered port back into the listen
 *   entries before the node is built.
 * - {@link boundListenPorts} reads back what the node actually bound, to be remembered.
 * - {@link isListenAddrBindFailure} tells a refused LISTEN address — what a remembered
 *   port another process has taken looks like — from any other build failure.
 * - {@link sameListenPorts} says that a save would change nothing, which is what keeps the
 *   persisted snapshot from being rewritten once per build.
 * - {@link isListenPort} is the one definition of a port worth remembering, shared with the
 *   store's per-entry check.
 * - {@link localListenPort} is the port an address names as a bind of OURS, which
 *   `strand-shared-ws-port.ts` reads off a configured listen entry.
 * - {@link boundDirectPorts} is the set of direct ports a node actually bound, for the
 *   {@link StrandPortReport} a manager reads — unattributed, so an ambiguous entry stack costs
 *   nothing there.
 *
 * Kept out of `strand-network-config.ts` so that module stays the pure derivation it is,
 * and out of the build path so these rules are testable without a node. The storage is
 * `strand-listen-port-store.ts`; the caller is `strand-instance-manager.ts` →
 * `buildStrandRuntime`.
 *
 * ### Two keying rules, both deliberate
 *
 * **A port is remembered under the ZEROED listen entry** that asked for it — the exact
 * string `strandNodeAddrs` emitted, e.g. `/ip4/0.0.0.0/tcp/0/ws`. So an operator who
 * changes a configured PORT keeps the remembered one (the port is zeroed before it is
 * keyed, so the key does not move), while an operator who changes the interface or the
 * transport finds no remembered port and gets a cold start for that entry. A save replaces
 * the strand's whole map, so entries for listen shapes that are gone do not accumulate.
 *
 * **A bound address is attributed to a listen entry by its PROTOCOL-NAME STACK**
 * (`ip4/tcp/ws`), not by its host: one entry on `0.0.0.0` yields one concrete address per
 * interface and they all carry the same port. When two direct entries share a stack —
 * `/ip4/0.0.0.0/tcp/0` beside `/ip4/127.0.0.1/tcp/0`, which the exact-string dedupe in
 * `strandNodeAddrs` does not collapse — neither bound port can be told from the other, so
 * NOTHING is remembered for that strand and one log line says so. Guessing by order would
 * swap the two interfaces' ports across a restart, which is worse than moving both.
 */

import debug from 'debug';
import { multiaddr, type Component } from '@multiformats/multiaddr';

const log = debug('sereus:cadre:strand-listen-ports');

/**
 * The strand ports a manager reads off a running node (`CadreNode.strandPortReport`).
 *
 * {@link sharedWsPort} is the one port to make reachable from outside; {@link bound} is
 * diagnostics, and the per-strand TCP port is never mapped.
 */
export interface StrandPortReport {
  /**
   * Direct listen ports the running strand nodes have bound, ascending.
   *
   * Diagnostics only. With `network.strandWsPort` set, {@link sharedWsPort} is in here too,
   * once: each strand node's published address carries it
   * (`…/tcp/<shared>/ws/http-path/<peer id>`), and {@link boundDirectPorts} reads a port out of
   * that — nothing in the list itself tells it from one strand's own TCP port, which is why a
   * manager acts on {@link sharedWsPort} instead.
   */
  readonly bound: number[];
  /**
   * The ONE port every strand node of this machine publishes on, once the shared listener has
   * bound it — what a manager makes reachable from outside. `null` with no
   * `network.strandWsPort` configured, and `null` while the listener has not bound it.
   */
  readonly sharedWsPort: number | null;
}

/** libp2p's own error when a configured LISTEN address could not be bound (`libp2p/src/errors.ts`). */
const LISTEN_ADDRESSES_ERROR_NAME = 'UnsupportedListenAddressesError';

/**
 * The listen entries a strand node is built with, and which of them took a remembered
 * port — the second is what decides whether a failed build is worth retrying, since a
 * build that asked for no remembered port cannot have failed because of one.
 */
export interface RememberedListenPorts {
  /** The entries to build the node with: the zeroed ones, with remembered ports substituted. */
  readonly listenAddrs: string[];
  /** The ZEROED entries that took a remembered port, in the order they appear. Empty: none did. */
  readonly applied: string[];
}

/**
 * `listenAddrs` — the list `strandNodeAddrs` produced, every direct port zeroed — with each
 * entry's remembered port substituted back in.
 *
 * An entry passes through UNCHANGED when nothing is remembered for that exact string, when
 * it names no port, and when it is a `/p2p-circuit` entry (the port in one of those belongs
 * to the RELAY, and a relay slot survives a restart on its own). An unparsable entry passes
 * through too: libp2p reports a bad listen addr itself, and this only ever narrows a port.
 */
export function applyRememberedListenPorts(
  listenAddrs: readonly string[],
  remembered: Readonly<Record<string, number>> | undefined
): RememberedListenPorts {
  if (!remembered) {
    return { listenAddrs: [...listenAddrs], applied: [] };
  }
  const applied: string[] = [];
  const rebound = listenAddrs.map((entry) => {
    const port = remembered[entry];
    if (!isListenPort(port)) {
      return entry;
    }
    const withPort = withListenPort(entry, port);
    if (withPort === entry) {
      return entry;
    }
    applied.push(entry);
    return withPort;
  });
  return { listenAddrs: rebound, applied };
}

/**
 * The ports to remember for a strand, read back off the addresses its node actually bound:
 * the ZEROED listen entry (see the module doc) -> the port it bound.
 *
 * `bound` must be the addresses the node's own transports reported — `public-address.ts` →
 * `boundTransportAddrs`, NOT `getMultiaddrs()`, which is announce-filtered and withholds a
 * public address nothing has confirmed.
 *
 * `undefined` means "remember nothing for this strand", which is the answer in three cases:
 * there is no direct listen entry at all (a relay-only device, whose reachability is its
 * circuit address and already survives a restart), no bound address matches one, or two
 * entries share a protocol stack and the attribution is ambiguous. An entry that bound two
 * different ports is dropped on its own, with its siblings kept.
 */
export function boundListenPorts(
  listenAddrs: readonly string[],
  bound: readonly string[]
): Readonly<Record<string, number>> | undefined {
  const byStack = new Map<string, string>();
  for (const entry of listenAddrs) {
    const stack = localPortStack(entry);
    if (!stack) {
      continue;
    }
    const clash = byStack.get(stack);
    if (clash !== undefined) {
      log('listen entries %s and %s share the protocol stack %s, so no port is remembered for this strand',
        clash, entry, stack);
      return undefined;
    }
    byStack.set(stack, entry);
  }
  if (byStack.size === 0) {
    return undefined;
  }

  const ports = new Map<string, number>();
  const unattributable = new Set<string>();
  for (const addr of bound) {
    const stack = localPortStack(addr);
    const entry = stack === undefined ? undefined : byStack.get(stack);
    const port = entry === undefined ? undefined : listenPort(addr);
    if (entry === undefined || !isListenPort(port)) {
      continue;
    }
    const held = ports.get(entry);
    if (held !== undefined && held !== port) {
      // One entry reported two ports — nothing here can say which the next build should ask
      // for, so this entry alone is left to the operating system.
      log('listen entry %s bound both port %d and port %d, so its port is not remembered', entry, held, port);
      unattributable.add(entry);
      continue;
    }
    ports.set(entry, port);
  }
  for (const entry of unattributable) {
    ports.delete(entry);
  }
  return ports.size > 0 ? Object.fromEntries(ports) : undefined;
}

/** Whether two port maps hold the same entries — what decides that a save would change nothing. */
export function sameListenPorts(
  a: Readonly<Record<string, number>> | undefined,
  b: Readonly<Record<string, number>> | undefined
): boolean {
  const left = Object.entries(a ?? {});
  const right = b ?? {};
  return left.length === Object.keys(right).length
    && left.every(([entry, port]) => right[entry] === port);
}

/**
 * Whether `error` is libp2p refusing a LISTEN address — which is what a remembered port
 * another process has taken looks like, since a strand node's transport manager runs at
 * libp2p's default fault tolerance and an unbindable configured address throws
 * `UnsupportedListenAddressesError` out of `start()` with the per-address cause in its
 * message.
 *
 * Deliberately narrow: the name, or `EADDRINUSE` anywhere in the message (which also catches
 * a wrapper that folded the inner message in). Retrying on any failure would double the cost
 * of every genuinely broken build.
 */
export function isListenAddrBindFailure(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const { name, message } = error as { name?: unknown; message?: unknown };
  return name === LISTEN_ADDRESSES_ERROR_NAME
    || (typeof message === 'string' && message.includes('EADDRINUSE'));
}

/**
 * A port a listener can be asked to bind, and so a port worth remembering. Exported because
 * the store's per-entry check (`strand-listen-port-store.ts`) must refuse exactly what the
 * substitution here refuses: one rule, so a persisted value cannot pass the load and then be
 * dropped in silence at the apply.
 */
export function isListenPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * The port `addr` names as a bind of OURS, or `undefined` when it names none — an unparsable
 * entry, a circuit entry (the port there is the relay's), a destination, or an address with no
 * port at all (see {@link localPortStack}). `0` for a zeroed listen entry, which is a bind of
 * ours that has no port yet.
 *
 * Read outside this module by `strand-shared-ws-port.ts`, which collects the fixed ports
 * `network.listenAddrs` names so a shared WebSocket port that is one of them is refused.
 */
export function localListenPort(addr: string): number | undefined {
  return localPortStack(addr) === undefined ? undefined : listenPort(addr);
}

/**
 * The distinct direct ports `bound` names, ascending — what {@link StrandPortReport} reports.
 *
 * Unlike {@link boundListenPorts} this attributes nothing to a listen entry, so it still
 * answers for a strand whose two entries share a protocol stack and whose ports are therefore
 * not remembered. `bound` must be the node's own transports' addresses, for the reason
 * {@link boundListenPorts} gives.
 */
export function boundDirectPorts(bound: readonly string[]): number[] {
  const ports = new Set<number>();
  for (const addr of bound) {
    const port = localListenPort(addr);
    if (isListenPort(port)) {
      ports.add(port);
    }
  }
  return [...ports].sort((a, b) => a - b);
}

/**
 * The protocol-name stack of an address that names a LOCAL port of ours — `ip4/tcp/ws` for
 * both `/ip4/0.0.0.0/tcp/0/ws` and `/ip4/192.168.1.9/tcp/54321/ws`, which is what makes the
 * two match. `undefined` when the address is not one of those:
 *
 * - it does not parse, or names no `tcp`/`udp` port;
 * - it carries `/p2p-circuit`, whose port is the RELAY's;
 * - it names a destination (`/p2p/…`), so the port is not a bind of ours either.
 *
 * NOTE: the stack is compared verbatim, and `/wss` is a distinct protocol name from
 * `/tls/ws` — the shape libp2p's WebSocket listener reports for a secure listener. A
 * `/…/tcp/<port>/wss` listen entry therefore never matches its own bound address, so no port
 * is remembered for it and the operating system picks a fresh one on every build.
 * Harmless today: nothing in this repo gives that listener a certificate (`relay-addrs.ts` →
 * `resolveTransportOptions` accepts the spelling, and `webSockets()` is constructed with no
 * `https` options anywhere), so a `/wss` strand listener serves no peer either way. If TLS
 * options are ever plumbed through, fold `wss` into `tls/ws` here, or key on
 * `listenTransportKind` instead of the raw names.
 */
function localPortStack(addr: string): string | undefined {
  const components = parseComponents(addr);
  if (!components || portIndex(components) === -1) {
    return undefined;
  }
  return components.some((c) => c.name === 'p2p' || c.name === 'p2p-circuit')
    ? undefined
    : components.map((c) => c.name).join('/');
}

/** The port `addr` names, or `undefined` when it names none (see {@link localPortStack}). */
function listenPort(addr: string): number | undefined {
  const components = parseComponents(addr);
  const at = components ? portIndex(components) : -1;
  const value = at === -1 ? undefined : components?.[at]?.value;
  return value === undefined ? undefined : Number(value);
}

/**
 * `entry` with its port component set to `port`, or `entry` unchanged when there is nothing
 * to substitute — an unparsable entry, a circuit entry, or one that names no port.
 *
 * The component is rebuilt field-by-field rather than spread, for the reason
 * `strand-network-config.ts` → `withEphemeralPort` is: a parsed component may carry a
 * `bytes` cache that `componentsToBytes` PREFERS over `value`, so a spread would re-encode
 * the old port.
 *
 * Exported because the SHARED WebSocket port is substituted into a listen entry the same way
 * (`strand-shared-ws-port.ts`, `strand-network-config.ts`), and a second spelling of this would
 * drift from the keying rules the rest of this module depends on.
 */
export function withListenPort(entry: string, port: number): string {
  const components = parseComponents(entry);
  if (!components || localPortStack(entry) === undefined) {
    return entry;
  }
  const at = portIndex(components);
  const rebound = components.map((component, index) => index === at
    ? { code: component.code, name: component.name, value: String(port) }
    : component);
  return multiaddr(rebound).toString();
}

/** `addr`'s components, or `undefined` when it does not parse. */
function parseComponents(addr: string): Component[] | undefined {
  try {
    return multiaddr(addr).getComponents();
  } catch {
    return undefined;
  }
}

/**
 * Index of the component that names the port — the FIRST `tcp`/`udp` — or `-1`. One
 * definition for both transforms, so the port that is read back is the one that was
 * substituted.
 */
function portIndex(components: readonly Component[]): number {
  return components.findIndex((component) => component.name === 'tcp' || component.name === 'udp');
}
