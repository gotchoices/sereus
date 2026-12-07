import http from 'node:http';
import debug from 'debug';
import { emptyConnectionPathSummary } from '@serfab/cadre-core';
import type { CadreNode, CadreRemoval, ConnectionPathSummary, NodeRoles, StrandInstance, StrandPortReport } from '@serfab/cadre-core';
import { bearerRefusal, type BearerRefusal } from './bearer.js';

const log = debug('cadre:cli:health');

const SEED_REFUSAL_REASONS: Record<BearerRefusal, string> = {
  missing: 'no bearer token presented',
  mismatch: 'bearer token does not match this node\'s seed token',
};

/**
 * Record a `POST /seed` refused at the bearer gate — on stderr as well as the
 * debug log, like the node's other seed events, because a node refusing its
 * orchestrator's credential otherwise leaves nothing in its own log to explain
 * a loan that never gets seeded. Says why, never what was presented.
 *
 * NOTE: one stderr line per refused request, unthrottled — a client hammering
 * `/seed` fills the node's log (the orchestrator rotates it by size). If that is
 * ever seen, rate-limit this line.
 */
function logSeedRefusal(refusal: BearerRefusal): void {
  const reason = SEED_REFUSAL_REASONS[refusal];
  log('POST /seed refused (401): %s', reason);
  console.error(`✗ Seed request refused (401): ${reason}`);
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

/** Maximum seed request body size (256 KiB) — seeds are small. Mirrors AdminServer. */
const MAX_SEED_BODY_BYTES = 256 * 1024;

/**
 * What `/status` and `/metrics` report about this machine's strand ports when no node is attached
 * yet: nothing bound, nothing claimed, nothing short.
 */
const NO_STRAND_PORTS: StrandPortReport = { bound: [], claimed: [], outOfRange: 0 };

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
     * Which ports this machine's strand nodes hold, so a manager can make them reachable from
     * outside: `bound` is what the running nodes are listening on, `claimed` is what they hold out
     * of `network.strandPortRange` (hibernating strands included), and `outOfRange` counts the
     * listen entries the range had no room for. Straight from `CadreNode.strandPortReport()`.
     */
    strandPorts: StrandPortReport;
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
  /** How many direct listen ports the running strand nodes have bound — what a manager keeps open. */
  cadre_strand_ports_bound: number;
  /** How many strand listen entries the configured port range had no room for; above zero: enlarge it. */
  cadre_strand_ports_out_of_range: number;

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
      claim: options.claim ?? (() => ({ secretConfigured: false })),
      invitation: options.invitation ?? (() => undefined),
      ownerGrant: options.ownerGrant ?? (() => undefined),
      removal: options.removal ?? (() => undefined),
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
        claim: claimState(claim),
        ...(claim.claimedBy !== undefined ? { claimedBy: claim.claimedBy } : {}),
        ...(invitation ? { invitation } : {}),
        ...(ownerGrant ? { ownerGrant } : {}),
        removed: removal ? { stampId: removal.stampId, signerKey: removal.signerKey, at: removal.at } : null,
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
      cadre_strand_ports_out_of_range: strandPorts.outOfRange,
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
      '', '# HELP cadre_strand_ports_out_of_range Number of strand listen entries the configured port range had no room for',
      '# TYPE cadre_strand_ports_out_of_range gauge',
      `cadre_strand_ports_out_of_range ${data.cadre_strand_ports_out_of_range}`,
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
          } else {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('Not Found');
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

  private async handleSeedRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // Authenticate the *delivery path* before touching the body. This gate only
    // stops anonymous peers from driving applySeed / peer-store mutation; it does
    // NOT imply the seed contents are trusted. Trust is anchored separately by
    // the node's `seedTrustPolicy` (operator-pinned owner keys unioned with the
    // node-local trusted-owner anchor), evaluated inside the applySeed call
    // below — so a node with no pin rejects the seed even with a valid bearer.
    const refusal = bearerRefusal(req, this.options.seedToken);
    if (refusal) {
      logSeedRefusal(refusal);
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'unauthorized' }));
      return;
    }

    if (!this.node) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Node not attached' }));
      return;
    }

    // Read request body, bounded so an unauthenticated-sized body can't be used
    // for memory exhaustion before the JSON parse.
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = chunk as Buffer;
      total += buf.length;
      if (total > MAX_SEED_BODY_BYTES) {
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'Request body too large' }));
        return;
      }
      chunks.push(buf);
    }
    const body = Buffer.concat(chunks).toString('utf8');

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

