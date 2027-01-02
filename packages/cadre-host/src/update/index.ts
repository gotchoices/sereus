/**
 * UpdateService — the composition root for the cadre-host update flow.
 *
 * Where the latest release comes from: npm (`npm-latest.ts`) by default, or a
 * signed manifest when a manifest URL is configured (settings or
 * `CADRE_HOST_UPDATE_MANIFEST_URL`).
 *
 * Background check cadence: once at start (`check()` called explicitly by
 * `cadre-host start` after the management API binds) and a 24-hour interval
 * timer thereafter. Background failures are silent — UI consumers see
 * `lastChecked` only when a check succeeds. `checkNow()` (the `update` command,
 * `POST /update/check`) throws instead.
 *
 * Apply flow: look up the latest release again (never trust the cached
 * `available`), refuse an install it cannot update (`install-location.ts`),
 * record `applyInProgress`, install the release the way the package was
 * installed, restart the service via the optional `ServiceRestarter`, and roll
 * back on failure. Applying is manual unless `autoApply` is on.
 */

import debug from 'debug';

import {
  applyUpdate,
  defaultNpmExecutor,
  type NpmExecutor,
  type ServiceRestarter,
} from './apply.js';
import {
  classifyInstall,
  npmBesideNode,
  packageRootOf,
  unwritableReason,
  type InstallLocation,
} from './install-location.js';
import { fetchManifest } from './manifest.js';
import { latestFromNpm } from './npm-latest.js';
import { isPlaceholderReleaseKey } from './release-key.js';
import { UpdateStateStore } from './store.js';
import {
  UpdateErrorException,
  type UpdateApplyResult,
  type UpdateInstallInfo,
  type UpdateSettings,
  type UpdateStatus,
} from './types.js';
import { compareVersions } from './version.js';

const log = debug('cadre:host:update-service');

const DEFAULT_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_NPM_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_NPM_PACKAGE = '@serfab/cadre-host';

/** The latest release, from whichever source is configured. */
interface LatestRelease {
  version: string;
  npmPackage: string;
  minPreviousVersion?: string;
  publishedAt?: string;
  releaseNotesUrl?: string;
}

export interface UpdateServiceOptions {
  /** cadre-host data directory; UpdateState file lives here. */
  dataDir: string;
  /** Currently-running package version (from package.json). */
  currentVersion: string;
  /**
   * Signed-manifest URL. Env CADRE_HOST_UPDATE_MANIFEST_URL wins, then this, then
   * the persisted setting; with none, the latest release comes from npm.
   */
  manifestUrl?: string;
  /** The npm package to update (default `@serfab/cadre-host`). */
  npmPackage?: string;
  /** The running `dist/bin/host.js`; locates the install. Required to apply unless `location` is given. */
  hostJs?: string;
  /** How the running package was installed (test injection); otherwise worked out from `hostJs`. */
  location?: () => Promise<InstallLocation>;
  /** Fetcher (test injection). */
  fetcher?: typeof fetch;
  /** npm runner (test injection). */
  npmExecutor?: NpmExecutor;
  /** Service-host restart hook (test injection / wiring from cadre-host start). */
  restart?: ServiceRestarter;
  /** Initial settings (autoApply etc) — typically sourced from host.config.json. */
  settings?: UpdateSettings;
  /** Periodic-check interval; defaults to 24h. */
  checkIntervalMs?: number;
  /** npm install timeout; defaults to 5m. */
  npmTimeoutMs?: number;
}

/** Handlers for the management-API listener. */
export interface UpdateHandlers {
  getState(): Promise<UpdateStatus>;
  postCheck(): Promise<UpdateStatus>;
  postApply(): Promise<UpdateApplyResult>;
  getSettings(): Promise<UpdateSettings>;
  putSettings(body: { autoApply?: boolean; manifestUrl?: string }): Promise<UpdateSettings>;
}

export class UpdateService {
  private readonly store: UpdateStateStore;
  private readonly currentVersion: string;
  private readonly fetcher: typeof fetch;
  private readonly npmExecutor: NpmExecutor;
  private readonly restart: ServiceRestarter | undefined;
  private readonly checkIntervalMs: number;
  private readonly npmTimeoutMs: number;
  private readonly npmPackage: string;
  private readonly resolveLocation: () => Promise<InstallLocation>;
  private location: Promise<InstallLocation> | undefined;

