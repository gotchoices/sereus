/**
 * /api/settings — host-level settings UI surface.
 *
 * The persisted shape is `host.config.json` (managed by the installer).
 * This route is a thin passthrough plus a write-whitelist:
 *
 *   - uiPort        rejected (restart required; only edit at install time)
 *   - upnpEnabled   accepted → also propagated to NatService.putSettings
 *   - updates.autoApply  accepted → propagated to UpdateService.putSettings
 *   - updates.manifestUrl accepted → propagated to UpdateService.putSettings
 *   - claimAddresses accepted (replaced whole) → read by the next claim code
 *   - extensions    accepted (replaced whole) → read at each hosted node's next spawn
 *   - anything else 400 invalid_setting
 *
 * GET returns the full `HostConfigFile` (the SPA wants the full shape so it
 * can render a read-only view of the rejected keys).
 */

import type { FastifyInstance } from 'fastify';
import type { ExtensionConfig } from '@serfab/cadre-cli';

import type { NatService } from '../../nat/index.js';
import type { UpdateService } from '../../update/index.js';
import type { HostSettingsStore } from '../settings-store.js';
import {
  claimAddressSettingsProblem,
  extensionSettingsProblem,
  type ClaimAddressSettings,
} from '../../installer/config.js';

const FORBIDDEN_KEYS = new Set<string>(['uiPort', 'dataDir', 'installId', 'installedAt', 'installerVersion', 'version']);

const WRITABLE_TOP_KEYS = new Set<string>(['upnpEnabled', 'updates', 'claimAddresses', 'extensions']);
const WRITABLE_UPDATES_KEYS = new Set<string>(['autoApply', 'manifestUrl']);

export interface SettingsRoutesOptions {
  settingsStore: HostSettingsStore;
  /** An `upnpEnabled` write takes effect on it at once. */
  nat: NatService;
  update?: UpdateService;
}

export function registerSettingsRoutes(app: FastifyInstance, opts: SettingsRoutesOptions): void {
  const { settingsStore, nat, update } = opts;

  app.get('/api/settings', async () => {
    return { ok: true, data: settingsStore.read() };
  });

  app.put('/api/settings', async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const validation = validatePatch(body);
    if (validation.error) {
      return reply.code(400).send({
        ok: false,
        error: { code: 'invalid_setting', message: validation.error },
      });
    }

    const current = settingsStore.read();
    const patch: {
      upnpEnabled?: boolean;
      updates?: typeof current.updates;
      claimAddresses?: ClaimAddressSettings;
      extensions?: ExtensionConfig[];
    } = {};

    if ('upnpEnabled' in body) {
      patch.upnpEnabled = body.upnpEnabled as boolean;
      // Propagate the UPnP toggle into the running NatService so the change
      // takes effect immediately. NatService persists into nat.json — that's
      // independent of host.config.json's `upnpEnabled` (which the installer
      // uses on first run to seed nat.json). Update both for consistency.
      await nat.putSettings({ upnpEnabled: body.upnpEnabled as boolean });
    }
    if ('updates' in body) {
      const updates = body.updates as { autoApply?: boolean; manifestUrl?: string };
      const nextUpdates = { ...current.updates };
      if ('autoApply' in updates) nextUpdates.autoApply = updates.autoApply as boolean;
      // An empty URL clears the override, so the default manifest is used again.
      if ('manifestUrl' in updates) nextUpdates.manifestUrl = (updates.manifestUrl as string).trim() || undefined;
      patch.updates = nextUpdates;
      if (update) {
        const propagate: { autoApply?: boolean; manifestUrl?: string } = {};
        if ('autoApply' in updates) propagate.autoApply = updates.autoApply as boolean;
        if ('manifestUrl' in updates) propagate.manifestUrl = (updates.manifestUrl as string).trim();
        await update.putSettings(propagate);
      }
    }

    if ('claimAddresses' in body) {
      const { lan, addrs } = body.claimAddresses as ClaimAddressSettings;
      patch.claimAddresses = {
        ...(lan !== undefined ? { lan } : {}),
        ...(addrs !== undefined ? { addrs: addrs.map((a) => a.trim()).filter((a) => a.length > 0) } : {}),
      };
    }

    // Replaced whole, as `claimAddresses` is: a list of module entries has no partial patch
    // that means anything. Nothing is restarted — each hosted node picks the new list up at its
    // next spawn, because restarting every node to apply a settings edit would take each of
    // their cadres offline without the admin asking.
    if ('extensions' in body) patch.extensions = body.extensions as ExtensionConfig[];
    const next = settingsStore.update(patch);
    return { ok: true, data: next };
  });
}

function validatePatch(body: Record<string, unknown>): { error?: string } {
  for (const key of Object.keys(body)) {
    if (FORBIDDEN_KEYS.has(key)) {
      return { error: `Setting "${key}" is not editable at runtime; change it in host.config.json and restart cadre-host.` };
    }
    if (!WRITABLE_TOP_KEYS.has(key)) {
      return { error: `Unknown setting "${key}"` };
    }
  }
  if ('upnpEnabled' in body && typeof body.upnpEnabled !== 'boolean') {
    return { error: '"upnpEnabled" must be a boolean' };
  }
  if ('claimAddresses' in body) {
    const problem = claimAddressSettingsProblem(body.claimAddresses);
    if (problem) return { error: problem };
  }
  if ('extensions' in body) {
    const problem = extensionSettingsProblem(body.extensions);
    if (problem) return { error: problem };
  }
  if ('updates' in body) {
    if (!body.updates || typeof body.updates !== 'object') {
      return { error: '"updates" must be an object' };
    }
    const updates = body.updates as Record<string, unknown>;
    for (const key of Object.keys(updates)) {
      if (!WRITABLE_UPDATES_KEYS.has(key)) {
        return { error: `Unknown setting "updates.${key}"` };
      }
    }
    if ('autoApply' in updates && typeof updates.autoApply !== 'boolean') {
      return { error: '"updates.autoApply" must be a boolean' };
    }
    if (
      'manifestUrl' in updates &&
      typeof updates.manifestUrl !== 'string'
    ) {
      return { error: '"updates.manifestUrl" must be a string' };
    }
  }
  return {};
}
