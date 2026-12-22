/**
 * NAT/DDNS types for cadre-host.
 *
 * cadre-host runs on home/SMB machines that are typically behind NAT. For the
 * nodes it runs to be dialable from the open internet the host must:
 *   1. Map every hosted node's two libp2p ports (TCP, and the WebSocket port a
 *      phone dials) through the upstream router, or let the user forward them
 *      by hand, and the one shared WebSocket port that node publishes every
 *      strand it serves on.
 *   2. Detect its external IP (and whether it's behind CGNAT).
 *   3. Optionally publish a stable hostname via dynamic DNS.
 *
 * State for these concerns lives in `<rootDir>/nat.json` (user settings) and is
 * exposed as a single `NatStatusSnapshot` to the management UI, with one
 * `NodeReachability` entry per hosted node.
 *
 * Credentials for DDNS providers are NOT stored in `nat.json`. They go through
 * the SecretsStore (keytar, with a 0600 file fallback).
 */

import type { PublicReach } from '@serfab/cadre-core';

/**
 * What one node's own `/status` last said about itself, as the hosted-node watcher read it.
 * The NAT layer needs both halves: the port before it opens one on the router, and the reach
 * to tell whether the node still holds the one the host would give it now.
 *
 * The number cadre-host put in the child's environment is not enough on its own. A child
 * that failed its config check, or has not started, or whose port something else on the
 * machine holds, is a child whose port must not be opened on the router.
 */
export interface NodeSelfReport {
  /** The shared strand WebSocket port the node bound; `null` when it bound none. */
  sharedWsPort: number | null;
  /**
   * Where the node says it is reachable from outside. `undefined` when its `/status` carries
   * no such field at all, which means a child still running an older `cadre-cli` — children
   * outlive a manager update.
   */
  publicReach: PublicReach | undefined;
}

/**
 * Where the NAT layer reads each node's own report of itself, and asks for a fresh read:
 * the hosted-node watcher's view of every node's `/status`. Absent, no strand port is
 * mapped, no strand route is reported and no node is told its reach.
 */
export interface NodeReportSource {
  /** Undefined until that node's `/status` has answered at all. */
  get(nodeId: string): NodeSelfReport | undefined;
  /** Fired when any node's report changed, so a pass runs without waiting for the backstop timer. */
  subscribe(listener: () => void): () => void;
  /**
   * Ask for a fresh `/status` read of one node, so a value just written into it is read back
   * rather than waited for. Fire-and-forget: the read lands as a {@link subscribe} change.
   */
  reread(nodeId: string): void;
}

/** Reachability roll-up across the host's running nodes — see `reachability.ts`. */
export type DirectReachability = 'reachable' | 'unreachable' | 'unknown' | 'cgnat';

/**
 * A hosted node's two CONTROL ports, the ones an operator forwards per node: libp2p TCP
 * and libp2p WebSocket. The node's shared strand WebSocket port is mapped too but is not
 * a `PortKind`: it is forwarded as part of a host-wide range rather than per node, so no
 * `ManualForward` entry names it.
 */
export type PortKind = 'tcp' | 'ws';

/**
 * How this machine meets the internet. `lan`: behind a router (home or office), so node ports need
 * UPnP or a forward on the router. `public`: an interface holds a public IPv4 (a VPS, a server with a
 * routed address), so node ports are reachable at their own numbers unless a firewall blocks them.
 */
export type NetworkMode = 'lan' | 'public';

/** The `network` setting: `auto` picks the mode from this machine's interfaces. */
export type NetworkSetting = 'auto' | NetworkMode;

/** The network section of the status snapshot. */
export interface NatNetworkStatus {
  setting: NetworkSetting;
  /** The mode in effect: the setting, or what `auto` found. */
  mode: NetworkMode;
  /** The public IPv4 an interface holds, when one does; what `auto` decides on. */
  publicInterfaceIp: string | null;
}

/** Where a port's external route came from. `direct`: public mode, the port as-is. */
export type PortRouteSource = 'upnp' | 'manual' | 'direct';

/** How one of a node's ports is reached from outside the home network. */
export interface PortRoute {
  internalPort: number;
  /** Port reachable from outside; null when there is no route. */
  externalPort: number | null;
  source: PortRouteSource | null;
  /** ISO timestamp when the router lease expires; UPnP routes only. */
  leaseExpiresAt: string | null;
  /** Last mapping failure, in plain language; null when the last attempt succeeded. */
  error: string | null;
}

