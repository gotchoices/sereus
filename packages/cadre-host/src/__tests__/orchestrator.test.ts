/**
 * HostProcessOrchestrator unit tests.
 *
 * These tests spawn a tiny fake child script — NOT the real cadre-cli — so
 * they stay fast and don't require cadre-cli to be built. The orchestrator
 * exposes a `spawn.entrypoint` override for exactly this purpose.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { NodeClass } from '@serfab/cadre-core';

import { HostProcessOrchestrator } from '../orchestrator/host-process-orchestrator.js';
import { rotateOnDisk } from '../orchestrator/log-rotator.js';
import { decodeDockerId, encodeDockerId, type NodePorts } from '../orchestrator/types.js';
import { StateStore } from '../orchestrator/state-store.js';
import { isPidAlive } from '../orchestrator/pid-liveness.js';
import { loadIdentity } from '../orchestrator/identity-file.js';
import { describeHandleContract } from './orchestrator-handle-contract.js';
import { removeAllNodes } from './orchestrator-teardown.js';

const FAKE_CHILD = `
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const configIdx = args.indexOf('-c');
const tokenIdx = args.indexOf('--startup-token-file');
const tokenPath = tokenIdx >= 0 ? args[tokenIdx + 1] : null;
const ignoreSigterm = process.env.IGNORE_SIGTERM === '1';
const initialMessage = process.env.CHILD_INITIAL_MESSAGE ?? 'tick';
const tickIntervalMs = parseInt(process.env.CHILD_TICK_MS ?? '50', 10);
const tickPayload = process.env.CHILD_TICK_PAYLOAD ?? 'tick';

if (tokenPath && process.env.CADRE_STARTUP_TOKEN) {
  try {
    fs.writeFileSync(tokenPath, process.env.CADRE_STARTUP_TOKEN, 'utf8');
  } catch (err) {
    console.error('failed to write token:', err);
  }
}

let alive = true;
process.on('SIGTERM', () => {
  if (ignoreSigterm) {
    console.log('ignoring SIGTERM');
    return;
  }
  alive = false;
  console.log('exiting on SIGTERM');
  process.exit(0);
});

console.log(initialMessage);

const interval = setInterval(() => {
  if (alive) {
    process.stdout.write(tickPayload + '\\n');
  } else {
    clearInterval(interval);
  }
}, tickIntervalMs);

setInterval(() => {}, 1 << 30);
`;

let tmpRoot: string;
let scriptPath: string;
const orchestrators: HostProcessOrchestrator[] = [];

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'cadre-host-orch-'));
  scriptPath = join(tmpRoot, 'fake-child.mjs');
  writeFileSync(scriptPath, FAKE_CHILD, 'utf8');
});

afterEach(async () => {
  try {
    await removeAllNodes(orchestrators);
  } finally {
    await sleep(50);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function makeOrchestrator(overrides: Partial<ConstructorParameters<typeof HostProcessOrchestrator>[0]> = {}): HostProcessOrchestrator {
  const rootDir = overrides.rootDir ?? join(tmpRoot, 'orch');
  mkdirSync(rootDir, { recursive: true });
  const orch = new HostProcessOrchestrator({
    rootDir,
    portRange: { start: 18000, end: 18999 },
    stopTimeoutMs: 1500,
    logMaxBytes: overrides.logMaxBytes ?? 10 * 1024 * 1024,
    logMaxFiles: overrides.logMaxFiles ?? 5,
    spawn: { entrypoint: overrides.spawn?.entrypoint ?? scriptPath },
    ...overrides,
  });
  orchestrators.push(orch);
  return orch;
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 3000, intervalMs = 50): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(intervalMs);
  }
  throw new Error('waitFor: timed out');
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

function makeRequest(containerId: string, opts: { nodeClass?: NodeClass } = {}) {
  return {
    containerId,
    partyId: 'party-' + containerId,
    nodeClass: opts.nodeClass ?? 'device' as NodeClass,
  };
}

/** Replace `<workdir>/storage` with a file so the next launch throws EEXIST. */
function sabotageWorkdir(workdir: string): string {
  const storage = join(workdir, 'storage');
  rmSync(storage, { recursive: true, force: true });
  writeFileSync(storage, 'not-a-directory', 'utf8');
  return storage;
}

describeHandleContract<HostProcessOrchestrator>('HostProcessOrchestrator', {
  make: () => makeOrchestrator(),
  request: (containerId) => makeRequest(containerId),
  started: (orch, dockerId) => waitFor(() => orch.isRunning(dockerId)),
  failNextCreate: (orch, containerId) => { sabotageWorkdir(orch.getNode(containerId)!.workdir); },
});

/**
 * A strand port configuration that cannot work is refused at construction, not at the spawn
 * that trips over it: a manager that came up and then failed every spawn would be far harder
 * to diagnose than one that refused to start and said which two settings to separate.
 */
describe('HostProcessOrchestrator strand port configuration', () => {
  function construct(overrides: Partial<ConstructorParameters<typeof HostProcessOrchestrator>[0]>) {
    return () => new HostProcessOrchestrator({
      rootDir: join(tmpRoot, 'cfg'),
      portRange: { start: 18000, end: 18999 },
      spawn: { entrypoint: scriptPath },
      ...overrides,
    });
  }

  // The load-bearing refusal: the two allocators know nothing of each other, so overlapping
  // ranges could hand one number to a node's control listener and to one of its own strand
  // nodes, and the second to bind would fail.
  it('refuses a strand range that overlaps the node port range, naming both', () => {
    expect(construct({ strandPortRange: { start: 18500, end: 19500 } }))
      .toThrow(/strandPortRange 18500\.\.19500 overlaps portRange 18000\.\.18999/);
  });

  it('refuses a block size that cannot be served, and an inverted range', () => {
    expect(construct({ strandPortRange: { start: 21000, end: 21031 }, strandPortBlockSize: 64 }))
      .toThrow(/strandPortBlockSize 64 exceeds strandPortRange 21000\.\.21031/);
    expect(construct({ strandPortBlockSize: 0 })).toThrow(/strandPortBlockSize must be a whole number above zero/);
    expect(construct({ strandPortRange: { start: 21255, end: 21000 } })).toThrow(/Invalid strandPortRange/);
  });
});

