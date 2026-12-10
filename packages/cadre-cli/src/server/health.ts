import http from 'node:http';
import debug from 'debug';
import { emptyConnectionPathSummary } from '@serfab/cadre-core';
import type { CadreNode, CadreRemoval, ConnectionPathSummary, NodeExtensionStatus, NodeRoles, PublicReach, StrandInstance, StrandPortReport } from '@serfab/cadre-core';
import { bearerRefusal, type BearerRefusal } from './bearer.js';

const log = debug('cadre:cli:health');

/** One of the health server's bearer-gated routes, for the refusal line it logs. */
interface GatedRoute {
  /** Method and path, for the debug log. */
  readonly route: string;
  /** What the stderr line calls a request to it. */
  readonly label: string;
  /** Which configured token a mismatch names, so an operator knows which one to compare. */
  readonly credential: string;
}

const SEED_ROUTE: GatedRoute = { route: 'POST /seed', label: 'Seed request', credential: 'seed token' };

const PUBLIC_REACH_ROUTE: GatedRoute = {
  route: 'PUT /public-reach',
  label: 'Public reach request',
  credential: 'startup token',
};

/**
 * Record a request refused at a bearer gate — on stderr as well as the debug log, like the
 * node's other seed events, because a node refusing its manager's credential otherwise leaves
 * nothing in its own log to explain a loan that never gets seeded, or a reach that never takes.
 * Says why, never what was presented.
 *
 * NOTE: one stderr line per refused request, unthrottled — a client hammering a gated route
 * fills the node's log (the orchestrator rotates it by size). If that is ever seen, rate-limit
 * this line.
 */
function logBearerRefusal({ route, label, credential }: GatedRoute, refusal: BearerRefusal): void {
  const reason = refusal === 'missing'
    ? 'no bearer token presented'
    : `bearer token does not match this node's ${credential}`;
  log('%s refused (401): %s', route, reason);
  console.error(`✗ ${label} refused (401): ${reason}`);
}

/** How a dual-stack listener spells an IPv4 peer address. */
const IPV4_MAPPED_PREFIX = '::ffff:';

const LOOPBACK_IPV4 = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

/**
 * Whether `req` reached this server from the machine it runs on: `127.0.0.0/8`, `::1`, or the
 * IPv4-mapped form (`::ffff:127.0.0.1`) a dual-stack listener reports for an IPv4 loopback
 * client. The health port binds every interface, so a route meant for a same-machine manager
 * has to check this itself.
 *
 * NOTE: a reverse proxy on the same machine makes every request it forwards look local — the
 * bearer is what still gates the route. `README.md` says so under its health-port warning.
 *
 * NOTE: any other spelling of a local address — an IPv6 loopback carrying a zone suffix, say —
 * reads as off-machine and gets the route's 404. Node reports `::1` for a loopback peer and the
 * mapped form for an IPv4 one, so no third spelling has been seen; if one ever is, it shows up
 * as a manager whose writes silently 404.
 */
function isLoopbackRequest(req: http.IncomingMessage): boolean {
  const address = req.socket.remoteAddress;
  if (address === undefined) return false;
  const bare = address.startsWith(IPV4_MAPPED_PREFIX) ? address.slice(IPV4_MAPPED_PREFIX.length) : address;
  return bare === '::1' || LOOPBACK_IPV4.test(bare);
}

/**
 * Per-status strand counts for `/status` and `/metrics`. `syncing` is a joining machine
 * whose database is withheld until another member's data reaches it; the transitional
 * `starting`/`stopping`/`stopped`/`error` states are counted in `total` only.
 */
function countStrandStatuses(strands: Map<string, StrandInstance>): Record<'syncing' | 'active' | 'idle' | 'hibernating', number> {
  const counts = { syncing: 0, active: 0, idle: 0, hibernating: 0 };
  for (const strand of strands.values()) {
    if (strand.status in counts) counts[strand.status as keyof typeof counts]++;
  }
  return counts;
}