/**
 * Per-node verdict. `direct`: reachable at this machine's public address, firewall permitting.
 * `manual`: on the operator's word, which is a forward or, when the node's own ports are not
 * reachable, a TLS front.
 */
export type NodeVerdict = 'mapped' | 'manual' | 'direct' | 'unreachable';

/** Reachability of one hosted node, as reported in the status snapshot. */
export interface NodeReachability {
  nodeId: string;
  /** Whether the node's process is running; a stopped node keeps its last routes until the unmap grace elapses. */
  running: boolean;
  verdict: NodeVerdict;
  /**
   * Plain-language reason and remedy when unreachable, e.g. "Router refused
   * the WebSocket port mapping. Forward port 10004 to 192.168.1.20 on your
   * router, then tell cadre-host the external port." For `direct`, the
   * firewall reminder: which ports to allow. For a node reached only through its TLS
   * front, the front and then why its own ports are not reachable.
   */
  reason: string | null;
  tcp: PortRoute;
  /** Null for a handle persisted by an older build without a WebSocket port. */
  ws: PortRoute | null;
  /**
   * The route for this node's shared strand WebSocket port — the one port every strand it
   * serves is published on. Null when there is none to route: the host's strand range had
   * no room, or the node's own `/status` has not answered yet.
   */
  strandWsPort: PortRoute | null;
  /** The port cadre-host assigned this node out of the host-wide range; null when the range had no room. */
  strandWsPortAssigned: number | null;
  /** The declared TLS front of the control WebSocket port, as `name:port`; see {@link ManualForward.wsTls}. */
  wsTls: string | null;
  /** The declared TLS front of the shared strand port, as `name:port`. */
  strandTls: string | null;
  /** Multiaddrs (no `/p2p/` suffix) through which the node is reachable from outside. */
  publicAddrs: string[];
}

/** The UPnP gateway as the host last saw it. */
export interface NatGatewayStatus {
  found: boolean;
  /** This machine's address on the router's subnet — the address a user forwards to. */
  lanAddress: string | null;
  /** The WAN address the router reports for itself. */
  routerExternalIp: string | null;
  /** Why discovery or the last gateway operation failed; null when it did not. */
  lastError: string | null;
}

/** Snapshot returned to the management UI / CLI. */
export interface NatStatusSnapshot {
  network: NatNetworkStatus;
  upnpEnabled: boolean;
  gateway: NatGatewayStatus;

  // External IP (from the public probe, falling back to the router's report).
  externalIp: string | null;
  externalIpDetectedAt: string | null;
  cgnatDetected: boolean;

  /** Roll-up across running nodes; see `reachability.ts`. */
  directReachability: DirectReachability;
  lastTestedAt: string | null;

  /**
   * The host-wide range each node's shared strand WebSocket port is taken from, one port
   * per node. The range, not the ports in use, is what an operator forwards on the router.
   */
  strandRange: { start: number; end: number };
  /** Whether the operator declared {@link strandRange} forwarded on their router. */
  strandRangeForwarded: boolean;

  ddns: NatDdnsStatus;
  nodes: NodeReachability[];
}

/** DDNS sub-section of the status snapshot. */
export interface NatDdnsStatus {
  /** Provider ID (e.g. "duckdns"), null when no DDNS is configured. */
  providerId: string | null;
  /** Configured hostname (e.g. "foo.duckdns.org"), null when unconfigured. */
  hostname: string | null;
  /** True when the user opted out of cadre-host updating the record. */
  externallyManaged: boolean;
  /** Last attempt timestamp (ISO), null until first attempt. */
  lastUpdateAt: string | null;
  /** Whether the most recent attempt succeeded. */
  lastUpdateOk: boolean | null;
  /** Most recent error message, null when last attempt succeeded. */
  lastError: string | null;
}

/**
 * What the operator says leads to one node from outside: the external port they forwarded on
 * their router, per port kind, and the TLS fronts they run (`tls-front.ts`). Nothing here can
 * be verified from inside the network.
 */