describe('HostProcessOrchestrator.createContainer', () => {
  it('spawns a live child and persists handle, ports, and endpoints', async () => {
    const orch = makeOrchestrator();
    const result = await orch.createContainer(makeRequest('c1'));

    // Endpoints derive from allocated ports
    expect(result.healthEndpoint).toMatch(/^http:\/\/localhost:\d+\/health$/);
    expect(result.metricsEndpoint).toMatch(/^http:\/\/localhost:\d+\/metrics$/);
    expect(result.p2pPort).toBeGreaterThanOrEqual(18000);

    const { pid } = decodeDockerId(result.dockerId);
    await waitFor(() => isPidAlive(pid));
    expect(isPidAlive(pid)).toBe(true);

    // Wait until the child has written its startup token file
    await waitFor(() => orch.isRunning(result.dockerId));
    expect(await orch.isRunning(result.dockerId)).toBe(true);

    // Workdir scaffolded
    const workdir = join((orch as unknown as { rootDir: string }).rootDir, 'c1');
    expect(readFileSync(join(workdir, 'cadre.json'), 'utf8')).toContain('party-c1');

    // State persisted
    const persisted = new StateStore((orch as unknown as { rootDir: string }).rootDir).load();
    expect(persisted.handles).toHaveLength(1);
    expect(persisted.handles[0]!.dockerId).toBe(result.dockerId);
  });
});

describe('HostProcessOrchestrator re-spawn of the same containerId', () => {
  // The hosted-node respawn path calls createContainer again with the id of a
  // container the host still holds a (now dead) handle for. Handles are keyed by
  // the per-spawn dockerId, so without an explicit drop the old one would linger
  // forever and its ports would never come back.
  it('drops the stale handle, releases its ports, and keeps the identity', async () => {
    const orch = makeOrchestrator();
    const rootDir = (orch as unknown as { rootDir: string }).rootDir;

    const first = await orch.createContainer(makeRequest('c1'));
    await waitFor(() => orch.isRunning(first.dockerId));
    const identityPath = join(rootDir, 'c1', 'identity.key');
    const peerBefore = loadIdentity(identityPath).peerId;

    // Kill the child the way a crash would — the handle survives, still marked
    // alive until something notices.
    const { pid: firstPid } = decodeDockerId(first.dockerId);
    process.kill(firstPid, 'SIGKILL');
    await waitFor(() => !isPidAlive(firstPid));

    const second = await orch.createContainer(makeRequest('c1'));

    // Exactly one handle for c1, and it is the new spawn.
    const handles = new StateStore(rootDir).load().handles.filter((h) => h.containerId === 'c1');
    expect(handles).toHaveLength(1);
    expect(handles[0]!.dockerId).toBe(second.dockerId);

    // The allocator hands back the lowest free port, so re-using the first
    // spawn's exact ports is what proves they were released.
    expect(second.p2pPort).toBe(first.p2pPort);
    expect(second.healthEndpoint).toBe(first.healthEndpoint);

    // Same workdir, same key → same peer id. This is what makes a respawn the
    // same node rather than a new one the borrower's cadre has never approved.
    expect(loadIdentity(identityPath).peerId).toBe(peerBefore);
  });

  // A requester that dials the node itself (a phone) knows it only by the address it
  // was given, so a re-spawn must come back on the SAME ports even when the allocator
  // has lower ones free. The test above cannot tell reuse from lowest-free: there the
  // old ports are also the lowest free ones.
  //
  // The strand port block rides along for the same reason, multiplied by the number of
  // strands: a node that comes back on a different block is one whose strands' published
  // addresses all went stale at once.
  it('comes back on its own ports and strand port block even when lower ones are free', async () => {
    const orch = makeOrchestrator();

    const lower = await orch.createContainer(makeRequest('c0'));
    const first = await orch.createContainer(makeRequest('c1'));
    await waitFor(() => orch.isRunning(first.dockerId));
    const portsBefore = orch.getNode('c1')!.ports;
    const blockBefore = orch.getNode('c1')!.strandPortBlock;
    // Not the lowest block in the range — c0 holds that one — so reuse is distinguishable.
    expect(blockBefore).toEqual({ start: 21064, end: 21127 });

    await orch.removeContainer(lower.dockerId);
    const { pid } = decodeDockerId(first.dockerId);
    process.kill(pid, 'SIGKILL');
    await waitFor(() => !isPidAlive(pid));

    await orch.createContainer(makeRequest('c1'));
    expect(orch.getNode('c1')!.ports).toEqual(portsBefore);
    expect(orch.getNode('c1')!.strandPortBlock).toEqual(blockBefore);
  });

  // A handle written to state.json before the WebSocket port existed has no `ws`.
  // Rehydrating it must hold the ports it does have, and its re-spawn must keep those
  // and gain a WebSocket port rather than trip over the missing key.
  it('re-spawns a handle persisted without a ws port on its old ports plus a fresh ws', async () => {
    const rootDir = join(tmpRoot, 'legacy');
    const legacyPorts = { health: 18010, metrics: 18011, p2p: 18012 };
    new StateStore(rootDir).save({
      version: 1,
      handles: [{
        containerId: 'c1',
        dockerId: encodeDockerId(999999, 'deadbeef'),
        pid: 999999,
        startupToken: 'deadbeef',
        workdir: join(rootDir, 'c1'),
        ports: legacyPorts as NodePorts,
        spawnedAt: new Date(0).toISOString(),
        partyId: 'party-c1',
        nodeClass: 'device',
      }],
    });
    const orch = makeOrchestrator({ rootDir });
    await orch.init();

    await orch.createContainer(makeRequest('c1'));

    const ports = orch.getNode('c1')!.ports;
    expect(ports).toMatchObject(legacyPorts);
    // The lowest free port: nothing below 18010 was held, `undefined` included.
    expect(ports.ws).toBe(18000);
  });
});

/**
 * A launch that fails must leave host state exactly as it found it. The drop of
 * the previous handle happens before the child is launched, so without an
 * explicit restore a failed re-spawn would leave the hosted-node record naming a
 * dockerId the orchestrator can no longer resolve — and the node's workdir
 * (identity key, node-local stores, storage) stranded on disk with nothing able
 * to delete it.
 *
 * Inducing a launch failure portably: replace the workdir's `storage`
 * directory with a plain file. `mkdirSync(path, { recursive: true })` throws
 * EEXIST when the path exists as a non-directory on every platform, and it is
 * the second statement in `launchChild` — after the handle drop, before the
 * spawn.
 */
