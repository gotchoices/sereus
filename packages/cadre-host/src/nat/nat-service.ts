import debug from 'debug';

import { describeThrown, type PortReach, type PublicReach } from '@serfab/cadre-core';
import {
  NatError,
  type DdnsProviderInfo,
  type ManualForwardPatch,
  type NatDdnsStatus,
  type NatGatewayStatus,
  type NatHandlers,
  type NatSettingsFile,
  type NatStatusSnapshot,
  type NetworkMode,
  type NodeReachability,
  type NodeReportSource,
  type PortRoute,
  type TlsFrontKey,
} from './types.js';
import { NatStore } from './nat-store.js';
import { ExternalIpDetector, type ExternalIpResult } from './external-ip.js';
import {
  DEFAULT_LEASE_TTL_MS,
  GATEWAY_DISCOVERY_TIMEOUT_MS,
  UpnpPortMapper,
  type PortMapper,
} from './port-mapper.js';
import {
  NatMappingTable,
  PORT_KINDS,
  directRoute,
  manualRoute,
  noRoute,
  portsOf,
  type NatNodeSource,
  type NodeRoutes,
  type RouteSlot,
} from './nat-mapping-table.js';
import { evaluateHostReachability, evaluateNodeReachability } from './reachability.js';
import { DdnsUpdater } from './ddns/updater.js';
import { getProvider, listProviders } from './ddns/index.js';
import { buildPublicAddresses, isPublicIpv4, publicHost, routedPort, tlsFrontAddress } from './address-resolver.js';
import { TLS_FRONT_KEYS, TLS_FRONT_SHAPE, formatTlsFront, parseTlsFront, type TlsFront } from './tls-front.js';
import { effectiveNetworkMode, publicInterfaceAddress } from './network-mode.js';
import { createSecretsStore, ddnsAccount, type SecretsStore } from './secrets/index.js';
import { ReachWatch } from './reach-watch.js';

const log = debug('cadre:host:nat-service');

/**
 * How often the external IP is re-detected, and how often gateway discovery is
 * retried while UPnP is on and no router has answered.
 */
export const NAT_IP_REDETECT_INTERVAL_MS = 5 * 60_000;

/** Listener notified when the status snapshot changed in a way the UI should follow. */
export type NatChangeListener = (snapshot: NatStatusSnapshot) => void;

export interface NatServiceOptions {
  /** Cadre-host root directory (same one the orchestrator and the hosted-node store use). */
  rootDir: string;
  /** Where the hosted nodes and their ports come from. */
  nodeSource: NatNodeSource;
  /**
   * What each hosted node's own `/status` last said about itself — the strand port it bound
   * and the reach it holds. Absent, no strand port is mapped, none is reported, and no node
   * is told which of its ports are reachable.
   */
  nodeReports?: NodeReportSource;
  /**
   * Restart one node, answering whether it was actually restarted — the one remedy left for
   * a child this service cannot talk to, a `cadre-cli` older than `PUT /public-reach`
   * (`ReachWatch`). `false` means the node was left as it is, and the rule applies again on
   * a later pass. Absent, such a child keeps the reach it started with for as long as it runs.
   */
  restartNode?: (nodeId: string) => Promise<boolean>;
  /** Clock override for tests. */
  now?: () => Date;
  /** Fetch override for tests. */
  fetch?: typeof fetch;
  /** Test-only: stub the keytar/file-store. Default: createSecretsStore. */
  secretsStore?: SecretsStore;
  /** Test-only: stub the router. Default: `UpnpPortMapper`. */
  portMapper?: PortMapper;
  /** Test-only: stub the external-IP detector. */
  externalIpDetector?: ExternalIpDetector;
  /** Optional: re-use an existing NatStore (mostly for tests). */
  store?: NatStore;
  /** Lease TTL asked of the router. Default 1 h. */
  leaseTtlMs?: number;
  /** Test-only: stub the interface read behind `network: auto`. Default: `publicInterfaceAddress()`. */
  publicInterfaceAddress?: () => string | null;
}

/** The reach of a node cadre-host can make nothing reachable for — see {@link NatService.publicReachFor}. */
export function noPublicReach(): PublicReach {
  return { hosts: [], ports: {} };
}

