/**
 * Public + internal types for the HostProcessOrchestrator.
 */

import type { ChildProcess } from 'node:child_process';
import type { NodeClass, PushCredentials } from '@serfab/cadre-core';
import type { OrchestratorCreateRequest, PortBlock } from '@serfab/cadre-provider';

/**
 * What `HostProcessOrchestrator.createContainer` takes: the shared create request plus how
 * the node gets into its cadre — the claim secret of a node started waiting to be claimed
 * (`cadre-cli start` with `CADRE_CLAIM_SECRET`), or the cadre invitation it redeems
 * (`CADRE_INVITATION`). At most one of the two. Each is a credential and reaches the child
 * through its environment only: never as an argument (an argument shows in the process
 * list), never in `state.json`, never in a log line.
 */
export type HostedSpawnRequest = OrchestratorCreateRequest & {
  /** The node's one-time claim secret, base64url. Absent, the child starts with no claim. */
  claimSecret?: string;
  /** An encoded cadre invitation the child redeems right after it starts. */
  invitation?: string;
};

/** User-facing configuration for `HostProcessOrchestrator`. */
export interface HostProcessConfig {
  /** Root directory under which per-container workdirs live. */
  rootDir: string;
  /** Port allocation range (default 10000..20000). */
  portRange?: { start: number; end: number };
  /**
   * Ports the hosted nodes' strand listeners are taken from, carved into one disjoint
   * block per node (default 21000..21255). One contiguous host-wide range is what makes
   * a router rule a single instruction: forward the range once and every node's strands
   * are covered, whatever strands come and go.
   *
   * Must not overlap {@link portRange} — refused at construction, since a node's control
   * port and one of its own strand ports must never be the same number.
   */
  strandPortRange?: { start: number; end: number };
  /**
   * How many strand ports each hosted node gets (default 64). A strand node's two listen
   * entries (TCP and WebSocket) take two ports, so 64 is 32 strands per node. Refused at
   * construction when it is not a positive whole number, or is wider than
   * {@link strandPortRange}.
   */
  strandPortBlockSize?: number;
  /** Default resource limits (memory only in v1). */
  defaultResources?: { memoryLimit?: string };
  /** SIGTERM → SIGKILL grace period (default 10000 ms). */
  stopTimeoutMs?: number;
  /** Log rotation: bytes per file (default 10 MB). */
  logMaxBytes?: number;
  /** Log rotation: max rotated files (default 5). */
  logMaxFiles?: number;
  /**
   * Test-only hook: override the child entrypoint. When set, the orchestrator
   * spawns `node <entrypoint> ...` instead of resolving `@serfab/cadre-cli`.
   */
  spawn?: { entrypoint?: string };
  /**
   * Resolver for the platform push credentials (FCM/APNs) to inject into a
   * spawned strand-participating node's `cadre.json` (`config.push`). Called
   * fresh on EVERY spawn/re-spawn so the secret store stays the source of truth
   * and no raw private key is ever persisted in `state.json`. Returns `undefined`
   * when no push credentials are configured (the default — push is opt-in). The
   * resolver itself is responsible for rejecting a partial credential set.
   */
  pushResolver?: PushCredentialsResolver;
  /**
   * The public multiaddrs a node about to spawn should announce beside its listen
   * addresses (`CADRE_APPEND_ANNOUNCE_ADDRS`), given its container id and the ports just
   * allocated to it. Synchronous on purpose: both spawn paths allocate ports inside a
   * window that must contain no `await` (see `restoreDroppedHandles`), and the addresses
   * depend on those ports. A throw is logged and the node starts announcing nothing extra.
   * Absent, no node announces anything beyond what libp2p reports.
   */
  announceAddrs?: (containerId: string, ports: NodePorts) => string[];
  /**
   * The port-less hosts this MACHINE is reachable at (`CADRE_PUBLIC_HOSTS`), which every
   * node the child runs — its strand nodes included — expands against the ports it bound
   * itself. Takes no container id or ports precisely because it names none: that is what
   * makes it inheritable by a node whose port the operating system chose.
   *
   * Synchronous and fail-soft for the same reasons as {@link announceAddrs}. Absent, or
   * empty, no node advertises a declared host and a child on the open internet still
   * publishes the public address its own interface holds (`@serfab/cadre-core`'s
   * `public-address.ts`).
   */
  publicHosts?: () => string[];
}

/**
 * Resolves the push credentials to inject into a node being spawned. Re-invoked
 * per spawn so a restart re-reads the secret store rather than replaying stale
 * (or persisted) material. See {@link HostProcessConfig.pushResolver}.
 */
