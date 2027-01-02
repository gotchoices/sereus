/**
 * The latest release, as npm reports it.
 *
 * `npm view <pkg>@latest version cadreHost --json` runs through the operator's own
 * npm configuration (registry, mirror, proxy, auth), the same npm that will install
 * the update. `cadreHost.minPreviousVersion` in a release's package.json names the
 * oldest version that may step straight to it; npm prints a bare version string
 * when the release carries no `cadreHost` block.
 */

import type { NpmExecutor } from './apply.js';
import { UpdateErrorException } from './types.js';
import { parseVersion } from './version.js';

export interface LatestRelease {
  version: string;
  minPreviousVersion?: string;
}

function isVersion(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  try {
    parseVersion(v);
    return true;
  } catch {
    return false;
  }
}

export async function latestFromNpm(executor: NpmExecutor, npmPackage: string): Promise<LatestRelease> {
  let result;
  try {
    result = await executor(['view', `${npmPackage}@latest`, 'version', 'cadreHost', '--json']);
  } catch (err) {
    throw new UpdateErrorException('check_failed', `npm view ${npmPackage} threw: ${(err as Error).message}`);
  }
  if (result.exitCode !== 0) {
    const detail = (result.stderr || result.stdout).trim().split('\n').slice(-3).join(' ');
    throw new UpdateErrorException('check_failed', `npm view ${npmPackage} failed (exit ${result.exitCode}): ${detail}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new UpdateErrorException('check_failed', `npm view ${npmPackage} printed no JSON: ${result.stdout.slice(0, 200)}`);
  }
  const record = typeof parsed === 'string' ? { version: parsed } : parsed as { version?: unknown; cadreHost?: { minPreviousVersion?: unknown } };
  const version = record.version;
  if (!isVersion(version)) {
    throw new UpdateErrorException('check_failed', `npm view ${npmPackage} returned no usable version: ${result.stdout.slice(0, 200)}`);
  }
  const minPrevious = record.cadreHost?.minPreviousVersion;
  return {
    version,
    ...(isVersion(minPrevious) ? { minPreviousVersion: minPrevious } : {}),
  };
}