describe('HostProcessOrchestrator failed launch', () => {
  it('keeps the prior handle addressable, so a later terminate still reclaims the workdir', async () => {
    const orch = makeOrchestrator();
    const rootDir = (orch as unknown as { rootDir: string }).rootDir;

    const first = await orch.createContainer(makeRequest('c1'));
    await waitFor(() => orch.isRunning(first.dockerId));
    await orch.stopContainer(first.dockerId);

    const workdir = join(rootDir, 'c1');
    sabotageWorkdir(workdir);

    await expect(orch.createContainer(makeRequest('c1'))).rejects.toThrow(/EEXIST|exists/i);

    // The record's dockerId still resolves, and no ghost handle was added.
    expect(orch.getNode('c1')?.dockerId).toBe(first.dockerId);
    expect(orch.resolveDockerId('c1')).toBe(first.dockerId);
    expect(orch.listNodes()).toHaveLength(1);

    // Which is the whole point: cleanup can still find and delete the node.
    await orch.removeContainer(first.dockerId);
    expect(existsSync(workdir)).toBe(false);
    expect(orch.listNodes()).toHaveLength(0);
  });

  it('does not shift the ports a successful retry comes back on', async () => {
    const orch = makeOrchestrator();
    const rootDir = (orch as unknown as { rootDir: string }).rootDir;

    const first = await orch.createContainer(makeRequest('c1'));
    await waitFor(() => orch.isRunning(first.dockerId));
    await orch.stopContainer(first.dockerId);

    const workdir = join(rootDir, 'c1');
    const storage = sabotageWorkdir(workdir);
    await expect(orch.createContainer(makeRequest('c1'))).rejects.toThrow();

    rmSync(storage, { force: true });
    const second = await orch.createContainer(makeRequest('c1'));

    // The restored handle held its ports across the failure, and the
    // allocator hands back the lowest free port — so identical ports prove the
    // failed attempt neither leaked nor stole them.
    expect(second.p2pPort).toBe(first.p2pPort);
    expect(second.healthEndpoint).toBe(first.healthEndpoint);
    expect(second.metricsEndpoint).toBe(first.metricsEndpoint);

    // And the successful spawn's own drop still stands: exactly one handle.
    const handles = new StateStore(rootDir).load().handles.filter((h) => h.containerId === 'c1');
    expect(handles).toHaveLength(1);
    expect(handles[0]!.dockerId).toBe(second.dockerId);
  });

  it('releases every port a failed FIRST spawn reserved', async () => {
    const orch = makeOrchestrator({ portRange: { start: 12000, end: 12100 } });
    const rootDir = (orch as unknown as { rootDir: string }).rootDir;

    await orch.createContainer(makeRequest('c1'));
    expect(orch.getNode('c1')!.ports).toEqual({ health: 12000, metrics: 12001, p2p: 12002, ws: 12003 });

    // No prior handle to restore here — the four ports are simply released.
    mkdirSync(join(rootDir, 'c2'), { recursive: true });
    writeFileSync(join(rootDir, 'c2', 'storage'), 'not-a-directory', 'utf8');
    await expect(orch.createContainer(makeRequest('c2'))).rejects.toThrow();

    await orch.createContainer(makeRequest('c3'));
    // With the leak these would start at 12008.
    expect(orch.getNode('c3')!.ports).toEqual({ health: 12004, metrics: 12005, p2p: 12006, ws: 12007 });
  });

  // The caller's unwind is only correct for failures that happen BEFORE the
  // child exists. A state.json write failure happens after it — if that were
  // allowed to propagate, the unwind would release the ports the live child is
  // bound to and put the replaced handle back beside it.
  it('does not unwind a launch that already spawned when the state write fails', async () => {
    const orch = makeOrchestrator();
    const rootDir = (orch as unknown as { rootDir: string }).rootDir;
    const first = await orch.createContainer(makeRequest('c1'));
    await waitFor(() => orch.isRunning(first.dockerId));
    await orch.stopContainer(first.dockerId);

    const stateStore = (orch as unknown as { stateStore: StateStore }).stateStore;
    const save = stateStore.save.bind(stateStore);
    stateStore.save = () => { throw new Error('ENOSPC: no space left on device'); };
    const second = await orch.createContainer(makeRequest('c1'));
    stateStore.save = save;

    // One handle for the container, and it is the new one.
    expect(orch.listNodes()).toHaveLength(1);
    expect(orch.getNode('c1')?.dockerId).toBe(second.dockerId);

    // And the workdir the live child is running in is untouched — a swallowed
    // persist must not reach the unwind that would delete it.
    expect(existsSync(join(rootDir, 'c1', 'identity.key'))).toBe(true);

    // Its ports are still held: a fresh container gets different ones.
    const other = await orch.createContainer(makeRequest('c2'));
    expect(other.p2pPort).not.toBe(second.p2pPort);
    expect(orch.getNode('c2')!.ports).not.toEqual(orch.getNode('c1')!.ports);
  });

  // A spawn that CREATED the workdir must take it back down on the way out —
  // the record it was provisioning never got a dockerId, so nothing else can
  // ever name that directory. The storage-file sabotage above is unusable here:
  // pre-creating `<workdir>/storage` makes the directory pre-existing, and the
  // unwind then correctly declines to delete it. Exhausting the port range
  // fails the very next step instead, with the workdir genuinely fresh.
  it('discards the workdir a failed first spawn created', async () => {
    // Exactly five ports — enough for one node and no more.
    const orch = makeOrchestrator({ portRange: { start: 13000, end: 13004 } });
    const rootDir = (orch as unknown as { rootDir: string }).rootDir;

    await orch.createContainer(makeRequest('c1'));
    await expect(orch.createContainer(makeRequest('c2'))).rejects.toThrow(/No available ports/);

    // `ensureNodeIdentity` had already created it and written the key.
    expect(existsSync(join(rootDir, 'c2'))).toBe(false);
    // The first node is untouched.
    expect(existsSync(join(rootDir, 'c1', 'identity.key'))).toBe(true);
    expect(orch.listNodes()).toHaveLength(1);
  });

  // The load-bearing case in the other direction: a re-spawn is REUSING the
  // directory, and the identity key inside it is the whole reason the node
  // comes back as the same peer the borrower's cadre approved.
  it('keeps the workdir when a re-spawn launch fails', async () => {
    const orch = makeOrchestrator();
    const rootDir = (orch as unknown as { rootDir: string }).rootDir;

    const first = await orch.createContainer(makeRequest('c1'));
    await waitFor(() => orch.isRunning(first.dockerId));
    await orch.stopContainer(first.dockerId);

    const workdir = join(rootDir, 'c1');
    const identityPath = join(workdir, 'identity.key');
    const peerBefore = loadIdentity(identityPath).peerId;

    const storage = sabotageWorkdir(workdir);
    await expect(orch.createContainer(makeRequest('c1'))).rejects.toThrow();

    expect(existsSync(workdir)).toBe(true);
    expect(existsSync(identityPath)).toBe(true);

    // Which is what makes the next attempt the SAME node, not a stranger.
    rmSync(storage, { force: true });
    await orch.createContainer(makeRequest('c1'));
    expect(loadIdentity(identityPath).peerId).toBe(peerBefore);
  });

  // `ensureNodeIdentity` now runs inside the same `try`, so its own failures
  // unwind too — and this one must NOT delete anything. The directory was
  // pre-existing, so the undecodable key is an operator-visible fault to
  // investigate, not this attempt's mess to clear up.
  it('keeps a pre-existing workdir whose identity key is undecodable', async () => {
    const orch = makeOrchestrator();
    const rootDir = (orch as unknown as { rootDir: string }).rootDir;
    const workdir = join(rootDir, 'c1');

    mkdirSync(workdir, { recursive: true });
    writeFileSync(join(workdir, 'identity.key'), Buffer.from([0xff, 0xff, 0xff, 0xff]));

    await expect(orch.createContainer(makeRequest('c1'))).rejects.toThrow();

    expect(existsSync(workdir)).toBe(true);
    expect(existsSync(join(workdir, 'identity.key'))).toBe(true);
    expect(orch.listNodes()).toHaveLength(0);
  });
});

