/**
 * `host.config.json` schema + I/O.
 *
 * This file captures the wizard's output. Subsystems (hosted nodes, NAT,
 * orchestrator) each own their own files under `<dataDir>/`; this is NOT
 * an umbrella config.
 *
 * Schema version: 3. `version` is a forward guard — a file whose version
 * does not match `CURRENT_VERSION` is rejected on read rather than
 * reinterpreted, so a future incompatible layout fails loudly instead of
 * being silently misread.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describeThrown, destinationPeerIdOf } from '@serfab/cadre-core';
// The host-wide extension list IS a cadre-cli `extensions` list — it is written into each
// child's generated `cadre.json` unchanged — so the entry type is the CLI's own rather than a
// copy that could drift from the key it fills. `CliConfig` is here for the same reason: the
// host-wide network settings below are keys of the child's own `network` block.
import type { CliConfig, ExtensionConfig } from '@serfab/cadre-cli';

export interface UpdatesConfig {
  /** When true, the daily-check timer auto-applies updates. Default false. */
  autoApply: boolean;
  /** Optional override for the manifest URL (env var still wins). */
  manifestUrl?: string;
}

/**
 * Non-secret push (FCM/APNs) settings. The actual private keys (and the FCM
 * service-account / APNs key identifiers) live in the secret store — see
 * `src/push/`. Only these app-config bits, which are safe to keep in plaintext
 * `host.config.json`, are stored here. Absent ⇒ push is not configured.
 */
export interface PushSettings {
  /** APNs app-config (the `.p8` private key + key/team ids stay in the secret store). */
  apns?: {
    /** App bundle id → APNs `apns-topic` header. */
    bundleId: string;
    /** `true` → production APNs host; false/undefined → sandbox (dev/TestFlight). */
    production?: boolean;
  };
  /** Per-(peer,strand) anti-spam cooldown (ms) forwarded into the node's push block. */
  cooldownMs?: number;
  /** Per-strand burst-coalescing window (ms) forwarded into the node's push block. */
  debounceMs?: number;
}

/**
 * Which addresses a hosted node's QR code carries (cadre-core's `selectNodeClaimAddresses`).
 * Absent ⇒ `{ lan: 'auto' }`. Read on every claim-code request, so an edit applies to the
 * next code shown.
 */
export interface ClaimAddressSettings {
  /**
   * The LAN address a phone at home dials: `'auto'` (the address on the router's subnet, else
   * the machine's primary one; none in public-IP mode), `'none'` (public addresses only), or an
   * IP address. Other private addresses (Docker bridges, VPNs) are left out either way.
   */
  lan?: string;
  /**
   * Exact addresses to put in every code instead, for an operator who knows better than the
   * rule, such as one name behind a proxy. Each names no destination peer (a relay address ends
   * at its `/p2p-circuit` hop); every node's code appends its own peer id.
   */
  addrs?: string[];
}

/** Why a `claimAddresses` value is unacceptable, naming the field; undefined when it is fine. */
export function claimAddressSettingsProblem(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '"claimAddresses" must be an object';
  const o = value as Record<string, unknown>;
  for (const key of Object.keys(o)) {
    if (key !== 'lan' && key !== 'addrs') return `Unknown setting "claimAddresses.${key}"`;
  }
  if (o.lan !== undefined) {
    if (typeof o.lan !== 'string' || (o.lan !== 'auto' && o.lan !== 'none' && isIP(o.lan) === 0)) {
      return '"claimAddresses.lan" must be "auto", "none" or an IP address';
    }
  }
  if (o.addrs !== undefined) {
    if (!Array.isArray(o.addrs) || !o.addrs.every((a) => typeof a === 'string')) {
      return '"claimAddresses.addrs" must be a list of multiaddr strings';
    }
    for (const addr of o.addrs as string[]) {
      const problem = exactClaimAddressProblem(addr);
      if (problem) return `"claimAddresses.addrs" entry "${addr}" ${problem}`;
    }
  }
  return undefined;
}

/**
 * Why one `claimAddresses.addrs` entry is unacceptable. It must not name its destination peer:
 * the list is host-wide and each hosted node's code appends its own peer id, so a named one
 * would be some other node's address in every code but that node's.
 */
