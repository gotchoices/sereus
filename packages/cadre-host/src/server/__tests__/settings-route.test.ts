import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Fastify from 'fastify';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { registerErrorHandler } from '../error-handler.js';
import { registerSettingsRoutes } from '../routes/settings.js';
import { HostSettingsStore } from '../settings-store.js';
import type { NatService } from '../../nat/index.js';
import type { NatStatusSnapshot } from '../../nat/types.js';
import type { UpdateService } from '../../update/index.js';
import type { UpdateSettings } from '../../update/types.js';

function fakeNat(): { svc: NatService; calls: Array<unknown> } {
  const calls: unknown[] = [];
  const stub = {
    putSettings: async (patch: unknown) => { calls.push(patch); return {} as NatStatusSnapshot; },
  } as unknown as NatService;
  return { svc: stub, calls };
}

function fakeUpdate(): { svc: UpdateService; calls: UpdateSettings[] } {
  const calls: UpdateSettings[] = [];
  const stub = {
    putSettings: async (patch: { autoApply?: boolean; manifestUrl?: string }) => {
      calls.push({ autoApply: patch.autoApply ?? false, ...(patch.manifestUrl ? { manifestUrl: patch.manifestUrl } : {}) });
      return { autoApply: patch.autoApply ?? false } as UpdateSettings;
    },
  } as unknown as UpdateService;
  return { svc: stub, calls };
}