/**
 * The cleanup of last resort: a hosted-node record that never got a `dockerId`
 * because the host died mid-spawn. `createContainer`'s own unwind cannot help —
 * it was never reached — so the reap falls back to reclaiming by container name.
 */
describe('HostProcessOrchestrator.reclaimWorkdir', () => {
  it('removes an orphaned workdir no handle owns', async () => {
    const orch = makeOrchestrator();
    const rootDir = (orch as unknown as { rootDir: string }).rootDir;
    const workdir = join(rootDir, 'grn_orphan');
    mkdirSync(workdir, { recursive: true });
    writeFileSync(join(workdir, 'identity.key'), 'key-bytes', 'utf8');

    expect(orch.reclaimWorkdir('grn_orphan')).toBe(true);
    expect(existsSync(workdir)).toBe(false);
  });

  it('refuses a container a live handle still owns', async () => {
    const orch = makeOrchestrator();
    const rootDir = (orch as unknown as { rootDir: string }).rootDir;
    const created = await orch.createContainer(makeRequest('c1'));

    // That directory is the live child's cwd; only `removeContainer`, which
    // stops the child first, may delete it.
    expect(orch.reclaimWorkdir('c1')).toBe(false);
    expect(existsSync(join(rootDir, 'c1'))).toBe(true);
    expect(orch.resolveDockerId('c1')).toBe(created.dockerId);
  });

  it('reports false for a workdir that is already gone', () => {
    const orch = makeOrchestrator();
    expect(orch.reclaimWorkdir('grn_never_existed')).toBe(false);
  });

  it('refuses an id that names a file rather than a workdir', () => {
    const orch = makeOrchestrator();
    const rootDir = (orch as unknown as { rootDir: string }).rootDir;
    // `rootDir` is not only container directories — `state.json` is the
    // orchestrator's own persisted handle map, and `rmSync` would take it.
    const statePath = join(rootDir, 'state.json');
    writeFileSync(statePath, '{"handles":[]}', 'utf8');

    expect(orch.reclaimWorkdir('state.json')).toBe(false);
    expect(existsSync(statePath)).toBe(true);
  });

  it('refuses an id that would escape rootDir', () => {
    const orch = makeOrchestrator();
    const rootDir = (orch as unknown as { rootDir: string }).rootDir;
    const sibling = join(rootDir, '..', 'sibling');
    mkdirSync(sibling, { recursive: true });

    // Unreachable with real `grn_<base64url>` ids; the guard is defence for a
    // future caller that passes something else.
    expect(orch.reclaimWorkdir('../sibling')).toBe(false);
    expect(existsSync(sibling)).toBe(true);
  });
});

