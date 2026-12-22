/**
 * Public + internal types for the HostProcessOrchestrator.
 */

import type { ChildProcess } from 'node:child_process';
import type { NodeClass, PublicReach, PushCredentials } from '@serfab/cadre-core';
import type { ExtensionConfig } from '@serfab/cadre-cli';
import type { OrchestratorCreateRequest } from '@serfab/cadre-provider';
import type { HostNetworkSettings } from '../installer/config.js';

/**
 * What `HostProcessOrchestrator.createContainer` takes: the shared create request plus how
 * the node gets into its cadre — the claim secret of a node started waiting to be claimed
 * (`cadre-cli start` with `CADRE_CLAIM_SECRET`), or the cadre invitation it redeems
 * (`CADRE_INVITATION`). At most one of the two. Each is a credential and reaches the child
 * through its environment only: never as an argument (an argument shows in the process
 * list), never in `state.json`, never in a log line.
 *
 * It may also carry the node's own extension packages, which are not a credential and travel
 * in the generated config file instead.
 */
export type HostedSpawnRequest = OrchestratorCreateRequest & {
  /** The node's one-time claim secret, base64url. Absent, the child starts with no claim. */
  claimSecret?: string;
  /** An encoded cadre invitation the child redeems right after it starts. */
  invitation?: string;
  /**
   * The extension packages THIS node loads, from its hosted-node record. Present, it replaces
   * the host-wide list ({@link HostProcessConfig.extensionsResolver}) rather than adding to it;
   * absent, the node takes the host-wide list. Not a credential: it reaches the child in the
   * generated `cadre.json` only, as cadre-cli has no variable for the key.
   */
  extensions?: readonly ExtensionConfig[];
};

/** User-facing configuration for `HostProcessOrchestrator`. */
export interface HostProcessConfig {
  /** Root directory under which per-container workdirs live. */
  rootDir: string;
  /** Port allocation range (default 10000..20000). */
  portRange?: { start: number; end: number };
  /**
   * Ports the hosted nodes' SHARED strand WebSocket listeners are taken from, one per node
   * (default 21000..21255). Each node publishes every strand it serves on its own single port
   * (`CADRE_STRAND_WS_PORT`), so this range bounds how many NODES this host can make a strand
   * reachable for — 256 of them by default, which no deployment approaches. The numbers are
   * left where they were when a node took a block of 64 rather than one port, because shrinking
   * the default would migrate every persisted handle for nothing.
   *
   * Must not overlap {@link portRange} — refused at construction, since a node's control
   * port and its own strand port must never be the same number.
   */
  strandPortRange?: { start: number; end: number };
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
   * Where the node about to spawn is reachable from outside (`CADRE_PUBLIC_HOSTS` and
   * `CADRE_PUBLIC_PORTS`): the port-less hosts this MACHINE answers at, plus the outside
   * port number each of THIS node's ports is reached at and the TLS fronts that lead to it.
   * Every node the child runs — its strand nodes included — expands those hosts against the
   * ports it bound itself, keeping only the ones the map names, so a port nothing outside
   * leads to is not advertised.
   *
   * Takes the container id, the ports just allocated and the shared strand port: the map
   * names this child's own numbers, which is what a port-less host prefix cannot carry.
   *
   * Synchronous on purpose: both spawn paths allocate ports inside a window that must
   * contain no `await` (see `restoreDroppedHandles`), and the value depends on those ports.
   * Fail-soft — a throw is logged and the child starts with no declared host. Absent, or
   * empty, no node advertises a declared host and a child on the open internet still
   * publishes the public address its own interface holds (`@serfab/cadre-core`'s
   * `public-address.ts`).
   */
  publicReach?: (containerId: string, ports: NodePorts, strandWsPort?: number) => PublicReach;
  /**
   * The host-wide extension packages to write into a spawned node's `cadre.json`
   * (`config.extensions`), which the node imports at start and runs for its cadre once that
   * cadre has installed each one (docs/cadre/extensions.md). Called fresh on EVERY spawn, so an
   * admin's edit of `host.config.json` applies at a node's next spawn with no cadre-host
   * restart. A node whose spawn request carries its own list uses that instead
   * ({@link HostedSpawnRequest.extensions}).
   *
   * Synchronous for the reason {@link publicReach} is: both spawn paths allocate ports inside a
   * window that must contain no `await`, and `HostSettingsStore.read()` is a synchronous file
   * read anyway. Fail-soft in the same way too — a throw is logged and the child spawns with no
   * packages, because one malformed host config must not take every hosted node offline.
   */
  extensionsResolver?: () => readonly ExtensionConfig[];
  /**
   * The host-wide `network` settings to write into a spawned node's `cadre.json`
   * (`config.network`) — what the operator of this MACHINE states about it, which today is the
   * connection counts every node on it shares ({@link HostNetworkSettings}). Called fresh on
   * EVERY spawn, so an admin's edit of `host.config.json` applies at a node's next spawn with no
   * cadre-host restart, and returning `{}` writes no `network` key at all.
   *
   * Synchronous, and fail-soft, for the reasons {@link extensionsResolver} is: the spawn paths
   * allocate ports inside a window that must contain no `await`, and one malformed host config
   * must not take every hosted node offline. The node then starts on the defaults, which is
   * what it did before the admin stated anything.
   *
   * A resolver of the whole block rather than one per setting, so the next machine-wide network
   * setting is a key in `host.config.json` plus a line in `hostNetworkSettings`, with nothing to
   * add here or in the orchestrator.
   */
  hostNetworkResolver?: () => HostNetworkSettings;
}

/**
 * A `PUT /public-reach` a child answered with something other than 200, carrying that status
 * so the caller can tell the cases apart: 401 means the record's startup token is not the
 * child's and no retry will fix it, 503 a child that is running no node (one started
 * removed), anything else a failure the next pass retries.
 */
export class PublicReachRequestError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'PublicReachRequestError';
    this.status = status;
  }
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
  /**
   * The one WebSocket port every strand this node serves is published on — its share of
   * {@link HostProcessConfig.strandPortRange}, reaching the child as `CADRE_STRAND_WS_PORT`.
   * Absent when the range had no room, and then the child's strand nodes each bind a WebSocket
   * port the operating system picks, which nothing outside the child can open in advance.
   */
  strandWsPort?: number;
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
   * The one WebSocket port this node's strands are published on, or absent when the host's
   * strand port range had no room. See {@link Handle.strandWsPort}.
   */
  strandWsPort?: number;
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