/**
 * `claimed` as soon as a claim is on record, whatever the node's running state. The record is
 * written only after the claim proof verified and before the claimant is acknowledged, so it
 * never names a claim nobody made; and it is kept across the in-process restart into the
 * claimed party, so a poller never sees `claimed` flip back to `awaiting` while the node
 * object is replaced. `awaiting` is a secret with no record; `none` is neither.
 */
function claimState(claim: ClaimFacts): ClaimState {
  if (claim.claimedBy !== undefined) return 'claimed';
  return claim.secretConfigured ? 'awaiting' : 'none';
}

/** `unhealthy` once removed: the process stays up to report the removal, but its node is stopped. */
function healthState(isRunning: boolean, removal: CadreRemoval | undefined): HealthStatus['status'] {
  if (removal) return 'unhealthy';
  return isRunning ? 'healthy' : 'starting';
}

/**
 * Maximum body size (256 KiB) for the health server's mutating routes — a seed and a public
 * reach are both small. Mirrors AdminServer.
 */
const MAX_BODY_BYTES = 256 * 1024;

/**
 * `req`'s body as text, bounded so an over-large body cannot be used for memory exhaustion
 * before the JSON parse. Answers 413 itself and returns undefined when the bound is passed, so
 * the caller is then done with the request.
 */
