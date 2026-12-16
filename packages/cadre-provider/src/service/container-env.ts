/**
 * The environment a provider-hosted node is started with — the entire
 * contract between the provider and the node it spawns: party id, node class,
 * listen and announced addresses, the shared strand WebSocket port, the host
 * the container declares itself at and which of its ports that host is reachable on,
 * health/metrics ports, and how the node joins
 * its cadre: the claim secret (`CADRE_CLAIM_SECRET`) or the invitation bundle
 * (`CADRE_INVITATION`) of a `join`. No `CADRE_SEED_TOKEN`, so the node registers
 * no seed route, and no `CADRE_OWNER_KEYS`: the claim names the owner and the
 * bundle carries the owner keys the node pins itself.
 *
 * Pulled out of `DockerOrchestrator.createContainer` so a non-Docker
 * consumer (e.g. a test starting a real `@serfab/cadre-cli` child) can
 * reproduce exactly what the provider hands a container, rather than a
 * parallel copy that can drift from it.
 */

import { isIP } from 'node:net';
import type { ConnectionCounts } from '../config/types.js';
import type { ContainerResources } from '../types.js';
import type { OrchestratorCreateRequest } from './orchestrator.js';

/** Ports as seen INSIDE the container (the image's EXPOSE set), not host ports. */
export interface NodeEnvPorts {
  health: number;
  metrics: number;
  /** libp2p TCP listener. */
  p2p: number;
  /** libp2p WebSocket listener — the only transport a phone can dial. */
  ws: number;
}

/**
 * The image's fixed in-container ports — the default for `NodeEnvSpec.ports`,
 * and the same set `DockerOrchestrator` publishes host ports against, so the
 * env vars and the `PortBindings` keys cannot drift apart.
 */
export const CONTAINER_PORTS: NodeEnvPorts = { health: 8080, metrics: 9090, p2p: 4001, ws: 4002 };

/**
 * The host ports Docker published a container's two libp2p listeners at — its TCP and its
 * WebSocket port, as seen from off the machine. ONE type because the addresses a container
 * announces ({@link publicNodeAddrs}) and the ports its declared host is advertised on
 * ({@link NodeEnvSpec.hostPorts}) must name the same numbers, and a shape spelled twice is a
 * shape two callers can be handed differently.
 */
export interface PublishedHostPorts {
  p2p: number;
  ws: number;
}

/**
 * The multiaddr host component for a DNS name or IP address: `/ip4/…` or
 * `/ip6/…` for an address, `/dns4/…` for a name (every published-address example
 * in this repo and the phone apps uses `/dns4`). Not validated here: config
 * validation parses the result once at provider start.
 */
export function hostComponent(host: string): string {
  const family = isIP(host);
  const proto = family === 4 ? 'ip4' : family === 6 ? 'ip6' : 'dns4';
  return `/${proto}/${host}`;
}

/**
 * The addresses at which a container is reachable from off this machine: the
 * provider's public host with the container's published TCP and WebSocket host
 * ports. libp2p appends `/p2p/<peerId>` itself when it announces them.
 */
export function publicNodeAddrs(publicHost: string, hostPorts: PublishedHostPorts): string[] {
  const host = hostComponent(publicHost);
  return [`${host}/tcp/${hostPorts.p2p}`, `${host}/tcp/${hostPorts.ws}/ws`];
}

