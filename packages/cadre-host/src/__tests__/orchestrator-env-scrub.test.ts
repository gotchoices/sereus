/**
 * HostProcessOrchestrator env-scrub test — the manager's own `process.env` must
 * not leak `CADRE_*` config-override vars into spawned children.
 *
 * `launchChild` used to build each child's environment as
 * `{ ...process.env, ...extraEnv, <fixed per-child vars> }`, so ANY `CADRE_*`
 * var set on the manager (not just the ones the orchestrator deliberately
 * sets) reached every child. Because `@serfab/cadre-cli` treats an inherited
 * `CADRE_*` var as a config override that beats the per-child config file, a
 * `CADRE_PARTY_ID` set on the manager could silently pull every child into
 * that party.
 *
 * A fake CLI records the vars under test from its environment to a file so
 * the scrub is observable without a real cadre node.
 *
 * The same record carries the vars the orchestrator deliberately SETS and a child cannot
 * work without: `CADRE_LISTEN_ADDRS`, because a child must be handed a WebSocket listener
 * beside its TCP one on the ports its handle holds or a phone cannot reach it;
 * `CADRE_STRAND_WS_PORT`, the one port the child publishes every strand it serves on; and
 * `CADRE_PUBLIC_HOSTS` and `CADRE_PUBLIC_PORTS`, which say where the node is reachable from
 * outside, each set only when it has something to say.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HostProcessOrchestrator } from '../orchestrator/host-process-orchestrator.js';
import { removeAllNodes } from './orchestrator-teardown.js';

// Writes the vars under test (as seen in the child env) next to the startup token.
const FAKE_CLI = `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const get = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
const tokenPath = get('--startup-token-file');
const token = process.env.CADRE_STARTUP_TOKEN ?? '';
if (tokenPath) {
  const dir = path.dirname(tokenPath);
  const record = {
    CADRE_PARTY_ID: process.env.CADRE_PARTY_ID ?? null,
    CADRE_STORAGE_PATH: process.env.CADRE_STORAGE_PATH ?? null,
    CADRE_ADMIN_PORT: process.env.CADRE_ADMIN_PORT ?? null,
    CADRE_LISTEN_ADDRS: process.env.CADRE_LISTEN_ADDRS ?? null,
    CADRE_STRAND_WS_PORT: process.env.CADRE_STRAND_WS_PORT ?? null,
    CADRE_PUBLIC_HOSTS: process.env.CADRE_PUBLIC_HOSTS ?? null,
    CADRE_PUBLIC_PORTS: process.env.CADRE_PUBLIC_PORTS ?? null,
    DEBUG: process.env.DEBUG ?? null,
  };
  // Write then rename: the test polls for the file's existence, and must never read it half-written.
  const seenPath = path.join(dir, 'env-seen.json');
  try { fs.writeFileSync(seenPath + '.tmp', JSON.stringify(record), 'utf8'); fs.renameSync(seenPath + '.tmp', seenPath); } catch (e) { console.error(e); }
  if (token) { try { fs.writeFileSync(tokenPath, token, 'utf8'); } catch (e) { console.error(e); } }
}
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 1 << 30);
`;

let tmpRoot: string;
let scriptPath: string;
const orchestrators: HostProcessOrchestrator[] = [];
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'cadre-host-env-scrub-'));
  scriptPath = join(tmpRoot, 'fake-cli.mjs');
  writeFileSync(scriptPath, FAKE_CLI, 'utf8');
  savedEnv = {
    CADRE_PARTY_ID: process.env.CADRE_PARTY_ID,
    CADRE_STORAGE_PATH: process.env.CADRE_STORAGE_PATH,
    CADRE_ADMIN_PORT: process.env.CADRE_ADMIN_PORT,
    DEBUG: process.env.DEBUG,
  };
});

afterEach(async () => {
  try {
    await removeAllNodes(orchestrators);
  } finally {
    await sleep(50);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

function makeOrchestrator(
  rootDir: string,
  overrides: Partial<ConstructorParameters<typeof HostProcessOrchestrator>[0]> = {},
): HostProcessOrchestrator {
  mkdirSync(rootDir, { recursive: true });
  const orch = new HostProcessOrchestrator({
    rootDir,
    portRange: { start: 18000, end: 18499 },
    stopTimeoutMs: 1500,
    spawn: { entrypoint: scriptPath },
    ...overrides,
  });
  orchestrators.push(orch);
  return orch;
}

async function waitForFile(path: string, timeoutMs = 5000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return readFileSync(path, 'utf8');
    await sleep(50);
  }
  throw new Error(`file never appeared: ${path}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

describe('HostProcessOrchestrator child env scrub', () => {
  it('does not leak manager CADRE_* config-override vars into children, but passes through non-CADRE vars', async () => {
    process.env.CADRE_PARTY_ID = 'conflicting-party';
    process.env.CADRE_STORAGE_PATH = '/tmp/should-not-leak';
    // Not an ENV_MAPPINGS config override — read directly by the cli's `start`
    // command — so it only stays scrubbed if the scrub is prefix-wide.
    process.env.CADRE_ADMIN_PORT = '19999';
    process.env.DEBUG = 'some:value';

    const rootDir = join(tmpRoot, 'a');
    const orch = makeOrchestrator(rootDir);
    await orch.init();

    await orch.createContainer({
      containerId: 'child-1',
      partyId: 'party-1',
      nodeClass: 'server',
    });
    await orch.createContainer({
      containerId: 'child-2',
      partyId: 'party-2',
      nodeClass: 'server',
    });

    const seen1 = JSON.parse(await waitForFile(join(rootDir, 'child-1', 'env-seen.json')));
    const seen2 = JSON.parse(await waitForFile(join(rootDir, 'child-2', 'env-seen.json')));

    for (const seen of [seen1, seen2]) {
      expect(seen.CADRE_PARTY_ID).toBeNull();
      expect(seen.CADRE_STORAGE_PATH).toBeNull();
      expect(seen.CADRE_ADMIN_PORT).toBeNull();
      expect(seen.DEBUG).toBe('some:value');
    }
  });

  it('hands each child a TCP and a WebSocket listen address on its own ports', async () => {
    const rootDir = join(tmpRoot, 'b');
    const orch = makeOrchestrator(rootDir);
    await orch.init();

    await orch.createContainer({
      containerId: 'child-1',
      partyId: 'party-1',
      nodeClass: 'server',
    });

    const seen = JSON.parse(await waitForFile(join(rootDir, 'child-1', 'env-seen.json')));
    const ports = orch.getNode('child-1')!.ports;
    expect(seen.CADRE_LISTEN_ADDRS).toBe(`/ip4/0.0.0.0/tcp/${ports.p2p},/ip4/0.0.0.0/tcp/${ports.ws}/ws`);
  });

  it('hands each child the shared strand port its handle holds', async () => {
    const rootDir = join(tmpRoot, 'c');
    const orch = makeOrchestrator(rootDir, { strandPortRange: { start: 21000, end: 21019 } });
    await orch.init();

    await orch.createContainer({ containerId: 'child-1', partyId: 'party-1', nodeClass: 'server' });
    await orch.createContainer({ containerId: 'child-2', partyId: 'party-2', nodeClass: 'server' });

    const seen1 = JSON.parse(await waitForFile(join(rootDir, 'child-1', 'env-seen.json')));
    const seen2 = JSON.parse(await waitForFile(join(rootDir, 'child-2', 'env-seen.json')));

    // One port each out of the range, distinct, and each child is told exactly what its handle
    // says it holds — that number is what a router rule has to cover for the node.
    expect(seen1.CADRE_STRAND_WS_PORT).toBe('21000');
    expect(seen2.CADRE_STRAND_WS_PORT).toBe('21001');
    expect(orch.getNode('child-1')!.strandWsPort).toBe(21000);
    expect(orch.getNode('child-2')!.strandWsPort).toBe(21001);
  });

  it('hands each child the hosts it is reachable at and the outside number of each of its ports', async () => {
    const rootDir = join(tmpRoot, 'e');
    const orch = makeOrchestrator(rootDir, {
      strandPortRange: { start: 21000, end: 21019 },
      // What `NatService.publicReachFor` produces for a node behind a router that translated
      // its WebSocket port: the strand port is this child's own, so the hook is handed it.
      publicReach: (_id, ports, strandWsPort) => ({
        hosts: ['/dns4/host.example.org'],
        ports: { [ports.p2p]: ports.p2p, [ports.ws]: 40004, ...(strandWsPort ? { [strandWsPort]: 31000 } : {}) },
      }),
    });
    await orch.init();

    await orch.createContainer({ containerId: 'child-1', partyId: 'party-1', nodeClass: 'server' });

    const seen = JSON.parse(await waitForFile(join(rootDir, 'child-1', 'env-seen.json')));
    const { ports, strandWsPort } = orch.getNode('child-1')!;
    expect(seen.CADRE_PUBLIC_HOSTS).toBe('/dns4/host.example.org');
    expect(JSON.parse(seen.CADRE_PUBLIC_PORTS)).toEqual({
      [ports.p2p]: ports.p2p,
      [ports.ws]: 40004,
      [strandWsPort!]: 31000,
    });
  });

  // A TLS front leads to a port with no declared host, so the map has to reach the child alone.
  it('sets the port map without the hosts when TLS fronts are all that leads to the node', async () => {
    const rootDir = join(tmpRoot, 'g');
    const tls = ['/dns4/node.example.org/tcp/443'];
    const orch = makeOrchestrator(rootDir, { publicReach: (_id, ports) => ({ hosts: [], ports: { [ports.ws]: { tls } } }) });
    await orch.init();

    await orch.createContainer({ containerId: 'child-1', partyId: 'party-1', nodeClass: 'server' });

    const seen = JSON.parse(await waitForFile(join(rootDir, 'child-1', 'env-seen.json')));
    expect(seen.CADRE_PUBLIC_HOSTS).toBeNull();
    expect(JSON.parse(seen.CADRE_PUBLIC_PORTS)).toEqual({ [orch.getNode('child-1')!.ports.ws]: { tls } });
  });

  // Neither variable, though the child then reads "no restriction" until the first correction
  // reaches it: with no host and no front there is nothing for it to advertise either way.
  it('sets neither public-reach var when the reach is empty', async () => {
    const rootDir = join(tmpRoot, 'f');
    const orch = makeOrchestrator(rootDir, { publicReach: () => ({ hosts: [], ports: {} }) });
    await orch.init();

    await orch.createContainer({ containerId: 'child-1', partyId: 'party-1', nodeClass: 'server' });

    const seen = JSON.parse(await waitForFile(join(rootDir, 'child-1', 'env-seen.json')));
    expect(seen.CADRE_PUBLIC_HOSTS).toBeNull();
    expect(seen.CADRE_PUBLIC_PORTS).toBeNull();
  });

  // Fail-soft: a full range costs the child's strands their reachability, never its start.
  // Without a port there is nothing for the child to publish behind, so the var must be absent
  // rather than empty — an empty `CADRE_STRAND_WS_PORT` would fail its config check.
  it('starts a child with no strand port var when the range has no room', async () => {
    const rootDir = join(tmpRoot, 'd');
    const orch = makeOrchestrator(rootDir, { strandPortRange: { start: 21000, end: 21000 } });
    await orch.init();

    await orch.createContainer({ containerId: 'child-1', partyId: 'party-1', nodeClass: 'server' });
    await orch.createContainer({ containerId: 'child-2', partyId: 'party-2', nodeClass: 'server' });

    const seen2 = JSON.parse(await waitForFile(join(rootDir, 'child-2', 'env-seen.json')));
    expect(seen2.CADRE_STRAND_WS_PORT).toBeNull();
    expect(orch.getNode('child-2')!.strandWsPort).toBeUndefined();
    // The first child kept the only port in the range, and the second still started.
    expect(orch.getNode('child-1')!.strandWsPort).toBe(21000);
    expect(orch.getNode('child-2')!.status).toBe('running');
  });
});