async function readBoundedBody(req: http.IncomingMessage, res: http.ServerResponse): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      res.writeHead(413, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Request body too large' }));
      return undefined;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Where a health server built with no public-reach callback reports the machine as reachable. */
const NO_PUBLIC_REACH: PublicReach = { hosts: [] };

/** What `/status` and `/metrics` report about this machine's strand ports with no node attached. */
const NO_STRAND_PORTS: StrandPortReport = { bound: [], sharedWsPort: null };

/** A listening server's real port, which differs from the requested one when port 0 was asked for. */
function boundPort(server: http.Server | null, requested: number): number {
  const addr = server?.address();
  return addr && typeof addr === 'object' ? addr.port : requested;
}

export interface HealthServerOptions {
  /** Port for health check endpoint (default: 8080) */
  healthPort?: number;
  /** Port for metrics endpoint (default: 9090) */
  metricsPort?: number;
  /** Configured node class ('server' or 'device'); surfaced in /status */
  nodeClass?: string;
  /**
   * What the node's class and `roles` block resolved to — the roles the node is actually
   * running, not only the ones an operator overrode; surfaced in /status beside
   * {@link nodeClass}. `null` (the default) means this server was built without them and
   * `/status` reports none, which no `cadre start` path does.
   */
  roles?: NodeRoles | null;
  /**
   * Bearer token that gates `POST /seed`. When empty/undefined (the default),
   * the seed route is **not registered** — requests fall through to 404, so a
   * node never exposes a remotely-mutable control surface unless an operator
   * opts in. When set, `POST /seed` requires `Authorization: Bearer <token>`.
   *
   * NOTE: this protects the *delivery path* only — it is independent from seed
   * *trust*. Whether an applied seed is honoured is anchored by the node's
   * `seedTrustPolicy` (operator-pinned via `CADRE_OWNER_KEYS` /
   * `--pin-owner-key`, unioned with DB-known owner keys). A request must
   * clear BOTH layers: a valid bearer does not imply the seed's contents are
   * trusted, and a trusted seed still requires a valid bearer to be delivered.
   */
  seedToken?: string;
  /**
   * Bearer token that gates `PUT /public-reach`, the route a same-machine manager replaces the
   * node's public reach on. Empty/undefined (the default) leaves the route **unregistered**, so
   * it falls through to 404 — the same rule {@link seedToken} follows for its own route.
   *
   * `cadre start` passes `CADRE_STARTUP_TOKEN`, which cadre-host already generates per spawn and
   * keeps on the child's record, so a manager needs nothing provisioned. That token was only
   * ever presented on loopback before this route existed, so the route also refuses any request
   * whose source address is not loopback ({@link isLoopbackRequest}) — reusing the credential
   * must not widen where it is accepted.
   */
  startupToken?: string;
  /**
   * Where this machine is reachable from outside, as the START COMMAND holds it, read on every
   * `/status`: `start.ts` replaces the `CadreNode` when an unclaimed node is claimed, and a
   * value read off the node would flicker back to the config's at exactly that moment. Absent
   * (the default): `node.publicReach` reports no declared host.
   */
  publicReach?: () => PublicReach;
  /**
   * Put a new public reach in force, answering the value then in force and throwing on a
   * malformed one — what `PUT /public-reach` calls. Its caller owns applying it to the node and
   * keeping it across a node replacement; this server neither reads nor writes the node for it.
   * Absent (the default): every replacement is refused, which is what a health server built
   * without the callback should do. No `cadre start` path builds one that way.
   */
  applyPublicReach?: (reach: PublicReach) => PublicReach;
  /**
   * What `cadre start` knows about the node's claim, read on every `/status` so a claim
   * accepted in this process shows at once. Absent: no claim secret, `node.claim` is `none`.
   */
  claim?: () => ClaimFacts;
  /**
   * How the start-up invitation's redemption stands, read on every `/status`. Absent, or
   * answering undefined: the node was started without one, and `node.invitation` is omitted.
   */
  invitation?: () => InvitationStatus | undefined;
  /**
   * How the start-up owner grant's redemption stands, read on every `/status`. Absent, or
   * answering undefined: the node was started without one, and `node.ownerGrant` is omitted.
   */
  ownerGrant?: () => OwnerGrantRedemptionStatus | undefined;
  /**
   * The owner's removal of this node from its cadre, read on every `/status`: from the marker at
   * start, or from `cadre:removed` in this process (`stopWhenRemoved`). Absent, or answering
   * undefined: not removed, and `node.removed` is null.
   */
  removal?: () => CadreRemoval | undefined;
  /**
   * What each extension package this machine's operator loaded is doing, read on every `/status`
   * from `CadreNode.extensionStatus()`. A supplier rather than the attached node, because
   * `cadre start` replaces the `CadreNode` when an unclaimed node is claimed and holds the current
   * one itself. Absent (the default): an empty list — which is also what a node with no packages
   * configured, and a node started removed from its cadre, report.
   */
  extensions?: () => readonly NodeExtensionStatus[];
}

/**
 * The two facts `/status`'s claim fields are derived from. A function of the start command's
 * live state rather than a snapshot, because both change while the process runs: the record
 * is written when a claim is accepted, and the node object itself is replaced by the restart
 * into the claimed party that follows (`start.ts`).
 */
export interface ClaimFacts {
  /** `CADRE_CLAIM_SECRET` is set: a node with no claim on record is waiting to be claimed. */
  secretConfigured: boolean;
  /**
   * The owner key (base64url) of the claim on record — read from `claim.json` at start, or
   * written by this process's claim policy. Present means claimed.
   */
  claimedBy?: string;
}

/**
 * Whether the node belongs to anybody yet: `none` without a claim secret, `awaiting` with one
 * and no claim on record, `claimed` once a claim is on record (a restarted claimed node included).
 */
export type ClaimState = 'awaiting' | 'claimed' | 'none';

/**
 * The redemption of the invitation the node was started with (`--invitation`,
 * `CADRE_INVITATION`): `pending` from start until it settles, then `accepted` or `failed`.
 * cadre-host's join by invitation polls it.
 */
export interface InvitationStatus {
  state: 'pending' | 'accepted' | 'failed';
  /** `accepted` only: the member that admitted the node, when the address it answered at named one. */
  memberPeerId?: string;
  /** `failed` only: what went wrong; a member's refusal carries its code in parentheses (`invite-spent`). */
  error?: string;
  /** `failed` only: whether starting again with the same invitation may succeed (no member was reachable). */
  retryable?: boolean;
}

/**
 * The redemption of the owner grant the node was started with (`--owner-grant`,
 * `CADRE_OWNER_GRANT`), in {@link InvitationStatus}'s shape and with its meanings: `pending` from
 * start until it settles, then `accepted` or `failed`. `memberPeerId` names the member that admitted
 * a node that joined with the grant; a node that was already a member redeems in its own store.
 */
export interface OwnerGrantRedemptionStatus extends InvitationStatus {
  /** `accepted` only: the owner key the grant seated, the owner key file's (base64url). */
  ownerKey?: string;
  /** `accepted` only: the key was already an owner of the party, so the grant spent no use. */
  alreadyOwner?: boolean;
  /** `accepted` only: the node signs with the key in this run. False while the key's row has not reached the node; the next start wires it. */
  ownerWired?: boolean;
}

/** `/status`'s `node.removed`: the removal as cadre-core reported it, less the party `node.partyId` already names. */
export type RemovalStatus = Pick<CadreRemoval, 'stampId' | 'signerKey' | 'at'>;

export interface HealthStatus {
  status: 'healthy' | 'unhealthy' | 'starting';
  timestamp: string;
  uptime: number;
  peerId: string | null;
  multiaddrs: string[];
  node: {
    running: boolean;
    peerId: string | null;
    partyId: string;
    nodeClass: string;
    /**
     * The node's resolved roles: what `nodeClass` and the config's `roles` block amount to
     * together. Null only on a health server built without them (see
     * `HealthServerOptions.roles`).
     */
    roles: NodeRoles | null;
    strands: {
      total: number;
      /** Joining machines still waiting for the strand's data from another member. */
      syncing: number;
      active: number;
      idle: number;
      hibernating: number;
    };
    /**
     * Connection-path counts (relayed vs direct, per transport, stuck-on-relay).
     * Counts only — the full `paths[]` array is omitted to keep the probe cheap.
     */
    connectionPaths: Omit<ConnectionPathSummary, 'paths'>;
    /**
     * This machine's strand ports, straight from `CadreNode.strandPortReport()`, which owns what
     * each field means: `sharedWsPort` is the one a manager makes reachable from outside, `bound`
     * is diagnostics. One `null` case belongs to this surface rather than to that type — `start.ts`
     * attaches a node before starting it, so `/status` answers `sharedWsPort: null` with the port
     * configured for as long as `status` reads `starting`.
     */
    strandPorts: StrandPortReport;
    /**
     * Where this machine says it is reachable from outside: the declared hosts and, when a
     * manager has named one, the outside port number each bound port is reached at. The value
     * `cadre start` holds, which `PUT /public-reach` replaces and a process restart resets to
     * `network.publicHosts` and `network.publicPorts`. A manager compares it with what it wants
     * the node to hold (`samePublicReach` in cadre-core) and writes only on a difference.
     */
    publicReach: PublicReach;
    /** cadre-host's join flow polls this to learn when its node has been claimed. */
    claim: ClaimState;
    /**
     * The owner key (base64url) the claim on record anchored; present iff `claim` is
     * `claimed`. With `partyId`, what cadre-host shows as "claimed by <key> into cadre <party>".
     */
    claimedBy?: string;
    /** Present only when the node was started with an invitation. */
    invitation?: InvitationStatus;
    /** Present only when the node was started with an owner grant. */
    ownerGrant?: OwnerGrantRedemptionStatus;
    /**
     * Null unless an owner removed this node from its cadre. The removed node is stopped: it
     * reports no peer id or addresses, `running` false and `status` `unhealthy`, and `partyId`
     * names the cadre it was removed from. cadre-host's watcher reads it.
     */
    removed: RemovalStatus | null;
    /**
     * One entry per extension package the operator configured, in the order the config file names
     * them: `active`, `idle` with what it is waiting for, or `failed` with how it failed. Empty on
     * a node with no packages configured and on one with no node attached.
     *
     * A package the party has not installed shows `idle`, which is the question an operator
     * actually asks — the package is loaded, and the party's own `Extension` row is what makes it
     * run (docs/cadre/extensions.md → "Packages an operator loads on a machine").
     */
    extensions: readonly NodeExtensionStatus[];
  };
}

export interface MetricsData {
  // Node metrics
  cadre_node_running: number;
  cadre_node_uptime_seconds: number;

  // Strand metrics
  cadre_strands_total: number;
  cadre_strands_syncing: number;
  cadre_strands_active: number;
  cadre_strands_idle: number;
  cadre_strands_hibernating: number;
  /** How many direct listen ports the running strand nodes have bound. */
  cadre_strand_ports_bound: number;

  // Connection metrics (sourced from CadreNode.getConnectionPaths())
  cadre_connections_total: number;
  cadre_connections_relayed: number;
  cadre_connections_direct: number;
  cadre_connections_stuck_on_relay: number;
  /** One entry per transport with a non-zero count; emitted as a labelled series. */
  cadre_connections_by_transport: Record<string, number>;
}

/**
 * Health and metrics server for container orchestration.
 * Provides:
 * - /health - liveness/readiness probe
 * - /ready - readiness-only probe
 * - /status - detailed JSON status
 */
export class HealthServer {
  private node: CadreNode | null = null;
  private healthServer: http.Server | null = null;
  private metricsServer: http.Server | null = null;
  private readonly options: Required<HealthServerOptions>;
  private startTime: Date = new Date();

  constructor(options: HealthServerOptions = {}) {
    this.options = {
      healthPort: options.healthPort ?? 8080,
      metricsPort: options.metricsPort ?? 9090,
      nodeClass: options.nodeClass ?? '',
      roles: options.roles ?? null,
      seedToken: options.seedToken ?? '',
      startupToken: options.startupToken ?? '',
      publicReach: options.publicReach ?? (() => NO_PUBLIC_REACH),
      applyPublicReach: options.applyPublicReach ?? (() => {
        throw new Error('this node accepts no public reach: it was started without one to replace');
      }),
      claim: options.claim ?? (() => ({ secretConfigured: false })),
      invitation: options.invitation ?? (() => undefined),
      ownerGrant: options.ownerGrant ?? (() => undefined),
      removal: options.removal ?? (() => undefined),
      extensions: options.extensions ?? (() => []),
    };
  }

  /** Attach to a CadreNode instance */
  attach(node: CadreNode): void {
    this.node = node;
    log('HealthServer attached to CadreNode');
  }

  /** The actually-bound health port (useful when constructed with port 0). */
  get healthBoundPort(): number {
    return boundPort(this.healthServer, this.options.healthPort);
  }

  /** The actually-bound metrics port (useful when constructed with port 0). */
  get metricsBoundPort(): number {
    return boundPort(this.metricsServer, this.options.metricsPort);
  }

  /** Start the health and metrics servers */
  async start(): Promise<void> {
    await this.startHealthServer();
    await this.startMetricsServer();
    this.startTime = new Date();
    log('HealthServer started on ports %d (health) and %d (metrics)',
      this.options.healthPort, this.options.metricsPort);
  }

  /** Stop the servers */
  async stop(): Promise<void> {
    await Promise.all([
      this.stopServer(this.healthServer, 'health'),
      this.stopServer(this.metricsServer, 'metrics'),
    ]);
    this.healthServer = null;
    this.metricsServer = null;
    log('HealthServer stopped');
  }

  private getHealthStatus(): HealthStatus {
    const strands = this.node?.getStrands() ?? new Map();
    const { syncing, active, idle, hibernating } = countStrandStatuses(strands);

    const isRunning = this.node?.isRunning ?? false;
    const peerId = this.node?.peerId?.toString() ?? null;
    const multiaddrs = this.node?.getMultiaddrs() ?? [];

    // Counts only — drop the per-connection `paths[]` array to keep /status cheap.
    const { paths: _paths, ...connectionPaths } =
      this.node?.getConnectionPaths() ?? emptyConnectionPathSummary();
    const claim = this.options.claim();
    const invitation = this.options.invitation();
    const ownerGrant = this.options.ownerGrant();
    const removal = this.options.removal();

    return {
      status: healthState(isRunning, removal),
      timestamp: new Date().toISOString(),
      uptime: (Date.now() - this.startTime.getTime()) / 1000,
      peerId,
      multiaddrs,
      node: {
        running: isRunning,
        peerId,
        // No node is attached to a node started removed; the marker names the party.
        partyId: this.node?.partyId ?? removal?.partyId ?? '',
        nodeClass: this.options.nodeClass,
        roles: this.options.roles,
        strands: { total: strands.size, syncing, active, idle, hibernating },
        connectionPaths,
        strandPorts: this.node?.strandPortReport() ?? NO_STRAND_PORTS,
        publicReach: this.options.publicReach(),
        claim: claimState(claim),
        ...(claim.claimedBy !== undefined ? { claimedBy: claim.claimedBy } : {}),
        ...(invitation ? { invitation } : {}),
        ...(ownerGrant ? { ownerGrant } : {}),
        removed: removal ? { stampId: removal.stampId, signerKey: removal.signerKey, at: removal.at } : null,
        extensions: this.options.extensions(),
      },
    };
  }

  private getMetrics(): MetricsData {
    const strands = this.node?.getStrands() ?? new Map();
    const { syncing, active, idle, hibernating } = countStrandStatuses(strands);

    const paths = this.node?.getConnectionPaths() ?? emptyConnectionPathSummary();
    const strandPorts = this.node?.strandPortReport() ?? NO_STRAND_PORTS;
    // Only emit labelled series for transports actually in use.
    const byTransport: Record<string, number> = {};
    for (const [transport, count] of Object.entries(paths.byTransport)) {
      if (count > 0) byTransport[transport] = count;
    }

    return {
      cadre_node_running: this.node?.isRunning ? 1 : 0,
      cadre_node_uptime_seconds: (Date.now() - this.startTime.getTime()) / 1000,
      cadre_strands_total: strands.size,
      cadre_strands_syncing: syncing,
      cadre_strands_active: active,
      cadre_strands_idle: idle,
      cadre_strands_hibernating: hibernating,
      cadre_strand_ports_bound: strandPorts.bound.length,
      cadre_connections_total: paths.total,
      cadre_connections_relayed: paths.relayed,
      cadre_connections_direct: paths.direct,
      cadre_connections_stuck_on_relay: paths.stuckOnRelay,
      cadre_connections_by_transport: byTransport,
    };
  }

  // NOTE: the emitted text is hand-built from string literals, so a field added to MetricsData
  // but never formatted (or vice versa) is silent — the well-formedness test only checks the
  // lines that are emitted. If this metric set grows much, drive the text off a field table.
  private formatPrometheusMetrics(data: MetricsData): string {
    const lines: string[] = [
      '# HELP cadre_node_running Whether the cadre node is running (1=yes, 0=no)',
      '# TYPE cadre_node_running gauge',
      `cadre_node_running ${data.cadre_node_running}`,
      '',
      '# HELP cadre_node_uptime_seconds Uptime of the cadre node in seconds',
      '# TYPE cadre_node_uptime_seconds counter',
      `cadre_node_uptime_seconds ${data.cadre_node_uptime_seconds.toFixed(3)}`,
    ];
    return lines
      .concat(this.formatStrandMetrics(data))
      .concat(this.formatConnectionMetrics(data))
      .join('\n');
  }

  private formatStrandMetrics(data: MetricsData): string[] {
    return [
      '', '# HELP cadre_strands_total Total number of strands',
      '# TYPE cadre_strands_total gauge',
      `cadre_strands_total ${data.cadre_strands_total}`,
      '', '# HELP cadre_strands_syncing Number of joining strands still waiting for their first sync',
      '# TYPE cadre_strands_syncing gauge',
      `cadre_strands_syncing ${data.cadre_strands_syncing}`,
      '', '# HELP cadre_strands_active Number of active strands',
      '# TYPE cadre_strands_active gauge',
      `cadre_strands_active ${data.cadre_strands_active}`,
      '', '# HELP cadre_strands_idle Number of idle strands',
      '# TYPE cadre_strands_idle gauge',
      `cadre_strands_idle ${data.cadre_strands_idle}`,
      '', '# HELP cadre_strands_hibernating Number of hibernating strands',
      '# TYPE cadre_strands_hibernating gauge',
      `cadre_strands_hibernating ${data.cadre_strands_hibernating}`,
      '', '# HELP cadre_strand_ports_bound Number of direct listen ports the running strand nodes have bound',
      '# TYPE cadre_strand_ports_bound gauge',
      `cadre_strand_ports_bound ${data.cadre_strand_ports_bound}`,
    ];
  }

  private formatConnectionMetrics(data: MetricsData): string[] {
    const lines = [
      '', '# HELP cadre_connections_total Total open connections',
      '# TYPE cadre_connections_total gauge',
      `cadre_connections_total ${data.cadre_connections_total}`,
      '', '# HELP cadre_connections_relayed Connections via a /p2p-circuit relay',
      '# TYPE cadre_connections_relayed gauge',
      `cadre_connections_relayed ${data.cadre_connections_relayed}`,
      '', '# HELP cadre_connections_direct Direct (non-relayed) connections',
      '# TYPE cadre_connections_direct gauge',
      `cadre_connections_direct ${data.cadre_connections_direct}`,
      '', '# HELP cadre_connections_stuck_on_relay Relayed connections past the settle window with no direct sibling',
      '# TYPE cadre_connections_stuck_on_relay gauge',
      `cadre_connections_stuck_on_relay ${data.cadre_connections_stuck_on_relay}`,
      '', '# HELP cadre_connections_by_transport Open connections by transport',
      '# TYPE cadre_connections_by_transport gauge',
    ];
    for (const [transport, count] of Object.entries(data.cadre_connections_by_transport)) {
      lines.push(`cadre_connections_by_transport{transport="${transport}"} ${count}`);
    }
    return lines;
  }

  private async startHealthServer(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.healthServer = http.createServer(async (req, res) => {
        const url = new URL(req.url ?? '/', `http://localhost`);

        try {
          if (url.pathname === '/health' || url.pathname === '/') {
            const status = this.getHealthStatus();
            const isHealthy = status.status === 'healthy';
            res.writeHead(isHealthy ? 200 : 503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: status.status }));
          } else if (url.pathname === '/ready') {
            const isReady = this.node?.isRunning ?? false;
            res.writeHead(isReady ? 200 : 503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ready: isReady }));
          } else if (url.pathname === '/status') {
            const status = this.getHealthStatus();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(status, null, 2));
          } else if (url.pathname === '/seed' && req.method === 'POST' && this.options.seedToken.length > 0) {
            // Seed delivery is registered only when a token is configured;
            // otherwise it falls through to 404 (no remotely-mutable surface).
            await this.handleSeedRequest(req, res);
          } else if (url.pathname === '/public-reach' && req.method === 'PUT' && this.options.startupToken.length > 0) {
            // Registered only with a startup token, as `/seed` is with its own; the route itself
            // then refuses anything but a same-machine request.
            await this.handlePublicReachRequest(req, res);
          } else {
            this.notFound(res);
          }
        } catch (error) {
          log('Health server error: %o', error);
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end('Internal Server Error');
        }
      });

      this.healthServer.on('error', reject);
      this.healthServer.listen(this.options.healthPort, '0.0.0.0', () => {
        log('Health server listening on port %d', this.options.healthPort);
        resolve();
      });
    });
  }

  /**
   * `PUT /public-reach`: replace where this machine is reachable from outside with the
   * `PublicReach` in the body, and answer the value then in force. For a manager that learns
   * the machine's port mapping while the node runs — a router entry that lands, a container's
   * published ports — since a strand node's direct port is chosen by the operating system and
   * so cannot be named in a config file (`docs/network/strand-addressing.md` → "A node's own
   * public address").
   *
   * Three gates, in this order: the request must come from this machine, carry the startup
   * token, and find a node attached. The loopback refusal is a 404 rather than a 403 so that
   * from off the machine the route is indistinguishable from one that was never registered.
   */
  private async handlePublicReachRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!isLoopbackRequest(req)) {
      this.notFound(res);
      return;
    }
    const refusal = bearerRefusal(req, this.options.startupToken);
    if (refusal) {
      logBearerRefusal(PUBLIC_REACH_ROUTE, refusal);
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'unauthorized' }));
      return;
    }
    // A node started removed runs no node at all, and its reach is then only what the config
    // said; there is nothing for a replacement to take effect on.
    if (!this.node) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Node not attached' }));
      return;
    }
    const body = await readBoundedBody(req, res);
    if (body === undefined) return;

    try {
      // NOTE: a field the reach does not name is dropped, not refused — `{"port":…}` for
      // `ports` reads as "no restriction" rather than as an error. The 200 echoes the value
      // actually in force, which is what a caller has to compare against; a manager that
      // instead assumes its body took would re-send on every poll. If that is ever seen,
      // refuse an unknown key here rather than silently narrowing the body.
      const applied = this.options.applyPublicReach(JSON.parse(body) as PublicReach);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ publicReach: applied }));
    } catch (error) {
      // Malformed JSON and a reach cadre-core refuses answer alike: the value in force is
      // unchanged either way, and the message names the field at fault.
      log('Public reach request error: %o', error);
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: error instanceof Error ? error.message : 'Invalid request' }));
    }
  }

  private notFound(res: http.ServerResponse): void {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  }

  private async handleSeedRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // Authenticate the *delivery path* before touching the body. This gate only
    // stops anonymous peers from driving applySeed / peer-store mutation; it does
    // NOT imply the seed contents are trusted. Trust is anchored separately by
    // the node's `seedTrustPolicy` (operator-pinned owner keys unioned with the
    // node-local trusted-owner anchor), evaluated inside the applySeed call
    // below — so a node with no pin rejects the seed even with a valid bearer.
    const refusal = bearerRefusal(req, this.options.seedToken);
    if (refusal) {
      logBearerRefusal(SEED_ROUTE, refusal);
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'unauthorized' }));
      return;
    }

    if (!this.node) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Node not attached' }));
      return;
    }

    const body = await readBoundedBody(req, res);
    if (body === undefined) return;

    try {
      const { seed } = JSON.parse(body) as { seed?: string };
      if (!seed) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'seed is required' }));
        return;
      }

      // Decode and apply the seed
      const { fromString } = await import('uint8arrays');
      const bytes = fromString(seed, 'base64url');
      const json = new TextDecoder().decode(bytes);
      const decodedSeed = JSON.parse(json);

      const result = await this.node.applySeed(decodedSeed);
      res.writeHead(result.success ? 200 : 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (error) {
      log('Seed request error: %o', error);
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: error instanceof Error ? error.message : 'Invalid request' }));
    }
  }

  private async startMetricsServer(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.metricsServer = http.createServer((req, res) => {
        const url = new URL(req.url ?? '/', `http://localhost`);

        try {
          if (url.pathname === '/metrics' || url.pathname === '/') {
            const metrics = this.getMetrics();
            const formatted = this.formatPrometheusMetrics(metrics);
            res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end(formatted);
          } else {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('Not Found');
          }
        } catch (error) {
          log('Metrics server error: %o', error);
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end('Internal Server Error');
        }
      });

      this.metricsServer.on('error', reject);
      this.metricsServer.listen(this.options.metricsPort, '0.0.0.0', () => {
        log('Metrics server listening on port %d', this.options.metricsPort);
        resolve();
      });
    });
  }

  private async stopServer(server: http.Server | null, name: string): Promise<void> {
    if (!server) return;
    return new Promise((resolve) => {
      server.close(() => {
        log('%s server stopped', name);
        resolve();
      });
    });
  }
}