function exactClaimAddressProblem(addr: string): string | undefined {
  let destination: string | null;
  try {
    destination = destinationPeerIdOf(addr.trim());
  } catch {
    return 'is not a valid multiaddr';
  }
  return destination === null ? undefined : 'must not end in /p2p/<peer id>: each node\'s own id is appended';
}

/**
 * Why an `extensions` value is unacceptable, naming the entry and key; undefined when it is fine.
 *
 * This is the SHAPE check cadre-cli's own configuration validator makes over the same list
 * (`config/schema.ts`'s `extensions` table) — `module` present and not blank, `options` a
 * mapping, `strandAccess` true or a list of app ids, `extensionAccess` true or a list of extension ids, no other key — repeated here because a list the host accepts becomes a child that
 * fails to start with no admin anywhere near it. What a package's `options` MEAN is the
 * package's own business and is checked only once the module is imported, in the child
 * (docs/cadre/extensions.md → "Naming the packages in a machine's configuration").
 */
export function extensionSettingsProblem(value: unknown): string | undefined {
  if (!Array.isArray(value)) return '"extensions" must be a list of { module, options?, strandAccess?, extensionAccess? } entries';
  for (const [index, entry] of (value as unknown[]).entries()) {
    const problem = extensionEntryProblem(entry, `extensions[${index}]`);
    if (problem) return problem;
  }
  return undefined;
}

/**
 * The keys one entry may carry, as a total map over {@link ExtensionConfig} rather than a hand
 * list: the type belongs to cadre-cli, so a key added there has to be answered here, and a
 * compile error is the only thing that asks. Without it this checker would quietly refuse a
 * key the CLI had started accepting.
 */
const EXTENSION_ENTRY_KEYS: Record<keyof Required<ExtensionConfig>, true> = { module: true, options: true, strandAccess: true, extensionAccess: true };

/** Why one `extensions` entry is unacceptable, named at the key path it sits at. */
function extensionEntryProblem(entry: unknown, at: string): string | undefined {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return `"${at}" must be an object`;
  const o = entry as Record<string, unknown>;
  for (const key of Object.keys(o)) {
    if (!Object.hasOwn(EXTENSION_ENTRY_KEYS, key)) return `Unknown setting "${at}.${key}"`;
  }
  if (typeof o.module !== 'string' || o.module.trim() === '') {
    return `"${at}.module" must be a package name or a path to the module's entry file`;
  }
  // `null` counts as absent, as it does in the CLI's checker: `options:` with its children
  // commented out parses to null, which means no settings.
  if (o.options !== undefined && o.options !== null && (typeof o.options !== 'object' || Array.isArray(o.options))) {
    return `"${at}.options" must be a mapping of settings for the package`;
  }
  if (o.strandAccess !== undefined && o.strandAccess !== true && !isIdList(o.strandAccess)) {
    return `"${at}.strandAccess" must be true (every app's strands) or a non-empty list of app ids`;
  }
  if (o.extensionAccess !== undefined && o.extensionAccess !== true && !isIdList(o.extensionAccess)) {
    return `"${at}.extensionAccess" must be true (every extension) or a non-empty list of extension ids`;
  }
  return undefined;
}

function isIdList(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0 && value.every((id) => typeof id === 'string' && id.trim() !== '');
}

/**
 * The keys of a child's `network` block that the operator of THIS MACHINE owns, each written
 * into every hosted node's generated `cadre.json` unchanged.
 *
 * Listed key by key rather than taken as the whole of cadre-cli's `network` block, because
 * most of that block is not the admin's to state: the orchestrator sets the reach keys (listen
 * addresses, public hosts, the port map, the shared strand port) per child from the ports it
 * allocated, and a key stated in both places would be overridden with no word to the admin.
 * A setting that describes the MACHINE rather than one node — and so is the admin's — joins
 * this list, {@link hostNetworkSettings} and the `host.config.json` key it is read from.
 */
export type HostNetworkSettings = Pick<NonNullable<CliConfig['network']>, 'connectionCounts'>;

/** The connection counts an admin may state, as the child's own `network` block spells them. */
export type ConnectionCountSettings = NonNullable<HostNetworkSettings['connectionCounts']>;