  private manifestUrl: string | undefined;
  private settings: UpdateSettings;
  private timer: ReturnType<typeof setInterval> | null = null;
  private applying = false;

  /** Persisted settings changes are bubbled out via this callback (wired in cadre-host start). */
  private onSettingsChange?: (next: UpdateSettings) => void | Promise<void>;

  constructor(opts: UpdateServiceOptions) {
    this.store = new UpdateStateStore(opts.dataDir);
    this.currentVersion = opts.currentVersion;
    this.fetcher = opts.fetcher ?? fetch;
    this.npmTimeoutMs = opts.npmTimeoutMs ?? DEFAULT_NPM_TIMEOUT_MS;
    this.npmExecutor = opts.npmExecutor ?? defaultNpmExecutor(this.npmTimeoutMs, npmBesideNode(process.execPath));
    this.npmPackage = opts.npmPackage ?? DEFAULT_NPM_PACKAGE;
    this.resolveLocation = opts.location ?? (() => this.locateFrom(opts.hostJs));
    this.restart = opts.restart;
    this.checkIntervalMs = opts.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
    this.settings = opts.settings ?? { autoApply: false };
    this.manifestUrl = resolveManifestUrl(opts.manifestUrl, this.settings.manifestUrl);
    this.recoverInterruptedApply();
  }

  /**
   * If `update-state.json` still records an in-flight apply at construction
   * time, the previous cadre-host process died mid-apply (OOM, power loss,
   * sigkill). Without intervention, every subsequent `apply()` would short-
   * circuit on `apply_in_progress` forever. We clear the marker and surface a
   * `lastError` so the UI banner can flag that an apply was interrupted —
   * the npm install may or may not have completed, so the operator should
   * verify with `npm ls -g`.
   */
  private recoverInterruptedApply(): void {
    const state = this.store.load();
    if (!state.applyInProgress) return;
    const { fromVersion, toVersion } = state.applyInProgress;
    log('clearing stale applyInProgress (%s → %s); previous apply was interrupted', fromVersion, toVersion);
    this.store.update({
      applyInProgress: undefined,
      lastError: {
        code: 'apply_failed',
        message: `previous apply (${fromVersion} → ${toVersion}) was interrupted (cadre-host restarted before it completed); the install may or may not have succeeded — check the version cadre-host reports`,
        at: new Date().toISOString(),
      },
    });
  }

  /** The persisted state plus the running version and install, for the UI and the CLI. */
  async getState(): Promise<UpdateStatus> {
    return { ...this.store.load(), currentVersion: this.currentVersion, install: await this.installInfo() };
  }

  /** How the running package is installed; worked out once, on first use. */
  async getLocation(): Promise<InstallLocation> {
    this.location ??= this.resolveLocation();
    return this.location;
  }

  private async installInfo(): Promise<UpdateInstallInfo> {
    const loc = await this.getLocation();
    return loc.kind === 'folder'
      ? { kind: loc.kind, path: loc.packageRoot, prefix: loc.prefix }
      : loc.kind === 'unsupported'
        ? { kind: loc.kind, path: loc.packageRoot, reason: loc.reason }
        : { kind: loc.kind, path: loc.packageRoot };
  }

  private async locateFrom(hostJs: string | undefined): Promise<InstallLocation> {
    if (!hostJs) {
      return { kind: 'unsupported', packageRoot: '', reason: 'this cadre-host process was started without its own path, so it cannot tell how it was installed' };
    }
    const packageRoot = packageRootOf(hostJs);
    let globalRoot: string | undefined;
    try {
      const res = await this.npmExecutor(['root', '-g']);
      if (res.exitCode === 0) globalRoot = res.stdout.trim() || undefined;
    } catch (err) {
      log('npm root -g failed: %s', (err as Error).message);
    }
    return classifyInstall(packageRoot, globalRoot, this.npmPackage);
  }

  /** The latest release from the configured source. Throws on any failure. */
  private async latest(): Promise<LatestRelease> {
    if (this.manifestUrl) {
      const manifest = await fetchManifest({ url: this.manifestUrl, fetcher: this.fetcher });
      return {
        version: manifest.version,
        npmPackage: manifest.channels.npm.package,
        publishedAt: manifest.publishedAt,
        ...(manifest.minPreviousVersion ? { minPreviousVersion: manifest.minPreviousVersion } : {}),
        ...(manifest.releaseNotesUrl ? { releaseNotesUrl: manifest.releaseNotesUrl } : {}),
      };
    }
    const release = await latestFromNpm(this.npmExecutor, this.npmPackage);
    return { ...release, npmPackage: this.npmPackage };
  }