export interface ManualForward {
  tcp?: number;
  ws?: number;
  /** `name:port` of the TLS front for the control WebSocket port. No two nodes share one. */
  wsTls?: string;
  /** `name:port` of the TLS front for the shared strand port. */
  strandTls?: string;
}

/** The {@link ManualForward} keys that hold a TLS front rather than a port number. */
export type TlsFrontKey = 'wsTls' | 'strandTls';

/** Patch applied by `PUT /nat/nodes/:nodeId/forward`: `null` clears that value, an absent key leaves it. */
export type ManualForwardPatch = { [K in keyof ManualForward]?: ManualForward[K] | null };

/**
 * On-disk shape of `nat.json`. NEVER contains DDNS credentials — those live
 * in the SecretsStore.
 */
export interface NatSettingsFile {
  version: 1;
  /** LAN or public-IP mode; `auto` (default) decides from the interfaces. Absent in older files. */
  network: NetworkSetting;
  /** Whether to ask the router for port mappings at all. Ignored in public mode. */
  upnpEnabled: boolean;
  /**
   * The operator's assertion that they forwarded the host-wide strand port range on their
   * router. Set, no UPnP mapping is attempted for a node's strand port and its route reads
   * `manual` at its own number. Nothing here can verify a forward from inside the network,
   * so the assertion is trusted, exactly as the per-node {@link forwards} entries are.
   * Default false. Absent in a file written before the setting existed.
   */
  strandRangeForwarded: boolean;
  /** Per node id: the ports the user forwarded on their router, and the TLS fronts they run. */
  forwards: Record<string, ManualForward>;
  ddns: NatDdnsSettings;
}

/** DDNS sub-section of `nat.json`. */
export interface NatDdnsSettings {
  /** Provider ID (e.g. "duckdns"). Null = unconfigured. */
  providerId: string | null;
  /** Hostname to publish. Null = unconfigured. */
  hostname: string | null;
  /**
   * True means the user maintains the DNS record themselves (e.g. via the
   * provider's own auto-update agent on the router). cadre-host shows the
   * hostname but never tries to update it.
   */
  externallyManaged: boolean;
  /** DDNS update interval in milliseconds. Default 5 min. */
  intervalMs: number;
}

/** Typed error codes for NatError. */
export type NatErrorCode =
  | 'mapping_failed'
  | 'router_unreachable'
  | 'ip_detection_failed'
  | 'ddns_provider_unknown'
  | 'ddns_credentials_missing'
  | 'ddns_update_failed'
  | 'secrets_unavailable'
  | 'storage_error'
  | 'invalid_config'
  /** A manual forward named a node id the host does not run. */
  | 'unknown_node';

/** Typed error carrying a stable `code` for HTTP mapping in the local-ui. */
export class NatError extends Error {
  readonly code: NatErrorCode;

  constructor(code: NatErrorCode, message: string) {
    super(message);
    this.name = 'NatError';
    this.code = code;
  }
}

/** Description of a configurable field on a DDNS provider. */
export interface DdnsConfigField {
  /** Field key (e.g. "token"). */
  key: string;
  /** Human-readable label (e.g. "DuckDNS token"). */
  label: string;
  /** True if the value is a credential that must be stored in the SecretsStore. */
  secret: boolean;
}

/** Summary of a DDNS provider for UI / CLI listing. */
export interface DdnsProviderInfo {
  id: string;
  displayName: string;
  configFields: ReadonlyArray<DdnsConfigField>;
}

/**
 * Typed HTTP handlers exposed to the local UI server for Fastify wiring.
 *
 * These take typed objects and either return typed results or throw a
 * `NatError` whose `.code` the error handler maps to an HTTP status code.
 */
export interface NatHandlers {
  getStatus(): Promise<NatStatusSnapshot>;
  testReachability(): Promise<NatStatusSnapshot>;
  listDdnsProviders(): Promise<DdnsProviderInfo[]>;
  putDdns(body: {
    providerId: string;
    hostname: string;
    config: Record<string, string>;
    externallyManaged?: boolean;
  }): Promise<NatStatusSnapshot>;
  putSettings(body: Partial<Omit<NatSettingsFile, 'version' | 'forwards'>>): Promise<NatStatusSnapshot>;
  putForward(nodeId: string, patch: ManualForwardPatch): Promise<NatStatusSnapshot>;
}
