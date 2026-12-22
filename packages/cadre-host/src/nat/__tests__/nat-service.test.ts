import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { PublicReach } from '@serfab/cadre-core';

import { NatService, noPublicReach } from '../nat-service.js';
import { NAT_UNMAP_GRACE_MS, type NatNodeSource } from '../nat-mapping-table.js';
import { ExternalIpDetector } from '../external-ip.js';
import { NatError, type NodeReportSource, type NodeSelfReport } from '../types.js';
import type { GatewayInfo, PortMapper, PortMapRequest, PortMapResult } from '../port-mapper.js';
import type { SecretsStore } from '../secrets/index.js';
import { ddnsAccount } from '../secrets/index.js';
import type { ManagedNodeInfo, NodeStateListener } from '../../orchestrator/types.js';

/** A router: maps `internal + offset` (or a `reassigned` port), refuses once `cap` ports are mapped. */
class FakeMapper implements PortMapper {
  gateway: GatewayInfo | null = { lanAddress: '192.168.1.20', routerHost: '192.168.1.1' };
  cap = Number.POSITIVE_INFINITY;
  offset = 0;
  /** Internal port → the external port the router grants for it instead. */
  readonly reassigned = new Map<number, number>();
  routerIp: string | null = '203.0.113.10';
  readonly mapped = new Map<number, number>();
  readonly mapCalls: number[] = [];
  readonly unmapCalls: number[] = [];
  /**
   * Runs at the start of every `map`: a test's chance to act while a pass is
   * mid-flight. A promise it returns is awaited, which holds the pass open.
   */
  onMap: (() => void | Promise<void>) | undefined;
  async discover(): Promise<GatewayInfo | null> { return this.gateway; }
  async map(req: PortMapRequest): Promise<PortMapResult> {
    this.mapCalls.push(req.internalPort);
    await this.onMap?.();
    if (!this.mapped.has(req.internalPort) && this.mapped.size >= this.cap) {
      throw new NatError('mapping_failed', 'router: mapping table is full');
    }
    const externalPort = this.reassigned.get(req.internalPort) ?? req.internalPort + this.offset;
    this.mapped.set(req.internalPort, externalPort);
    return { externalPort, leaseExpiresAt: new Date(Date.now() + req.ttlMs) };
  }
  async unmap(internalPort: number): Promise<void> {
    this.unmapCalls.push(internalPort);
    this.mapped.delete(internalPort);
  }
  async externalIp(): Promise<string | null> { return this.routerIp; }
  async stop(): Promise<void> { /* nothing to release */ }
}

/** The host-wide strand port range `FakeNodes` reports, as `HostProcessOrchestrator` defaults it. */
const STRAND_RANGE_START = 21000;
const STRAND_RANGE_END = 21255;

/** The orchestrator slice the service reads: a node list plus state-change events. */
class FakeNodes implements NatNodeSource {
  private readonly nodes = new Map<string, ManagedNodeInfo>();
  private readonly listeners = new Set<NodeStateListener>();
  /** Every `PUT /public-reach` the service asked for, in order. */
  readonly reachRequests: Array<{ nodeId: string; reach: PublicReach }> = [];
  /** Set to make every request fail, as a child that answers nothing does. */
  failReach: Error | undefined;
  /** What the child does with a reach it took; `rig` points it at the report source. */
  onReachTaken: (nodeId: string, reach: PublicReach) => void = () => {};
  listNodes(): ManagedNodeInfo[] { return [...this.nodes.values()]; }
  strandPortRange(): { start: number; end: number } { return { start: STRAND_RANGE_START, end: STRAND_RANGE_END }; }
  async putPublicReach(nodeId: string, reach: PublicReach): Promise<void> {
    this.reachRequests.push({ nodeId, reach });
    if (this.failReach) throw this.failReach;
    this.onReachTaken(nodeId, reach);
  }
  onStateChange(listener: NodeStateListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  add(
    id: string,
    ports: { p2p: number; ws?: number },
    status: ManagedNodeInfo['status'] = 'running',
    strandWsPort?: number,
  ): void {
    const info: ManagedNodeInfo = {
      id,
      dockerId: `1:${id}`,
      partyId: 'party',
      nodeClass: 'server',
      status,
      spawnedAt: '2026-01-01T00:00:00Z',
      workdir: `/w/${id}`,
      ports: { health: 1, metrics: 2, p2p: ports.p2p, ws: ports.ws as number },
      ...(strandWsPort !== undefined ? { strandWsPort } : {}),
    };
    this.nodes.set(id, info);
    this.emit(info);
  }
  setStatus(id: string, status: ManagedNodeInfo['status']): void {
    const info: ManagedNodeInfo = { ...this.nodes.get(id)!, status };
    this.nodes.set(id, info);
    this.emit(info);
  }
  /** `removeContainer`: the handle is gone from the list by the time the event fires. */
  remove(id: string): void {
    const info = { ...this.nodes.get(id)!, status: 'stopped' as const };
    this.nodes.delete(id);
    this.emit(info);
  }
  private emit(info: ManagedNodeInfo): void {
    for (const l of this.listeners) l(info);
  }
}

/**
 * The hosted-node watcher's reports, as the NAT service reads them: what each node's own
 * `/status` said about the strand port it bound and the reach it holds.
 */
class FakeNodeReports implements NodeReportSource {
  private readonly reports = new Map<string, NodeSelfReport>();
  private readonly listeners = new Set<() => void>();
  /** Every node whose `/status` the service asked to have re-read, in order. */
  readonly rereads: string[] = [];
  get(nodeId: string): NodeSelfReport | undefined { return this.reports.get(nodeId); }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  reread(nodeId: string): void {
    this.rereads.push(nodeId);
    this.publish();
  }
  /** What a node answered: a bound strand port (or `null` for none) and the reach it holds. */
  report(nodeId: string, sharedWsPort: number | null, publicReach: PublicReach = noPublicReach()): void {
    this.reports.set(nodeId, { sharedWsPort, publicReach });
    this.publish();
  }
  /**
   * A child taking a reach it was sent, WITHOUT the change its next `/status` raises — which
   * is what the re-read the service asks for is for.
   */
  took(nodeId: string, publicReach: PublicReach): void {
    const previous = this.reports.get(nodeId);
    this.reports.set(nodeId, { sharedWsPort: previous?.sharedWsPort ?? null, publicReach });
  }
  private publish(): void {
    for (const l of this.listeners) l();
  }
}

function makeSecrets(seed: Record<string, string> = {}): SecretsStore {
  const m = new Map(Object.entries(seed));
  return {
    async set(a, v) { m.set(a, v); },
    async get(a) { return m.has(a) ? m.get(a)! : null; },
    async delete(a) { return m.delete(a); },
    async list() { return [...m.keys()]; },
  };
}

function makeDetector(opts: { router?: string | null; pub?: string | null }): ExternalIpDetector {
  return new ExternalIpDetector({
    routerProbe: opts.router === undefined ? undefined : async () => opts.router ?? null,
    fetch: (async () => ({
      ok: opts.pub != null,
      status: opts.pub != null ? 200 : 500,
      async text() { return opts.pub ?? ''; },
    })) as unknown as typeof fetch,
    publicIpUrls: ['https://stub.test'],
  });
}

/** The DuckDNS call a `putDdns` lands on; no case here reaches www.duckdns.org. */
function okFetch(): typeof fetch {
  return (async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    async text() { return 'OK'; },
  })) as unknown as typeof fetch;
}

