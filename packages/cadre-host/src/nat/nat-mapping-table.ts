import debug from 'debug';

import { describeThrown } from '@serfab/cadre-core';
import type { PortKind, PortRoute } from './types.js';
import { DEFAULT_REFRESH_MS, type PortMapper } from './port-mapper.js';
import type { ManagedNodeInfo, NodeStateListener } from '../orchestrator/types.js';

const log = debug('cadre:host:nat-mapping');

/**
 * How long a node may sit `stopped` before its mappings are released. Longer
 * than the hosted-node supervisor's whole respawn backoff (150 s), so a crash
 * followed by a respawn keeps its mapping.
 */
export const NAT_UNMAP_GRACE_MS = 3 * 60_000;

/** The backstop reconcile cadence; state-change events trigger passes between ticks. */
export const NAT_RECONCILE_INTERVAL_MS = 60_000;

/**
 * The orchestrator surface the table needs: the node list and cadre-host's own
 * state-change subscription. `HostProcessOrchestrator` satisfies this; the
 * hosted-node supervisor declares the same slice.
 */
export interface NatNodeSource {
  listNodes(): ManagedNodeInfo[];
  onStateChange(listener: NodeStateListener): () => void;
  /** The host-wide range every node's shared strand WebSocket port is taken from, one per node. */
  strandPortRange(): { start: number; end: number };
}

/**
 * Where the table learns whether a node actually bound the shared strand WebSocket port
 * the host assigned it: each node's own `/status`, as the hosted-node watcher last read
 * it. Absent, no strand port is mapped and no strand route is reported.
 *
 * The number cadre-host put in the child's environment is not enough on its own. A child
 * that failed its config check, or has not started, or whose port something else on the
 * machine holds, is a child whose port must not be opened on the router.
 */
export interface StrandPortSource {
  /** Undefined until that node's `/status` has answered; `sharedWsPort` null when it bound none. */
  get(nodeId: string): { sharedWsPort: number | null } | undefined;
  /** Fired when any node's report changed, so a pass runs without waiting for the backstop timer. */
  subscribe(listener: () => void): () => void;
}

/** A node's two mapped control ports — `tcp` is `NodePorts.p2p`, `ws` is `NodePorts.ws`. */
export interface NodePortPair {
  tcp: number;
  /** Null for a handle persisted by an older build without a WebSocket port. */
  ws: number | null;
}

/**
 * A route slot on a row: the node's two control ports, and its one shared strand
 * WebSocket port. `strand` is not a {@link PortKind} because no per-node manual forward
 * names it — the operator forwards the host-wide range instead.
 */
type RouteSlot = PortKind | 'strand';

const ROUTE_SLOTS: ReadonlyArray<RouteSlot> = ['tcp', 'ws', 'strand'];

/** One row of the mapping table. */
interface NodeEntry {
  nodeId: string;
  running: boolean;
  /** When the node was first seen stopped (ms since epoch); null while running. */
  stoppedSince: number | null;
  ports: NodePortPair;
  /** The shared strand WebSocket port cadre-host assigned the node; null when its range had no room. */
  strandAssigned: number | null;
  /** That port as the node's own `/status` last reported it; `undefined` until it has answered. */
  strandReported: number | null | undefined;
  routes: { tcp: PortRoute; ws: PortRoute | null; strand: PortRoute | null };
}

/** One row as a reader sees it: copies, safe to keep across the passes that follow. */
export interface NodeRoutes {
  nodeId: string;
  running: boolean;
  tcp: PortRoute;
  /** Null for a handle persisted by an older build without a WebSocket port. */
  ws: PortRoute | null;
  /** The node's shared strand WebSocket port; null when there is none to route. */
  strandWsPort: PortRoute | null;
  /** The port the host assigned that node out of its strand range; null when the range had no room. */
  strandWsPortAssigned: number | null;
  /**
   * Whether the node's own `/status` confirmed it bound that port. False, the route above
   * is the record of the disagreement rather than anything the router did, which is what
   * separates a remedy on the router from one on the node.
   */
  strandWsPortConfirmed: boolean;
}