export interface NodeEnvSpec {
  request: OrchestratorCreateRequest;
  /** Defaults to `CONTAINER_PORTS` (the image's in-container ports). */
  ports?: NodeEnvPorts;
  /** Effective resources (request.resources merged with the config default). */
  resources?: ContainerResources;
  /**
   * Addresses the node announces besides the ones it binds — `publicNodeAddrs`
   * when the provider knows its public host. Absent or empty: the node announces
   * only its in-container addresses.
   */
  appendAnnounceAddrs?: readonly string[];
  /**
   * The ONE WebSocket port every strand node in the container publishes on, which the
   * provider published on the host at this SAME number, so the port map a container is given
   * names it as the identity and a strand node's advertised port needs no translation.
   *
   * Absent (the provider's port range was full): each strand node binds a WebSocket port of
   * its own inside the container, which nothing outside it can dial.
   */
  strandWsPort?: number;
  /**
   * The port-less host every node in the container advertises itself at — a
   * {@link hostComponent} prefix such as `/dns4/host.example.com`, which each node expands
   * against the ports it bound, restricted to {@link hostPorts} and the strand port. Naming no
   * port is what makes a STRAND node inherit it, which {@link appendAnnounceAddrs} is not.
   *
   * Absent (no `docker.publicHost`): the container's nodes advertise their in-container
   * addresses only.
   */
  declaredHost?: string;
  /**
   * The host ports Docker published the container's libp2p TCP and WebSocket listeners at, when
   * they differ from the in-container numbers in {@link ports}. Only meaningful alongside {@link
   * declaredHost}, which is advertised on these ports and no others.
   *
   * Defaults to the in-container numbers, which is right for a consumer that publishes no ports
   * at all (a test running a real `@serfab/cadre-cli` child): there the container's ports ARE the
   * host's, so the map is the identity.
   */
  hostPorts?: PublishedHostPorts;
  /**
   * How many other machines the container's node stays connected to, and how fast inbound
   * connections may arrive — `docker.connectionCounts`, the same figures for every container on
   * the machine. Absent, or a count left out: the node takes the default for it.
   */
  connectionCounts?: ConnectionCounts;
}

/**
 * The one variable that tells the node how to join its cadre, or '' when the request
 * carries no join. cadre-cli reads both straight from the environment (`COMMAND_ENV` in
 * its `env.ts`), never from a flag, since either value in a process list would leak it.
 */
function joinEnv(request: OrchestratorCreateRequest): string {
  const { join } = request;
  if (!join) return '';
  return join.kind === 'claim' ? `CADRE_CLAIM_SECRET=${join.secret}` : `CADRE_INVITATION=${join.invitation}`;
}

/**
 * Which of a container's bound ports the declared host is reachable on, each mapped to the
 * number it is reached at from outside — the value of `CADRE_PUBLIC_PORTS`, JSON-encoded, or ''
 * when no host is declared (a map naming ports for a host nobody advertises says nothing).
 *
 * Three entries: the control node's in-container TCP and WebSocket ports, each at the host port
 * Docker published it at, and the shared strand WebSocket port, published at its own number and
 * so mapped to itself. Two when the port range was full and the container has no strand port;
 * its strand nodes then bind WebSocket ports of their own, which are in no entry and are
 * therefore advertised at no public address.
 *
 * Every other port a node binds — a strand node's operating-system TCP port above all — is
 * absent from the map and so advertised nowhere, which is the point: Docker published it at no
 * number at all.
 */
function publicPortsEnv(spec: NodeEnvSpec, ports: NodeEnvPorts): string {
  const { declaredHost, strandWsPort } = spec;
  if (!declaredHost) return '';
  const hostPorts = spec.hostPorts ?? { p2p: ports.p2p, ws: ports.ws };
  const map: Record<number, number> = { [ports.p2p]: hostPorts.p2p, [ports.ws]: hostPorts.ws };
  if (strandWsPort !== undefined) map[strandWsPort] = strandWsPort;
  return `CADRE_PUBLIC_PORTS=${JSON.stringify(map)}`;
}

/**
 * The variable each connection count is set with. A total map over {@link ConnectionCounts}, so
 * a count the mirror gains has to be given a variable here or this stops compiling — cadre-cli
 * reads one plain variable per count rather than a JSON block, so there is nothing to encode.
 */
const CONNECTION_COUNT_ENV: Record<keyof Required<ConnectionCounts>, string> = {
  maxConnections: 'CADRE_MAX_CONNECTIONS',
  inboundConnectionThreshold: 'CADRE_INBOUND_CONNECTION_THRESHOLD',
  maxIncomingPendingConnections: 'CADRE_MAX_INCOMING_PENDING_CONNECTIONS',
};