/**
 * NatService — what the host knows about its own connectivity: the settings in
 * `nat.json`, router discovery, external-IP detection and the CGNAT flag,
 * dynamic DNS, the public addresses each node is reachable at, the status snapshot
 * the local UI and the CLI read, and the change notifications that follow a pass.
 *
 * The mapping table is not here: the two control ports and the one shared strand port of
 * every node the host runs, and the passes that map, renew and release them, live in
 * `nat-mapping-table.ts`. This file hands that table its inputs (the node
 * source, the router, the clock, the lease TTL, whether mappings are wanted at
 * all, the manual forwards, each node's own report of itself) and reads it back through
 * `listRoutes`, `routeFor` and `manualExternalPort`.
 *
 * Lifecycle:
 *   - `start()`: load settings, discover the router (bounded), detect the
 *     external IP, start DDNS, then start the mapping table, which maps the
 *     re-attached running nodes in the background so the management API comes
 *     up promptly.
 *   - `stop()`: clear timers only — mappings outlive the host process.
 *   - `getStatus()`: snapshot from cached state (cheap).
 *   - `publicAddressesFor(nodeId, ports)`: a node's public multiaddrs, also
 *     from cached state, predicting the identity mapping for a port that has
 *     no route yet.
 *   - `publicReachFor(nodeId, ports, strandWsPort)`: where one node should say it is
 *     reachable — the machine's port-less hosts plus which of that node's own ports
 *     work, under which outside number and behind which TLS front. Handed to a node at
 *     spawn and written into it while it runs (`ReachWatch`), after every pass and every
 *     settings write.
 *
 * The 5-minute probe is this file's own trigger: it re-reads the interfaces,
 * searches again for a router that had not answered, and re-detects the
 * external IP. Work that must not interleave with a mapping pass — gateway
 * discovery, a network-mode re-read — runs inside `NatMappingTable.run`, the
 * one promise tail every pass is serialized on.
 *
 * NOTE: this file holds the settings/DDNS glue and the status assembly together
 * (about 900 lines; the mapping table lives in `nat-mapping-table.ts` and the
 * correction of a running node in `reach-watch.ts` for that reason).
 */
export class NatService {
  private readonly nodeSource: NatNodeSource;
  private readonly nodeReports: NodeReportSource | null;
  private readonly store: NatStore;
  private readonly nowFn: () => Date;
  private readonly fetchImpl: typeof fetch;
  private readonly portMapper: PortMapper;
  private readonly secretsRootDir: string;

  private secretsStore: SecretsStore | null;
  /** Caller-supplied detector — used as-is when present (skips the router-probe stitch). */
  private readonly injectedDetector: ExternalIpDetector | null;
  private detector: ExternalIpDetector | null = null;
  private ddnsUpdater: DdnsUpdater | null = null;

  private currentSettings: NatSettingsFile;
  private gateway: NatGatewayStatus = { found: false, lanAddress: null, routerExternalIp: null, lastError: null };
  /** The public IPv4 an interface holds (`publicInterfaceAddress`), re-read at start and on every probe. */
  private publicInterfaceIp: string | null = null;
  private readonly readInterfaces: () => string | null;
  private latestIp: ExternalIpResult | null = null;
  private lastTestedAt: Date | null = null;
  private readonly table: NatMappingTable;

  private started = false;
  private probeTimer: NodeJS.Timeout | null = null;
  /** Unsubscribe from {@link NatServiceOptions.nodeReports}; null while not started. */
  private nodeReportsUnsubscribe: (() => void) | null = null;

  private readonly changeListeners = new Set<NatChangeListener>();
  private lastSignature: string | null = null;
  private readonly reachWatch: ReachWatch;

  constructor(opts: NatServiceOptions) {
    this.nodeSource = opts.nodeSource;
    this.nodeReports = opts.nodeReports ?? null;
    this.store = opts.store ?? new NatStore(opts.rootDir);
    this.nowFn = opts.now ?? (() => new Date());
    this.fetchImpl = opts.fetch ?? fetch;
    this.portMapper = opts.portMapper ?? new UpnpPortMapper();
    this.secretsStore = opts.secretsStore ?? null;
    this.injectedDetector = opts.externalIpDetector ?? null;
    this.secretsRootDir = opts.rootDir;
    this.readInterfaces = opts.publicInterfaceAddress ?? (() => publicInterfaceAddress());
    this.currentSettings = this.store.load();
    this.reachWatch = new ReachWatch({
      send: (nodeId, reach) => this.nodeSource.putPublicReach(nodeId, reach),
      reread: (nodeId) => { this.nodeReports?.reread(nodeId); },
      restart: opts.restartNode ?? (() => Promise.resolve(false)),
    });
    this.table = new NatMappingTable({
      nodeSource: this.nodeSource,
      ...(this.nodeReports ? { nodeReports: this.nodeReports } : {}),
      portMapper: this.portMapper,
      now: this.nowFn,
      leaseTtlMs: opts.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS,
      policy: () => ({
        upnpInUse: this.usesUpnp(),
        gatewayFound: this.gateway.found,
        directMode: this.networkMode() === 'public',
        strandRangeForwarded: this.currentSettings.strandRangeForwarded,
      }),
      manualForward: (nodeId, kind) => this.currentSettings.forwards[nodeId]?.[kind],
      onNodesListed: (listed) => { this.forgetForwardsOfMissingNodes(listed); },
      onPassComplete: () => { this.publish(); },
    });
  }

