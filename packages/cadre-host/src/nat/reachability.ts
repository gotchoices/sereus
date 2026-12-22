/**
 * Reachability verdicts: one per hosted node, and the host-level roll-up the
 * dashboard badge shows. Heuristics over the mapping table, not a dial-back —
 * libp2p AutoNAT is a later ticket.
 */

import type {
  DirectReachability,
  NodeReachability,
  NodeVerdict,
  PortKind,
  PortRoute,
} from './types.js';

export interface NodeVerdictInput {
  tcp: PortRoute;
  /** Null for a handle persisted by an older build without a WebSocket port. */
  ws: PortRoute | null;
  /** The node's shared strand WebSocket port; null when there is none to route. */
  strandWsPort: PortRoute | null;
  /** The port the host assigned it out of the strand range; null when the range had no room. */
  strandWsPortAssigned: number | null;
  /** Whether the node's own `/status` confirmed it bound that port — see `NodeRoutes`. */
  strandWsPortConfirmed: boolean;
  /** `name:port` of the TLS front declared for the control WebSocket port; null when none is. */
  wsTls: string | null;
  /** `name:port` of the TLS front declared for the shared strand port; null when none is. */
  strandTls: string | null;
  /** The host-wide strand port range — what an operator forwards, rather than the port in use. */
  strandRange: { start: number; end: number };
  /** Whether a public host part exists: a DDNS hostname, or a public IPv4. */
  hostKnown: boolean;
  cgnatDetected: boolean;
  upnpEnabled: boolean;
  gatewayFound: boolean;
  /** The address a user forwards to; null when no gateway was found. */
  lanAddress: string | null;
}

export interface NodeVerdictResult {
  verdict: NodeVerdict;
  reason: string | null;
}

/**
 * The verdict of the node's own ports ({@link evaluateOwnPorts}), except that a node they
 * leave `unreachable` reads `manual` when a TLS front is declared for its control WebSocket
 * port. The front is the operator's assertion, as a manual forward is, and is believed under
 * CGNAT too, since the proxy may run on a machine outside. The reason keeps the ordinary
 * explanation of the ports, because other devices still cannot dial them directly.
 *
 * The verdict is about the node's own two ports only. Its shared strand WebSocket port
 * can be unreachable while they are not, and that shortfall is reported as a clause
 * appended to the `reason` ({@link strandShortfall}) rather than by downgrading the
 * verdict: a node whose control ports work is dialable, and its strands are a separate
 * question with a separate remedy.
 */
export function evaluateNodeReachability(input: NodeVerdictInput): NodeVerdictResult {
  const own = evaluateOwnPorts(input);
  if (own.verdict !== 'unreachable' || input.wsTls === null || input.ws === null) return own;
  const lead = `Reached from outside only through the TLS front at ${input.wsTls}.`;
  return { verdict: 'manual', reason: join(join(lead, own.reason), strandShortfall(input)) };
}

/**
 * `unreachable` when either CONTROL port has no usable route or the host part is
 * unknown; otherwise `manual` when either is forwarded by hand, `direct`
 * when they are reached as-is (public mode, with the firewall reminder as
 * the reason), else `mapped`. A UPnP route under CGNAT is not usable: the
 * router's mapping is on a carrier-private address.
 */
function evaluateOwnPorts(input: NodeVerdictInput): NodeVerdictResult {
  const ports = portRoutes(input);
  const failing = ports.filter(({ route }) => !usable(route, input.cgnatDetected));
  if (!input.hostKnown) {
    return { verdict: 'unreachable', reason: HOST_UNKNOWN_REASON };
  }
  if (failing.length > 0) {
    return { verdict: 'unreachable', reason: describeFailures(failing, input) };
  }
  const strand = strandShortfall(input);
  if (ports.some(({ route }) => route.source === 'manual')) return { verdict: 'manual', reason: strand };
  if (ports.some(({ route }) => route.source === 'direct')) {
    return { verdict: 'direct', reason: join(firewallReminder(ports), strand) };
  }
  return { verdict: 'mapped', reason: strand };
}