/**
 * One entry per count the provider was configured with. A count left out is set by no variable
 * at all, rather than by an empty one: the node then takes its own default, where a variable
 * naming nothing would fail its start.
 */
function connectionCountEnv(counts: ConnectionCounts | undefined): string[] {
  if (!counts) return [];
  return Object.entries(CONNECTION_COUNT_ENV)
    .map(([key, name]) => [name, counts[key as keyof ConnectionCounts]] as const)
    .filter(([, count]) => count !== undefined)
    .map(([name, count]) => `${name}=${count}`);
}

/** `KEY=value` entries, empty ones already dropped — Docker `Env` order preserved. */
export function buildNodeEnv(spec: NodeEnvSpec): string[] {
  const { request, strandWsPort, declaredHost } = spec;
  const ports = spec.ports ?? CONTAINER_PORTS;
  const resources = spec.resources ?? {};
  const announce = spec.appendAnnounceAddrs ?? [];

  return [
    // The placeholder party (`UNCLAIMED_PARTY_ID`) for a claim, the bundle's for an
    // invitation; the request carries the right one either way.
    `CADRE_PARTY_ID=${request.partyId}`,
    `CADRE_NODE_CLASS=${request.nodeClass}`,
    `CADRE_HEALTH_PORT=${ports.health}`,
    `CADRE_METRICS_PORT=${ports.metrics}`,
    `CADRE_LISTEN_ADDRS=/ip4/0.0.0.0/tcp/${ports.p2p},/ip4/0.0.0.0/tcp/${ports.ws}/ws`,
    // The one port every strand of this node answers on, told apart by the node's peer id in
    // the upgrade request's path (docs/network/strand-addressing.md → "Where the port comes
    // from"). One port however many strands the rented node holds.
    strandWsPort === undefined ? '' : `CADRE_STRAND_WS_PORT=${strandWsPort}`,
    // The append form, not CADRE_ANNOUNCE_ADDRS: the in-container addresses stay
    // advertised, so containers on one Docker network still reach each other directly.
    // These are the same two control-node addresses the declared host and port map below
    // produce, and libp2p dedupes the pair. Kept anyway: it is plain libp2p configuration that
    // does not depend on cadre-core vouching for a declared address, and a container's published
    // ports are fixed for its life, so a form that only applies at start costs nothing here.
    // NOTE: a provider that fronts tenants with a TLS proxy (`/wss` on 443) would announce
    // the proxy's address here instead of the published ports, and would need a
    // per-container path or port on that proxy to tell tenants apart. The declared host below
    // does not fit that deployment either: the proxy terminates the connection, so no port a
    // node bound is where a peer connects. Such a provider leaves `docker.publicHost` unset,
    // and its tenants' strands are reached through a relay instead.
    announce.length ? `CADRE_APPEND_ANNOUNCE_ADDRS=${announce.join(',')}` : '',
    // Port-less, which is what makes a STRAND node inherit it: each node expands it against the
    // ports it bound, restricted to the ones the map below names.
    declaredHost ? `CADRE_PUBLIC_HOSTS=${declaredHost}` : '',
    publicPortsEnv(spec, ports),
    request.strandFilter ? `CADRE_STRAND_FILTER=${request.strandFilter}` : '',
    // The machine's connection capacity, which every container on it shares. One variable per
    // count, each absent when the provider's config does not state it.
    ...connectionCountEnv(spec.connectionCounts),
    // The tenant's quota reaches the container's node as its storage ALLOTMENT, which bounds each
    // network that node serves rather than the container's total; the Docker volume's size is what
    // enforces the quota (docs/hosting/provider.md).
    resources.storageQuotaBytes ? `CADRE_STORAGE_ALLOTMENT=${resources.storageQuotaBytes}` : '',
    // This tenant's push credentials, JSON-encoded (handles the PEM newlines)
    // — only ever this tenant's, resolved upstream by ContainerService. The
    // node reads it via the CADRE_PUSH env mapping. Never logged.
    request.push ? `CADRE_PUSH=${JSON.stringify(request.push)}` : '',
    joinEnv(request),
  ].filter(Boolean);
}