function writeConfig(dir: string): string {
  const cfg = {
    version: 3,
    installId: 'inst-x',
    uiPort: 8765,
    dataDir: dir,
    upnpEnabled: true,
    installedAt: '2025-01-01T00:00:00Z',
    installerVersion: '0.6.0',
    updates: { autoApply: false },
  };
  const path = join(dir, 'host.config.json');
  writeFileSync(path, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  return path;
}

/** A founder-era file: refused on read, never migrated. */
function writeV2Config(dir: string): string {
  const cfg = {
    version: 2,
    installId: 'inst-x',
    uiPort: 8765,
    libp2pPort: 4001,
    dataDir: dir,
    identityPath: join(dir, 'identity.key'),
    upnpEnabled: true,
    installedAt: '2025-01-01T00:00:00Z',
    installerVersion: '0.6.0',
    updates: { autoApply: false },
    ownCadre: { enabled: true },
  };
  const path = join(dir, 'host.config.json');
  writeFileSync(path, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  return path;
}

describe('/api/settings routes', () => {
  let app: ReturnType<typeof Fastify>;
  let dataDir: string;

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'cadre-host-settings-'));
  });

  afterEach(async () => {
    if (app) await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('GET returns the persisted config', async () => {
    writeConfig(dataDir);
    app = Fastify();
    registerErrorHandler(app);
    registerSettingsRoutes(app, {
      settingsStore: new HostSettingsStore({ dataDir }),
      nat: fakeNat().svc,
    });
    const res = await app.inject({ method: 'GET', url: '/api/settings' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: { uiPort: number; updates: { autoApply: boolean } } };
    expect(body.data.uiPort).toBe(8765);
    expect(body.data.updates.autoApply).toBe(false);
  });

  it('PUT propagates upnpEnabled to nat service and host.config.json', async () => {
    writeConfig(dataDir);
    const nat = fakeNat();
    app = Fastify();
    registerErrorHandler(app);
    registerSettingsRoutes(app, { settingsStore: new HostSettingsStore({ dataDir }), nat: nat.svc });
    const res = await app.inject({
      method: 'PUT',
      url: '/api/settings',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ upnpEnabled: false }),
    });
    expect(res.statusCode).toBe(200);
    expect(nat.calls).toEqual([{ upnpEnabled: false }]);
    const body = res.json() as { data: { upnpEnabled: boolean } };
    expect(body.data.upnpEnabled).toBe(false);
  });

  it('PUT an empty updates.manifestUrl clears the override', async () => {
    writeConfig(dataDir);
    app = Fastify();
    registerErrorHandler(app);
    registerSettingsRoutes(app, { settingsStore: new HostSettingsStore({ dataDir }), nat: fakeNat().svc });
    const put = (manifestUrl: string) => app.inject({
      method: 'PUT',
      url: '/api/settings',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ updates: { autoApply: false, manifestUrl } }),
    });
    expect((await put('https://example.org/latest.json')).json().data.updates.manifestUrl).toBe('https://example.org/latest.json');
    const cleared = await put('  ');
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().data.updates).not.toHaveProperty('manifestUrl');
    const read = await app.inject({ method: 'GET', url: '/api/settings' });
    expect(read.json().data.updates).not.toHaveProperty('manifestUrl');
  });

  it('PUT updates.autoApply propagates to update service', async () => {
    writeConfig(dataDir);
    const nat = fakeNat();
    const update = fakeUpdate();
    app = Fastify();
    registerErrorHandler(app);
    registerSettingsRoutes(app, { settingsStore: new HostSettingsStore({ dataDir }), nat: nat.svc, update: update.svc });
    const res = await app.inject({
      method: 'PUT',
      url: '/api/settings',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ updates: { autoApply: true } }),
    });
    expect(res.statusCode).toBe(200);
    expect(update.calls).toEqual([{ autoApply: true }]);
    const body = res.json() as { data: { updates: { autoApply: boolean } } };
    expect(body.data.updates.autoApply).toBe(true);
  });

  it('PUT uiPort returns 400 invalid_setting', async () => {
    writeConfig(dataDir);
    app = Fastify();
    registerErrorHandler(app);
    registerSettingsRoutes(app, { settingsStore: new HostSettingsStore({ dataDir }), nat: fakeNat().svc });
    const res = await app.inject({
      method: 'PUT',
      url: '/api/settings',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ uiPort: 9999 }),
    });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('invalid_setting');
    expect(body.error.message).toMatch(/uiPort/);
  });

  it('PUT claimAddresses persists it, and refuses a bad lan or address naming the field', async () => {
    writeConfig(dataDir);
    app = Fastify();
    registerErrorHandler(app);
    const settingsStore = new HostSettingsStore({ dataDir });
    registerSettingsRoutes(app, { settingsStore, nat: fakeNat().svc });
    const put = (payload: unknown) => app!.inject({
      method: 'PUT',
      url: '/api/settings',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify(payload),
    });

    const ok = await put({ claimAddresses: { lan: '192.168.2.27', addrs: [' /dns4/bateman.cc/tcp/51234/ws ', ''] } });
    expect(ok.statusCode).toBe(200);
    expect(settingsStore.read().claimAddresses).toEqual({ lan: '192.168.2.27', addrs: ['/dns4/bateman.cc/tcp/51234/ws'] });

    for (const [payload, message] of [
      [{ claimAddresses: { lan: 'sometimes' } }, /claimAddresses.lan/],
      [{ claimAddresses: { addrs: ['not a multiaddr'] } }, /claimAddresses.addrs/],
      [{ claimAddresses: { addrs: ['/dns4/a.example/tcp/443/wss/p2p/12D3KooWQ7wMHcR6Z9zr2qmFyKW6pYp1VzJPfgoTHKGdEfMXz2Ve'] } }, /must not end in \/p2p/],
      [{ claimAddresses: { extra: [] } }, /claimAddresses.extra/],
      [{ claimAddresses: 'auto' }, /must be an object/],
    ] as const) {
      const res = await put(payload);
      expect(res.statusCode).toBe(400);
      expect((res.json() as { error: { message: string } }).error.message).toMatch(message);
    }
    expect(settingsStore.read().claimAddresses?.lan).toBe('192.168.2.27');
  });

  it('PUT extensions persists the list whole, and refuses a malformed one naming the entry', async () => {
    writeConfig(dataDir);
    app = Fastify();
    registerErrorHandler(app);
    const settingsStore = new HostSettingsStore({ dataDir });
    registerSettingsRoutes(app, { settingsStore, nat: fakeNat().svc });
    const put = (payload: unknown) => app!.inject({
      method: 'PUT',
      url: '/api/settings',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify(payload),
    });

    const granted = await put({ extensions: [{ module: '@example/tasks', strandAccess: ['app.ledger'], extensionAccess: ['ledger'] }] });
    expect(granted.statusCode).toBe(200);
    expect(settingsStore.read().extensions).toEqual([{ module: '@example/tasks', strandAccess: ['app.ledger'], extensionAccess: ['ledger'] }]);

    const ok = await put({ extensions: [{ module: '@example/sereus-notifier', options: { topic: 'home' } }] });
    expect(ok.statusCode).toBe(200);
    expect(settingsStore.read().extensions).toEqual([{ module: '@example/sereus-notifier', options: { topic: 'home' } }]);

    for (const [payload, message] of [
      [{ extensions: { module: 'one' } }, /must be a list/],
      [{ extensions: ['@example/x'] }, /"extensions\[0\]" must be an object/],
      [{ extensions: [{ module: '   ' }] }, /extensions\[0\]\.module/],
      [{ extensions: [{ module: 'x', options: 'loud' }] }, /extensions\[0\]\.options/],
      [{ extensions: [{ module: 'x', extra: 1 }] }, /Unknown setting "extensions\[0\]\.extra"/],
      [{ extensions: [{ module: 'x', strandAccess: false }] }, /extensions\[0\]\.strandAccess/],
      [{ extensions: [{ module: 'x', strandAccess: [] }] }, /extensions\[0\]\.strandAccess/],
      [{ extensions: [{ module: 'x', extensionAccess: false }] }, /extensions\[0\]\.extensionAccess/],
    ] as const) {
      const res = await put(payload);
      expect(res.statusCode).toBe(400);
      const { error } = res.json() as { error: { code: string; message: string } };
      expect(error.code).toBe('invalid_setting');
      expect(error.message).toMatch(message);
    }
    // A refused patch leaves the stored list as it was.
    expect(settingsStore.read().extensions).toHaveLength(1);
  });

  it('PUT unknown setting returns 400', async () => {
    writeConfig(dataDir);
    app = Fastify();
    registerErrorHandler(app);
    registerSettingsRoutes(app, { settingsStore: new HostSettingsStore({ dataDir }), nat: fakeNat().svc });
    const res = await app.inject({
      method: 'PUT',
      url: '/api/settings',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ totallyMadeUp: 'value' }),
    });
    expect(res.statusCode).toBe(400);
  });

  it('rejects a v2 host.config.json without rewriting it', async () => {
    const path = writeV2Config(dataDir);
    const raw = readFileSync(path, 'utf8');
    app = Fastify();
    registerErrorHandler(app);
    registerSettingsRoutes(app, { settingsStore: new HostSettingsStore({ dataDir }), nat: fakeNat().svc });
    const res = await app.inject({ method: 'GET', url: '/api/settings' });
    expect(res.statusCode).toBe(500);
    const body = res.json() as { error: { message: string } };
    expect(body.error.message).toMatch(/unsupported version=2/);
    expect(readFileSync(path, 'utf8')).toBe(raw);
  });
});
