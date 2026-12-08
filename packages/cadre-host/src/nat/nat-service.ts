import debug from 'debug';

import { describeThrown } from '@serfab/cadre-core';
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
  type PortKind,
  type PortRoute,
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
  type StrandPortSource,
} from './nat-mapping-table.js';
import { evaluateHostReachability, evaluateNodeReachability } from './reachability.js';
import { DdnsUpdater } from './ddns/updater.js';
import { getProvider, listProviders } from './ddns/index.js';
import { buildPublicAddresses, isPublicIpv4, publicHost } from './address-resolver.js';
import { effectiveNetworkMode, publicInterfaceAddress } from './network-mode.js';
import { createSecretsStore, ddnsAccount, type SecretsStore } from './secrets/index.js';
import { AddressWatch, type NodeAddressesStaleListener } from './address-watch.js';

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
   * The shared strand WebSocket port each hosted node has bound, as its own `/status` last
   * reported it. Absent, no strand port is mapped and none is reported.
   */
  strandPorts?: StrandPortSource;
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

/**
 * NatService — what the host knows about its own connectivity: the settings in
 * `nat.json`, router discovery, external-IP detection and the CGNAT flag,
 * dynamic DNS, the public addresses a node announces, the status snapshot the
 * local UI and the CLI read, and the change notifications that follow a pass.
 *
 * The mapping table is not here: the two control ports and the one shared strand port of
 * every node the host runs, and the passes that map, renew and release them, live in
 * `nat-mapping-table.ts`. This file hands that table its inputs (the node
 * source, the router, the clock, the lease TTL, whether mappings are wanted at
 * all, the manual forwards, each node's own report of the strand port it bound) and reads
 * it back through `listRoutes` and `routeFor`.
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
 *   - `publicHosts()`: the port-less hosts the machine is reachable at, which
 *     every node a child runs expands against its own bound ports.
 *   - `onNodeAddressesStale(listener)`: asked to restart a running node whose
 *     announced addresses no longer match `publicAddressesFor`, or whose declared
 *     hosts no longer match `publicHosts`, checked after every pass and every
 *     settings write (see `AddressWatch`).
 *
 * The 5-minute probe is this file's own trigger: it re-reads the interfaces,
 * searches again for a router that had not answered, and re-detects the
 * external IP. Work that must not interleave with a mapping pass — gateway
 * discovery, a network-mode re-read — runs inside `NatMappingTable.run`, the
 * one promise tail every pass is serialized on.
 *
 * NOTE: this file holds the settings/DDNS glue and the status assembly together
 * (about 800 lines; the mapping table lives in `nat-mapping-table.ts` and the
 * stale-address check in `address-watch.ts` for that reason).
 */
export class NatService {
  private readonly nodeSource: NatNodeSource;
  private readonly strandPorts: StrandPortSource | null;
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
  /** Unsubscribe from {@link NatServiceOptions.strandPorts}; null while not started. */
  private strandPortsUnsubscribe: (() => void) | null = null;

  private readonly changeListeners = new Set<NatChangeListener>();
  private lastSignature: string | null = null;
  private readonly addressWatch: AddressWatch;