/**
 * Whether mappings are wanted at all, as the settings and the discovered
 * gateway stand right now. Asked for inside each pass and never held on the
 * table, because a settings write lands between the awaits of a pass: once per
 * port in the reconcile pass, which decides per port, and once at the start of
 * the renewal pass, which it either runs or skips whole.
 */
export interface NatMappingPolicy {
  /** Ask the router for mappings at all: the UPnP toggle is on and the mode is `lan`. */
  upnpInUse: boolean;
  /** A router has answered discovery; nothing is mapped before one has. */
  gatewayFound: boolean;
  /** `public` mode: every port is reached at its own number, with nothing to map. */
  directMode: boolean;
  /**
   * The operator declared the host-wide strand port range forwarded on their router, so a
   * node's strand port is a `manual` route at its own number and is never asked of the
   * router. Says nothing about the two control ports, whose forwards are per node.
   */
  strandRangeForwarded: boolean;
}

/** The passes themselves, unserialized — reachable only inside {@link NatMappingTable.run}. */
export interface NatMappingPasses {
  /** Map running nodes, release nodes stopped past the grace, forget terminated ones. */
  reconcile(opts: { mapMissing: boolean }): Promise<void>;
  /** Re-request every UPnP-eligible mapping of every running node, failed ones included. */
  renew(): Promise<void>;
}

export interface NatMappingTableOptions {
  /** Where the hosted nodes and their ports come from. */
  nodeSource: NatNodeSource;
  /** Whether each node bound the strand port it was assigned; absent, none is mapped. */
  strandPorts?: StrandPortSource;
  /** The router. */
  portMapper: PortMapper;
  /** Clock; the unmap grace and every lease expiry are read from it. */
  now: () => Date;
  /** Lease TTL asked of the router for each mapping. */
  leaseTtlMs: number;
  /** Whether mappings are wanted at all — see {@link NatMappingPolicy}. */
  policy: () => NatMappingPolicy;
  /** The external port the operator forwarded by hand for one of a node's ports; undefined when none. */
  manualForward: (nodeId: string, kind: PortKind) => number | undefined;
  /**
   * Every reconcile pass reports the ids the node source listed, so the caller
   * can drop settings it holds for nodes that no longer exist.
   */
  onNodesListed: (listed: ReadonlySet<string>) => void;
  /** End of every pass, with the routes settled and still on that pass's turn of the tail. */
  onPassComplete: () => void;
}

export const PORT_KINDS: ReadonlyArray<PortKind> = ['tcp', 'ws'];

export function noRoute(internalPort: number): PortRoute {
  return { internalPort, externalPort: null, source: null, leaseExpiresAt: null, error: null };
}

/** Public mode: the port is reached at its own number, with nothing to map. */
export function directRoute(internalPort: number): PortRoute {
  return { internalPort, externalPort: internalPort, source: 'direct', leaseExpiresAt: null, error: null };
}

export function manualRoute(internalPort: number, externalPort: number): PortRoute {
  return { internalPort, externalPort, source: 'manual', leaseExpiresAt: null, error: null };
}

export function portsOf(ports: { p2p: number; ws?: number }): NodePortPair {
  // A handle read back from an older `state.json` lacks `ws` whatever the type says.
  // NOTE: this accommodation is why the `ws` SLOT is nullable; the `strand` slot is
  // nullable for its own reason (a node with no assignment, or none reported yet).
  // Dropping it would make `routes.ws` total and retire its `entry.routes[slot]!`
  // assertions and the `PortRoute | null` threaded through `NodeRoutes` into
  // `NodeReachability.ws` and the UI. Worth doing once pre-release `state.json`
  // files no longer have to be read.
  const ws = typeof ports.ws === 'number' ? ports.ws : null;
  return { tcp: ports.p2p, ws };
}