  // --- lifecycle ---

  /**
   * Discover the router and detect the external IP (both awaited, both
   * bounded), start DDNS, then start the mapping table, whose first pass maps
   * the re-attached running nodes in the background. Idempotent.
   */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    if (!this.secretsStore) {
      this.secretsStore = await createSecretsStore(this.secretsRootDir);
    }
    this.publicInterfaceIp = this.readInterfaces();
    log('network mode %s (setting %s, public interface address %s)', this.networkMode(), this.currentSettings.network, this.publicInterfaceIp ?? 'none');
    if (this.usesUpnp()) await this.discoverGateway();
    await this.detectIp();

    this.ddnsUpdater = new DdnsUpdater({
      settings: this.currentSettings.ddns,
      secrets: this.secretsStore,
      getExternalIp: () => this.detectedIp(),
      fetch: this.fetchImpl,
      now: this.nowFn,
    });
    await this.ddnsUpdater.start();

    this.probeTimer = setInterval(() => {
      void this.redetect().catch((err) => { log('probe pass failed: %s', describeThrown(err)); });
    }, NAT_IP_REDETECT_INTERVAL_MS);
    this.probeTimer.unref();

    // A node that has just reported the port it bound must not wait for the backstop
    // timer to have it opened, and one that has just reported a reach must not wait for it
    // to be corrected; subscribed before the first pass, so no report is missed.
    this.nodeReportsUnsubscribe = this.nodeReports?.subscribe(() => {
      void this.reconcile().catch((err) => { log('node-report pass failed: %s', describeThrown(err)); });
    }) ?? null;