  constructor(opts: NatServiceOptions) {
    this.nodeSource = opts.nodeSource;
    this.strandPorts = opts.strandPorts ?? null;
    this.store = opts.store ?? new NatStore(opts.rootDir);
    this.nowFn = opts.now ?? (() => new Date());
    this.fetchImpl = opts.fetch ?? fetch;
    this.portMapper = opts.portMapper ?? new UpnpPortMapper();
    this.secretsStore = opts.secretsStore ?? null;
    this.injectedDetector = opts.externalIpDetector ?? null;
    this.secretsRootDir = opts.rootDir;
    this.readInterfaces = opts.publicInterfaceAddress ?? (() => publicInterfaceAddress());
    this.currentSettings = this.store.load();
    this.addressWatch = new AddressWatch(() => this.nowFn().getTime());
    this.table = new NatMappingTable({
      nodeSource: this.nodeSource,
      ...(this.strandPorts ? { strandPorts: this.strandPorts } : {}),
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
    // timer to have it opened; subscribed before the first pass, so no report is missed.
    this.strandPortsUnsubscribe = this.strandPorts?.subscribe(() => {
      void this.reconcile().catch((err) => { log('strand-port pass failed: %s', describeThrown(err)); });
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
    this.strandPortsUnsubscribe?.();
    this.strandPortsUnsubscribe = null;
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
   * predicted.
   */
  publicAddressesFor(nodeId: string, ports: { p2p: number; ws?: number }): string[] {
    const pair = portsOf(ports);
    const tcp = this.routeOrPrediction(nodeId, 'tcp', pair.tcp);
    const ws = pair.ws === null ? null : this.routeOrPrediction(nodeId, 'ws', pair.ws);
    return this.addressesFor(tcp, ws);
  }

  /**
   * The hosts this MACHINE is reachable at, as port-less multiaddr prefixes — the
   * `network.publicHosts` a child is started with, which every node it runs (its strand
   * nodes included) expands against the ports it bound itself. Empty when there is no host
   * to declare, or no route to the strand ports a declared host would be expanded against
   * (`docs/hosting/cadre-host-nat.md` → "What each network mode makes joinable").
   *
   * NOTE: a declared host costs two addresses that fail to dial, both of them unavoidable
   * without a channel from here into each node's own address derivation, and both of them
   * failed dials rather than wrong behaviour (ticket
   * `cadre-host-tells-each-node-which-strand-ports-are-reachable`):
   *   - A strand node expands the host against EVERY port it bound, so it publishes one
   *     entry on its own unmapped TCP port beside the working shared-port one.
   *   - The control node expands it too, producing an entry on its INTERNAL control port,
   *     which is wrong whenever the router translated that port. The correct external
   *     address is published beside it as `CADRE_APPEND_ANNOUNCE_ADDRS`.
   */
  publicHosts(): string[] {
    if (!this.declaresHost()) return [];
    const host = publicHost({
      ddnsHostname: this.currentSettings.ddns.hostname,
      externalIp: this.publicIpv4(),
    });
    return host === null ? [] : [host];
  }

  /**
   * Whether this machine declares a port-less host at all. In `public` mode always: every
   * port is reached at its own number. In `lan` mode only when the strand ports a node
   * would expand the host against are actually reachable — UPnP found a router, or the
   * operator declared the strand range forwarded — and not behind carrier-grade NAT,
   * where the external address and any dynamic-DNS name pointing at it reach the carrier
   * rather than this machine and a relay is the only route (ticket
   * `feat-cadre-host-children-reserve-on-a-relay`).
   *
   * NOTE: the CGNAT check outranks `strandRangeForwarded`, unlike the per-node forwards,
   * which are believed under a detected CGNAT because the detection can misfire. Believing
   * this one would cost every strand node of every node a dead address whenever the
   * detection is right, which is the usual case; see
   * `docs/hosting/cadre-host-nat.md` → "Limits and accepted tradeoffs".
   */
  private declaresHost(): boolean {
    if (this.networkMode() === 'public') return true;
    if (this.cgnatDetected()) return false;
    return this.currentSettings.strandRangeForwarded || (this.usesUpnp() && this.gateway.found);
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

  /**
   * Register a listener asked to restart a running node that was started with addresses
   * this service no longer hands out: `ManagedNodeInfo.announcedAddrs` against
   * {@link publicAddressesFor}, or `ManagedNodeInfo.declaredHosts` against
   * {@link publicHosts}. At most once per node per
   * `NAT_ADDRESS_RESTART_MIN_INTERVAL_MS`, whichever of the two moved. Returns an
   * unsubscribe fn.
   */
  onNodeAddressesStale(listener: NodeAddressesStaleListener): () => void {
    return this.addressWatch.subscribe(listener);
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
   * Record the external ports the user forwarded by hand for one node (`null`
   * clears a port). A port that became manual releases its UPnP mapping; a
   * port whose entry was cleared is re-requested over UPnP.
   */
  async putForward(nodeId: string, patch: ManualForwardPatch): Promise<NatStatusSnapshot> {
    validateForwardPatch(patch);
    if (!this.nodeSource.listNodes().some((n) => n.id === nodeId)) {
      throw new NatError('unknown_node', `no hosted node with id "${nodeId}"`);
    }
    this.currentSettings = this.store.setForward(nodeId, patch);
    if (this.started) await this.reconcile();
    this.publish();
    return this.getStatus();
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
    const { verdict, reason } = evaluateNodeReachability({
      tcp,
      ws,
      strandWsPort,
      strandWsPortAssigned,
      strandWsPortConfirmed,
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
      publicAddrs: this.addressesFor(tcp, ws),
    };
  }

  private hostKnown(): boolean {
    return this.currentSettings.ddns.hostname !== null || this.publicIpv4() !== null;
  }

  private addressesFor(tcp: PortRoute, ws: PortRoute | null): string[] {
    return buildPublicAddresses({
      ddnsHostname: this.currentSettings.ddns.hostname,
      externalIp: this.publicIpv4(),
      cgnatDetected: this.cgnatDetected(),
      tcp,
      ws,
    });
  }

  private routeOrPrediction(nodeId: string, kind: PortKind, internalPort: number): PortRoute {
    const forward = this.currentSettings.forwards[nodeId]?.[kind];
    if (forward !== undefined) return manualRoute(internalPort, forward);
    if (this.networkMode() === 'public') return directRoute(internalPort);
    const held = this.table.routeFor(nodeId, kind, internalPort);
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
   * The end of every pass and every settings write: tell the change listeners
   * when the snapshot moved, then ask for a restart of every running node whose
   * spawn-time addresses went stale. Running the check here rather than only on a
   * change is what lets a difference deferred by the restart rate limit fire on the
   * first timer pass after the limit ends.
   */
  private publish(): void {
    this.notifyIfChanged();
    if (!this.started) return;
    // Read once, outside the per-node closure: the declared hosts name this MACHINE, so
    // every node would be handed the same list.
    const declaredHosts = this.publicHosts();
    this.addressWatch.check(this.nodeSource.listNodes(), (node) => ({
      announcedAddrs: this.publicAddressesFor(node.id, node.ports),
      declaredHosts,
    }));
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
      publicAddrs: n.publicAddrs,
    })),
  });
}

function routeSignature(r: PortRoute): Omit<PortRoute, 'leaseExpiresAt'> {
  return { internalPort: r.internalPort, externalPort: r.externalPort, source: r.source, error: r.error };
}

function validateForwardPatch(patch: ManualForwardPatch): void {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new NatError('invalid_config', 'a forward patch must be an object with tcp and/or ws');
  }
  for (const kind of PORT_KINDS) {
    const value = patch[kind];
    if (value === undefined || value === null) continue;
    if (!Number.isInteger(value) || value < 1 || value > 65535) {
      throw new NatError('invalid_config', `${kind} must be an integer 1-65535 or null, got ${String(value)}`);
    }
  }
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