describe('HostProcessOrchestrator.isRunning', () => {
  it('is true after spawn and false after kill for a child this orchestrator spawned', async () => {
    const orch = makeOrchestrator();
    const { dockerId } = await orch.createContainer(makeRequest('c1'));
    const { pid } = decodeDockerId(dockerId);

    await waitFor(() => orch.isRunning(dockerId));
    expect(await orch.isRunning(dockerId)).toBe(true);

    // The token file is not consulted for a child this process spawned — its
    // ChildProcess is exact, and the file has a start-up window it does not.
    const workdir = join((orch as unknown as { rootDir: string }).rootDir, 'c1');
    writeFileSync(join(workdir, '.startup-token'), 'tampered', 'utf8');
    expect(await orch.isRunning(dockerId)).toBe(true);

    process.kill(pid, 'SIGKILL');
    await waitFor(() => !isPidAlive(pid));
    expect(await orch.isRunning(dockerId)).toBe(false);
  });

  it('checks a re-attached handle by pid plus startup token', async () => {
    const rootDir = join(tmpRoot, 'reattach');
    const a = makeOrchestrator({ rootDir });
    const { dockerId } = await a.createContainer(makeRequest('c1'));
    const { pid } = decodeDockerId(dockerId);
    await waitFor(() => existsSync(join(rootDir, 'c1', '.startup-token')));

    // A new orchestrator has no ChildProcess for it — the host-restart case.
    const b = makeOrchestrator({ rootDir });
    await b.init();
    expect(await b.isRunning(dockerId)).toBe(true);

    // A live pid whose token does not match may be an unrelated process that
    // inherited the pid, so it does not count as ours.
    const tokenPath = join(rootDir, 'c1', '.startup-token');
    const token = readFileSync(tokenPath, 'utf8');
    writeFileSync(tokenPath, 'tampered', 'utf8');
    expect(await b.isRunning(dockerId)).toBe(false);

    writeFileSync(tokenPath, token, 'utf8');
    expect(await b.isRunning(dockerId)).toBe(true);

    process.kill(pid, 'SIGKILL');
    await waitFor(() => !isPidAlive(pid));
    expect(await b.isRunning(dockerId)).toBe(false);
  });

  /** Rewrite one persisted handle, as a host restart after a reboot would find it. */
  function rewriteHandle(rootDir: string, change: (handle: Record<string, unknown>) => void): void {
    const statePath = join(rootDir, 'state.json');
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as { handles: Record<string, unknown>[] };
    for (const handle of state.handles) change(handle);
    writeFileSync(statePath, JSON.stringify(state), 'utf8');
  }

  // After a reboot the token file is still on disk and the old pid is handed out again. Seen
  // on a VPS: the pid had become a libuv worker thread of cadre-host itself, signal 0 to it
  // succeeded, the token matched, and the node was never respawned.
  it('treats a re-attached handle spawned before this boot as dead', async () => {
    const rootDir = join(tmpRoot, 'reattach-before-boot');
    const a = makeOrchestrator({ rootDir });
    const { dockerId } = await a.createContainer(makeRequest('c1'));
    const { pid } = decodeDockerId(dockerId);
    await waitFor(() => existsSync(join(rootDir, 'c1', '.startup-token')));

    rewriteHandle(rootDir, (handle) => { handle.spawnedAt = new Date(0).toISOString(); });
    const b = makeOrchestrator({ rootDir });
    await b.init();
    expect(await b.isRunning(dockerId)).toBe(false);

    process.kill(pid, 'SIGKILL');
    await waitFor(() => !isPidAlive(pid));
  });

  it('never signals a pid a re-attached handle spawned before this boot names now', async () => {
    const rootDir = join(tmpRoot, 'reattach-stop-foreign');
    const a = makeOrchestrator({ rootDir });
    const { dockerId } = await a.createContainer(makeRequest('c1'));
    const { pid } = decodeDockerId(dockerId);
    await waitFor(() => existsSync(join(rootDir, 'c1', '.startup-token')));
    process.kill(pid, 'SIGKILL');
    await waitFor(() => !isPidAlive(pid));

    // The pid now names an unrelated process, as after a reboot.
    const bystander = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    try {
      rewriteHandle(rootDir, (handle) => { handle.pid = bystander.pid; handle.spawnedAt = new Date(0).toISOString(); });
      const b = makeOrchestrator({ rootDir });
      await b.init();
      await b.stopContainer(dockerId);
      await b.removeContainer(dockerId);
      expect(isPidAlive(bystander.pid!)).toBe(true);
    } finally {
      bystander.kill('SIGKILL');
    }
  });

  it.runIf(process.platform === 'linux')('treats a re-attached pid that is not our child as dead (Linux)', async () => {
    const rootDir = join(tmpRoot, 'reattach-other-pid');
    const a = makeOrchestrator({ rootDir });
    const { dockerId } = await a.createContainer(makeRequest('c1'));
    const { pid } = decodeDockerId(dockerId);
    await waitFor(() => existsSync(join(rootDir, 'c1', '.startup-token')));

    // A live process, with the token still matching, that is not the child: this test's own.
    rewriteHandle(rootDir, (handle) => { handle.pid = process.pid; });
    const b = makeOrchestrator({ rootDir });
    await b.init();
    expect(await b.isRunning(dockerId)).toBe(false);

    process.kill(pid, 'SIGKILL');
    await waitFor(() => !isPidAlive(pid));
  });
});

/**
 * A child that binds its health port at once but writes its startup token only
 * after `TOKEN_DELAY_MS` — the shape of a real `cadre-cli start` built before the
 * token write moved to the front, and of any child that is slow to reach it. Dies
 * on a port clash the way `cadre-cli start` does.
 *
 * The incident this guards against: the respawn supervisor asked `isRunning`
 * during that window, got `false`, and re-spawned the container. The re-spawn
 * released and reused the same ports and returned success; the second child
 * then died on the port the first still held, leaving the host's records naming
 * a dead child while the live one ran with no handle naming it.
 */
