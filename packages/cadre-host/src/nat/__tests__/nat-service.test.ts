import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { NatService } from '../nat-service.js';
import { NAT_UNMAP_GRACE_MS, type NatNodeSource, type StrandPortSource } from '../nat-mapping-table.js';
import { NAT_ADDRESS_RESTART_MIN_INTERVAL_MS } from '../address-watch.js';
import { ExternalIpDetector } from '../external-ip.js';
import { NatError } from '../types.js';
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
  /** The orchestrator's announce hook, asked at every spawn; `rig` points it at the service. */
  announce: (id: string, ports: { p2p: number; ws?: number }) => string[] = () => [];
  /** The orchestrator's public-hosts hook, asked at every spawn; `rig` points it at the service. */
  declare: () => string[] = () => [];
  listNodes(): ManagedNodeInfo[] { return [...this.nodes.values()]; }
  strandPortRange(): { start: number; end: number } { return { start: STRAND_RANGE_START, end: STRAND_RANGE_END }; }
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
      announcedAddrs: this.announce(id, ports),
      declaredHosts: this.declare(),
      ...(strandWsPort !== undefined ? { strandWsPort } : {}),
    };
    this.nodes.set(id, info);
    this.emit(info);
  }
  /** A respawn on the same ports, announcing what the hook gives now. */
  restart(id: string): void {
    const { ports, strandWsPort } = this.nodes.get(id)!;
    this.add(id, { p2p: ports.p2p, ws: ports.ws }, 'running', strandWsPort);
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
 * The hosted-node watcher's strand-port reports, as the NAT service reads them: what each
 * node's own `/status` said about the shared WebSocket port it bound.
 */
class FakeStrandPorts implements StrandPortSource {
  private readonly reports = new Map<string, { sharedWsPort: number | null }>();
  private readonly listeners = new Set<() => void>();
  get(nodeId: string): { sharedWsPort: number | null } | undefined { return this.reports.get(nodeId); }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  /** What a node answered: a bound port, or `null` for "bound none". */
  report(nodeId: string, sharedWsPort: number | null): void {
    this.reports.set(nodeId, { sharedWsPort });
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
  /** Absent, the service maps no strand port and reports none. */
  strandPorts?: StrandPortSource;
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
    ...(opts.strandPorts ? { strandPorts: opts.strandPorts } : {}),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
  nodes.announce = (id, ports) => svc.publicAddressesFor(id, ports);
  nodes.declare = () => svc.publicHosts();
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

describe('NatService — stale announced addresses', () => {
  it('asks to restart only the node whose router-assigned port differs from the one it announced, and only once', async () => {
    const mapper = new FakeMapper();
    mapper.reassigned.set(10006, 30006);
    const { svc, nodes } = rig({ mapper });
    await startAndSettle(svc);
    const stale: string[] = [];
    svc.onNodeAddressesStale((id) => { stale.push(id); });

    // Both spawn announcing the predicted identity mapping.
    nodes.add('same', { p2p: 10003, ws: 10004 });
    nodes.add('moved', { p2p: 10005, ws: 10006 });
    await svc.reconcile();
    expect(stale).toEqual(['moved']);

    nodes.restart('moved');
    clock += NAT_ADDRESS_RESTART_MIN_INTERVAL_MS;
    await svc.reconcile();
    expect(nodes.listNodes().find((n) => n.id === 'moved')!.announcedAddrs)
      .toEqual(['/ip4/203.0.113.10/tcp/10005', '/ip4/203.0.113.10/tcp/30006/ws']);
    expect(stale).toEqual(['moved']);
  });

  it('defers a second restart of one node until the rate-limit window has passed', async () => {
    const mapper = new FakeMapper();
    mapper.reassigned.set(10004, 30004);
    const { svc, nodes } = rig({ mapper });
    await startAndSettle(svc);
    const stale: string[] = [];
    svc.onNodeAddressesStale((id) => { stale.push(id); });

    nodes.add('a', { p2p: 10003, ws: 10004 });
    await svc.reconcile();
    expect(stale).toEqual(['a']);

    // Never restarted, so the difference stands at every later pass.
    clock += NAT_ADDRESS_RESTART_MIN_INTERVAL_MS - 1;
    await svc.reconcile();
    expect(stale).toEqual(['a']);

    clock += 1;
    await svc.reconcile();
    expect(stale).toEqual(['a', 'a']);
  });

  // Declaring the strand range forwarded adds a declared host and changes nothing about
  // the two control ports, whose manual forwards here are on their own numbers. So this
  // restart can only come from comparing the second value, which is the whole point of
  // the comparison.
  it('asks for a restart when a settings change moves only the declared host', async () => {
    const { svc, nodes } = rig();
    await startAndSettle(svc);
    // UPnP off: the control ports are reached only through the forwards recorded below, and
    // with the strand range unforwarded there is nothing a declared host could be expanded
    // against, so none is declared.
    await svc.putSettings({ upnpEnabled: false });
    const stale: string[] = [];
    svc.onNodeAddressesStale((id) => { stale.push(id); });

    nodes.add('a', { p2p: 10003, ws: 10004 }, 'running', 21000);
    await svc.reconcile();
    await svc.putForward('a', { tcp: 10003, ws: 10004 });
    // Respawn so the handle records what the host hands out now, then leave the restart
    // rate limit behind: what follows must be the only difference either value has.
    nodes.restart('a');
    clock += NAT_ADDRESS_RESTART_MIN_INTERVAL_MS + 1;
    await svc.reconcile();
    const spawnedWith = nodes.listNodes().find((n) => n.id === 'a')!;
    expect(spawnedWith.declaredHosts).toEqual([]);
    stale.length = 0;

    await svc.putSettings({ strandRangeForwarded: true });

    expect(svc.publicAddressesFor('a', { p2p: 10003, ws: 10004 })).toEqual(spawnedWith.announcedAddrs);
    expect(svc.publicHosts()).toEqual(['/ip4/203.0.113.10']);
    expect(stale).toEqual(['a']);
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
  it('releases a strand port the router moved to another external number, and keeps the control ports mapped', async () => {
    const mapper = new FakeMapper();
    mapper.reassigned.set(21000, 31000);
    const strandPorts = new FakeStrandPorts();
    const { svc, nodes } = rig({ mapper, strandPorts });
    nodes.add('a', { p2p: 10003, ws: 10004 }, 'running', 21000);
    strandPorts.report('a', 21000);
    await startAndSettle(svc);

    const a = node(svc, 'a');
    // The verdict is about the node's own two ports, which the router mapped as asked.
    expect(a).toMatchObject({
      verdict: 'mapped',
      tcp: { externalPort: 10003, source: 'upnp' },
      ws: { externalPort: 10004, source: 'upnp' },
      strandWsPort: { internalPort: 21000, externalPort: null, source: null },
      strandWsPortAssigned: 21000,
    });
    expect(a.strandWsPort?.error).toContain('31000');
    // Asking is all cadre-host can do: the real mapping library's delete names the
    // internal port as the external one, so such a mapping expires with its lease.
    expect(mapper.unmapCalls).toContain(21000);
    expect(a.reason).toContain('21000');
  });

  it('records a refused strand port on its own route and leaves the control ports mapped', async () => {
    const mapper = new FakeMapper();
    // Room for the node's two control ports and nothing else.
    mapper.cap = 2;
    const strandPorts = new FakeStrandPorts();
    const { svc, nodes } = rig({ mapper, strandPorts });
    nodes.add('a', { p2p: 10003, ws: 10004 }, 'running', 21000);
    strandPorts.report('a', 21000);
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
    const strandPorts = new FakeStrandPorts();
    const { svc, mapper, nodes } = rig({ strandPorts });
    nodes.add('mismatch', { p2p: 10003, ws: 10004 }, 'running', 21000);
    nodes.add('unbound', { p2p: 10005, ws: 10006 }, 'running', 21001);
    strandPorts.report('mismatch', 21007);
    strandPorts.report('unbound', null);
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
    const strandPorts = new FakeStrandPorts();
    const { svc, mapper, nodes } = rig({ strandPorts });
    nodes.add('a', { p2p: 10003, ws: 10004 }, 'running', 21000);
    strandPorts.report('a', null);
    await startAndSettle(svc);
    expect(mapper.mapCalls).not.toContain(21000);

    strandPorts.report('a', 21000);
    await svc.reconcile();

    expect(mapper.mapCalls).toContain(21000);
    expect(node(svc, 'a').strandWsPort).toMatchObject({ externalPort: 21000, source: 'upnp', error: null });
    expect(node(svc, 'a').reason).toBeNull();
  });

  it('re-routes the strand ports for the snapshot the strand-range write returns', async () => {
    const strandPorts = new FakeStrandPorts();
    const { svc, mapper, nodes } = rig({ strandPorts });
    nodes.add('a', { p2p: 10003, ws: 10004 }, 'running', 21000);
    strandPorts.report('a', 21000);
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

describe('NatService — the declared host in LAN mode', () => {
  it('declares a host only when the strand ports behind it are reachable', async () => {
    // A router answered UPnP, so the strand ports can be mapped: declare the host.
    const found = rig();
    await startAndSettle(found.svc);
    expect(found.svc.publicHosts()).toEqual(['/ip4/203.0.113.10']);

    // Behind carrier-grade NAT the external address reaches the carrier, not this machine.
    const cgnat = rig({ detector: makeDetector({ router: '100.64.0.5', pub: '203.0.113.10' }) });
    await startAndSettle(cgnat.svc);
    expect(cgnat.svc.getStatus().cgnatDetected).toBe(true);
    expect(cgnat.svc.publicHosts()).toEqual([]);

    // No DDNS name and no public IPv4: there is no host to declare.
    const noHost = rig({ detector: makeDetector({ router: null, pub: null }) });
    await startAndSettle(noHost.svc);
    expect(noHost.svc.publicHosts()).toEqual([]);
  });

  // The fourth way the condition can hold, in its own test because it writes the shared
  // `nat.json` the rigs above read at construction.
  it('declares a host with no router answering once the strand range is declared forwarded', async () => {
    const { svc } = rig({ mapper: Object.assign(new FakeMapper(), { gateway: null }) });
    await startAndSettle(svc);
    expect(svc.publicHosts()).toEqual([]);

    await svc.putSettings({ upnpEnabled: false, strandRangeForwarded: true });

    expect(svc.publicHosts()).toEqual(['/ip4/203.0.113.10']);
  });
});