    // Last, so the table's first pass has a router and an external IP to work from.
    this.table.start();
  }

  /**
   * Clear timers and release client resources. Idempotent.
   *
   * NOTE: deliberately unmaps nothing. Hosted children are detached and keep
   * running across a host restart (an update restart included), so their
   * mappings must outlive this process; they expire on their own within the
   * lease TTL if the host stays down, and the next `start()` re-maps the
   * re-attached nodes (re-mapping the same internal port is idempotent on the
   * router).
   */
  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.table.stop();
    this.nodeReportsUnsubscribe?.();
    this.nodeReportsUnsubscribe = null;
    if (this.probeTimer) clearInterval(this.probeTimer);
    this.probeTimer = null;
    try {
      this.ddnsUpdater?.stop();
    } catch (err) {
      log('ddns stop failed: %s', describeThrown(err));
    }
    this.ddnsUpdater = null;
    try {
      await this.portMapper.stop();
    } catch (err) {
      log('port mapper stop failed: %s', describeThrown(err));
    }
  }

  // --- reads ---

  /** Cheap read of the current snapshot. */
  getStatus(): NatStatusSnapshot {
    const cgnatDetected = this.cgnatDetected();
    const nodes = this.table.listRoutes().map((routes) => this.describeNode(routes, cgnatDetected));
    return {
      network: { setting: this.currentSettings.network, mode: this.networkMode(), publicInterfaceIp: this.publicInterfaceIp },
      upnpEnabled: this.currentSettings.upnpEnabled,
      gateway: { ...this.gateway, routerExternalIp: this.latestIp?.routerIp ?? null },
      externalIp: this.detectedIp(),
      externalIpDetectedAt: this.latestIp?.detectedAt.toISOString() ?? null,
      cgnatDetected,
      directReachability: evaluateHostReachability(nodes, cgnatDetected),
      lastTestedAt: this.lastTestedAt?.toISOString() ?? null,
      strandRange: this.nodeSource.strandPortRange(),
      strandRangeForwarded: this.currentSettings.strandRangeForwarded,
      ddns: this.ddnsStatus(),
      nodes,
    };
  }

  /** Current settings (cheap read; for handlers to surface to UI). */
  getSettings(): NatSettingsFile {
    return this.currentSettings;
  }

  /**
   * The public multiaddrs for a node, from cached state. A port with no route
   * yet is predicted to land on the identity mapping when UPnP is enabled and
   * a gateway was discovered — callers ask at spawn time, before the mapping
   * for a brand-new node exists. A port whose mapping attempt failed is not
   * predicted. The control port's TLS front comes last, when one is declared.
   */
  publicAddressesFor(nodeId: string, ports: { p2p: number; ws?: number }): string[] {
    const pair = portsOf(ports);
    const tcp = this.routeOrPrediction(nodeId, 'tcp', pair.tcp);
    const ws = pair.ws === null ? null : this.routeOrPrediction(nodeId, 'ws', pair.ws);
    return this.addressesFor(nodeId, tcp, ws);
  }

  /**
   * Where ONE node should say it is reachable from outside: the port-less hosts this machine
   * answers at, plus the outside port number each of that node's three ports is reached at —
   * its two control ports and its one shared strand WebSocket port — and the TLS fronts the
   * operator declared for the two WebSocket ones. Every node inside the child expands those
   * hosts against the port it bound itself and keeps only the ports the map names, so nothing
   * is advertised on a port that nothing outside leads to.
   *
   * Read from cached state, as {@link publicAddressesFor} is, so a spawn and a running node
   * are answered the same way. A port with no route yet is predicted; one whose mapping
   * failed, and one the node reported differently from its assignment, is not
   * ({@link routeOrPrediction}).
   *
   * Canonical shape: `hosts` is filled only when some port has an outside number, and a port
   * has one only when there is a host to reach it at. A TLS front needs neither, since it
   * names its own host. The map is empty rather than absent when nothing is reachable,
   * because an absent map means "no restriction" to `@serfab/cadre-core` and a node
   * cadre-host runs is always told exactly which of its ports work.
   */
  publicReachFor(nodeId: string, ports: { p2p: number; ws?: number }, strandWsPort?: number): PublicReach {
    const host = publicHost({
      ddnsHostname: this.currentSettings.ddns.hostname,
      externalIp: this.publicIpv4(),
    });
    const reachable = this.reachablePortsOf(nodeId, ports, strandWsPort, host !== null);
    const hostReachesOne = Object.values(reachable).some((entry) => typeof entry === 'number' || entry.port !== undefined);
    return { hosts: host !== null && hostReachesOne ? [host] : [], ports: reachable };
  }

  /**
   * One node's bound ports that something outside leads to, each with the number it is
   * reached at (none without a known host) and its TLS front. The rule for the number is
   * `routedPort`'s, the same one {@link publicAddressesFor} builds its addresses with, so the
   * two cannot disagree about a port.
   *
   * The strand port has one difference: under a detected carrier-grade NAT its number never
   * counts, not even the `manual` route a declared strand range produces. A per-node
   * statement — a forward, or either TLS front — IS believed there, because the detection can
   * misfire and a proxy may run on another machine; believing a declared range would cost
   * every strand node of every node a dead address whenever the detection is right, which is
   * the usual case (`docs/hosting/cadre-host-nat.md` → "Limits and accepted tradeoffs").
   */
  private reachablePortsOf(
    nodeId: string,
    ports: { p2p: number; ws?: number },
    strandWsPort: number | undefined,
    hostKnown: boolean,
  ): Record<number, number | PortReach> {
    const cgnatDetected = this.cgnatDetected();
    const pair = portsOf(ports);
    const outsideNumber = (internalPort: number, slot: RouteSlot): number | null =>
      routedPort(this.routeOrPrediction(nodeId, slot, internalPort), cgnatDetected);
    const out: Record<number, number | PortReach> = {};
    const keep = (internalPort: number, external: number | null, front: TlsFront | null): void => {
      const entry = portReachOf(external, front);
      if (entry !== null) out[internalPort] = entry;
    };
    keep(pair.tcp, hostKnown ? outsideNumber(pair.tcp, 'tcp') : null, null);
    if (pair.ws !== null) {
      keep(pair.ws, hostKnown ? outsideNumber(pair.ws, 'ws') : null, this.tlsFrontOf(nodeId, 'wsTls'));
    }
    if (strandWsPort !== undefined) {
      const external = hostKnown && !cgnatDetected ? outsideNumber(strandWsPort, 'strand') : null;
      keep(strandWsPort, external, this.tlsFrontOf(nodeId, 'strandTls'));
    }
    return out;
  }

  /** The TLS front declared for one of a node's WebSocket ports, or null. */
  private tlsFrontOf(nodeId: string, key: TlsFrontKey): TlsFront | null {
    return parseTlsFront(this.currentSettings.forwards[nodeId]?.[key]);
  }

  /**
   * Register a listener fired whenever a node's routes, the gateway, the
   * external IP, the CGNAT flag, the UPnP toggle or the DDNS settings change.
   * Returns an unsubscribe fn.
   */
  onChange(listener: NatChangeListener): () => void {
    this.changeListeners.add(listener);
    return () => { this.changeListeners.delete(listener); };
  }

  /** List available DDNS providers (UI listing for configuration). */
  listDdnsProviders(): DdnsProviderInfo[] {
    return listProviders().map((p) => ({
      id: p.id,
      displayName: p.displayName,
      configFields: p.configFields,
    }));
  }

  // --- passes (public so tests and `testReachability` can drive them) ---

  /**
   * One reconcile pass against the node source: map running nodes, release
   * nodes stopped past the grace, forget terminated ones. Serialized against
   * every other pass, so a caller may get a queued pass rather than an
   * immediate one.
   */
  reconcile(): Promise<void> {
    return this.table.run((pass) => pass.reconcile({ mapMissing: true }));
  }

  /**
   * One renewal pass: re-request every UPnP-eligible mapping of every running
   * node, failed ones included. Each renewal is isolated; one failure does not
   * stop the pass. A router that answers with another external port updates
   * the route.
   */
  renewMappings(): Promise<void> {
    return this.table.run((pass) => pass.renew());
  }

  /**
   * The 5-minute probe pass: re-read the interfaces and re-route every node when
   * the mode `auto` lands on changes; while UPnP is in use and no router has
   * answered, search again and map the running nodes as soon as one does — a
   * host that boots before its network, or a router that comes up later, is
   * found here rather than at the next restart; then re-detect the external IP.
   */
  async redetect(): Promise<void> {
    await this.table.run(async (pass) => {
      const modeChanged = this.refreshNetworkMode();
      const gatewayWasFound = this.gateway.found;
      if (this.usesUpnp() && !gatewayWasFound) await this.discoverGateway();
      if (modeChanged || (!gatewayWasFound && this.gateway.found)) await pass.reconcile({ mapMissing: true });
    });
    await this.detectIp();
    this.publish();
  }

  // --- writes ---

  /** Re-discover the router if needed, re-map everything, re-detect the IP, then return a fresh snapshot. */
  async testReachability(): Promise<NatStatusSnapshot> {
    await this.table.run(async (pass) => {
      this.refreshNetworkMode();
      if (this.usesUpnp() && !this.gateway.found) await this.discoverGateway();
      await pass.reconcile({ mapMissing: false });
      await pass.renew();
    });
    await this.detectIp();
    this.lastTestedAt = this.nowFn();
    if (this.ddnsUpdater) {
      await this.ddnsUpdater.forceUpdate().catch((err) => log('ddns forceUpdate err: %s', describeThrown(err)));
    }
    this.publish();
    return this.getStatus();
  }

  /** Replace settings; persists to disk and reconfigures the runtime. */
  async putSettings(patch: Partial<Omit<NatSettingsFile, 'version' | 'forwards'>>): Promise<NatStatusSnapshot> {
    const next = this.store.update(patch);
    const wasUsingUpnp = this.usesUpnp();
    const modeBefore = this.networkMode();
    const strandForwardedBefore = this.currentSettings.strandRangeForwarded;
    const ddnsChanged =
      next.ddns.providerId !== this.currentSettings.ddns.providerId ||
      next.ddns.hostname !== this.currentSettings.ddns.hostname ||
      next.ddns.externallyManaged !== this.currentSettings.ddns.externallyManaged ||
      next.ddns.intervalMs !== this.currentSettings.ddns.intervalMs;
    this.currentSettings = next;

    if (this.started) {
      if (ddnsChanged && this.ddnsUpdater) {
        await this.ddnsUpdater.updateSettings(next.ddns);
      }
      // Either change re-routes every node, but only the first can bring UPnP into use, and
      // searching for a router costs the caller the 10 s discovery listen. A declared strand
      // range needs no router at all — it is commonly declared *because* none answered — so
      // its own arm never pays for a search.
      const upnpOrModeMoved = this.usesUpnp() !== wasUsingUpnp || this.networkMode() !== modeBefore;
      const strandForwardMoved = next.strandRangeForwarded !== strandForwardedBefore;
      if (upnpOrModeMoved || strandForwardMoved) {
        // UPnP coming into use (turned on, or leaving public mode) with no gateway known yet:
        // look for one before the pass, so the pass can map. Going out of use: the pass
        // releases every `upnp` route and keeps the manual ones; public mode adds `direct` ones.
        // A declared strand range turns every strand port into a `manual` route and releases
        // its UPnP mapping; withdrawing the declaration asks the router for them again.
        // Without the pass the snapshot this call returns — what the CLI and the Connectivity
        // page print right after the save — would show the routes the old settings produced.
        await this.table.run(async (pass) => {
          if (upnpOrModeMoved && this.usesUpnp() && !this.gateway.found) await this.discoverGateway();
          await pass.reconcile({ mapMissing: true });
        });
      }
    }
    this.publish();
    return this.getStatus();
  }

  /**
   * Set DDNS configuration and persist secret values into the SecretsStore.
   * Throws if the provider is unknown or required secrets are missing.
   */
  async putDdns(body: {
    providerId: string;
    hostname: string;
    config: Record<string, string>;
    externallyManaged?: boolean;
  }): Promise<NatStatusSnapshot> {
    if (!body || typeof body.providerId !== 'string' || typeof body.hostname !== 'string') {
      throw new NatError('invalid_config', 'providerId and hostname are required');
    }
    const provider = getProvider(body.providerId);
    if (!this.secretsStore) {
      throw new NatError('secrets_unavailable', 'secrets store not initialised; call start() first');
    }

    for (const field of provider.configFields) {
      if (!field.secret) continue;
      const value = body.config[field.key];
      if (typeof value !== 'string' || value.length === 0) {
        throw new NatError(
          'ddns_credentials_missing',
          `Missing value for required secret field "${field.key}" of provider "${provider.id}"`,
        );
      }
      await this.secretsStore.set(ddnsAccount(provider.id, field.key), value);
    }

    const externallyManaged = body.externallyManaged ?? false;
    return await this.putSettings({
      ddns: {
        providerId: provider.id,
        hostname: provider.qualifyHostname(body.hostname),
        externallyManaged,
        intervalMs: this.currentSettings.ddns.intervalMs,
      },
    });
  }

  /**
   * Record the external ports the user forwarded by hand for one node, and the
   * TLS fronts they run for it (`null` clears a value). A port that became
   * manual releases its UPnP mapping; a port whose entry was cleared is
   * re-requested over UPnP. A front is added to whatever else leads to its port.
   */
  async putForward(nodeId: string, patch: ManualForwardPatch): Promise<NatStatusSnapshot> {
    const checked = checkedForwardPatch(patch);
    if (!this.nodeSource.listNodes().some((n) => n.id === nodeId)) {
      throw new NatError('unknown_node', `no hosted node with id "${nodeId}"`);
    }
    if (checked.wsTls) this.refuseSharedControlFront(nodeId, checked.wsTls);
    this.currentSettings = this.store.setForward(nodeId, checked);
    if (this.started) await this.reconcile();
    this.publish();
    return this.getStatus();
  }

  /**
   * Every control connection uses the path `/`, so a proxy answering one name and port for
   * two nodes cannot tell them apart, and one of the two would announce an address that
   * leads to the other. Strand paths carry a peer id, so `strandTls` may be shared.
   */
  private refuseSharedControlFront(nodeId: string, wsTls: string): void {
    const holder = this.nodeSource.listNodes()
      .find((n) => n.id !== nodeId && this.currentSettings.forwards[n.id]?.wsTls === wsTls);
    if (!holder) return;
    throw new NatError(
      'invalid_config',
      `wsTls ${wsTls} is already declared for node ${holder.id}. Every node's control connection uses the path "/", `
      + 'so a proxy cannot tell two nodes apart at one name and port; give this node another name or port',
    );
  }

  /**
   * Every reconcile pass reports which nodes exist; a forward recorded for one
   * that does not was left behind by a terminated node (`removeContainer`),
   * here or while the host was down.
   */
  private forgetForwardsOfMissingNodes(listed: ReadonlySet<string>): void {
    for (const nodeId of Object.keys(this.currentSettings.forwards)) {
      if (listed.has(nodeId)) continue;
      this.currentSettings = this.store.deleteForward(nodeId);
    }
  }

  // --- gateway / external IP ---

  private async discoverGateway(): Promise<void> {
    try {
      const info = await this.portMapper.discover();
      this.gateway = info
        ? { found: true, lanAddress: info.lanAddress, routerExternalIp: null, lastError: null }
        : {
            found: false,
            lanAddress: null,
            routerExternalIp: null,
            lastError: `no UPnP gateway answered within ${GATEWAY_DISCOVERY_TIMEOUT_MS / 1000} s`,
          };
    } catch (err) {
      this.gateway = { found: false, lanAddress: null, routerExternalIp: null, lastError: describeThrown(err) };
    }
    if (!this.gateway.found) log('gateway discovery: %s', this.gateway.lastError);
  }

  /**
   * Detect the external IP. A detection that finds nothing (or throws), or that
   * lost the public echo the previous one had, keeps the previous result: one
   * failed probe must not drop every node's public address, and a router-only
   * answer must not flip the CGNAT flag the two probes had agreed on.
   */
  private async detectIp(): Promise<void> {
    try {
      const result = await this.ipDetector().detect();
      if (this.knowsLessThanPrevious(result)) {
        log('external IP detection found less than before; keeping the previous result');
        return;
      }
      this.latestIp = result;
    } catch (err) {
      log('detectIp failed: %s', describeThrown(err));
    }
  }

  private knowsLessThanPrevious(result: ExternalIpResult): boolean {
    if (result.publicIp === null && result.routerIp === null) return true;
    return result.publicIp === null && this.latestIp?.publicIp != null;
  }

  private ipDetector(): ExternalIpDetector {
    if (this.injectedDetector) return this.injectedDetector;
    this.detector ??= new ExternalIpDetector({
      fetch: this.fetchImpl,
      now: this.nowFn,
      routerProbe: async () => (this.gateway.found ? await this.portMapper.externalIp() : null),
    });
    return this.detector;
  }

  /** The detected external IP for display and DDNS: the public probe's, else the router's. */
  private detectedIp(): string | null {
    return this.latestIp?.publicIp ?? this.latestIp?.routerIp ?? null;
  }

  /** The IP used in `/ip4/` addresses: only a public IPv4 counts. Public mode prefers the interface's own. */
  private publicIpv4(): string | null {
    if (this.networkMode() === 'public' && this.publicInterfaceIp) return this.publicInterfaceIp;
    const ip = this.detectedIp();
    return ip && isPublicIpv4(ip) ? ip : null;
  }

  /**
   * Re-read the interfaces (a VPS gains an address, a laptop moves networks); true when that
   * changed the mode in effect, so the caller re-routes every node in the same pass.
   */
  private refreshNetworkMode(): boolean {
    const modeBefore = this.networkMode();
    this.publicInterfaceIp = this.readInterfaces();
    const changed = this.networkMode() !== modeBefore;
    if (changed) log('network mode changed to %s (public interface address %s)', this.networkMode(), this.publicInterfaceIp ?? 'none');
    return changed;
  }

  /** The mode in effect: the `network` setting, or what `auto` reads from the interfaces. */
  private networkMode(): NetworkMode {
    return effectiveNetworkMode(this.currentSettings.network, this.publicInterfaceIp);
  }

  /** UPnP is asked for nothing in public mode: there is no router to ask. */
  private usesUpnp(): boolean {
    return this.currentSettings.upnpEnabled && this.networkMode() === 'lan';
  }

  /** An interface holding the public address rules out carrier-grade NAT, whatever the probes say. */
  private cgnatDetected(): boolean {
    return this.networkMode() === 'public' ? false : this.latestIp?.cgnat ?? false;
  }

  // --- status assembly ---

  private describeNode(routes: NodeRoutes, cgnatDetected: boolean): NodeReachability {
    const { tcp, ws, strandWsPort, strandWsPortAssigned, strandWsPortConfirmed } = routes;
    const { wsTls = null, strandTls = null } = this.currentSettings.forwards[routes.nodeId] ?? {};
    const { verdict, reason } = evaluateNodeReachability({
      tcp,
      ws,
      strandWsPort,
      strandWsPortAssigned,
      strandWsPortConfirmed,
      wsTls,
      strandTls,
      strandRange: this.nodeSource.strandPortRange(),
      hostKnown: this.hostKnown(),
      cgnatDetected,
      upnpEnabled: this.usesUpnp(),
      gatewayFound: this.gateway.found,
      lanAddress: this.gateway.lanAddress,
    });
    return {
      nodeId: routes.nodeId,
      running: routes.running,
      verdict,
      reason,
      tcp,
      ws,
      strandWsPort,
      strandWsPortAssigned,
      wsTls,
      strandTls,
      publicAddrs: this.addressesFor(routes.nodeId, tcp, ws),
    };
  }

  private hostKnown(): boolean {
    return this.currentSettings.ddns.hostname !== null || this.publicIpv4() !== null;
  }

  private addressesFor(nodeId: string, tcp: PortRoute, ws: PortRoute | null): string[] {
    return buildPublicAddresses({
      ddnsHostname: this.currentSettings.ddns.hostname,
      externalIp: this.publicIpv4(),
      cgnatDetected: this.cgnatDetected(),
      tcp,
      ws,
      wsTls: this.tlsFrontOf(nodeId, 'wsTls'),
    });
  }

  /**
   * The route one of a node's ports holds, or the one it will most likely get when the table
   * has none for it yet — which is the case at every spawn, before the node exists to be
   * mapped. A port whose last attempt recorded a failure, and a strand port whose row holds
   * the node's own disagreement with its assignment, keeps that route rather than being
   * predicted: both are reasons to advertise nothing.
   */
  private routeOrPrediction(nodeId: string, slot: RouteSlot, internalPort: number): PortRoute {
    const forward = this.table.manualExternalPort(nodeId, slot, internalPort);
    if (forward !== undefined) return manualRoute(internalPort, forward);
    if (this.networkMode() === 'public') return directRoute(internalPort);
    const held = this.table.routeFor(nodeId, slot, internalPort);
    if (held && (held.source !== null || held.error !== null)) return held;
    if (this.usesUpnp() && this.gateway.found) {
      return { internalPort, externalPort: internalPort, source: 'upnp', leaseExpiresAt: null, error: null };
    }
    return noRoute(internalPort);
  }

  private ddnsStatus(): NatDdnsStatus {
    return this.ddnsUpdater?.getStatus() ?? {
      providerId: this.currentSettings.ddns.providerId,
      hostname: this.currentSettings.ddns.hostname,
      externallyManaged: this.currentSettings.ddns.externallyManaged,
      lastUpdateAt: null,
      lastUpdateOk: null,
      lastError: null,
    };
  }

  // --- change notification ---

  /**
   * The end of every pass and every settings write: tell the change listeners when the
   * snapshot moved, then bring every running node's idea of where it is reachable back in
   * line by writing the current reach into the child. Running the check here rather than
   * only on a change is what lets a difference found while a request was already in flight
   * settle on the next pass.
   */
  private publish(): void {
    this.notifyIfChanged();
    if (!this.started) return;
    this.reachWatch.check(
      this.nodeSource.listNodes(),
      (node) => this.publicReachFor(node.id, node.ports, node.strandWsPort),
      (nodeId) => this.nodeReports?.get(nodeId),
    );
  }

  /** Fire the change listeners when the snapshot differs (timestamps aside) from the last one they saw. */
  private notifyIfChanged(): void {
    const snapshot = this.getStatus();
    const signature = signatureOf(snapshot);
    if (signature === this.lastSignature) return;
    this.lastSignature = signature;
    for (const listener of this.changeListeners) {
      try {
        listener(snapshot);
      } catch (err) {
        log('change listener threw: %s', describeThrown(err));
      }
    }
  }
}