/**
 * The counts one `connectionCounts` block may carry, as a total map over the key it fills
 * rather than a hand list — the same discipline as {@link EXTENSION_ENTRY_KEYS}, and for the
 * same reason: a count Optimystic adds has to be answered here, and a compile error is the only
 * thing that asks.
 */
const CONNECTION_COUNT_KEYS: Record<keyof Required<ConnectionCountSettings>, true> = {
  maxConnections: true,
  inboundConnectionThreshold: true,
  maxIncomingPendingConnections: true,
};

/**
 * Why a `connectionCounts` value is unacceptable, naming the count; undefined when it is fine.
 *
 * Every count is optional and independent — a file raising `maxConnections` alone leaves the
 * other two at Optimystic's defaults. A value is held to what cadre-cli's own validator accepts
 * (a whole number of at least 1, within the safe-integer range), so a figure this host writes
 * into a child's config is one that child will accept: a count db-p2p refuses fails the node
 * partway through starting, with no admin anywhere near it.
 */
function connectionCountsProblem(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '"connectionCounts" must be an object';
  const o = value as Record<string, unknown>;
  for (const key of Object.keys(o)) {
    if (!Object.hasOwn(CONNECTION_COUNT_KEYS, key)) return `Unknown setting "connectionCounts.${key}"`;
  }
  for (const [key, count] of Object.entries(o)) {
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) {
      return `"connectionCounts.${key}" must be a whole number of 1 or more`;
    }
  }
  return undefined;
}

/**
 * The host-wide `network` keys to write into a spawned node's config, read from the admin's
 * file. The one place each such setting is mapped from its `host.config.json` key to the child's
 * — {@link HostProcessConfig.hostNetworkResolver} calls this per spawn and writes whatever it
 * returns, so a second setting needs nothing of the orchestrator.
 *
 * A key the admin left unset is left out rather than written as an empty object: a generated
 * config naming a key it does not need invites whoever reads it to think something is
 * configured.
 */
export function hostNetworkSettings(cfg: HostConfigFile): HostNetworkSettings {
  const counts = cfg.connectionCounts;
  return {
    ...(counts && Object.keys(counts).length > 0 ? { connectionCounts: counts } : {}),
  };
}

export interface HostConfigFile {
  version: 3;
  /** A stable per-install id, for log correlation. */
  installId: string;
  /** Localhost-only management UI + API listener port. */
  uiPort: number;
  /** Self-reference (convenient for service-host ExecStart). */
  dataDir: string;
  /** Whether UPnP/NAT-PMP should be attempted at start time. */
  upnpEnabled: boolean;
  /** ISO timestamp the wizard wrote this file. */
  installedAt: string;
  /** Installer (= package) version that wrote this file. */
  installerVersion: string;
  /** Update-flow settings; defaults: { autoApply: false }. */
  updates: UpdatesConfig;
  /**
   * Non-secret push settings (bundle id, sandbox/prod toggle, cooldown/debounce).
   * Optional — absent when push is not configured. Private keys never live here;
   * they are read from the secret store at node-spawn time (`src/push/`).
   */
  push?: PushSettings;
  /** Which addresses claim codes carry; absent ⇒ automatic. */
  claimAddresses?: ClaimAddressSettings;
  /**
   * Extension packages every hosted node on this machine loads, in the `extensions` shape
   * `cadre start` takes. Absent ⇒ {@link defaultExtensions} (the notifier); empty ⇒ none. A node
   * whose own record names a list runs that
   * list INSTEAD of this one ({@link HostedNode.extensions}); read on every spawn, so an edit
   * applies at a node's next spawn (docs/hosting/cadre-host.md → "Extension packages").
   */
  extensions?: ExtensionConfig[];
  /**
   * How many other machines each hosted node stays connected to, and how fast inbound
   * connections may arrive at it (docs/cadre/node.md → "Network options" for what each count
   * bounds). Host-wide rather than per node: the figures describe what THIS
   * MACHINE can carry and every node on it shares that, so a per-node override would be a
   * second place to state one capacity. Absent, or a count left out, ⇒ Optimystic's own default
   * — 16 connections, which several nodes reconnecting together on one machine can exhaust.
   * Read on every spawn, so an edit applies at a node's next spawn
   * (docs/hosting/cadre-host.md → "Child configuration").
   */
  connectionCounts?: ConnectionCountSettings;
}

