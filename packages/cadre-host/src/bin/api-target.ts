/**
 * Where a CLI command should send its management-API requests, and what to print
 * when the address turns out to belong to something else.
 *
 * `cadre-host`'s `join`, `node`, `nat`, `status` and `ui` commands are HTTP
 * clients of the running host. The port they need is not a constant: the
 * configured `uiPort` is only a preference, because `startListening` moves to one
 * of the next nine ports when it is taken. So the running host records the port
 * it bound (`../runtime-record.ts`) and these commands follow that record.
 *
 * Resolution order, the first source that names a port winning:
 *
 *   1. `--port`
 *   2. `CADRE_HOST_PORT`
 *   3. `<dataDir>/host.runtime.json`, when it still names a live process
 *   4. `uiPort` from `<dataDir>/host.config.json`
 *   5. 8765
 *
 * Resolution never exits and never throws. A missing config, a missing record,
 * malformed JSON in either and an unreadable file all fall through to the next
 * source — unlike `host.ts`'s `resolveHostPaths`, whose callers work on the data
 * directory itself and have nothing to do without it. Every command that
 * resolves reports which source it used when the result surprises the user.
 *
 * `--port` carries no default value on purpose: with one, nothing here could
 * tell "the user typed 8765" from "the user gave no port", and the record would
 * never be consulted.
 *
 * The one thing resolution cannot know is whether the program answering at that
 * address is cadre-host. The `x-cadre-host` response header settles that
 * (`../server/service-marker.ts`); {@link foreignReplyMessage} is what a client
 * prints when a reply arrives without it.
 */

import type { Command } from 'commander';
import { InvalidArgumentError } from 'commander';

import { readHostConfig } from '../installer/config.js';
import { configPath, defaultDataDir } from '../installer/paths.js';
import { detectPlatform } from '../installer/platform.js';
import { isRuntimeRecordLive, readRuntimeRecord, type HostRuntimeRecord } from '../runtime-record.js';
import { SERVICE_MARKER_HEADER } from '../server/service-marker.js';

/** The management API's port when nothing on this machine says otherwise. */
export const DEFAULT_API_PORT = 8765;
/** The API binds loopback only, and the origin guard accepts loopback names only. */
const DEFAULT_API_HOST = '127.0.0.1';

/** Which of the five sources named the port — used in the messages. */
export type ApiTargetSource = 'flag' | 'env' | 'runtime-record' | 'config' | 'default';

export interface ApiTarget {
  host: string;
  port: number;
  source: ApiTargetSource;
  /** The data directory the record and the config were read from. */
  dataDir: string;
  /** `http://<host>:<port>`, no trailing slash. */
  base: string;
}

export interface ApiTargetOptions {
  port?: number;
  host?: string;
  dataDir?: string;
}

/**
 * Add `--port`, `--host` and `--data-dir` to a command.
 *
 * Every command that talks to the running host takes the same three, so they are
 * declared once here rather than copied per command.
 */
export function withApiTargetOptions(cmd: Command): Command {
  return cmd
    .option('--port <port>', 'cadre-host management API port (default: the port the running host bound)', parsePortOption)
    .option('--host <host>', `cadre-host management API host (default: ${DEFAULT_API_HOST})`)
    .option('--data-dir <path>', 'Override the data directory (env: CADRE_HOST_DATA_DIR)');
}

/**
 * Commander parser for any `<port>` option, `--port` and `nat forward`'s
 * `--tcp`/`--ws` alike: a refusal here is commander's own error, not a silent
 * fallback to some other source.
 */
export function parsePortOption(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new InvalidArgumentError('expected a whole number from 1 to 65535.');
  }
  return n;
}