describe('HostProcessOrchestrator re-spawn over a child that is still starting', () => {
  const TOKEN_DELAY_MS = 3000;
  const SLOW_TOKEN_CHILD = `
import fs from 'node:fs';
import net from 'node:net';
const args = process.argv.slice(2);
const tokenPath = args[args.indexOf('--startup-token-file') + 1];
const server = net.createServer();
server.on('error', (err) => { console.error('Failed to start cadre node: ' + err.message); process.exit(1); });
server.listen(Number(process.env.CADRE_HEALTH_PORT), '0.0.0.0', () => {
  console.log('listening');
  setTimeout(() => fs.writeFileSync(tokenPath, process.env.CADRE_STARTUP_TOKEN), ${TOKEN_DELAY_MS});
});
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 1 << 30);
`;
  const TEST_TIMEOUT_MS = 20_000;

  let slowChildPath: string;
  beforeEach(() => {
    slowChildPath = join(tmpRoot, 'slow-token-child.mjs');
    writeFileSync(slowChildPath, SLOW_TOKEN_CHILD, 'utf8');
  });

  it('reports the child running before its token is written, and refuses to launch over it', async () => {
    const orch = makeOrchestrator({ spawn: { entrypoint: slowChildPath } });
    const rootDir = (orch as unknown as { rootDir: string }).rootDir;
    const tokenPath = join(rootDir, 'c1', '.startup-token');

    const first = await orch.createContainer(makeRequest('c1'));
    await waitFor(async () => (await orch.getLogs(first.dockerId)).includes('listening'));
    const portsBefore = orch.getNode('c1')!.ports;

    // Inside the start-up window: port bound, token not yet written.
    expect(existsSync(tokenPath)).toBe(false);
    expect(await orch.isRunning(first.dockerId)).toBe(true);

    // Exactly what `HostedNodeService.respawn` would do next.
    await expect(orch.createContainer(makeRequest('c1'))).rejects.toThrow(/c1 is still running/);

    // Nothing was dropped, released or rotated.
    expect(orch.listNodes()).toHaveLength(1);
    expect(orch.getNode('c1')?.dockerId).toBe(first.dockerId);
    expect(orch.getNode('c1')!.ports).toEqual(portsBefore);
    const other = await orch.createContainer(makeRequest('c2'));
    expect(other.p2pPort).not.toBe(first.p2pPort);
    expect(other.healthEndpoint).not.toBe(first.healthEndpoint);

    // The first child finishes starting undisturbed, with the token it was given.
    const { pid, token } = decodeDockerId(first.dockerId);
    await waitFor(() => existsSync(tokenPath), TOKEN_DELAY_MS + 5000);
    expect(readFileSync(tokenPath, 'utf8')).toBe(token);
    expect(isPidAlive(pid)).toBe(true);
    expect(await orch.getLogs(first.dockerId)).not.toContain('EADDRINUSE');
  }, TEST_TIMEOUT_MS);

  it('refuses to launch over a re-attached child whose ports are still bound', async () => {
    const rootDir = join(tmpRoot, 'reattach-starting');
    const a = makeOrchestrator({ rootDir, spawn: { entrypoint: slowChildPath } });
    const first = await a.createContainer(makeRequest('c1'));
    await waitFor(async () => (await a.getLogs(first.dockerId)).includes('listening'));

    // A host restart while the child is mid-start: no ChildProcess, no token yet.
    const b = makeOrchestrator({ rootDir, spawn: { entrypoint: slowChildPath } });
    await b.init();
    expect(await b.isRunning(first.dockerId)).toBe(false);

    await expect(b.createContainer(makeRequest('c1')))
      .rejects.toThrow(/c1 may still be running: port \d+ on 0\.0\.0\.0 is unavailable/);

    // Nothing dropped: the record's dockerId still resolves on its ports, and
    // the live child was not killed on unverified evidence.
    expect(b.listNodes()).toHaveLength(1);
    expect(b.getNode('c1')?.dockerId).toBe(first.dockerId);
    const { pid } = decodeDockerId(first.dockerId);
    expect(isPidAlive(pid)).toBe(true);

    // Once it has written its token it is recognised as running.
    await waitFor(() => b.isRunning(first.dockerId), TOKEN_DELAY_MS + 5000);
  }, TEST_TIMEOUT_MS);
});

describe('HostProcessOrchestrator.stopContainer', () => {
  it('SIGTERM stops a cooperative child without needing SIGKILL', async () => {
    const orch = makeOrchestrator();
    const { dockerId } = await orch.createContainer(makeRequest('c1'));
    const { pid } = decodeDockerId(dockerId);

    await waitFor(() => orch.isRunning(dockerId));
    await orch.stopContainer(dockerId);

    expect(isPidAlive(pid)).toBe(false);
    expect(await orch.isRunning(dockerId)).toBe(false);
  });

  // On Windows, process.kill ignores the signal name and always force-kills,
  // so a child cannot ignore SIGTERM at the Node level. Skip there.
  it.skipIf(process.platform === 'win32')(
    'escalates to SIGKILL when the child ignores SIGTERM',
    async () => {
      const orch = makeOrchestrator();
      process.env.IGNORE_SIGTERM = '1';
      let dockerId: string;
      try {
        ({ dockerId } = await orch.createContainer(makeRequest('c2')));
      } finally {
        delete process.env.IGNORE_SIGTERM;
      }
      const { pid } = decodeDockerId(dockerId);
      await waitFor(() => isPidAlive(pid));

      const start = Date.now();
      await orch.stopContainer(dockerId);
      const elapsed = Date.now() - start;

      // Should have waited the full stopTimeoutMs (1500) before SIGKILL.
      expect(elapsed).toBeGreaterThanOrEqual(1000);
      expect(isPidAlive(pid)).toBe(false);
    },
  );
});

describe('HostProcessOrchestrator.removeContainer', () => {
  it('releases ports, deletes workdir, drops state', async () => {
    const orch = makeOrchestrator();
    const { dockerId, healthEndpoint } = await orch.createContainer(makeRequest('c1'));
    const port = Number(healthEndpoint.match(/:(\d+)/)![1]);

    await waitFor(() => orch.isRunning(dockerId));
    await orch.removeContainer(dockerId);

    // Workdir is gone
    const workdir = join((orch as unknown as { rootDir: string }).rootDir, 'c1');
    expect(() => readFileSync(join(workdir, 'cadre.json'), 'utf8')).toThrow();

    // State no longer references it
    const persisted = new StateStore((orch as unknown as { rootDir: string }).rootDir).load();
    expect(persisted.handles).toHaveLength(0);

    // Subsequent getStats rejects
    await expect(orch.getStats(dockerId)).rejects.toThrow(/not found/i);

    // Port was released — reallocate it via a fresh container; pick the next id.
    const next = await orch.createContainer(makeRequest('c2'));
    // (we don't assert the same port — just that allocation works post-release)
    expect(next.healthEndpoint).toMatch(/:\d+\/health/);
    expect(port).toBeGreaterThan(0);
  });
});

/**
 * `getStats` goes through `pidusage`, which on Windows shells out: modern
 * builds no longer ship `wmic`, so it falls back to spawning `powershell.exe`
 * to run `gwmi win32_process` — and the first sample for a fresh pid costs
 * *two* such spawns, because CPU percent needs a prior baseline. Measured
 * ~2.8 s idle and ~4.9 s on a loaded machine, so the 5 s default test timeout
 * is not a real budget for this one. Give it explicit headroom.
 */
const STATS_TIMEOUT_MS = 30_000;

describe('HostProcessOrchestrator.getStats', () => {
  it('returns plausible numbers with zero network counters', async () => {
    const orch = makeOrchestrator();
    const { dockerId } = await orch.createContainer(makeRequest('c1'));
    await waitFor(() => orch.isRunning(dockerId));
    // Give the child a moment to use some CPU/mem
    await sleep(200);

    const stats = await orch.getStats(dockerId);
    expect(stats.cpuPercent).toBeGreaterThanOrEqual(0);
    expect(stats.memoryBytes).toBeGreaterThan(0);
    expect(stats.networkRxBytes).toBe(0);
    expect(stats.networkTxBytes).toBe(0);
  }, STATS_TIMEOUT_MS);
});

