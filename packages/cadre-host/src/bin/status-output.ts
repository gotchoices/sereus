/**
 * What `cadre-host status` prints.
 *
 * Four lines: whether the OS service is registered and running, what is answering
 * for this data directory, and the nodes that host runs. The service lines alone
 * do not answer "is cadre-host up" — `install --no-service` is a supported
 * deployment where the admin runs `cadre-host start` themselves, and the service
 * manager knows nothing about it (gotchoices/sereus#88).
 *
 * `status` is a report, so {@link probeHost} is the one client here that does not
 * exit: a connection that fails, and a reply from some other program, are both
 * results to print. The command exits 0 whatever the host's state.
 *
 * Two requests per invocation (`/api/status` and `/api/hosted-nodes`) — `status`
 * is on no hot path. The node counts come from `/api/hosted-nodes`, whose records
 * carry the statuses a user recognises; `/api/status`'s own `nodes` array is the
 * orchestrator's process handles, whose `partyId` stays at a placeholder until a
 * claimed node's next respawn.
 */

import { SERVICE_MARKER_HEADER } from '../server/service-marker.js';
import type { HostRuntimeRecord } from '../runtime-record.js';

import { describeSource, type ApiTarget } from './api-target.js';

/** Width of the `Label:` column, so the four lines align. */
const LABEL_WIDTH = 19;

/** The statuses `/api/hosted-nodes` reports, in the order a user reads them. */
const NODE_STATUS_ORDER = ['joined', 'joining', 'unclaimed', 'spawning', 'error'] as const;

/** What answered — or did not — at an {@link ApiTarget}. */
export type HostProbe =
  | {
    state: 'running';
    version?: string;
    uptimeSeconds?: number;
    /** Hosted-node status → how many, absent when that route could not be read. */
    nodes?: Record<string, number>;
    /** A marked host that still refused the request, e.g. `500`. */
    problem?: string;
  }
  | { state: 'foreign' }
  | { state: 'down'; reason: string };

/** Ask the host at `target` what it is, without exiting on any answer. */
export async function probeHost(target: ApiTarget): Promise<HostProbe> {
  let response: Response;
  try {
    response = await fetch(`${target.base}/api/status`, { method: 'GET' });
  } catch (err) {
    return { state: 'down', reason: (err as Error).message };
  }
  if (response.headers.get(SERVICE_MARKER_HEADER) === null) return { state: 'foreign' };

  // The nodes route is asked even when `/api/status` is unhappy: a host that fails
  // one of them may answer the other, and the `Nodes:` line says "the host did not
  // answer" — which has to be true when it says it.
  const service = response.ok ? await serviceBlockOf(response) : {};
  const nodes = await nodeCountsOf(target);
  return {
    state: 'running',
    ...(response.ok ? {} : { problem: `GET /api/status returned ${response.status}` }),
    ...(service.version !== undefined ? { version: service.version } : {}),
    ...(service.uptimeSeconds !== undefined ? { uptimeSeconds: service.uptimeSeconds } : {}),
    ...(nodes ? { nodes } : {}),
  };
}

/** The lines for the OS service. Plain `no` would read as "the host is down", which it is not. */
export function serviceStatusLines(status: { installed: boolean; running: boolean }): string[] {
  if (!status.installed) {
    return [
      labelled('Service installed', 'no (nothing registered — after `install --no-service`, run `cadre-host start` yourself)'),
      labelled('Service running', 'no'),
    ];
  }
  return [
    labelled('Service installed', 'yes'),
    labelled('Service running', status.running ? 'yes' : 'no'),
  ];
}

/**
 * The lines for the host itself. `record` is the live runtime record for the data
 * directory, when there is one — it carries the pid, which no route reports.
 */