/** The snapshot minus the fields that move on their own (timestamps, lease expiry). */
function signatureOf(s: NatStatusSnapshot): string {
  return JSON.stringify({
    upnpEnabled: s.upnpEnabled,
    gateway: s.gateway,
    externalIp: s.externalIp,
    cgnatDetected: s.cgnatDetected,
    directReachability: s.directReachability,
    strandRangeForwarded: s.strandRangeForwarded,
    ddns: { providerId: s.ddns.providerId, hostname: s.ddns.hostname, externallyManaged: s.ddns.externallyManaged },
    nodes: s.nodes.map((n) => ({
      nodeId: n.nodeId,
      running: n.running,
      verdict: n.verdict,
      tcp: routeSignature(n.tcp),
      ws: n.ws ? routeSignature(n.ws) : null,
      strandWsPort: n.strandWsPort ? routeSignature(n.strandWsPort) : null,
      strandWsPortAssigned: n.strandWsPortAssigned,
      wsTls: n.wsTls,
      strandTls: n.strandTls,
      publicAddrs: n.publicAddrs,
    })),
  });
}

function routeSignature(r: PortRoute): Omit<PortRoute, 'leaseExpiresAt'> {
  return { internalPort: r.internalPort, externalPort: r.externalPort, source: r.source, error: r.error };
}

