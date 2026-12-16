/**
 * What the HOST-WIDE settings put into a spawned node's `cadre.json`: its extension packages
 * and the machine's own network settings.
 *
 * The orchestrator writes `config.extensions` from two inputs — the node's own list on its spawn
 * request, else the host-wide list its resolver answers — and that choice is the one place a
 * mistake would silently run the wrong packages on a node. `config.network` comes from the one
 * resolver, and what is pinned there is the decision to write no key at all when the admin
 * stated nothing. Uses a fake CLI entrypoint that just writes its startup token, as the push
 * injection tests do.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ExtensionConfig } from '@serfab/cadre-cli';
import type { HostNetworkSettings } from '../installer/config.js';
import { HostProcessOrchestrator } from '../orchestrator/host-process-orchestrator.js';
import { removeAllNodes } from './orchestrator-teardown.js';

const FAKE_CLI = `
import fs from 'node:fs';
const args = process.argv.slice(2);
const get = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
const tokenPath = get('--startup-token-file');
const token = process.env.CADRE_STARTUP_TOKEN ?? '';
if (tokenPath && token) { try { fs.writeFileSync(tokenPath, token, 'utf8'); } catch (e) { console.error(e); } }
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 1 << 30);
`;

const NOTIFIER: ExtensionConfig = { module: '@example/sereus-notifier', options: { topic: 'home-5f2a' } };
const WATCHER: ExtensionConfig = { module: '/opt/sereus/watcher/index.js' };
/** A hosted node: always `server`. */
const NODE = { containerId: 'n1', partyId: 'p', nodeClass: 'server' as const };

let tmpRoot: string;
let scriptPath: string;
const orchestrators: HostProcessOrchestrator[] = [];

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'cadre-host-ext-'));
  scriptPath = join(tmpRoot, 'fake-cli.mjs');
  writeFileSync(scriptPath, FAKE_CLI, 'utf8');
});

afterEach(async () => {
  try {
    await removeAllNodes(orchestrators);
  } finally {
    await sleep(50);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function makeOrchestrator(
  rootDir: string,
  extensionsResolver?: () => readonly ExtensionConfig[],
  hostNetworkResolver?: () => HostNetworkSettings,
): HostProcessOrchestrator {
  mkdirSync(rootDir, { recursive: true });
  const orch = new HostProcessOrchestrator({
    rootDir,
    portRange: { start: 17000, end: 17499 },
    stopTimeoutMs: 1500,
    spawn: { entrypoint: scriptPath },
    ...(extensionsResolver ? { extensionsResolver } : {}),
    ...(hostNetworkResolver ? { hostNetworkResolver } : {}),
  });
  orchestrators.push(orch);
  return orch;
}

function readChildConfig(rootDir: string, containerId = NODE.containerId): Record<string, unknown> {
  return JSON.parse(readFileSync(join(rootDir, containerId, 'cadre.json'), 'utf8')) as Record<string, unknown>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

describe('HostProcessOrchestrator extension packages', () => {
  it('writes the node\'s own list, falls back to the host-wide one, and omits the key when there is neither', async () => {
    const rootDir = join(tmpRoot, 'a');
    let hostWide: ExtensionConfig[] = [NOTIFIER];
    const orch = makeOrchestrator(rootDir, () => hostWide);
    await orch.init();

    // A node's own list REPLACES the host-wide one rather than adding to it.
    await orch.createContainer({ ...NODE, containerId: 'own', extensions: [WATCHER] });
    expect(readChildConfig(rootDir, 'own').extensions).toEqual([WATCHER]);

    // A node that names none takes the host-wide list.
    await orch.createContainer({ ...NODE, containerId: 'inherits' });
    expect(readChildConfig(rootDir, 'inherits').extensions).toEqual([NOTIFIER]);

    // An empty list of its own is how one node is held out of the host-wide set.
    await orch.createContainer({ ...NODE, containerId: 'opted-out', extensions: [] });
    expect(readChildConfig(rootDir, 'opted-out')).not.toHaveProperty('extensions');

    // Nothing configured anywhere: the generated config names no key it does not need.
    hostWide = [];
    await orch.createContainer({ ...NODE, containerId: 'nothing-set' });
    expect(readChildConfig(rootDir, 'nothing-set')).not.toHaveProperty('extensions');
  });

  it('re-reads the host-wide list on every spawn, so an edit applies at the next one', async () => {
    const rootDir = join(tmpRoot, 'b');
    let hostWide: ExtensionConfig[] = [NOTIFIER];
    const orch = makeOrchestrator(rootDir, () => hostWide);
    await orch.init();
    const first = await orch.createContainer(NODE);
    expect(readChildConfig(rootDir).extensions).toEqual([NOTIFIER]);

    hostWide = [WATCHER];
    await orch.stopContainer(first.dockerId);
    await orch.createContainer(NODE);
    expect(readChildConfig(rootDir).extensions).toEqual([WATCHER]);
  });

  it('spawns with no packages (and does not fail the spawn) when the resolver throws', async () => {
    const rootDir = join(tmpRoot, 'c');
    const orch = makeOrchestrator(rootDir, () => { throw new Error('malformed host.config.json'); });
    await orch.init();
    const created = await orch.createContainer(NODE);
    expect(orch.getNode(created.dockerId)?.status).toBe('running');
    expect(readChildConfig(rootDir)).not.toHaveProperty('extensions');
  });
});

describe('HostProcessOrchestrator host-wide network settings', () => {
  it('writes the counts the admin stated, and no network key when the admin stated none', async () => {
    const rootDir = join(tmpRoot, 'd');
    let settings: HostNetworkSettings = { connectionCounts: { maxConnections: 64 } };
    const orch = makeOrchestrator(rootDir, undefined, () => settings);
    await orch.init();

    await orch.createContainer({ ...NODE, containerId: 'counted' });
    expect(readChildConfig(rootDir, 'counted').network).toEqual({ connectionCounts: { maxConnections: 64 } });

    // Nothing stated: the generated config names no key it does not need, so a reader of it is
    // not told something is configured when the node is running on Optimystic's defaults.
    settings = {};
    await orch.createContainer({ ...NODE, containerId: 'nothing-set' });
    expect(readChildConfig(rootDir, 'nothing-set')).not.toHaveProperty('network');
  });

  it('spawns on the network defaults (and does not fail the spawn) when the resolver throws', async () => {
    const rootDir = join(tmpRoot, 'e');
    const orch = makeOrchestrator(rootDir, undefined, () => { throw new Error('malformed host.config.json'); });
    await orch.init();
    const created = await orch.createContainer(NODE);
    expect(orch.getNode(created.dockerId)?.status).toBe('running');
    expect(readChildConfig(rootDir)).not.toHaveProperty('network');
  });
});
