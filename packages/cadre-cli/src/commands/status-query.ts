import { describeThrown, type NodeRoles } from '@serfab/cadre-core';
import type { HealthStatus, InvitationStatus, OwnerGrantRedemptionStatus } from '../server/health.js';

/**
 * Minimal subset of the global `fetch` this module depends on. Declaring it
 * explicitly (rather than `typeof fetch`) keeps the testable seam easy to stub:
 * a test passes a function returning `{ ok, status, json }` with no need to
 * fabricate a full `Response`.
 */
export type FetchLike = (
  url: string,
  init?: { signal?: AbortSignal }
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

/**
 * Discriminated outcome of probing a node's health `/status` endpoint.
 * `reachable: false` means "could not read a node here" — NOT "the node is
 * stopped". Callers must not collapse it into a bare `running: false`.
 */
export type RuntimeResult =
  | { reachable: true; url: string; status: HealthStatus }
  | { reachable: false; url: string; reason: string };

/** Static config-file summary, kept distinct from live runtime. */
export interface ConfigSummary {
  config: string;
  partyId: string;
  nodeClass: string;
  /** What the file's `nodeClass` and `roles` block resolve to together, not just the overrides. */
  roles: NodeRoles;
  bootstrapNodes: number;
  strandFilter: unknown;
  hibernation: boolean;
}

/** Live runtime fields surfaced from a reachable node's HealthStatus. */
export interface RuntimeLive {
  reachable: true;
  url: string;
  running: boolean;
  status: HealthStatus['status'];
  peerId: string | null;
  partyId: string;
  nodeClass: string;
  /** The running node's resolved roles, as it reports them; null from a node that reports none. */
  roles: NodeRoles | null;
  multiaddrs: string[];
  strands: HealthStatus['node']['strands'];
  uptime: number;
  /** Null unless an owner removed the node from its cadre (`partyId`); it then runs no node. */
  removed: HealthStatus['node']['removed'];
  /** How the invitation the node was started with stands; null on a node started without one. */
  invitation: InvitationStatus | null;
  /** How the owner grant the node was started with stands; null on a node started without one. */
  ownerGrant: OwnerGrantRedemptionStatus | null;
}

export interface RuntimeUnreachable {
  reachable: false;
  url: string;
  reason: string;
}

/** The machine-readable report: config summary (or null) plus runtime outcome. */
export interface StatusReport {
  config: ConfigSummary | null;
  runtime: RuntimeLive | RuntimeUnreachable;
}

/**
 * Probe the health `/status` endpoint, returning a discriminated result.
 *
 * Never throws: a transport failure (ECONNREFUSED), a non-2xx response, a body
 * that won't parse, or a timeout all resolve to `{ reachable: false }`. The
 * fetch is raced against an AbortController-backed timeout so a hung connection
 * (a fetch impl that never settles) still resolves after `timeoutMs`.
 */
export async function queryRuntime(
  fetchImpl: FetchLike,
  url: string,
  timeoutMs: number
): Promise<RuntimeResult> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeout = new Promise<RuntimeResult>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ reachable: false, url, reason: `timed out after ${timeoutMs}ms` });
    }, timeoutMs);
  });

  const attempt = attemptFetch(fetchImpl, url, controller.signal);

  try {
    return await Promise.race([attempt, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** One fetch attempt, classifying every failure mode into a RuntimeResult. */
async function attemptFetch(
  fetchImpl: FetchLike,
  url: string,
  signal: AbortSignal
): Promise<RuntimeResult> {
  try {
    const res = await fetchImpl(url, { signal });
    if (!res.ok) {
      return { reachable: false, url, reason: `node returned HTTP ${res.status}` };
    }
    const status = (await res.json()) as HealthStatus;
    return { reachable: true, url, status };
  } catch (err) {
    return { reachable: false, url, reason: describeThrown(err) };
  }
}

/**
 * Fold a config summary (or null) and a runtime probe into the report object
 * emitted by `--json`. Live runtime is the source of truth when reachable; the
 * unreachable branch deliberately carries NO `running` field.
 */
export function buildStatusReport(
  config: ConfigSummary | null,
  runtime: RuntimeResult
): StatusReport {
  if (runtime.reachable) {
    const s = runtime.status;
    return {
      config,
      runtime: {
        reachable: true,
        url: runtime.url,
        running: s.node.running,
        status: s.status,
        peerId: s.peerId,
        partyId: s.node.partyId,
        nodeClass: s.node.nodeClass,
        // `?? null` because the field is newer than the endpoint: a node from an older build
        // answers without it, and the report's own type promises null rather than a missing key.
        roles: s.node.roles ?? null,
        multiaddrs: s.multiaddrs,
        strands: s.node.strands,
        uptime: s.uptime,
        removed: s.node.removed ?? null,
        invitation: s.node.invitation ?? null,
        ownerGrant: s.node.ownerGrant ?? null,
      },
    };
  }
  return {
    config,
    runtime: { reachable: false, url: runtime.url, reason: runtime.reason },
  };
}

/** Render the human-readable report, labelling Configuration vs Runtime (live). */
export function formatStatusReport(report: StatusReport): string {
  const lines: string[] = [
    'Cadre Node Status',
    '─────────────────────────────────────────',
    ...formatConfigSection(report.config),
    '',
    ...formatRuntimeSection(report.runtime),
  ];
  return lines.join('\n');
}

function formatConfigSection(config: ConfigSummary | null): string[] {
  if (!config) {
    return ['Configuration:   (no config file found; skipped)'];
  }
  return [
    'Configuration:',
    `  Config:          ${config.config}`,
    `  Party ID:        ${config.partyId}`,
    `  Node class:      ${config.nodeClass}`,
    `  Roles:           ${formatRoles(config.roles)}`,
    `  Bootstrap Nodes: ${config.bootstrapNodes}`,
    `  Strand Filter:   ${JSON.stringify(config.strandFilter)}`,
    `  Hibernation:     ${config.hibernation ? 'enabled' : 'disabled'}`,
  ];
}

function formatRuntimeSection(runtime: RuntimeLive | RuntimeUnreachable): string[] {
  if (!runtime.reachable) {
    return [
      `Runtime: no running node reachable at ${runtime.url}`,
      `  Reason:          ${runtime.reason}`,
      '  Hint:            start a node with "cadre start"',
    ];
  }
  const s = runtime.strands;
  return [
    `Runtime (live):    ${runtime.url}`,
    `  Running:         ${runtime.running}`,
    `  Health:          ${runtime.status}`,
    `  Peer ID:         ${runtime.peerId ?? '(none)'}`,
    `  Party ID:        ${runtime.partyId}`,
    `  Node class:      ${runtime.nodeClass}`,
    `  Roles:           ${formatRoles(runtime.roles)}`,
    `  Strands:         total=${s.total} syncing=${s.syncing} active=${s.active} idle=${s.idle} hibernating=${s.hibernating}`,
    ...formatRemoval(runtime),
    ...formatRedemption('Invitation:', runtime.invitation),
    ...formatRedemption('Owner grant:', runtime.ownerGrant),
    ...formatMultiaddrs(runtime.multiaddrs),
  ];
}

/**
 * The resolved roles on one line, in the `name=value` shape the strand counts use. Built from the
 * object's own keys rather than naming the roles, so a role cadre-core adds shows up here without
 * an edit — including one a node of a different build reports.
 */
function formatRoles(roles: NodeRoles | null): string {
  if (!roles) return '(not reported)';
  return Object.entries(roles).map(([role, value]) => `${role}=${String(value)}`).join(' ');
}

function formatRemoval({ removed, partyId }: RuntimeLive): string[] {
  if (!removed) return [];
  const by = removed.signerKey ? `owner ${removed.signerKey.slice(0, 8)}` : 'an owner';
  return [`  Removed:         from cadre ${partyId} by ${by} at ${new Date(removed.at).toISOString()}; the node has stopped`];
}

/** A start-up redemption's line: its state, then what went wrong and whether starting again may help, or what it settled. */
function formatRedemption(label: string, status: OwnerGrantRedemptionStatus | null): string[] {
  if (!status) return [];
  const notes = status.state === 'failed'
    ? [status.error, status.retryable ? 'retryable: start again with the same one' : 'final']
    : [
      status.memberPeerId && `admitted by ${status.memberPeerId}`,
      status.alreadyOwner && 'already an owner, no use spent',
      status.ownerWired === false && 'owner key not wired until its row syncs',
    ];
  const text = notes.filter(Boolean).join('; ');
  return [`  ${label.padEnd(17)}${status.state}${text ? ` (${text})` : ''}`];
}

function formatMultiaddrs(multiaddrs: string[]): string[] {
  if (multiaddrs.length === 0) {
    return ['  Multiaddrs:      (none)'];
  }
  return ['  Multiaddrs:', ...multiaddrs.map((m) => `    - ${m}`)];
}