/**
 * The extension packages a hosted node loads when `host.config.json` names none: the notifier
 * (`@serfab/cadre-notifier`), so a party's always-on machines can tell its people that something
 * arrived, with nothing to install or configure. It does nothing for a party until one of its
 * owner devices turns notices on. `"extensions": []` turns it off.
 *
 * By absolute path, resolved from here: the child (cadre-cli) resolves a package NAME from its own
 * location, which in some installs is not where this dependency was put.
 */
export function defaultExtensions(): ExtensionConfig[] {
  defaults ??= resolveDefaultExtensions();
  return defaults.map((entry) => ({ ...entry }));
}

/** Resolved once per process: where a dependency was installed does not change while it runs. */
let defaults: ExtensionConfig[] | undefined;

function resolveDefaultExtensions(): ExtensionConfig[] {
  try {
    return [{ module: fileURLToPath(import.meta.resolve('@serfab/cadre-notifier/node')) }];
  } catch (error) {
    // A build without the notifier: run nodes with no default package rather than failing every
    // spawn, and say so once, since notices then never go out from this machine.
    console.warn(`[cadre-host] the default notifier package could not be found; hosted nodes run without it: ${describeThrown(error)}`);
    return [];
  }
}

const CURRENT_VERSION = 3;

export function writeHostConfig(filePath: string, cfg: HostConfigFile): void {
  if (cfg.version !== CURRENT_VERSION) {
    throw new Error(`Refusing to write host.config.json with version=${cfg.version} (current: ${CURRENT_VERSION})`);
  }
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
}

/** Apply a partial patch to the persisted config (read-modify-write). */
export function updateHostConfig(
  filePath: string,
  patch: Partial<Omit<HostConfigFile, 'version'>>,
): HostConfigFile {
  const current = readHostConfig(filePath);
  const next: HostConfigFile = {
    ...current,
    ...patch,
    updates: { ...current.updates, ...(patch.updates ?? {}) },
    version: CURRENT_VERSION,
  };
  writeHostConfig(filePath, next);
  return next;
}

export function readHostConfig(filePath: string): HostConfigFile {
  const raw = readFileSync(filePath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Failed to parse host.config.json at ${filePath}: ${(err as Error).message}`, { cause: err });
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`host.config.json at ${filePath} is not a JSON object`);
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== CURRENT_VERSION) {
    throw new Error(
      `host.config.json at ${filePath} has unsupported version=${obj.version} (this build expects ${CURRENT_VERSION})`,
    );
  }
  if (!isHostConfigShape(obj)) {
    throw new Error(`host.config.json at ${filePath} is missing required fields`);
  }
  const claimAddressesProblem = obj.claimAddresses === undefined ? undefined : claimAddressSettingsProblem(obj.claimAddresses);
  if (claimAddressesProblem) throw new Error(`host.config.json at ${filePath}: ${claimAddressesProblem}`);
  const extensionsProblem = obj.extensions === undefined ? undefined : extensionSettingsProblem(obj.extensions);
  if (extensionsProblem) throw new Error(`host.config.json at ${filePath}: ${extensionsProblem}`);
  const countsProblem = obj.connectionCounts === undefined ? undefined : connectionCountsProblem(obj.connectionCounts);
  if (countsProblem) throw new Error(`host.config.json at ${filePath}: ${countsProblem}`);
  return obj;
}

function isHostConfigShape(v: unknown): v is HostConfigFile {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  if (
    typeof o.installId !== 'string' ||
    typeof o.uiPort !== 'number' ||
    typeof o.dataDir !== 'string' ||
    typeof o.upnpEnabled !== 'boolean' ||
    typeof o.installedAt !== 'string' ||
    typeof o.installerVersion !== 'string'
  ) {
    return false;
  }
  const updates = o.updates as Record<string, unknown> | undefined;
  if (!updates || typeof updates !== 'object') return false;
  if (typeof updates.autoApply !== 'boolean') return false;
  if (updates.manifestUrl !== undefined && typeof updates.manifestUrl !== 'string') return false;
  return true;
}