let tmpRoot: string;
let clock: number;
const now = (): Date => new Date(clock);

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'cadre-host-nat-svc-'));
  clock = Date.parse('2026-01-01T00:00:00Z');
});
afterEach(() => {
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
});

interface Rig {
  svc: NatService;
  mapper: FakeMapper;
  nodes: FakeNodes;
}

function rig(opts: {
  mapper?: FakeMapper;
  nodes?: FakeNodes;
  detector?: ExternalIpDetector;
  fetch?: typeof fetch;
  secrets?: SecretsStore;
  /** Absent, the service maps no strand port, reports none and tells no node its reach. */
  nodeReports?: FakeNodeReports;
  /** The public IPv4 an interface holds; default none (a machine behind a router). */
  publicInterfaceIp?: string | null;
} = {}): Rig {
  const mapper = opts.mapper ?? new FakeMapper();
  const nodes = opts.nodes ?? new FakeNodes();
  const svc = new NatService({
    rootDir: tmpRoot,
    nodeSource: nodes,
    now,
    secretsStore: opts.secrets ?? makeSecrets(),
    portMapper: mapper,
    externalIpDetector: opts.detector ?? makeDetector({ pub: '203.0.113.10' }),
    // Deterministic: never read the test machine's real interfaces.
    publicInterfaceAddress: () => opts.publicInterfaceIp ?? null,
    ...(opts.nodeReports ? { nodeReports: opts.nodeReports } : {}),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
  // A child that answers 200 is holding what it was sent; its `/status` says so once the
  // service's re-read lands.
  const reports = opts.nodeReports;
  if (reports) nodes.onReachTaken = (id, reach) => { reports.took(id, reach); };
  return { svc, mapper, nodes };
}

/** `start()` maps in the background; a second pass is sequenced after it. */
async function startAndSettle(svc: NatService): Promise<void> {
  await svc.start();
  await svc.reconcile();
}

function node(svc: NatService, id: string) {
  const found = svc.getStatus().nodes.find((n) => n.nodeId === id);
  if (!found) throw new Error(`node ${id} not in status`);
  return found;
}

/** Yield the event loop twice — long enough for every pending microtask chain to run out. */
async function yieldLoop(): Promise<void> {
  await new Promise<void>((r) => { setTimeout(r, 0); });
  await new Promise<void>((r) => { setTimeout(r, 0); });
}

/** Poll until `check` holds; for passes the service queues on its own, which nothing public awaits. */
async function waitUntil(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise<void>((r) => setTimeout(r, 10));
  }
}

describe('NatService — mapping table', () => {
  it('maps both ports of every running node, and stop() unmaps nothing', async () => {
    const { svc, mapper, nodes } = rig({ detector: makeDetector({ router: '203.0.113.10', pub: '203.0.113.10' }) });
    nodes.add('grn_b', { p2p: 4001, ws: 10001 });
    nodes.add('grn_a', { p2p: 10003, ws: 10004 });
    await startAndSettle(svc);

    const status = svc.getStatus();
    expect(status.gateway).toMatchObject({ found: true, lanAddress: '192.168.1.20', routerExternalIp: '203.0.113.10' });
    expect(status.directReachability).toBe('reachable');
    expect(node(svc, 'grn_a')).toMatchObject({
      verdict: 'mapped',
      tcp: { internalPort: 10003, externalPort: 10003, source: 'upnp' },
      ws: { internalPort: 10004, externalPort: 10004, source: 'upnp' },
      publicAddrs: ['/ip4/203.0.113.10/tcp/10003', '/ip4/203.0.113.10/tcp/10004/ws'],
    });
    expect(node(svc, 'grn_b').tcp.externalPort).toBe(4001);
    expect(mapper.mapped.size).toBe(4);

    await svc.stop();
    expect(mapper.unmapCalls).toEqual([]);
  });

  it('a router that caps its mappings fails per port; the other node keeps its routes across a renewal', async () => {
    const mapper = new FakeMapper();
    mapper.cap = 3;
    const { svc, nodes } = rig({ mapper });
    nodes.add('a', { p2p: 10003, ws: 10004 });
    nodes.add('b', { p2p: 10005, ws: 10006 });
    await startAndSettle(svc);

    expect(node(svc, 'a').verdict).toBe('mapped');
    const b = node(svc, 'b');
    expect(b.verdict).toBe('unreachable');
    expect(b.tcp.externalPort).toBe(10005);
    expect(b.ws).toMatchObject({ externalPort: null, error: expect.stringContaining('full') });
    expect(b.reason).toContain('WebSocket port 10006');
    expect(b.reason).toContain('192.168.1.20');
    expect(b.publicAddrs).toEqual(['/ip4/203.0.113.10/tcp/10005']);
    expect(svc.getStatus().directReachability).toBe('unreachable');

    await svc.renewMappings();
    expect(node(svc, 'a')).toMatchObject({
      verdict: 'mapped',
      tcp: { externalPort: 10003, source: 'upnp' },
      ws: { externalPort: 10004, source: 'upnp' },
    });
    expect(node(svc, 'b').ws?.externalPort).toBeNull();
  });

  it('the route and the public addresses carry the external port the router assigned', async () => {
    const mapper = new FakeMapper();
    mapper.offset = 1;
    const { svc, nodes } = rig({ mapper });
    nodes.add('a', { p2p: 10003, ws: 10004 });
    await startAndSettle(svc);

    expect(node(svc, 'a')).toMatchObject({
      tcp: { internalPort: 10003, externalPort: 10004 },
      ws: { internalPort: 10004, externalPort: 10005 },
      publicAddrs: ['/ip4/203.0.113.10/tcp/10004', '/ip4/203.0.113.10/tcp/10005/ws'],
    });
  });

  it('a handle without a WebSocket port maps only its TCP port', async () => {
    const { svc, nodes } = rig();
    nodes.add('old', { p2p: 10003 });
    await startAndSettle(svc);

    expect(node(svc, 'old')).toMatchObject({ verdict: 'mapped', ws: null, publicAddrs: ['/ip4/203.0.113.10/tcp/10003'] });
  });

  it('a terminated node is unmapped at once and its manual forward is dropped', async () => {
    const { svc, mapper, nodes } = rig();
    nodes.add('a', { p2p: 10003, ws: 10004 });
    await startAndSettle(svc);
    await svc.putForward('a', { tcp: 40000 });
    expect(readFileSync(join(tmpRoot, 'nat.json'), 'utf8')).toContain('"a"');

    nodes.remove('a');
    await svc.reconcile(); // sequenced after the pass the removal event queued

    expect(mapper.unmapCalls).toContain(10004);
    expect(mapper.mapped.size).toBe(0);
    expect(svc.getStatus().nodes).toEqual([]);
    expect(svc.getSettings().forwards).toEqual({});
    expect(readFileSync(join(tmpRoot, 'nat.json'), 'utf8')).not.toContain('"a"');
  });

  it('a node stopped inside the grace keeps its mapping; past it the mapping is released and a respawn re-maps', async () => {
    const { svc, mapper, nodes } = rig();
    nodes.add('a', { p2p: 10003, ws: 10004 });
    await startAndSettle(svc);

    nodes.setStatus('a', 'stopped');
    await svc.reconcile(); // the stop event's own pass records when the node was first seen stopped
    clock += NAT_UNMAP_GRACE_MS - 1_000;
    await svc.reconcile();
    expect(mapper.unmapCalls).toEqual([]);
    expect(node(svc, 'a')).toMatchObject({ running: false, tcp: { externalPort: 10003 } });

    clock += 1_000;
    await svc.reconcile();
    expect(mapper.unmapCalls).toEqual([10003, 10004]);
    expect(node(svc, 'a').tcp.externalPort).toBeNull();

    nodes.setStatus('a', 'running');
    await svc.reconcile();
    expect(node(svc, 'a')).toMatchObject({ running: true, verdict: 'mapped', tcp: { externalPort: 10003 } });
  });

  it('a node spawned while an event-triggered pass runs is mapped by the pass that follows it', async () => {
    const mapper = new FakeMapper();
    const { svc, nodes } = rig({ mapper });
    await startAndSettle(svc);

    // The spawn of `a` queues an event pass; `b` spawns while that pass is mapping a's first port.
    mapper.onMap = () => {
      mapper.onMap = undefined;
      nodes.add('b', { p2p: 10005, ws: 10006 });
    };
    nodes.add('a', { p2p: 10003, ws: 10004 });

    await waitUntil(() => svc.getStatus().nodes.some((n) => n.nodeId === 'b' && n.verdict === 'mapped'));
    expect(node(svc, 'a').verdict).toBe('mapped');
  });

  it('holds a queued pass until the running one is done, rather than letting the two map at once', async () => {
    const mapper = new FakeMapper();
    const { svc, nodes } = rig({ mapper });
    nodes.add('a', { p2p: 10003, ws: 10004 });
    await startAndSettle(svc);

    // The router is held inside a's first renewal, and `b` spawns in that window:
    // its event-triggered pass must queue behind the renewal, so nothing of b's
    // reaches the router until the renewal lets go.
    let release = (): void => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    mapper.onMap = () => {
      mapper.onMap = undefined;
      nodes.add('b', { p2p: 10005, ws: 10006 });
      return held;
    };
    const renewal = svc.renewMappings();
    await yieldLoop();
    expect(mapper.mapCalls.filter((p) => p === 10005 || p === 10006)).toEqual([]);

    release();
    await renewal;
    await waitUntil(() => svc.getStatus().nodes.some((n) => n.nodeId === 'b' && n.verdict === 'mapped'));
    expect(node(svc, 'a').verdict).toBe('mapped');
  });

  it('a router that answers a later probe maps the running nodes without a restart', async () => {
    const mapper = new FakeMapper();
    mapper.gateway = null;
    const { svc, nodes } = rig({ mapper });
    nodes.add('a', { p2p: 10003, ws: 10004 });
    await startAndSettle(svc);
    expect(node(svc, 'a').reason).toContain('No UPnP router answered');

    mapper.gateway = { lanAddress: '192.168.1.20', routerHost: '192.168.1.1' };
    await svc.redetect();
    expect(svc.getStatus().gateway).toMatchObject({ found: true, lanAddress: '192.168.1.20' });
    expect(node(svc, 'a')).toMatchObject({ verdict: 'mapped', tcp: { externalPort: 10003, source: 'upnp' } });
  });
});

describe('NatService — manual forwards and the UPnP toggle', () => {
  it('a manual forward wins over UPnP and is re-requested when cleared', async () => {
    const { svc, mapper, nodes } = rig();
    nodes.add('a', { p2p: 10003, ws: 10004 });
    await startAndSettle(svc);

    let status = await svc.putForward('a', { tcp: 40000 });
    expect(mapper.unmapCalls).toEqual([10003]);
    expect(status.nodes[0]).toMatchObject({
      verdict: 'manual',
      tcp: { externalPort: 40000, source: 'manual' },
      ws: { externalPort: 10004, source: 'upnp' },
      publicAddrs: ['/ip4/203.0.113.10/tcp/40000', '/ip4/203.0.113.10/tcp/10004/ws'],
    });
    expect(JSON.parse(readFileSync(join(tmpRoot, 'nat.json'), 'utf8')).forwards).toEqual({ a: { tcp: 40000 } });

    status = await svc.putForward('a', { tcp: null });
    expect(status.nodes[0]).toMatchObject({ verdict: 'mapped', tcp: { externalPort: 10003, source: 'upnp' } });
    expect(svc.getSettings().forwards).toEqual({});
  });

  it('putForward refuses an unknown node and an out-of-range port', async () => {
    const { svc, nodes } = rig();
    nodes.add('a', { p2p: 10003, ws: 10004 });
    await startAndSettle(svc);

    await expect(svc.putForward('nope', { tcp: 1 })).rejects.toMatchObject({ code: 'unknown_node' });
    await expect(svc.putForward('a', { ws: 70000 })).rejects.toMatchObject({ code: 'invalid_config' });
  });

  it('turning UPnP off releases upnp routes and keeps manual ones', async () => {
    const { svc, mapper, nodes } = rig();
    nodes.add('a', { p2p: 10003, ws: 10004 });
    await startAndSettle(svc);
    await svc.putForward('a', { ws: 40004 });

    const status = await svc.putSettings({ upnpEnabled: false });
    expect(mapper.unmapCalls).toEqual([10004, 10003]);
    const a = status.nodes[0]!;
    expect(a.ws).toMatchObject({ externalPort: 40004, source: 'manual' });
    expect(a.tcp).toMatchObject({ externalPort: null, source: null });
    expect(a.verdict).toBe('unreachable');
    expect(a.reason).toContain('UPnP is off');
    expect(a.reason).toContain('TCP port 10003');

    await svc.putSettings({ upnpEnabled: true });
    expect(node(svc, 'a')).toMatchObject({ verdict: 'manual', tcp: { externalPort: 10003, source: 'upnp' } });
  });
});

describe('NatService — public addresses', () => {
  it('predicts the identity mapping for a port with no route yet, but not after a failed attempt', async () => {
    const mapper = new FakeMapper();
    mapper.cap = 1;
    const { svc, nodes } = rig({ mapper });
    await startAndSettle(svc);

    expect(svc.publicAddressesFor('new', { p2p: 20000, ws: 20001 })).toEqual([
      '/ip4/203.0.113.10/tcp/20000',
      '/ip4/203.0.113.10/tcp/20001/ws',
    ]);

    nodes.add('new', { p2p: 20000, ws: 20001 });
    await svc.reconcile();
    expect(svc.publicAddressesFor('new', { p2p: 20000, ws: 20001 })).toEqual(['/ip4/203.0.113.10/tcp/20000']);
  });

  it('predicts nothing without a gateway, and a manual forward regardless', async () => {
    const mapper = new FakeMapper();
    mapper.gateway = null;
    const { svc, nodes } = rig({ mapper });
    nodes.add('a', { p2p: 10003, ws: 10004 });
    await startAndSettle(svc);

    expect(svc.getStatus().gateway).toMatchObject({ found: false, lastError: expect.stringContaining('no UPnP gateway') });
    expect(svc.publicAddressesFor('a', { p2p: 10003, ws: 10004 })).toEqual([]);
    expect(node(svc, 'a').reason).toContain('No UPnP router answered');

    await svc.putForward('a', { tcp: 40000, ws: 40001 });
    expect(svc.publicAddressesFor('a', { p2p: 10003, ws: 10004 })).toEqual([
      '/ip4/203.0.113.10/tcp/40000',
      '/ip4/203.0.113.10/tcp/40001/ws',
    ]);
    expect(node(svc, 'a').verdict).toBe('manual');
  });

  it('uses the full DDNS name of the provider as the host part, even when typed as a bare subdomain', async () => {
    const { svc, nodes } = rig({
      secrets: makeSecrets({ [ddnsAccount('duckdns', 'token')]: 'T' }),
      fetch: okFetch(),
    });
    nodes.add('a', { p2p: 10003, ws: 10004 });
    await startAndSettle(svc);

    const status = await svc.putDdns({ providerId: 'duckdns', hostname: 'foo', config: { token: 'T' } });
    expect(status.ddns).toMatchObject({ providerId: 'duckdns', hostname: 'foo.duckdns.org' });
    expect(status.nodes[0]!.publicAddrs).toEqual(['/dns4/foo.duckdns.org/tcp/10003', '/dns4/foo.duckdns.org/tcp/10004/ws']);
  });

  it('under CGNAT a upnp route yields no address and the host rolls up to cgnat; a manual route still counts', async () => {
    const { svc, nodes } = rig({ detector: makeDetector({ router: '100.64.0.5', pub: '203.0.113.10' }) });
    nodes.add('a', { p2p: 10003, ws: 10004 });
    await startAndSettle(svc);

    const status = svc.getStatus();
    expect(status.cgnatDetected).toBe(true);
    expect(status.directReachability).toBe('cgnat');
    expect(status.nodes[0]).toMatchObject({ verdict: 'unreachable', publicAddrs: [] });
    expect(status.nodes[0]!.reason).toContain('carrier-grade NAT');

    const after = await svc.putForward('a', { tcp: 40000, ws: 40001 });
    expect(after.nodes[0]).toMatchObject({
      verdict: 'manual',
      publicAddrs: ['/ip4/203.0.113.10/tcp/40000', '/ip4/203.0.113.10/tcp/40001/ws'],
    });
    expect(after.directReachability).toBe('reachable');
  });
});

describe('NatService — external IP and change notification', () => {
  it('a re-detection that loses the public probe keeps the previous result, CGNAT flag included', async () => {
    let offline = false;
    const detector = new ExternalIpDetector({
      routerProbe: async () => '100.64.0.5',
      fetch: (async () => {
        if (offline) throw new Error('offline');
        return { ok: true, status: 200, async text() { return '203.0.113.10'; } };
      }) as unknown as typeof fetch,
      publicIpUrls: ['https://stub.test'],
    });
    const { svc } = rig({ detector });
    await startAndSettle(svc);
    expect(svc.getStatus()).toMatchObject({ externalIp: '203.0.113.10', cgnatDetected: true });

    // Only the router answers now: taking that result would drop the CGNAT verdict
    // and read the carrier address as the host's.
    offline = true;
    const status = await svc.testReachability();
    expect(status).toMatchObject({ externalIp: '203.0.113.10', cgnatDetected: true });
    expect(status.lastTestedAt).not.toBeNull();
  });

  it('onChange fires when the snapshot changes and stays quiet across an idle pass', async () => {
    const { svc, nodes } = rig();
    const seen: string[] = [];
    svc.onChange((snap) => { seen.push(snap.directReachability); });
    await startAndSettle(svc);
    const afterStart = seen.length;
    expect(afterStart).toBeGreaterThan(0);

    await svc.reconcile();
    expect(seen.length).toBe(afterStart);

    nodes.add('a', { p2p: 10003, ws: 10004 });
    await svc.reconcile();
    expect(seen.length).toBeGreaterThan(afterStart);
    expect(seen[seen.length - 1]).toBe('reachable');
  });

  it('putDdns with an unknown provider → ddns_provider_unknown', async () => {
    const { svc } = rig();
    await startAndSettle(svc);
    await expect(svc.putDdns({ providerId: 'no-such-provider', hostname: 'x', config: {} }))
      .rejects.toMatchObject({ code: 'ddns_provider_unknown' });
  });
});

describe('NatService network mode', () => {
  it('auto: a public IPv4 on an interface means public mode: direct routes, no UPnP, the interface IP announced', async () => {
    const { svc, mapper, nodes } = rig({ publicInterfaceIp: '198.51.100.7', detector: makeDetector({ pub: '198.51.100.7' }) });
    nodes.add('n1', { p2p: 10002, ws: 10003 });
    await startAndSettle(svc);

    const status = svc.getStatus();
    expect(status.network).toEqual({ setting: 'auto', mode: 'public', publicInterfaceIp: '198.51.100.7' });
    expect(status.gateway.found).toBe(false);
    expect(mapper.mapCalls).toEqual([]);
    const n1 = node(svc, 'n1');
    expect(n1.verdict).toBe('direct');
    expect(n1.reason).toMatch(/sudo ufw allow 10002:10003\/tcp/);
    expect(n1.tcp).toMatchObject({ internalPort: 10002, externalPort: 10002, source: 'direct' });
    expect(n1.publicAddrs).toEqual(['/ip4/198.51.100.7/tcp/10002', '/ip4/198.51.100.7/tcp/10003/ws']);
    expect(svc.publicAddressesFor('n1', { p2p: 10002, ws: 10003 })).toEqual(n1.publicAddrs);
    expect(status.directReachability).toBe('reachable');
    expect(status.cgnatDetected).toBe(false);
  });

  it('public mode announces the hostname when one is set, and a manual forward still wins', async () => {
    const { svc, nodes } = rig({ publicInterfaceIp: '198.51.100.7' });
    nodes.add('n1', { p2p: 10002, ws: 10003 });
    await startAndSettle(svc);
    await svc.putSettings({ ddns: { providerId: 'external', hostname: 'kjeib.example.org', externallyManaged: true, intervalMs: 300_000 } });
    expect(node(svc, 'n1').publicAddrs).toEqual(['/dns4/kjeib.example.org/tcp/10002', '/dns4/kjeib.example.org/tcp/10003/ws']);

    await svc.putForward('n1', { ws: 443 });
    expect(node(svc, 'n1').ws).toMatchObject({ externalPort: 443, source: 'manual' });
    expect(node(svc, 'n1').verdict).toBe('manual');
  });

  it('auto with only private addresses stays in LAN mode and maps over UPnP as before', async () => {
    const { svc, mapper, nodes } = rig();
    nodes.add('n1', { p2p: 10002, ws: 10003 });
    await startAndSettle(svc);
    expect(svc.getStatus().network.mode).toBe('lan');
    expect(mapper.mapCalls).toEqual(expect.arrayContaining([10002, 10003]));
    expect(node(svc, 'n1').verdict).toBe('mapped');
  });

  it('switching the setting re-routes: lan → public releases UPnP mappings; public → lan maps again', async () => {
    const { svc, mapper, nodes } = rig();
    nodes.add('n1', { p2p: 10002, ws: 10003 });
    await startAndSettle(svc);
    expect(node(svc, 'n1').verdict).toBe('mapped');

    await svc.putSettings({ network: 'public' });
    expect(svc.getStatus().network).toMatchObject({ setting: 'public', mode: 'public' });
    expect(mapper.unmapCalls).toEqual(expect.arrayContaining([10002, 10003]));
    expect(node(svc, 'n1').verdict).toBe('direct');

    await svc.putSettings({ network: 'lan' });
    expect(svc.getStatus().network.mode).toBe('lan');
    expect(node(svc, 'n1').verdict).toBe('mapped');
  });

  it('refuses an unknown network setting', async () => {
    const { svc } = rig();
    await svc.start();
    await expect(svc.putSettings({ network: 'vpn' as never })).rejects.toMatchObject({ code: 'invalid_config' });
  });
});

describe('NatService — the shared strand port', () => {
  // The grant used to be given up, because a strand node could only advertise the port it
  // bound itself. The reach carries the granted number instead.
  it('keeps a strand port the router granted under another external number, and tells the node that number', async () => {
    const mapper = new FakeMapper();
    mapper.reassigned.set(21000, 31000);
    const reports = new FakeNodeReports();
    const { svc, nodes } = rig({ mapper, nodeReports: reports });
    nodes.add('a', { p2p: 10003, ws: 10004 }, 'running', 21000);
    reports.report('a', 21000);
    await startAndSettle(svc);

    const a = node(svc, 'a');
    expect(a).toMatchObject({
      verdict: 'mapped',
      tcp: { externalPort: 10003, source: 'upnp' },
      ws: { externalPort: 10004, source: 'upnp' },
      strandWsPort: { internalPort: 21000, externalPort: 31000, source: 'upnp', error: null },
      strandWsPortAssigned: 21000,
    });
    expect(a.reason).toBeNull();
    expect(mapper.unmapCalls).not.toContain(21000);
    expect(svc.publicReachFor('a', { p2p: 10003, ws: 10004 }, 21000)).toEqual({
      hosts: ['/ip4/203.0.113.10'],
      ports: { 10003: 10003, 10004: 10004, 21000: 31000 },
    });
  });

  it('records a refused strand port on its own route and leaves the control ports mapped', async () => {
    const mapper = new FakeMapper();
    // Room for the node's two control ports and nothing else.
    mapper.cap = 2;
    const reports = new FakeNodeReports();
    const { svc, nodes } = rig({ mapper, nodeReports: reports });
    nodes.add('a', { p2p: 10003, ws: 10004 }, 'running', 21000);
    reports.report('a', 21000);
    await startAndSettle(svc);

    const a = node(svc, 'a');
    expect(a).toMatchObject({
      verdict: 'mapped',
      tcp: { externalPort: 10003, source: 'upnp' },
      ws: { externalPort: 10004, source: 'upnp' },
    });
    expect(a.strandWsPort).toMatchObject({ externalPort: null, error: expect.stringContaining('full') });
    // The remedy names the host-wide range, not the one port in use.
    expect(a.reason).toContain('21000-21255');
  });

  it('maps no strand port the node did not confirm: one reported as another number, one reported as none', async () => {
    const reports = new FakeNodeReports();
    const { svc, mapper, nodes } = rig({ nodeReports: reports });
    nodes.add('mismatch', { p2p: 10003, ws: 10004 }, 'running', 21000);
    nodes.add('unbound', { p2p: 10005, ws: 10006 }, 'running', 21001);
    reports.report('mismatch', 21007);
    reports.report('unbound', null);
    await startAndSettle(svc);

    expect(mapper.mapCalls).toEqual([10003, 10004, 10005, 10006]);

    const mismatch = node(svc, 'mismatch');
    expect(mismatch.strandWsPort).toMatchObject({ internalPort: 21000, externalPort: null, source: null });
    expect(mismatch.strandWsPort?.error).toContain('21007');
    expect(mismatch.reason).toContain('21007');

    const unbound = node(svc, 'unbound');
    expect(unbound.strandWsPort).toMatchObject({ internalPort: 21001, externalPort: null, source: null });
    expect(unbound.strandWsPort?.error).toContain('no shared strand port');
    expect(unbound.reason).toContain('no shared strand port');
    // The remedy for an unconfirmed port is on the node, not the router: a forwarded range
    // would not make cadre-host route a port the node never said it bound.
    expect(unbound.reason).not.toContain('21000-21255');
  });

  // A node whose shared listener binds after its `/status` first answers reports no port
  // and then reports one. The route recorded for the first answer must not survive into
  // the second: left in place it reads as a router failure, and the reconcile pass then
  // leaves the port unasked for until the 30-minute renewal pass.
  it('maps the strand port as soon as the node corrects its report', async () => {
    const reports = new FakeNodeReports();
    const { svc, mapper, nodes } = rig({ nodeReports: reports });
    nodes.add('a', { p2p: 10003, ws: 10004 }, 'running', 21000);
    reports.report('a', null);
    await startAndSettle(svc);
    expect(mapper.mapCalls).not.toContain(21000);

    reports.report('a', 21000);
    await svc.reconcile();

    expect(mapper.mapCalls).toContain(21000);
    expect(node(svc, 'a').strandWsPort).toMatchObject({ externalPort: 21000, source: 'upnp', error: null });
    expect(node(svc, 'a').reason).toBeNull();
  });

  it('re-routes the strand ports for the snapshot the strand-range write returns', async () => {
    const reports = new FakeNodeReports();
    const { svc, mapper, nodes } = rig({ nodeReports: reports });
    nodes.add('a', { p2p: 10003, ws: 10004 }, 'running', 21000);
    reports.report('a', 21000);
    await startAndSettle(svc);
    expect(node(svc, 'a').strandWsPort).toMatchObject({ source: 'upnp' });

    const snap = await svc.putSettings({ strandRangeForwarded: true });

    // The declaration takes effect in the snapshot this call returns, which is what the CLI
    // and the Connectivity page print, rather than waiting for the backstop pass.
    const a = snap.nodes.find((n) => n.nodeId === 'a')!;
    expect(a.strandWsPort).toMatchObject({ internalPort: 21000, externalPort: 21000, source: 'manual' });
    expect(mapper.unmapCalls).toContain(21000);
    // The control ports are forwarded per node and say nothing about the range.
    expect(a.tcp).toMatchObject({ externalPort: 10003, source: 'upnp' });
  });
});

/** The three ports of the one node every reach test below uses. */
const PORTS = { p2p: 10003, ws: 10004 };
const STRAND = 21000;

describe('NatService — the reach each node is told', () => {
  /**
   * One running node that has reported binding the strand port cadre-host assigned it, and
   * the reach the service would hand it as things stand.
   */
  async function reachOf(opts: Parameters<typeof rig>[0] = {}): Promise<{ svc: NatService; nodes: FakeNodes; reports: FakeNodeReports; reach: () => PublicReach }> {
    const reports = opts.nodeReports ?? new FakeNodeReports();
    const { svc, nodes } = rig({ ...opts, nodeReports: reports });
    nodes.add('a', PORTS, 'running', STRAND);
    reports.report('a', STRAND);
    await startAndSettle(svc);
    return { svc, nodes, reports, reach: () => svc.publicReachFor('a', PORTS, STRAND) };
  }

  it('lists every port that works, each at the number it is reached at', async () => {
    const { reach } = await reachOf();
    expect(reach()).toEqual({
      hosts: ['/ip4/203.0.113.10'],
      ports: { 10003: 10003, 10004: 10004, 21000: 21000 },
    });
  });

  it('under carrier-grade NAT lists a control port forwarded by hand and nothing else', async () => {
    const { svc, reach } = await reachOf({ detector: makeDetector({ router: '100.64.0.5', pub: '203.0.113.10' }) });
    expect(svc.getStatus().cgnatDetected).toBe(true);
    // Every route is UPnP, and a UPnP mapping under CGNAT is on a carrier-private address.
    expect(reach()).toEqual({ hosts: [], ports: {} });

    // A per-node forward is believed under a detected CGNAT, because the detection can
    // misfire; a declared strand range is not, so the strand port stays out.
    await svc.putSettings({ strandRangeForwarded: true });
    await svc.putForward('a', { ws: 40004 });
    expect(reach()).toEqual({ hosts: ['/ip4/203.0.113.10'], ports: { 10004: 40004 } });
  });

  it('leaves out a strand port the node reported as another number', async () => {
    const reports = new FakeNodeReports();
    const { svc, nodes } = rig({ nodeReports: reports });
    nodes.add('a', PORTS, 'running', STRAND);
    reports.report('a', 21007);
    await startAndSettle(svc);

    expect(svc.publicReachFor('a', PORTS, STRAND)).toEqual({
      hosts: ['/ip4/203.0.113.10'],
      ports: { 10003: 10003, 10004: 10004 },
    });
  });

  // Canonical shape, both halves: a port that works with no host to reach it at, and a host
  // with no port behind it, are the same empty reach.
  it('is empty with no host to declare, and empty with no port that works', async () => {
    const { reach } = await reachOf({ detector: makeDetector({ router: null, pub: null }) });
    expect(reach()).toEqual({ hosts: [], ports: {} });

    const noRouter = await reachOf({ mapper: Object.assign(new FakeMapper(), { gateway: null }) });
    expect(noRouter.reach()).toEqual({ hosts: [], ports: {} });

    // The one thing the operator forwarded is the strand range, so it is the one port listed.
    await noRouter.svc.putSettings({ upnpEnabled: false, strandRangeForwarded: true });
    expect(noRouter.reach()).toEqual({ hosts: ['/ip4/203.0.113.10'], ports: { 21000: 21000 } });
  });

  const WS_TLS = 'node.example.org:443';
  const STRAND_TLS = 'node.example.org:8443';
  const wsFront = '/dns4/node.example.org/tcp/443';
  const strandFront = '/dns4/node.example.org/tcp/8443';

  it('with no host to declare, a TLS front is the whole reach and the only public address', async () => {
    const { svc, reach } = await reachOf({ detector: makeDetector({ router: null, pub: null }) });
    const snap = await svc.putForward('a', { wsTls: ' Node.Example.org:443 ' });

    expect(reach()).toEqual({ hosts: [], ports: { 10004: { tls: [wsFront] } } });
    expect(snap.nodes[0]).toMatchObject({ verdict: 'manual', wsTls: WS_TLS, strandTls: null, publicAddrs: [`${wsFront}/tls/ws`] });
    expect(svc.publicAddressesFor('a', PORTS)).toEqual([`${wsFront}/tls/ws`]);
  });

  // A front is a per-node statement, so unlike the declared strand range it is believed here.
  it('under carrier-grade NAT keeps both TLS fronts and leaves the UPnP numbers out', async () => {
    const { svc, reach } = await reachOf({ detector: makeDetector({ router: '100.64.0.5', pub: '203.0.113.10' }) });
    await svc.putForward('a', { wsTls: WS_TLS, strandTls: STRAND_TLS });
    expect(svc.getStatus()).toMatchObject({ cgnatDetected: true, directReachability: 'reachable' });
    expect(reach()).toEqual({ hosts: [], ports: { 10004: { tls: [wsFront] }, 21000: { tls: [strandFront] } } });
  });

  it('in public mode adds a TLS front beside the port\'s own number', async () => {
    const { svc, reach } = await reachOf({ publicInterfaceIp: '198.51.100.7' });
    await svc.putForward('a', { wsTls: WS_TLS });
    expect(reach()).toEqual({
      hosts: ['/ip4/198.51.100.7'],
      ports: { 10003: 10003, 10004: { port: 10004, tls: [wsFront] }, 21000: 21000 },
    });
    expect(node(svc, 'a')).toMatchObject({
      verdict: 'direct',
      publicAddrs: ['/ip4/198.51.100.7/tcp/10003', '/ip4/198.51.100.7/tcp/10004/ws', `${wsFront}/tls/ws`],
    });
  });

  it('refuses a malformed TLS front, and a control one another node holds; strand ones may be shared', async () => {
    const { svc, nodes } = await reachOf();
    nodes.add('b', { p2p: 10005, ws: 10006 }, 'running', 21001);
    await svc.putForward('a', { wsTls: WS_TLS, strandTls: STRAND_TLS });

    await expect(svc.putForward('b', { strandTls: 'node.example.org' }))
      .rejects.toMatchObject({ code: 'invalid_config', message: expect.stringContaining('strandTls') });
    await expect(svc.putForward('b', { wsTls: 'NODE.example.org:443' }))
      .rejects.toMatchObject({ code: 'invalid_config', message: expect.stringContaining('node a') });
    // Saving a node's own front again is not a clash with itself.
    await svc.putForward('a', { wsTls: WS_TLS });
    await svc.putForward('b', { strandTls: STRAND_TLS });
    expect(node(svc, 'b')).toMatchObject({ wsTls: null, strandTls: STRAND_TLS });

    nodes.remove('a');
    await svc.putForward('b', { wsTls: WS_TLS });
    expect(node(svc, 'b').wsTls).toBe(WS_TLS);
  });
});

describe('NatService — correcting a running node', () => {
  it('sends the reach only to a running node whose report differs, and stops once it matches', async () => {
    const reports = new FakeNodeReports();
    const { svc, nodes } = rig({ nodeReports: reports });
    nodes.add('same', { p2p: 10003, ws: 10004 }, 'running', 21000);
    nodes.add('differs', { p2p: 10005, ws: 10006 }, 'running', 21001);
    nodes.add('silent', { p2p: 10007, ws: 10008 }, 'running', 21002);
    await startAndSettle(svc);

    reports.report('same', 21000, svc.publicReachFor('same', { p2p: 10003, ws: 10004 }, 21000));
    reports.report('differs', 21001, noPublicReach());
    await svc.reconcile();
    await yieldLoop();

    // `silent` has never answered /status, so there is nothing to compare it against.
    expect(nodes.reachRequests).toEqual([{
      nodeId: 'differs',
      reach: { hosts: ['/ip4/203.0.113.10'], ports: { 10005: 10005, 10006: 10006, 21001: 21001 } },
    }]);
    // The 200 is followed by a re-read, which is what makes the node's report catch up.
    expect(reports.rereads).toEqual(['differs']);

    await svc.reconcile();
    await yieldLoop();
    expect(nodes.reachRequests).toHaveLength(1);
  });

  // The host part is what a dynamic-DNS edit moves: the control ports have no route here,
  // so only the strand port is reachable and its number does not change.
  it('sends a changed dynamic-DNS hostname to every running node', async () => {
    const reports = new FakeNodeReports();
    const { svc, nodes } = rig({
      nodeReports: reports,
      secrets: makeSecrets({ [ddnsAccount('duckdns', 'token')]: 'T' }),
      fetch: okFetch(),
    });
    await startAndSettle(svc);
    await svc.putSettings({ upnpEnabled: false, strandRangeForwarded: true });

    nodes.add('a', PORTS, 'running', STRAND);
    reports.report('a', STRAND, svc.publicReachFor('a', PORTS, STRAND));
    await svc.reconcile();
    await yieldLoop();
    expect(nodes.reachRequests).toEqual([]);

    await svc.putDdns({ providerId: 'duckdns', hostname: 'foo', config: { token: 'T' } });
    await yieldLoop();

    expect(nodes.reachRequests).toEqual([{
      nodeId: 'a',
      reach: { hosts: ['/dns4/foo.duckdns.org'], ports: { 21000: 21000 } },
    }]);
  });
});
