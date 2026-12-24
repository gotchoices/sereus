import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { pathToFileURL } from 'node:url';
import { NODE_EXTENSION_API_VERSION } from '@serfab/cadre-core';

import { defaultExtensions, hostNetworkSettings, readHostConfig, updateHostConfig, writeHostConfig, type HostConfigFile } from '../config.js';

describe('host.config.json round-trip', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'cadre-host-cfg-'));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  function makeCfg(overrides: Partial<HostConfigFile> = {}): HostConfigFile {
    return {
      version: 3,
      installId: 'abc123',
      uiPort: 8765,
      dataDir: tmp,
      upnpEnabled: true,
      installedAt: '2026-01-01T00:00:00.000Z',
      installerVersion: '0.6.0',
      updates: { autoApply: false },
      ...overrides,
    };
  }

  it('writes and reads the same shape', () => {
    const cfg = makeCfg();
    const path = join(tmp, 'host.config.json');
    writeHostConfig(path, cfg);
    expect(readHostConfig(path)).toEqual(cfg);
  });

  // A version-2 file is a founder-era install: it is refused, never migrated.
  it('rejects v2 files without rewriting them', () => {
    const path = join(tmp, 'host.config.json');
    const v2 = {
      version: 2,
      installId: 'abc123',
      uiPort: 8765,
      libp2pPort: 4001,
      dataDir: tmp,
      identityPath: join(tmp, 'identity.key'),
      upnpEnabled: true,
      installedAt: '2026-01-01T00:00:00.000Z',
      installerVersion: '0.6.0',
      updates: { autoApply: false },
      ownCadre: { enabled: true },
    };
    const raw = JSON.stringify(v2);
    writeFileSync(path, raw);
    expect(() => readHostConfig(path)).toThrow(/unsupported version=2/);
    expect(readFileSync(path, 'utf8')).toBe(raw);
  });

  it('rejects unknown versions', () => {
    const path = join(tmp, 'host.config.json');
    writeFileSync(path, JSON.stringify({ ...makeCfg(), version: 99 }));
    expect(() => readHostConfig(path)).toThrow(/unsupported version=99/);
  });

  it('rejects a file with no version field', () => {
    const { version: _version, ...noVersion } = makeCfg();
    const path = join(tmp, 'host.config.json');
    writeFileSync(path, JSON.stringify(noVersion));
    expect(() => readHostConfig(path)).toThrow(/unsupported version=undefined/);
  });

  it('rejects malformed JSON', () => {
    const path = join(tmp, 'host.config.json');
    writeFileSync(path, 'not json');
    expect(() => readHostConfig(path)).toThrow(/Failed to parse/);
  });

  it('rejects missing required fields', () => {
    const path = join(tmp, 'host.config.json');
    writeFileSync(path, JSON.stringify({ version: 3, uiPort: 1234 }));
    expect(() => readHostConfig(path)).toThrow(/missing required fields/);
  });

  it('refuses to write the wrong version', () => {
    const path = join(tmp, 'host.config.json');
    expect(() => writeHostConfig(path, { ...makeCfg(), version: 2 as never })).toThrow(/version=2/);
  });

  it('update patches fields and re-stamps the current version', () => {
    const path = join(tmp, 'host.config.json');
    writeHostConfig(path, makeCfg());
    const next = updateHostConfig(path, { updates: { autoApply: true } });
    expect(next.version).toBe(3);
    expect(next.updates).toEqual({ autoApply: true });
    expect(next.installId).toBe('abc123');
    expect(readHostConfig(path)).toEqual(next);
  });

  it('update never lets a patch downgrade the version', () => {
    const path = join(tmp, 'host.config.json');
    writeHostConfig(path, makeCfg());
    const patch = { version: 1 } as unknown as Partial<Omit<HostConfigFile, 'version'>>;
    expect(updateHostConfig(path, patch).version).toBe(3);
    expect(readHostConfig(path).version).toBe(3);
  });

  // `hostNetworkSettings` is the one place a `host.config.json` key becomes a key of a hosted
  // node's own `network` block, and `bin/host.ts` is its only caller, so nothing else covers
  // what an admin's file turns into.
  it('turns the stated connection counts into a child network block, and nothing into nothing', () => {
    const path = join(tmp, 'host.config.json');
    writeHostConfig(path, makeCfg({ connectionCounts: { maxConnections: 64 } }));
    expect(hostNetworkSettings(readHostConfig(path))).toEqual({ connectionCounts: { maxConnections: 64 } });

    // An empty block is the admin stating nothing, not a block to write: a generated config that
    // names `network` tells its reader something is configured.
    writeHostConfig(path, makeCfg({ connectionCounts: {} }));
    expect(hostNetworkSettings(readHostConfig(path))).toEqual({});
    expect(hostNetworkSettings(makeCfg())).toEqual({});
  });

  // The admin's file is the only way in — `PUT /api/settings` refuses the key — so this checker
  // is what stands between a bad count and a node that dies partway through starting.
  it('refuses a connection count that is not a whole number of 1 or more, naming it and the file', () => {
    const path = join(tmp, 'host.config.json');
    const bad: [unknown, RegExp][] = [
      [{ maxConnections: 0 }, /host\.config\.json at .*: "connectionCounts\.maxConnections" must be a whole number of 1 or more/],
      [{ maxConnections: '64' }, /"connectionCounts\.maxConnections" must be a whole number/],
      [{ inboundConnectionThreshold: 2.5 }, /"connectionCounts\.inboundConnectionThreshold" must be a whole number/],
      [{ maxConnection: 64 }, /Unknown setting "connectionCounts\.maxConnection"/],
      [[], /"connectionCounts" must be an object/],
    ];
    for (const [counts, message] of bad) {
      writeFileSync(path, JSON.stringify({ ...makeCfg(), connectionCounts: counts }));
      expect(() => readHostConfig(path)).toThrow(message);
    }
  });
});

describe('defaultExtensions', () => {
  it('is the notifier, by a path cadre-cli can import from anywhere', async () => {
    const [entry, ...rest] = defaultExtensions();
    expect(rest).toEqual([]);
    expect(entry!.module).toMatch(/cadre-notifier[\\/]dist[\\/]node[\\/]index\.js$/);
    const mod = await import(pathToFileURL(entry!.module).href) as { hostApiVersion: number; definition: { id: string } };
    expect(mod.definition.id).toBe('notifier');
    expect(mod.hostApiVersion).toBe(NODE_EXTENSION_API_VERSION);
  });
});