  /** Current settings (in-memory). */
  getSettings(): UpdateSettings {
    return { ...this.settings };
  }

  /**
   * Update settings (autoApply / manifestUrl). The optional `onSettingsChange`
   * hook is invoked so the caller can persist to host.config.json.
   */
  async putSettings(patch: { autoApply?: boolean; manifestUrl?: string }): Promise<UpdateSettings> {
    if (patch.autoApply !== undefined) this.settings.autoApply = patch.autoApply;
    // An empty URL clears the override.
    if (patch.manifestUrl !== undefined) {
      if (patch.manifestUrl.trim()) this.settings.manifestUrl = patch.manifestUrl;
      else delete this.settings.manifestUrl;
    }
    this.manifestUrl = resolveManifestUrl(undefined, this.settings.manifestUrl);
    if (this.onSettingsChange) await this.onSettingsChange({ ...this.settings });
    return { ...this.settings };
  }

  /** Register the persistence hook called after every settings mutation. */
  onSettingsChanged(handler: (next: UpdateSettings) => void | Promise<void>): void {
    this.onSettingsChange = handler;
  }

  /**
   * Look up the latest release now and record the result. Throws
   * `UpdateErrorException` when the source cannot be read (`check_failed`) or a
   * manifest does not verify (`signature_invalid`, also recorded). Never applies.
   */
  async checkNow(): Promise<UpdateStatus> {
    if (this.manifestUrl && isPlaceholderReleaseKey()) {
      // A build that shipped the all-zeros placeholder rejects every authentic
      // manifest as signature_invalid; surface that here so it's diagnosable
      // from logs rather than only as an opaque verification failure.
      log('release verification key is the all-zeros placeholder; production manifests will fail signature_invalid (set CADRE_HOST_UPDATE_DEV_KEY for dev/CI only)');
    }
    let release: LatestRelease;
    try {
      release = await this.latest();
    } catch (err) {
      // A bad signature is recorded for the UI to warn about; an unreachable
      // registry or manifest host is transient, so it is only reported to the caller.
      if (err instanceof UpdateErrorException && err.code === 'signature_invalid') {
        this.store.update({ lastError: { code: err.code, message: err.message, at: new Date().toISOString() } });
      }
      throw err instanceof UpdateErrorException ? err : new UpdateErrorException('check_failed', (err as Error).message);
    }

    const now = new Date().toISOString();
    if (compareVersions(this.currentVersion, release.version) >= 0) {
      this.store.update({ lastChecked: now, available: undefined, lastError: undefined });
      log('check ok: current %s ≥ %s', this.currentVersion, release.version);
    } else {
      this.store.update({
        lastChecked: now,
        available: {
          version: release.version,
          ...(release.publishedAt ? { publishedAt: release.publishedAt } : {}),
          ...(release.releaseNotesUrl ? { releaseNotesUrl: release.releaseNotesUrl } : {}),
        },
        lastError: undefined,
      });
      log('update available: %s → %s', this.currentVersion, release.version);
    }
    return this.getState();
  }

  /**
   * Background check, at start and on the daily timer. Never throws. Applies
   * only when the operator turned `autoApply` on.
   */
  async check(): Promise<void> {
    let status: UpdateStatus;
    try {
      status = await this.checkNow();
    } catch (err) {
      // Recorded by checkNow for the UI; a background check stays quiet.
      log('check failed: %s', (err as Error).message);
      return;
    }
    if (status.available && this.settings.autoApply) {
      try {
        await this.apply();
      } catch (err) {
        // apply() already recorded the error; we just don't want to crash the timer.
        log('auto-apply failed: %s', (err as Error).message);
      }
    }
  }