describe('HostProcessOrchestrator log rotation at spawn', () => {
  it('rotates an oversized node.log before the new child opens it', async () => {
    const rootDir = join(tmpRoot, 'rot');
    mkdirSync(rootDir, { recursive: true });
    const containerWorkdir = join(rootDir, 'rotc1');
    mkdirSync(containerWorkdir, { recursive: true });
    // Pre-seed an oversized active log so maybeRotateAtSpawn fires.
    const seed = 'X'.repeat(2048);
    writeFileSync(join(containerWorkdir, 'node.log'), seed, 'utf8');

    const orch = makeOrchestrator({
      rootDir,
      logMaxBytes: 1024,
      logMaxFiles: 3,
    });
    const { dockerId } = await orch.createContainer(makeRequest('rotc1'));
    await waitFor(() => orch.isRunning(dockerId));

    // The rotation cascade should have moved the seeded contents to .1
    // and the fresh child should be writing to a brand-new node.log.
    expect(readFileSync(join(containerWorkdir, 'node.log.1'), 'utf8')).toBe(seed);
    expect(statSync(join(containerWorkdir, 'node.log')).size).toBeLessThan(seed.length);
  });
});

describe('HostProcessOrchestrator.getLogs', () => {
  it('returns recent stdout lines from the child', async () => {
    const orch = makeOrchestrator();
    process.env.CHILD_INITIAL_MESSAGE = 'hello-from-fake';
    let dockerId: string;
    try {
      ({ dockerId } = await orch.createContainer(makeRequest('c1')));
    } finally {
      delete process.env.CHILD_INITIAL_MESSAGE;
    }

    await waitFor(async () => {
      const logs = await orch.getLogs(dockerId, 200);
      return logs.includes('hello-from-fake');
    });

    const logs = await orch.getLogs(dockerId, 200);
    expect(logs).toContain('hello-from-fake');
  });
});

describe('rotateOnDisk', () => {
  it('cascades base -> .1 -> ... and caps at maxFiles', async () => {
    const fs = await import('node:fs');
    const dir = join(tmpRoot, 'logs');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'node.log');

    // Seed: base + .1 + .2 + .3 each with distinguishable content.
    writeFileSync(path, 'base', 'utf8');
    writeFileSync(`${path}.1`, 'one', 'utf8');
    writeFileSync(`${path}.2`, 'two', 'utf8');
    writeFileSync(`${path}.3`, 'three', 'utf8');

    rotateOnDisk(path, 3);

    // Active path is gone (rotated away). .1 has former base, .2 has former
    // .1, .3 has former .2; former .3 is dropped because maxFiles=3.
    expect(fs.existsSync(path)).toBe(false);
    expect(fs.readFileSync(`${path}.1`, 'utf8')).toBe('base');
    expect(fs.readFileSync(`${path}.2`, 'utf8')).toBe('one');
    expect(fs.readFileSync(`${path}.3`, 'utf8')).toBe('two');
    expect(fs.existsSync(`${path}.4`)).toBe(false);
  });

  it('is a no-op when the active file does not exist', () => {
    const dir = join(tmpRoot, 'logs-empty');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'node.log');
    expect(() => rotateOnDisk(path, 3)).not.toThrow();
  });

  it('handles a partial cascade (only base present)', async () => {
    const fs = await import('node:fs');
    const dir = join(tmpRoot, 'logs-partial');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'node.log');
    writeFileSync(path, 'only', 'utf8');

    rotateOnDisk(path, 5);

    expect(fs.existsSync(path)).toBe(false);
    expect(fs.readFileSync(`${path}.1`, 'utf8')).toBe('only');
    expect(fs.existsSync(`${path}.2`)).toBe(false);
  });
});

describe('Restart recovery (init)', () => {
  it('re-attaches to surviving children and reports dead ones', async () => {
    const rootDir = join(tmpRoot, 'restart');
    const a = makeOrchestrator({ rootDir });
    const r1 = await a.createContainer(makeRequest('c1'));
    const r2 = await a.createContainer(makeRequest('c2'));
    // Not `a.isRunning`: that answers from the ChildProcess at once, but `b`
    // below can only recognise c1 once c1 has written its startup token.
    await waitFor(() => existsSync(join(rootDir, 'c1', '.startup-token')));
    await waitFor(() => existsSync(join(rootDir, 'c2', '.startup-token')));

    // Kill c2 externally
    const { pid: pid2 } = decodeDockerId(r2.dockerId);
    process.kill(pid2, 'SIGKILL');
    await waitFor(() => !isPidAlive(pid2));

    // New orchestrator over the same rootDir, init()
    const b = makeOrchestrator({ rootDir });
    await b.init();

    expect(await b.isRunning(r1.dockerId)).toBe(true);
    expect(await b.isRunning(r2.dockerId)).toBe(false);

    // Ports from both should be reserved (no overlapping allocations from `b`)
    // Allocate three more containers via `b` and confirm none collide with
    // c1/c2's existing ports.
    const reservedPorts = new Set([
      r1.p2pPort,
      r2.p2pPort,
      Number(r1.healthEndpoint.match(/:(\d+)/)![1]),
      Number(r1.metricsEndpoint.match(/:(\d+)/)![1]),
      Number(r2.healthEndpoint.match(/:(\d+)/)![1]),
      Number(r2.metricsEndpoint.match(/:(\d+)/)![1]),
    ]);
    const r3 = await b.createContainer(makeRequest('c3'));
    const r3Ports = new Set([
      r3.p2pPort,
      Number(r3.healthEndpoint.match(/:(\d+)/)![1]),
      Number(r3.metricsEndpoint.match(/:(\d+)/)![1]),
    ]);
    for (const p of r3Ports) {
      expect(reservedPorts.has(p)).toBe(false);
    }
  });
});

/**
 * How long the spawner helper below gets to finish.
 *
 * The helper is a cold Node process whose first act is to import the built
 * orchestrator, and that module's graph reaches `@serfab/cadre-provider` and
 * `@serfab/cadre-cli` — through the latter, all of `@serfab/cadre-core`. That
 * import dominates the helper's run and has nothing to do with the detachment
 * under test: importing the orchestrator module alone measures ~9 s on an idle
 * machine, and `@serfab/cadre-core` alone over 11 s while the rest of this
 * suite runs beside it (the 54-file run spends ~440 s importing in total). So
 * this budget is sized off module loading with room for several times the idle
 * cost, not off anything the test asserts. A real detachment failure is a
 * non-zero exit, a missing JSON line, or a dead grandchild — never a slow
 * spawn, which is why an exhausted budget is reported as its own failure
 * rather than as "exited non-zero".
 */