/**
 * Host roll-up: `cgnat` when CGNAT is detected and no node is reachable
 * through a manual route; `unknown` with no running nodes; `reachable` when
 * every running node is `mapped`/`manual`/`direct`; else `unreachable`.
 */
export function evaluateHostReachability(
  nodes: ReadonlyArray<Pick<NodeReachability, 'running' | 'verdict'>>,
  cgnatDetected: boolean,
): DirectReachability {
  const running = nodes.filter((n) => n.running);
  if (cgnatDetected && !running.some((n) => n.verdict === 'manual')) return 'cgnat';
  if (running.length === 0) return 'unknown';
  return running.every((n) => n.verdict !== 'unreachable') ? 'reachable' : 'unreachable';
}

const HOST_UNKNOWN_REASON =
  "This host's public address is unknown: no dynamic DNS hostname is set and no public IPv4 address was detected. " +
  'Set a DDNS hostname, or check that this machine can reach the internet.';

interface PortEntry {
  kind: PortKind;
  route: PortRoute;
}

function portRoutes(input: NodeVerdictInput): PortEntry[] {
  const out: PortEntry[] = [{ kind: 'tcp', route: input.tcp }];
  if (input.ws) out.push({ kind: 'ws', route: input.ws });
  return out;
}

function usable(route: PortRoute, cgnatDetected: boolean): boolean {
  if (route.externalPort === null || route.source === null) return false;
  return !(cgnatDetected && route.source === 'upnp');
}

type FailureCause = 'cgnat' | 'refused' | 'upnp_off' | 'no_gateway' | 'pending';

/** Behind CGNAT no router-side remedy helps, so CGNAT outranks whatever else failed the port. */
function causeOf(route: PortRoute, input: NodeVerdictInput): FailureCause {
  if (input.cgnatDetected) return 'cgnat';
  if (route.error) return 'refused';
  if (!input.upnpEnabled) return 'upnp_off';
  if (!input.gatewayFound) return 'no_gateway';
  return 'pending';
}

/** One sentence per distinct cause, each naming every port that failed for it. */
function describeFailures(failing: PortEntry[], input: NodeVerdictInput): string {
  const byCause = new Map<FailureCause, PortEntry[]>();
  for (const entry of failing) {
    const cause = causeOf(entry.route, input);
    byCause.set(cause, [...(byCause.get(cause) ?? []), entry]);
  }
  return [...byCause.entries()].map(([cause, entries]) => describeCause(cause, entries, input)).join(' ');
}

function describeCause(cause: FailureCause, entries: PortEntry[], input: NodeVerdictInput): string {
  const names = entries.map(({ kind, route }) => `${kindLabel(kind)} port ${route.internalPort}`);
  const lan = input.lanAddress ?? "this machine's LAN address";
  const forwardHint = `Forward ${entries.length === 1 ? 'port' : 'ports'} ${listPorts(entries)} to ${lan} on your router, then tell cadre-host the external ${entries.length === 1 ? 'port' : 'ports'}.`;
  switch (cause) {
    case 'cgnat':
      return `This host is behind carrier-grade NAT, so the ${joinNames(names)} cannot be reached from outside through your router, and neither UPnP nor a port forward on your router will help; a relay is needed, or a TLS proxy outside your network.`;
    case 'refused': {
      const errors = entries.map(({ route }) => route.error).filter((e): e is string => !!e);
      return `Router refused the ${joinNames(names)} mapping (${errors.join('; ')}). ${forwardHint}`;
    }
    case 'upnp_off':
      return `UPnP is off, so the ${joinNames(names)} ${entries.length === 1 ? 'is' : 'are'} not mapped. Turn UPnP on, or: ${lowerFirst(forwardHint)}`;
    case 'no_gateway':
      return `No UPnP router answered, so the ${joinNames(names)} ${entries.length === 1 ? 'is' : 'are'} not mapped. Enable UPnP on your router, or: ${lowerFirst(forwardHint)}`;
    case 'pending':
      return `The ${joinNames(names)} ${entries.length === 1 ? 'is' : 'are'} not mapped yet; the router is being asked.`;
  }
}