  /**
   * Trigger an apply. Looks up the latest release again, installs it the way
   * the package was installed, attempts a service restart, and rolls back on
   * failure. Throws UpdateErrorException on any hard failure.
   */
  async apply(): Promise<UpdateApplyResult> {
    if (this.applying) {
      throw new UpdateErrorException('apply_in_progress', 'another apply is already running');
    }
    const state = this.store.load();
    if (state.applyInProgress) {
      throw new UpdateErrorException('apply_in_progress', 'state already records an in-flight apply');
    }
    this.applying = true;
    try {
      const release = await this.latest();
      if (compareVersions(this.currentVersion, release.version) >= 0) {
        throw new UpdateErrorException(
          'no_update_available',
          `current ${this.currentVersion} is already ≥ latest ${release.version}`,
        );
      }
      if (release.minPreviousVersion && compareVersions(this.currentVersion, release.minPreviousVersion) < 0) {
        throw new UpdateErrorException(
          'min_previous_version',
          `current ${this.currentVersion} is below minPreviousVersion ${release.minPreviousVersion}; install an intermediate release first`,
        );
      }
      const location = await this.getLocation();
      if (location.kind === 'unsupported') {
        throw new UpdateErrorException('unsupported_install', location.reason);
      }
      const unwritable = unwritableReason(location);
      if (unwritable) {
        throw new UpdateErrorException('not_writable', unwritable);
      }

      const startedAt = new Date().toISOString();
      this.store.update({
        applyInProgress: {
          fromVersion: this.currentVersion,
          toVersion: release.version,
          startedAt,
        },
      });

      try {
        const result = await applyUpdate({
          npmPackage: release.npmPackage,
          location,
          fromVersion: this.currentVersion,
          toVersion: release.version,
          npmExecutor: this.npmExecutor,
          ...(this.restart ? { restart: this.restart } : {}),
          timeoutMs: this.npmTimeoutMs,
        });
        // Success: clear progress + any prior error.
        this.store.update({
          applyInProgress: undefined,
          lastError: undefined,
        });
        return result;
      } catch (err) {
        const code = err instanceof UpdateErrorException ? err.code : 'apply_failed';
        const message = (err as Error).message;
        this.store.update({
          applyInProgress: undefined,
          lastError: { code, message, at: new Date().toISOString() },
        });
        throw err instanceof UpdateErrorException ? err : new UpdateErrorException('apply_failed', message);
      }
    } finally {
      this.applying = false;
    }
  }

  /** Start the daily-check timer. `start()` ensures we don't double-arm. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.check().catch((err) => log('scheduled check threw (should not happen): %s', (err as Error).message));
    }, this.checkIntervalMs);
    // Don't keep the event loop alive just for this timer.
    if (typeof this.timer === 'object' && this.timer && 'unref' in this.timer) {
      (this.timer as { unref?: () => void }).unref?.();
    }
  }

  /** Stop the daily-check timer. */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

/**
 * Typed handler facade — same shape as `createNatHandlers`. The local-UI
 * server consumes these.
 */
export function createUpdateHandlers(service: UpdateService): UpdateHandlers {
  return {
    async getState() { return service.getState(); },
    async postCheck() { return await service.checkNow(); },
    async postApply() { return await service.apply(); },
    async getSettings() { return service.getSettings(); },
    async putSettings(body) { return await service.putSettings(body); },
  };
}

function resolveManifestUrl(explicit: string | undefined, fromSettings: string | undefined): string | undefined {
  // Env var wins — operators routinely point this at staging endpoints, and
  // both the README and host.ts documentation promise that behavior.
  // Then explicit constructor arg → persisted settings. None: npm is the source.
  const envUrl = process.env.CADRE_HOST_UPDATE_MANIFEST_URL?.trim();
  if (envUrl) return envUrl;
  return explicit ?? fromSettings;
}

export type { UpdateState, UpdateStatus, UpdateInstallInfo, UpdateApplyResult, UpdateSettings, UpdateManifest, SignedManifest } from './types.js';
export { UpdateErrorException, type UpdateErrorCode } from './types.js';
export { compareVersions, parseVersion } from './version.js';
export { fetchManifest, verifyManifest, canonicalJson, signManifest, validateManifestFields } from './manifest.js';
export { UpdateStateStore } from './store.js';
export { applyUpdate, defaultNpmExecutor, type NpmExecutor, type ServiceRestarter } from './apply.js';
export {
  getReleasePublicKey,
  getReleasePublicKeyBase64,
  ed25519FromRaw,
  isPlaceholderReleaseKey,
} from './release-key.js';
export { buildManifest, derivePublicKeyBase64, signAndSelfVerify, type ManifestFields } from './sign.js';