/** One port's entry in a reach: a bare number without a front, null when nothing leads to the port. */
function portReachOf(external: number | null, front: TlsFront | null): number | PortReach | null {
  if (front === null) return external;
  return { ...(external !== null && { port: external }), tls: [tlsFrontAddress(front)] };
}

/** `patch`, refused unless every value is acceptable, with its TLS fronts in their stored spelling. */
function checkedForwardPatch(patch: ManualForwardPatch): ManualForwardPatch {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new NatError('invalid_config', 'a forward patch must be an object with any of tcp, ws, wsTls and strandTls');
  }
  for (const kind of PORT_KINDS) {
    const value = patch[kind];
    if (value === undefined || value === null) continue;
    if (!Number.isInteger(value) || value < 1 || value > 65535) {
      throw new NatError('invalid_config', `${kind} must be an integer 1-65535 or null, got ${String(value)}`);
    }
  }
  const checked = { ...patch };
  for (const key of TLS_FRONT_KEYS) {
    const value = patch[key];
    if (value === undefined || value === null) continue;
    const front = parseTlsFront(value);
    if (!front) throw new NatError('invalid_config', `${key} must be ${TLS_FRONT_SHAPE}, or null, got ${JSON.stringify(value)}`);
    checked[key] = formatTlsFront(front);
  }
  return checked;
}

/**
 * Wrap a NatService into the typed handler shape consumed by the local UI
 * server. Same shape as `createUpdateHandlers`.
 */
export function createNatHandlers(service: NatService): NatHandlers {
  return {
    async getStatus() { return service.getStatus(); },
    async testReachability() { return await service.testReachability(); },
    async listDdnsProviders() { return service.listDdnsProviders(); },
    async putDdns(body) { return await service.putDdns(body); },
    async putSettings(body) { return await service.putSettings(body); },
    async putForward(nodeId, patch) { return await service.putForward(nodeId, patch); },
  };
}