/** Public mode: nothing to map, but a host or cloud firewall can still block the ports. */
function firewallReminder(ports: PortEntry[]): string {
  const numbers = ports.map(({ route }) => route.internalPort);
  const ufw = numbers.length === 2 && Math.abs(numbers[0]! - numbers[1]!) === 1
    ? `${Math.min(...numbers)}:${Math.max(...numbers)}/tcp`
    : `${numbers.join(',')}/tcp`;
  return `Reached directly at this machine's public address. Allow TCP ${ports.length === 1 ? 'port' : 'ports'} ${listPorts(ports)} through any firewall `
    + `(for example: sudo ufw allow ${ufw}; and any cloud-provider firewall).`;
}

/**
 * One sentence about the node's shared strand WebSocket port when it is NOT reachable
 * while the node itself is, else null. Only that case: an `unreachable` node carries the
 * remedy for its control ports, and repeating it for the strand port would add words and no
 * information.
 *
 * A TLS front declared for the strand port stands in for a port the router has not opened,
 * but not for one the node has not bound: the proxy then has nothing behind it.
 *
 * The remedy names the host-wide strand port RANGE rather than the one port in use. A node
 * added later takes another port out of the same range, and an operator should not have to
 * go back to the router for each one — but only where the router is what is missing. A
 * port the node never confirmed binding is not opened by any router rule, so that case
 * gets the node's own disagreement and no router remedy ({@link unconfirmedStrand}).
 */
function strandShortfall(input: NodeVerdictInput): string | null {
  const route = input.strandWsPort;
  if (input.strandWsPortAssigned === null) {
    return `This node has no shared strand port: the host's strand port range (${rangeText(input)}) was full when it `
      + 'started, so the strands it serves cannot be reached from outside. Widen the range and restart the node.';
  }
  if (!input.strandWsPortConfirmed) return unconfirmedStrand(input.strandWsPortAssigned, route);
  if (route === null || input.strandTls !== null || usable(route, input.cgnatDetected)) return null;
  const lead = `The strands this node serves answer on port ${route.internalPort}, which is not reachable from outside`;
  if (route.error) return `${lead} (${route.error}). ${strandRemedy(input)}`;
  return `${lead}. ${strandRemedy(input)}`;
}

/**
 * A strand port the node has not confirmed binding. With a route, that route's `error`
 * already says how its report disagrees with the assignment; without one the node has
 * simply not answered yet, which is what a node that is still starting looks like.
 * Neither is a router problem, so neither carries a router remedy.
 */
function unconfirmedStrand(assignedPort: number, route: PortRoute | null): string {
  if (!route?.error) {
    return `Its shared strand port ${assignedPort} is not open yet: the node has not reported binding it.`;
  }
  return `The strands this node serves are not reachable from outside: ${route.error}. No rule on your router `
    + "opens it — check that node's own configuration and log.";
}

/** What to do about an unreachable strand port, by the one cause that outranks the others. */
function strandRemedy(input: NodeVerdictInput): string {
  if (input.cgnatDetected) {
    return 'Behind carrier-grade NAT neither UPnP nor a port forward on your router reaches it; a relay is needed, or a TLS proxy outside your network.';
  }
  const lan = input.lanAddress ?? "this machine's LAN address";
  const forward = `On your router, forward TCP ${rangeText(input)} to ${lan}, then tell cadre-host the range is forwarded.`;
  if (!input.upnpEnabled) return `UPnP is off. Turn it on, or: ${lowerFirst(forward)}`;
  if (!input.gatewayFound) return `No UPnP router answered. Enable UPnP on your router, or: ${lowerFirst(forward)}`;
  return forward;
}

function rangeText(input: NodeVerdictInput): string {
  return `${input.strandRange.start}-${input.strandRange.end}`;
}

/** Two sentences into one reason, either of which may be absent. */
function join(first: string | null, second: string | null): string | null {
  if (!first) return second;
  return second ? `${first} ${second}` : first;
}

function kindLabel(kind: PortKind): string {
  return kind === 'tcp' ? 'TCP' : 'WebSocket';
}

function listPorts(entries: PortEntry[]): string {
  return joinNames(entries.map(({ route }) => String(route.internalPort)));
}

function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

function lowerFirst(s: string): string {
  return s.charAt(0).toLowerCase() + s.slice(1);
}