const SPAWNER_TIMEOUT_MS = 90_000;

/**
 * The orchestrator must spawn children that survive the spawning process
 * itself exiting. The same-process restart test below does not exercise
 * this — both orchestrators live in the same vitest worker, so the
 * spawning process's pipe-read fds never close. This test genuinely exits
 * the spawning process and asserts that the grandchild (a) stays alive
 * past the parent's death and (b) keeps writing to its log file.
 *
 * Requires `yarn workspace @serfab/cadre-host build` to have been run —
 * the helper script imports the built dist so it can run as a plain Node
 * process without a TS loader.
 */
describe('child survives orchestrator exit', () => {
  const orchestratorDistUrl = (() => {
    const here = dirname(fileURLToPath(import.meta.url));
    const distDir = resolvePath(here, '..', '..', 'dist', 'orchestrator');
    const distPath = join(distDir, 'host-process-orchestrator.js');
    return {
      distPath,
      orchestratorUrl: pathToFileURL(distPath).href,
      logRotatorUrl: pathToFileURL(join(distDir, 'log-rotator.js')).href,
    };
  })();

  it.skipIf(!existsSync(orchestratorDistUrl.distPath))(
    'grandchild stays alive and keeps logging after spawner process exits',
    async () => {
      const { orchestratorUrl, logRotatorUrl } = orchestratorDistUrl;
      const rootDir = join(tmpRoot, 'cross');
      mkdirSync(rootDir, { recursive: true });

      const helperPath = join(tmpRoot, 'spawner.mjs');
      writeFileSync(helperPath, buildSpawnerScript(orchestratorUrl, logRotatorUrl), 'utf8');

      const request = {
        containerId: 'cross1',
        partyId: 'party-cross1',
        nodeClass: 'device',
      };
      const payload = {
        rootDir,
        entrypoint: scriptPath,
        request,
        // Ensure the fake child keeps ticking quickly so logs grow visibly
        // in the ~300 ms observation window.
        childEnv: { CHILD_TICK_MS: '20', CHILD_TICK_PAYLOAD: 'cross-tick' },
      };

      // Run the helper as a normal (non-detached) Node child and wait for
      // it to exit. The orchestrator's grandchild should survive.
      const result = spawnSync(process.execPath, [helperPath, JSON.stringify(payload)], {
        encoding: 'utf8',
        timeout: SPAWNER_TIMEOUT_MS,
      });
      // `spawnSync` reports its own timeout as a killed child: `status` null,
      // `signal` SIGTERM and an ETIMEDOUT `error`. Name that case, or it reads
      // as a silent non-zero exit with no stderr to explain it.
      expect(
        result.error,
        `helper did not finish within ${SPAWNER_TIMEOUT_MS} ms (signal=${result.signal}): ${result.error?.message ?? ''}`,
      ).toBeUndefined();
      expect(result.status, `helper exited non-zero: stderr=${result.stderr}`).toBe(0);

      const jsonLine = result.stdout
        .split(/\r?\n/)
        .reverse()
        .find((line) => line.trim().startsWith('{'));
      expect(jsonLine, `helper produced no JSON line: stdout=${result.stdout}`).toBeTruthy();
      const handle = JSON.parse(jsonLine!) as {
        dockerId: string;
        pid: number;
        workdir: string;
        logPath: string;
      };

      try {
        // Immediate liveness
        expect(isPidAlive(handle.pid)).toBe(true);

        // POSIX delivers SIGPIPE on the child's NEXT write — give it time
        // to attempt one (the fake child ticks every 20 ms).
        await sleep(500);
        expect(isPidAlive(handle.pid), 'grandchild died after spawner exit (likely SIGPIPE)').toBe(true);

        // Logs must keep growing — proves stdio still works, not just PID.
        const sizeA = statSync(handle.logPath).size;
        await sleep(300);
        const sizeB = statSync(handle.logPath).size;
        expect(sizeB).toBeGreaterThan(sizeA);
      } finally {
        // Started by the helper process, so no orchestrator here holds it: the one child removeAllNodes cannot see.
        try { process.kill(handle.pid, 'SIGKILL'); } catch { /* ignore */ }
        try { rmSync(handle.workdir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* ignore */ }
      }
    },
    // The helper spawn alone budgets `SPAWNER_TIMEOUT_MS`; the surrounding
    // waits add ~0.8 s more. Stay above that sum so an exhausted spawn budget
    // fails with its own message instead of as a bare vitest timeout, and so
    // the 5 s default cannot cut the test off before it reaches either.
    SPAWNER_TIMEOUT_MS + 30_000,
  );
});

function buildSpawnerScript(orchestratorUrl: string, logRotatorUrl: string): string {
  return `
import { HostProcessOrchestrator } from ${JSON.stringify(orchestratorUrl)};
import { defaultLogPath } from ${JSON.stringify(logRotatorUrl)};

const payload = JSON.parse(process.argv[2]);
const { rootDir, entrypoint, request, childEnv } = payload;

for (const [k, v] of Object.entries(childEnv ?? {})) {
  process.env[k] = String(v);
}

const orch = new HostProcessOrchestrator({
  rootDir,
  portRange: { start: 19000, end: 19999 },
  stopTimeoutMs: 1500,
  spawn: { entrypoint },
});

const res = await orch.createContainer(request);
const pid = Number(res.dockerId.split(':')[0]);
const workdir = (await import('node:path')).join(rootDir, request.containerId);
const logPath = defaultLogPath(workdir);

process.stdout.write(JSON.stringify({
  dockerId: res.dockerId,
  pid,
  workdir,
  logPath,
}) + '\\n');

// Exit cleanly — the detached/unref'd child should outlive us.
process.exit(0);
`;
}

describe('dockerId encoding', () => {
  it('encode/decode round-trips pid and token', () => {
    const id = encodeDockerId(12345, 'abcdef');
    expect(decodeDockerId(id)).toEqual({ pid: 12345, token: 'abcdef' });
  });

  it('rejects malformed ids', () => {
    expect(() => decodeDockerId('notvalid')).toThrow();
    expect(() => decodeDockerId(':oops')).toThrow();
    expect(() => decodeDockerId('0:tok')).toThrow();
  });
});