function samePorts(a: NodePortPair, b: NodePortPair): boolean {
  return a.tcp === b.tcp && a.ws === b.ws;
}

/** Whether the node confirmed, through its own `/status`, that it bound the port it was assigned. */
function strandConfirmed(entry: NodeEntry): boolean {
  return entry.strandAssigned !== null && entry.strandReported === entry.strandAssigned;
}

/**
 * The strand slot of a row whose node has not confirmed its assigned port: a route
 * carrying what is wrong, or `null` when there is nothing to say — the host's range had
 * no room, or the node's `/status` has simply not answered yet, which is what a node that
 * is still starting looks like.
 */
function unconfirmedStrandRoute(entry: NodeEntry): PortRoute | null {
  const assigned = entry.strandAssigned;
  if (assigned === null || entry.strandReported === undefined) return null;
  const error = entry.strandReported === null
    ? `the node reports no shared strand port bound, so port ${assigned} was not mapped`
    : `the node reports shared strand port ${entry.strandReported}, not the ${assigned} cadre-host assigned it, `
      + 'so neither was mapped';
  return { ...noRoute(assigned), error };
}

/**
 * The port-mapping table of cadre-host's NAT service: one row per node the host
 * runs, keyed by node id, with three routes — the node's two CONTROL ports (TCP and
 * WebSocket) and the one shared WebSocket port it publishes every strand it serves on.
 *
 * The strand port is the only one of the three with rules of its own, and nothing here
 * changes how the two control ports behave:
 *   - It is mapped only once the node's own `/status` reports it bound the number
 *     cadre-host assigned it ({@link StrandPortSource}).
 *   - It is mapped **at its own number or not at all**: a strand node derives its
 *     advertised address by expanding the declared host against the port it bound
 *     itself, so a translated external port would advertise an address that reaches
 *     nothing (see {@link mapRoute}).
 *   - A node's per-strand TCP ports are deliberately never mapped. Every platform that
 *     dials a strand node across a party boundary dials WebSocket; those ports stay
 *     bound for the party's own machines on the LAN, and only the router entry goes.
 *
 * It owns the row state (whether the node is running, when it was first seen
 * stopped, the route each of its ports holds), the reconcile pass against the
 * node list, the renewal pass over the leases, the unmap grace, and the three
 * triggers those passes run behind: `start()`, a node state change, and a
 * backstop timer. Every pass is serialized on one promise tail, so a state
 * change during a timer pass can neither map a port twice nor unmap a port the
 * other pass is mapping; {@link run} is how a caller folds its own work
 * (gateway discovery, a network-mode re-read) into that same sequence.
 *
 * It is handed its inputs and reaches for nothing else: the node source, the
 * router, the clock, the lease TTL, the {@link NatMappingPolicy} predicate, the
 * manual forwards, and two notification hooks. Settings, gateway discovery,
 * external-IP detection, DDNS and the status snapshot belong to
 * `nat-service.ts`, which reads this table through {@link listRoutes} and
 * {@link routeFor}.
 *
 * `stop()` clears the timers and the subscription and unmaps nothing: hosted
 * children are detached and keep running across a host restart, so their
 * mappings must outlive this process (`NatService.stop` says the rest).
 */
export class NatMappingTable {
  private readonly nodeSource: NatNodeSource;
  private readonly strandPorts: StrandPortSource | null;
  private readonly portMapper: PortMapper;
  private readonly nowFn: () => Date;
  private readonly leaseTtlMs: number;
  private readonly policyOf: () => NatMappingPolicy;
  private readonly manualForward: (nodeId: string, kind: PortKind) => number | undefined;
  private readonly onNodesListed: (listed: ReadonlySet<string>) => void;
  private readonly onPassComplete: () => void;

  private readonly rows = new Map<string, NodeEntry>();
  private readonly passes: NatMappingPasses;