/** Never throws, never exits: every unreadable source falls through to the next. */
export function resolveApiTarget(opts: ApiTargetOptions): ApiTarget {
  const dataDir = resolveDataDir(opts.dataDir);
  if (opts.port !== undefined) return targetAt(opts.host ?? DEFAULT_API_HOST, opts.port, 'flag', dataDir);

  const fromEnv = portOf(process.env.CADRE_HOST_PORT);
  if (fromEnv !== undefined) return targetAt(opts.host ?? DEFAULT_API_HOST, fromEnv, 'env', dataDir);

  const live = liveRecord(dataDir);
  // The record's host as well as its port: the listener says where it bound, and
  // only an explicit `--host` overrules it.
  if (live) return targetAt(opts.host ?? live.host, live.port, 'runtime-record', dataDir);

  const configured = configuredPort(dataDir);
  if (configured !== undefined) return targetAt(opts.host ?? DEFAULT_API_HOST, configured, 'config', dataDir);

  return targetAt(opts.host ?? DEFAULT_API_HOST, DEFAULT_API_PORT, 'default', dataDir);
}

/**
 * Where `dataDir`'s own host is listening, or `null` when no live record says.
 *
 * This is the record on its own, with no flag or environment variable in front of
 * it — what a command prints to point the user at the right address after it
 * reached something else.
 */
export function liveHostTarget(dataDir: string): ApiTarget | null {
  const live = liveRecord(dataDir);
  return live ? targetAt(live.host, live.port, 'runtime-record', dataDir) : null;
}

/** The live record for `dataDir`, for a caller that needs the pid or the version too. */
export function liveRecord(dataDir: string): HostRuntimeRecord | null {
  const record = readRuntimeRecord(dataDir);
  return record && isRuntimeRecordLive(record) ? record : null;
}

/** The data directory a command works on: `--data-dir`, then the environment, then the platform default. */
export function resolveDataDir(dataDirOpt?: string): string {
  return dataDirOpt ?? process.env.CADRE_HOST_DATA_DIR ?? defaultDataDir(detectPlatform());
}

/**
 * What to print when a reply carried no `x-cadre-host` header: something else
 * holds the address this command used. `found` is where this data directory's own
 * host is listening, when a live record says.
 */
export function foreignReplyMessage(target: ApiTarget, found: ApiTarget | null): string {
  const lines = [
    `The service at ${target.base} is not cadre-host (its reply carried no ${SERVICE_MARKER_HEADER} header).`,
    found
      ? `cadre-host for ${found.dataDir} is listening at ${found.base}.`
      : `No cadre-host is running for ${target.dataDir} — start one with \`cadre-host start\`.`,
    `This command used ${describeSource(target)}. To point it elsewhere, pass --port, pass --data-dir, or set CADRE_HOST_PORT.`,
  ];
  return lines.join('\n');
}

/** How the port in `target` was arrived at, as a phrase for a sentence. */
export function describeSource(target: ApiTarget): string {
  switch (target.source) {
    case 'flag': return `port ${target.port} from --port`;
    case 'env': return `port ${target.port} from CADRE_HOST_PORT`;
    case 'runtime-record': return `port ${target.port} from the running host's record in ${target.dataDir}`;
    case 'config': return `port ${target.port} from host.config.json in ${target.dataDir}`;
    case 'default': return `the default port ${target.port} (nothing in ${target.dataDir} said otherwise)`;
  }
}

function targetAt(host: string, port: number, source: ApiTargetSource, dataDir: string): ApiTarget {
  return { host, port, source, dataDir, base: `http://${host}:${port}` };
}

/**
 * NOTE: a `CADRE_HOST_PORT` that does not name a port is ignored rather than
 * reported — resolution must not exit, and there is nowhere here to print. The
 * command then goes to the running host, which is what the user wanted anyway;
 * `cadre-host status` names the source it used. If a silently-ignored typo is
 * ever observed in practice, carry the rejected value on `ApiTarget` and let the
 * commands print it.
 */
function portOf(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : undefined;
}

/** `uiPort` from the install's config, or undefined when it cannot be read. */
function configuredPort(dataDir: string): number | undefined {
  try {
    return readHostConfig(configPath(dataDir)).uiPort;
  } catch {
    // Absent, unreadable, malformed or a version this build does not know: the
    // next source answers. `cadre-host start` is where a bad config is an error.
    return undefined;
  }
}
