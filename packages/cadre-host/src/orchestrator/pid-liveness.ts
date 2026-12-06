import { readFileSync } from 'node:fs';
import { uptime } from 'node:os';

/**
 * Cross-platform PID liveness check using only stdlib.
 *
 * `process.kill(pid, 0)` sends signal 0, which performs error checking
 * without actually delivering a signal:
 *   - returns successfully when the process exists and we have permission
 *   - throws EPERM when the process exists but is owned by another user
 *     (common on Windows where signals don't translate cleanly)
 *   - throws ESRCH when the process does not exist
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means the process exists but we lack permission to signal it.
    // That's still "alive" from a liveness perspective.
    return code === 'EPERM';
  }
}

/**
 * When this machine last booted, in ms since the epoch. A child recorded as spawned before
 * then cannot be alive, whatever its pid names now: after a reboot a pid is handed out again
 * from the same low range, often to a thread of cadre-host itself.
 */
export function bootTimeMs(): number {
  return Date.now() - uptime() * 1000;
}

/**
 * What Linux's `/proc` says about `pid`: `true` when it is a process (not a thread of another
 * one) whose command line contains `marker`, `false` when it is a thread or names something
 * else, and `undefined` where `/proc` cannot say (another platform, or the entry unreadable).
 *
 * Why a thread matters: `process.kill(tid, 0)` succeeds for a thread id, so {@link isPidAlive}
 * reports a dead child alive when its old pid is now a thread somewhere.
 */
export function procNames(pid: number, marker: string): boolean | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const tgid = /^Tgid:\s*(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1];
    if (tgid !== undefined && Number(tgid) !== pid) return false;
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').some((arg) => arg.includes(marker));
  } catch {
    return undefined;
  }
}