  private started = false;
  private tail: Promise<void> = Promise.resolve();
  /** True while an event-triggered pass is queued and not yet started (crash storms coalesce into it). */
  private eventPassQueued = false;
  private timers: NodeJS.Timeout[] = [];
  private unsubscribe: (() => void) | null = null;

  constructor(opts: NatMappingTableOptions) {
    this.nodeSource = opts.nodeSource;
    this.strandPorts = opts.strandPorts ?? null;
    this.portMapper = opts.portMapper;
    this.nowFn = opts.now;
    this.leaseTtlMs = opts.leaseTtlMs;
    this.policyOf = opts.policy;
    this.manualForward = opts.manualForward;
    this.onNodesListed = opts.onNodesListed;
    this.onPassComplete = opts.onPassComplete;
    this.passes = {
      reconcile: (o) => this.reconcilePass(o),
      renew: () => this.renewPass(),
    };
  }

  // --- lifecycle ---

  /**
   * Subscribe to node state changes, arm the backstop timers, and map the
   * already-running nodes in the background. The caller starts the table once
   * the router and the external IP are known, so the first pass can map; the
   * subscription is taken before that pass so a spawn during it is not missed.
   * Idempotent.
   */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.unsubscribe = this.nodeSource.onStateChange(() => { this.queueEventPass(); });
    this.timers = [
      setInterval(() => { this.sweep('reconcile', (pass) => pass.reconcile({ mapMissing: true })); }, NAT_RECONCILE_INTERVAL_MS),
      setInterval(() => { this.sweep('renewal', (pass) => pass.renew()); }, DEFAULT_REFRESH_MS),
    ];
    for (const t of this.timers) t.unref();

