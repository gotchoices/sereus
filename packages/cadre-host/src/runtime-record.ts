/**
 * Where the running host is listening — `<dataDir>/host.runtime.json`.
 *
 * `cadre-host start` writes this once the listener has bound and removes it on a
 * clean shutdown, so the commands that are HTTP clients of the management API
 * can find the port it actually bound rather than guessing the configured one
 * (`host.config.json`'s `uiPort` is only a preference: `startListening` falls
 * back to the next nine ports when it is taken). It describes the process, not
 * the install, which is why it is a separate file.
 *
 * The record is a hint, not state the host depends on: every source that reads it
 * falls back to the configured port, and a host whose record cannot be written
 * still serves. So a read answers `null` for a missing, malformed or unreadable
 * record rather than throwing, and a failed write is for the caller to report and
 * carry on past. The permission case is real — on Windows the service runs as
 * LocalSystem, so a command run by the installing user may be unable to read, or
 * to replace, what the service wrote (docs/hosting/cadre-host.md → "Limits and
 * accepted tradeoffs").
 *
 * A record that outlived its process is detected, not prevented: see
 * {@link isRuntimeRecordLive}.
 */

import { chmodSync, renameSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

import { runtimeRecordPath } from './installer/paths.js';
import { bootTimeMs, isPidAlive } from './orchestrator/pid-liveness.js';

export interface HostRuntimeRecord {
  /** The bound management-API port. May differ from host.config.json's uiPort. */
  port: number;
  /** The loopback host the listener bound. Always 127.0.0.1 today. */
  host: string;
  /** The cadre-host process that bound it. */
  pid: number;
  /** That process's cadre-host version. */
  version: string;
  /** When the listener bound, ISO 8601. */
  startedAt: string;
}

/**
 * The record in `dataDir`, or `null` when there is none to be had — absent,
 * not JSON, not the expected shape, or unreadable.
 */
export function readRuntimeRecord(dataDir: string): HostRuntimeRecord | null {
  let raw: string;
  try {
    raw = readFileSync(runtimeRecordPath(dataDir), 'utf8');
  } catch {
    // Absent (ENOENT) or unreadable (EACCES/EPERM) — both mean "no answer here".
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return isRuntimeRecord(parsed) ? parsed : null;
}

/**
 * Record the listener this process bound. Atomic (temp file, then rename), 0600 on
 * POSIX. Throws what the filesystem threw, leaving no temp file behind; the caller
 * reports it and keeps serving.
 */
export function writeRuntimeRecord(dataDir: string, record: HostRuntimeRecord): void {
  const path = runtimeRecordPath(dataDir);
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  try {
    renameSync(tmp, path);
  } catch (err) {
    // A half-written record is worse than none, and the data directory is not a
    // place to leave litter the next `start` would have to recognise.
    rmSync(tmp, { force: true });
    throw err;
  }
  // Again after the rename — some platforms carry the destination's old mode across it.
  if (process.platform !== 'win32') {
    chmodSync(path, 0o600);
  }
}

/**
 * Remove the record on a clean shutdown, but only while it is still `pid`'s own.
 *
 * A second `cadre-host start` on one data directory is a documented (if
 * discouraged) situation, and it overwrites the record with its own. The host that
 * stops first must not then delete the record of the one still listening.
 * A record that is already gone, or that cannot be read, is not an error.
 */
export function clearRuntimeRecord(dataDir: string, pid: number): void {
  if (readRuntimeRecord(dataDir)?.pid !== pid) return;
  rmSync(runtimeRecordPath(dataDir), { force: true });
}

/**
 * Whether `record` can still name a running host.
 *
 * Two gates, both needed. The pid must be alive; and the record must have been
 * written since the machine last booted, because after a reboot the operating
 * system hands the same low pids out again and a stale record would otherwise
 * point at whatever now holds its number.
 *
 * A live record is still no guarantee the port is cadre-host's — a pid can be
 * reused within one boot. The `x-cadre-host` response header is what settles
 * that (`src/server/service-marker.ts`).
 *
 * NOTE: `bootTimeMs()` is `Date.now() - os.uptime() * 1000`, which is approximate —
 * `os.uptime()` truncates to whole seconds, and a clock correction after boot moves
 * the figure. So a record written within about a second of boot, or before a forward
 * clock step, can be judged stale. The cost is falling back to the configured port,
 * which is where these commands looked before the record existed; if a host that
 * binds that early is ever seen ignoring its own record, store a monotonic stamp
 * (`os.uptime()` at write time) in the record and compare that instead.
 */
export function isRuntimeRecordLive(record: HostRuntimeRecord): boolean {
  const startedAt = Date.parse(record.startedAt);
  if (!Number.isFinite(startedAt) || startedAt < bootTimeMs()) return false;
  return isPidAlive(record.pid);
}

function isRuntimeRecord(value: unknown): value is HostRuntimeRecord {
  if (!value || typeof value !== 'object') return false;
  const o = value as Record<string, unknown>;
  return (
    typeof o.port === 'number' && Number.isInteger(o.port) && o.port >= 1 && o.port <= 65535
    && typeof o.host === 'string' && o.host.length > 0
    && typeof o.pid === 'number'
    && typeof o.version === 'string'
    && typeof o.startedAt === 'string'
  );
}