export type PushCredentialsResolver = () => Promise<PushCredentials | undefined>;

/**
 * Per-child allocated ports.
 *
 * A handle read back from a `state.json` written by an older build lacks every key
 * added since, whatever this type says — the node-set helpers in `port-allocator.ts`
 * skip a missing key rather than reserving `undefined`.
 */
export interface NodePorts {
  health: number;
  metrics: number;
  /** libp2p TCP listener. */
  p2p: number;
  /**
   * libp2p WebSocket listener. The one a phone dials: a phone's node has no TCP
   * transport, so the `p2p` port is unreachable to it.
   */
  ws: number;
}

/** In-memory record per managed child. */
export interface Handle {
  containerId: string;
  dockerId: string;
  pid: number;
  startupToken: string;
  workdir: string;
  ports: NodePorts;
  spawnedAt: string;
  partyId: string;
  nodeClass: NodeClass;
  /** The public addresses the child was started announcing ({@link HostProcessConfig.announceAddrs}). */
  announcedAddrs: string[];
  /**
   * The declared hosts the child was started with ({@link HostProcessConfig.publicHosts},
   * reaching it as `CADRE_PUBLIC_HOSTS`). Recorded for the same reason as
   * `announcedAddrs`: a child reads it only at start, so the host compares it against what
   * it would hand out now and restarts the node when they differ (`AddressWatch`).
   */
  declaredHosts: string[];
  /**
   * The strand ports this node's strands are taken from — its share of
   * {@link HostProcessConfig.strandPortRange}, reaching the child as
   * `CADRE_STRAND_PORT_START` / `CADRE_STRAND_PORT_END`. Absent when the range had no
   * room, and then the child's strand nodes take operating-system ports instead.
   */
  strandPortBlock?: PortBlock;
  /** Live ChildProcess reference; absent after re-attach via init(). */
  child?: ChildProcess;
  /** Marked false when init() finds the PID dead or token mismatched. */
  alive: boolean;
}

/** Public view of a managed node — surfaced to `/api/nodes` callers. */
export interface ManagedNodeInfo {
  /** Friendly container id passed at create time. */
  id: string;
  /** Opaque dockerId (`pid:token`) — pass to stop/getStats/getLogs. */
  dockerId: string;
  partyId: string;
  nodeClass: NodeClass;
  /** Runtime state derived from `Handle.alive`. */
  status: 'running' | 'stopped';
  spawnedAt: string;
  workdir: string;
  ports: NodePorts;
  /**
   * The public addresses the node was started announcing. It learns them only at start,
   * so `NatService` compares this with the node's current public addresses and asks for
   * a restart when they differ.
   */
  announcedAddrs: string[];
  /**
   * The declared hosts the node was started with — learned only at start and compared on
   * the same terms as `announcedAddrs` (see `AddressWatch`).
   */
  declaredHosts: string[];
  /**
   * The strand ports this node's strands are taken from, or absent when the host's strand
   * port range had no room for a block. See {@link Handle.strandPortBlock}.
   */
  strandPortBlock?: PortBlock;
}

/**
 * Listener invoked when a managed node's lifecycle state changes
 * (create, child exit, manual stop). Subscribe via
 * `HostProcessOrchestrator.onStateChange`.
 */
export type NodeStateListener = (info: ManagedNodeInfo) => void;

const TOKEN_SEPARATOR = ':';

/**
 * Encode an opaque handle that callers treat the same way they treat a
 * Docker container hash. The shape is `<pid>:<token>`; tokens are hex
 * generated from `crypto.randomBytes` so they never contain `:`.
 */
export function encodeDockerId(pid: number, token: string): string {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`Invalid pid for docker id: ${pid}`);
  }
  if (token.length === 0 || token.includes(TOKEN_SEPARATOR)) {
    throw new Error(`Invalid token for docker id: ${JSON.stringify(token)}`);
  }
  return `${pid}${TOKEN_SEPARATOR}${token}`;
}

export function decodeDockerId(id: string): { pid: number; token: string } {
  const idx = id.indexOf(TOKEN_SEPARATOR);
  if (idx <= 0) {
    throw new Error(`Malformed dockerId: ${id}`);
  }
  const pid = Number.parseInt(id.slice(0, idx), 10);
  const token = id.slice(idx + 1);
  if (!Number.isInteger(pid) || pid <= 0 || token.length === 0) {
    throw new Error(`Malformed dockerId: ${id}`);
  }
  return { pid, token };
}