export function hostStatusLines(
  target: ApiTarget,
  probe: HostProbe,
  record: HostRuntimeRecord | null,
): string[] {
  switch (probe.state) {
    case 'running': {
      const detail = runningDetail(probe, record, target);
      return [
        labelled('Host', `running at ${target.base}${detail ? ` (${detail})` : ''}`),
        labelled('Nodes', nodesSummary(probe.nodes)),
      ];
    }
    case 'foreign':
      return [
        labelled('Host', `another program answers at ${target.base} (no ${SERVICE_MARKER_HEADER} header)`),
        labelled('', expectedAt(target, record)),
      ];
    case 'down':
      return [
        labelled('Host', `not running — nothing answered at ${target.base}`),
        labelled('', `Tried ${describeSource(target)}. Start one with \`cadre-host start\`.`),
      ];
  }
}

/** Where cadre-host would be found instead of whatever answered. */
function expectedAt(target: ApiTarget, record: HostRuntimeRecord | null): string {
  if (record && record.port !== target.port) {
    return `cadre-host for ${target.dataDir} is listening at http://${record.host}:${record.port}.`;
  }
  return `This command used ${describeSource(target)}; no other address is recorded for ${target.dataDir}.`;
}

/** `pid 12345, cadre-host 2.4.0, up 3m` — each part only when it is known. */
function runningDetail(
  probe: Extract<HostProbe, { state: 'running' }>,
  record: HostRuntimeRecord | null,
  target: ApiTarget,
): string {
  const parts: string[] = [];
  // Only when the record names the port that answered — another data directory's
  // host, or a record left by a previous run, must not lend its pid to this line.
  if (record && record.port === target.port) parts.push(`pid ${record.pid}`);
  if (probe.version !== undefined) parts.push(`cadre-host ${probe.version}`);
  if (probe.uptimeSeconds !== undefined) parts.push(formatUptime(probe.uptimeSeconds));
  if (probe.problem !== undefined) parts.push(probe.problem);
  return parts.join(', ');
}

/** `2 joined, 1 unclaimed`, or why there is no count. */
function nodesSummary(counts: Record<string, number> | undefined): string {
  if (!counts) return 'unknown (the host did not answer `GET /api/hosted-nodes`)';
  const known = NODE_STATUS_ORDER.filter((status) => (counts[status] ?? 0) > 0).map((status) => `${counts[status]} ${status}`);
  const extra = Object.keys(counts)
    .filter((status) => !(NODE_STATUS_ORDER as ReadonlyArray<string>).includes(status) && counts[status]! > 0)
    .sort()
    .map((status) => `${counts[status]} ${status}`);
  const all = [...known, ...extra];
  return all.length > 0 ? all.join(', ') : 'none (run `cadre-host join` to start one)';
}

/** Coarse on purpose: an operator reads "how long has it been up", not a duration to the second. */
function formatUptime(seconds: number): string {
  if (seconds < 60) return `up ${Math.max(0, Math.round(seconds))}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `up ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `up ${hours}h ${minutes % 60}m`;
  return `up ${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** The `service` block of `GET /api/status`, as far as it can be trusted over HTTP. */
async function serviceBlockOf(response: Response): Promise<{ version?: string; uptimeSeconds?: number }> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return {};
  }
  const service = (body as { service?: { version?: unknown; uptimeSeconds?: unknown } }).service;
  return {
    ...(typeof service?.version === 'string' ? { version: service.version } : {}),
    ...(typeof service?.uptimeSeconds === 'number' ? { uptimeSeconds: service.uptimeSeconds } : {}),
  };
}

/** Hosted-node status → count, or undefined when the route could not be read. */
async function nodeCountsOf(target: ApiTarget): Promise<Record<string, number> | undefined> {
  try {
    const response = await fetch(`${target.base}/api/hosted-nodes`, { method: 'GET' });
    if (!response.ok) return undefined;
    const body = await response.json() as { data?: { nodes?: Array<{ status?: unknown }> } };
    const nodes = body.data?.nodes;
    if (!Array.isArray(nodes)) return undefined;
    const counts: Record<string, number> = {};
    for (const node of nodes) {
      const status = typeof node.status === 'string' ? node.status : 'unknown';
      counts[status] = (counts[status] ?? 0) + 1;
    }
    return counts;
  } catch {
    return undefined;
  }
}

function labelled(label: string, value: string): string {
  return `${label === '' ? '' : `${label}:`}`.padEnd(LABEL_WIDTH) + value;
}