    this.sweep('startup', (pass) => pass.reconcile({ mapMissing: true }));
  }

  /** Clear the timers and the subscription; unmaps nothing. Idempotent. */
  stop(): void {
    if (!this.started) return;
    this.started = false;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  // --- reads ---

  /** Every node's routes in node-id order. */
  listRoutes(): NodeRoutes[] {
    return [...this.rows.values()]
      .sort((a, b) => a.nodeId.localeCompare(b.nodeId))
      .map((entry) => ({
        nodeId: entry.nodeId,
        running: entry.running,
        tcp: this.readRoute(entry.routes.tcp),
        ws: entry.routes.ws === null ? null : this.readRoute(entry.routes.ws),
        strandWsPort: entry.routes.strand === null ? null : this.readRoute(entry.routes.strand),
        strandWsPortAssigned: entry.strandAssigned,
        strandWsPortConfirmed: strandConfirmed(entry),
      }));
  }

  /**
   * The route held for one of a node's ports. Null when there is no row for
   * that node, no route of that kind, or the row holds that kind on another
   * internal port — a respawn moved the port and no pass has caught up yet.
   */
  routeFor(nodeId: string, kind: PortKind, internalPort: number): PortRoute | null {
    const route = this.rows.get(nodeId)?.routes[kind];
    if (!route || route.internalPort !== internalPort) return null;
    return this.readRoute(route);
  }

  // --- passes ---

  /**
   * Serialize `fn` behind every other pass, handing it the passes themselves so
   * that a caller which must discover a router or re-read the network mode
   * first does the whole sequence as one pass.
   */
  run<T>(fn: (passes: NatMappingPasses) => Promise<T>): Promise<T> {
    const begin = (): Promise<T> => fn(this.passes);
    const next = this.tail.then(begin, begin);
    // The stored tail swallows outcomes — a failed pass must not reject the
    // next caller's wait, only sequence after it.
    this.tail = next.then(() => undefined, () => undefined);
    return next;
  }

  /** Fire-and-forget pass for the timer / event / startup triggers; serialized like any other. */
  private sweep(trigger: string, fn: (passes: NatMappingPasses) => Promise<void>): void {
    void this.run(fn).catch((err) => { log('%s pass failed: %s', trigger, describeThrown(err)); });
  }

  /**
   * One pass per burst of events: an event while a pass is queued joins it,
   * and an event during a running pass queues exactly one more, so a node that
   * spawned after the running pass listed the nodes is mapped by the next pass
   * rather than by the timer.
   */
  private queueEventPass(): void {
    if (this.eventPassQueued) return;
    this.eventPassQueued = true;
    this.sweep('event', (pass) => {
      this.eventPassQueued = false;
      return pass.reconcile({ mapMissing: true });
    });
  }

  private async reconcilePass(opts: { mapMissing: boolean }): Promise<void> {
    if (!this.started) return;
    const listed = new Map(this.nodeSource.listNodes().map((n) => [n.id, n]));
    const listedIds = new Set(listed.keys());
    await this.forgetMissingNodes(listedIds);
    this.onNodesListed(listedIds);
    for (const node of listed.values()) {
      if (!this.started) break;
      try {
        await this.reconcileNode(node, opts.mapMissing);
      } catch (err) {
        // One bad node must never end the pass — the others still need their routes.
        log('reconcile of node %s failed: %s', node.id, describeThrown(err));
      }
    }
    this.onPassComplete();
  }

  /**
   * A node no longer listed was terminated (`removeContainer`): release its
   * mappings at once and drop its row.
   */
  private async forgetMissingNodes(listed: ReadonlySet<string>): Promise<void> {
    for (const [nodeId, entry] of this.rows) {
      if (listed.has(nodeId)) continue;
      await this.releaseUpnpRoutes(entry);
      this.rows.delete(nodeId);
    }
  }

  private async reconcileNode(node: ManagedNodeInfo, mapMissing: boolean): Promise<void> {
    const ports = portsOf(node.ports);
    const strandAssigned = node.strandWsPort ?? null;
    let entry = this.rows.get(node.id);
    if (entry && (!samePorts(entry.ports, ports) || entry.strandAssigned !== strandAssigned)) {
      // Ports changed across a respawn: the old mappings point at ports nothing binds.
      await this.releaseUpnpRoutes(entry);
      entry = undefined;
    }
    if (!entry) {
      entry = {
        nodeId: node.id,
        running: false,
        stoppedSince: null,
        ports,
        strandAssigned,
        strandReported: undefined,
        routes: { tcp: noRoute(ports.tcp), ws: ports.ws === null ? null : noRoute(ports.ws), strand: null },
      };
      this.rows.set(node.id, entry);
    }
    await this.refreshStrandSlot(entry);
    if (node.status === 'running') {
      entry.running = true;
      entry.stoppedSince = null;
      await this.reconcileRoutes(entry, mapMissing);
      return;
    }
    entry.running = false;
    entry.stoppedSince ??= this.nowFn().getTime();
    if (this.nowFn().getTime() - entry.stoppedSince >= NAT_UNMAP_GRACE_MS) {
      await this.releaseUpnpRoutes(entry);
    }
    // Manual forwards still follow the settings while the node is down; no router call is needed.
    await this.reconcileRoutes(entry, false);
  }

  /**
   * Read the node's own report of its shared strand WebSocket port and bring that slot in
   * line with it. The port is routed only once the node confirms it bound the number
   * cadre-host assigned it; short of that the slot records what is wrong, or nothing at
   * all while the node has simply not answered yet.
   */
  private async refreshStrandSlot(entry: NodeEntry): Promise<void> {
    const wasConfirmed = strandConfirmed(entry);
    entry.strandReported = this.strandPorts?.get(entry.nodeId)?.sharedWsPort;
    if (strandConfirmed(entry)) {
      // A slot already confirmed keeps whatever route it holds: the target is always the
      // row's own assignment, since a changed assignment rebuilds the row. One that was
      // NOT confirmed starts over, because the only route it can hold is the record of
      // the node's own disagreement ({@link unconfirmedStrandRoute}) — left in place that
      // error reads like a router refusal to `reconcileRoutes`, which then declines to
      // ask for the port until the 30-minute renewal pass.
      if (!wasConfirmed) entry.routes.strand = noRoute(entry.strandAssigned!);
      return;
    }
    if (entry.routes.strand?.source === 'upnp') await this.unmapRoute(entry, 'strand');
    entry.routes.strand = unconfirmedStrandRoute(entry);
  }

  /**
   * Bring one node's routes in line with the settings: manual wins over UPnP;
   * UPnP off releases every `upnp` route; with `mapMissing`, a port with no
   * route and no recorded failure (or an expired lease) is requested.
   */
  private async reconcileRoutes(entry: NodeEntry, mapMissing: boolean): Promise<void> {
    for (const slot of this.slotsOf(entry)) {
      if (slot === 'strand' && !strandConfirmed(entry)) continue;
      const policy = this.policyOf();
      const route = entry.routes[slot]!;
      const forward = this.manualExternalPort(entry.nodeId, slot, route.internalPort);
      if (forward !== undefined) {
        if (route.source === 'upnp') await this.unmapRoute(entry, slot);
        entry.routes[slot] = manualRoute(route.internalPort, forward);
        continue;
      }
      if (route.source === 'manual' || route.source === 'direct') {
        entry.routes[slot] = noRoute(route.internalPort);
      }
      if (policy.directMode) {
        if (route.source === 'upnp') await this.unmapRoute(entry, slot);
        entry.routes[slot] = directRoute(route.internalPort);
        continue;
      }
      if (!policy.upnpInUse) {
        if (entry.routes[slot]!.source === 'upnp') await this.unmapRoute(entry, slot);
        entry.routes[slot] = noRoute(route.internalPort);
        continue;
      }
      if (!mapMissing || !policy.gatewayFound) continue;
      const current = entry.routes[slot]!;
      const untried = current.source === null && current.error === null;
      if (untried || this.leaseExpired(current)) {
        await this.mapRoute(entry, slot);
      }
    }
  }

  /**
   * The external port the operator says they forwarded for one slot, or undefined when
   * none. A control port's forward is recorded per node and per kind; the strand port has
   * no entry of its own — the operator declares the whole host-wide range forwarded, and
   * every port in it is then reached at its own number.
   */
  private manualExternalPort(nodeId: string, slot: RouteSlot, internalPort: number): number | undefined {
    if (slot !== 'strand') return this.manualForward(nodeId, slot);
    return this.policyOf().strandRangeForwarded ? internalPort : undefined;
  }

  private async renewPass(): Promise<void> {
    if (!this.started) return;
    const policy = this.policyOf();
    if (!policy.upnpInUse || !policy.gatewayFound) return;
    for (const entry of this.rows.values()) {
      if (!this.started) break;
      if (!entry.running) continue;
      for (const slot of this.slotsOf(entry)) {
        if (slot === 'strand' && !strandConfirmed(entry)) continue;
        if (entry.routes[slot]!.source !== 'upnp' && entry.routes[slot]!.source !== null) continue;
        await this.mapRoute(entry, slot);
      }
    }
    this.onPassComplete();
  }

  /**
   * Ask the router for one port. A refusal records `error` on that port only.
   *
   * A strand port granted an external number other than its own is released again and
   * records an error instead: the control ports tolerate a translated grant because the
   * host tells the child its external port directly (`CADRE_APPEND_ANNOUNCE_ADDRS`),
   * while a strand node derives its own advertised address by expanding the declared host
   * against the port it bound itself. No channel could tell it a different number, so a
   * translated mapping would advertise an address that reaches nothing. The host picks the
   * port out of its own range, so a conflict on the router is the rare case.
   *
   * NOTE: a router that stops answering costs each attempt its 10 s timeout, so a
   * pass over N mapped ports can take 10 s × N; passes are serialized, so they queue
   * rather than overlap. If that ever shows, skip ports whose last failure was a
   * timeout until the next renewal pass.
   */
  private async mapRoute(entry: NodeEntry, slot: RouteSlot): Promise<void> {
    const previous = entry.routes[slot]!;
    const internalPort = previous.internalPort;
    try {
      const result = await this.portMapper.map({ internalPort, protocol: 'tcp', ttlMs: this.leaseTtlMs });
      if (slot === 'strand' && result.externalPort !== internalPort) {
        await this.releaseTranslatedStrandPort(entry, internalPort, result.externalPort);
        return;
      }
      entry.routes[slot] = {
        internalPort,
        externalPort: result.externalPort,
        source: 'upnp',
        leaseExpiresAt: result.leaseExpiresAt.toISOString(),
        error: null,
      };
      log('mapped %s %s port %d → external %d', entry.nodeId, slot, internalPort, result.externalPort);
    } catch (err) {
      const message = describeThrown(err);
      // A failed renewal of a live mapping keeps the route: the router still
      // holds it until the lease expires, and `leaseExpired` drops it then.
      const live = previous.source === 'upnp' && !this.leaseExpired(previous);
      entry.routes[slot] = live ? { ...previous, error: message } : { ...noRoute(internalPort), error: message };
      log('mapping %s %s port %d failed: %s', entry.nodeId, slot, internalPort, message);
    }
  }

  /**
   * Give up a strand mapping the router put on another external port. The router call goes
   * direct rather than through {@link unmapRoute}, which resets the route and would drop
   * the error this records.
   *
   * NOTE: the delete only asks. `UpnpPortMapper.unmap` names the internal port as the
   * external one, so a mapping the router granted elsewhere is not actually deleted and
   * lingers until its one-hour lease ends; the renewal pass then asks for the port again
   * every 30 minutes, which is right (the conflict can clear) but costs one map/unmap pair
   * per node and can keep that router entry alive. If a persistently translating router
   * ever matters, stop re-requesting until the node reports a different port.
   */
  private async releaseTranslatedStrandPort(entry: NodeEntry, internalPort: number, externalPort: number): Promise<void> {
    const error = `the router mapped strand port ${internalPort} to external port ${externalPort} instead of ${internalPort}; `
      + 'a strand node can only advertise the port it bound itself, so this mapping is not used '
      + '(it expires with its one-hour lease)';
    try {
      await this.portMapper.unmap(internalPort, 'tcp');
    } catch (err) {
      log('releasing translated strand port %d of %s failed: %s', internalPort, entry.nodeId, describeThrown(err));
    }
    entry.routes.strand = { ...noRoute(internalPort), error };
    log('%s: %s', entry.nodeId, error);
  }

  private async unmapRoute(entry: NodeEntry, slot: RouteSlot): Promise<void> {
    const route = entry.routes[slot]!;
    await this.portMapper.unmap(route.internalPort, 'tcp');
    entry.routes[slot] = noRoute(route.internalPort);
    log('unmapped %s %s port %d', entry.nodeId, slot, route.internalPort);
  }

  private async releaseUpnpRoutes(entry: NodeEntry): Promise<void> {
    for (const slot of this.slotsOf(entry)) {
      if (entry.routes[slot]!.source === 'upnp') await this.unmapRoute(entry, slot);
    }
  }

  /** The row's slots that hold a route at all — see {@link NodeEntry.routes}. */
  private slotsOf(entry: NodeEntry): RouteSlot[] {
    return ROUTE_SLOTS.filter((slot) => entry.routes[slot] !== null);
  }

  private leaseExpired(route: PortRoute): boolean {
    if (route.source !== 'upnp' || !route.leaseExpiresAt) return false;
    return Date.parse(route.leaseExpiresAt) <= this.nowFn().getTime();
  }

  /**
   * A route as a reader sees it: a copy, so nothing a reader keeps can be moved
   * by the next pass, and a UPnP route whose lease ran out reads as no route,
   * keeping any recorded failure.
   */
  private readRoute(route: PortRoute): PortRoute {
    if (this.leaseExpired(route)) return { ...noRoute(route.internalPort), error: route.error };
    return { ...route };
  }
}
