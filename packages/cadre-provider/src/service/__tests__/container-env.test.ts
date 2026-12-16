import { describe, it, expect, vi } from 'vitest';
import type Docker from 'dockerode';
import { buildNodeEnv } from '../container-env.js';
import { DockerOrchestrator } from '../docker-orchestrator.js';
import type { DockerConfig } from '../../config/types.js';
import type { OrchestratorCreateRequest } from '../orchestrator.js';
import { UNCLAIMED_PARTY_ID } from '../../types.js';
import { daemonStubs } from './fake-docker.js';

const base: OrchestratorCreateRequest = {
  containerId: 'ctr_1',
  partyId: 'party-1',
  nodeClass: 'server',
};

describe('buildNodeEnv', () => {
  it('emits exactly the five vars of a minimal request, no empty entries', () => {
    const env = buildNodeEnv({ request: base });

    expect(env).toEqual([
      'CADRE_PARTY_ID=party-1',
      'CADRE_NODE_CLASS=server',
      'CADRE_HEALTH_PORT=8080',
      'CADRE_METRICS_PORT=9090',
      'CADRE_LISTEN_ADDRS=/ip4/0.0.0.0/tcp/4001,/ip4/0.0.0.0/tcp/4002/ws',
    ]);
  });

  it('substitutes custom ports into CADRE_HEALTH_PORT / CADRE_METRICS_PORT / CADRE_LISTEN_ADDRS', () => {
    const env = buildNodeEnv({
      request: base,
      ports: { health: 18080, metrics: 19090, p2p: 14001, ws: 14002 },
    });

    expect(env).toContain('CADRE_HEALTH_PORT=18080');
    expect(env).toContain('CADRE_METRICS_PORT=19090');
    expect(env).toContain('CADRE_LISTEN_ADDRS=/ip4/0.0.0.0/tcp/14001,/ip4/0.0.0.0/tcp/14002/ws');
  });
});

describe('buildNodeEnv connection counts', () => {
  it('sets a variable for each count stated and none for a count left out', () => {
    const all = buildNodeEnv({
      request: base,
      connectionCounts: { maxConnections: 64, inboundConnectionThreshold: 20, maxIncomingPendingConnections: 30 },
    });

    expect(all).toContain('CADRE_MAX_CONNECTIONS=64');
    expect(all).toContain('CADRE_INBOUND_CONNECTION_THRESHOLD=20');
    expect(all).toContain('CADRE_MAX_INCOMING_PENDING_CONNECTIONS=30');

    // A count the provider did not state is set by NO variable: the node takes its own default,
    // where a variable naming nothing would fail its start.
    const one = buildNodeEnv({ request: base, connectionCounts: { maxConnections: 64 } });

    expect(one).toContain('CADRE_MAX_CONNECTIONS=64');
    expect(one.some(e => e.startsWith('CADRE_INBOUND_CONNECTION_THRESHOLD='))).toBe(false);
    expect(one.some(e => e.startsWith('CADRE_MAX_INCOMING_PENDING_CONNECTIONS='))).toBe(false);
  });
});

describe('buildNodeEnv join', () => {
  it('a claim emits CADRE_CLAIM_SECRET and the placeholder party', () => {
    const env = buildNodeEnv({
      request: { ...base, partyId: UNCLAIMED_PARTY_ID, join: { kind: 'claim', secret: 's3cret' } },
    });

    expect(env).toContain('CADRE_CLAIM_SECRET=s3cret');
    expect(env).toContain(`CADRE_PARTY_ID=${UNCLAIMED_PARTY_ID}`);
    expect(env.some(e => e.startsWith('CADRE_INVITATION='))).toBe(false);
  });

  it('an invitation emits CADRE_INVITATION with the bundle verbatim and the bundle\'s party', () => {
    const env = buildNodeEnv({
      request: { ...base, partyId: 'party-invited', join: { kind: 'invitation', invitation: 'sereus-invite:1.abc' } },
    });

    expect(env).toContain('CADRE_INVITATION=sereus-invite:1.abc');
    expect(env).toContain('CADRE_PARTY_ID=party-invited');
    expect(env.some(e => e.startsWith('CADRE_CLAIM_SECRET='))).toBe(false);
  });
});

/** What `createContainer` was sent, of the options these tests read. */
type Sent = {
  Env: string[];
  Labels: Record<string, string>;
  HostConfig: { PortBindings: Record<string, { HostPort: string }[]> };
};

/** One capture: the environment, the strand port published, and the two libp2p host ports. */
interface Created {
  env: string[];
  strandWsPort: number | undefined;
  hostPorts: { p2p: number; ws: number };
}

/**
 * Drive a real `DockerOrchestrator` against a fake dockerode and read back what it published.
 * Both port answers come from the create options themselves — the strand port from the label,
 * the libp2p host ports from the `PortBindings` that publish them — rather than being predicted
 * from the range, so these tests say nothing about allocation order.
 */
async function captureOrchestratorCreate(
  request: OrchestratorCreateRequest,
  config: DockerConfig
): Promise<Created> {
  let sent: Sent | undefined;
  const fakeDocker = {
    createContainer: vi.fn(async (opts: Sent) => {
      sent = opts;
      return { id: 'cid', start: vi.fn(async () => {}), remove: vi.fn(async () => {}) };
    }),
    getContainer: vi.fn(),
    ...daemonStubs(),
  } as unknown as Docker;

  await new DockerOrchestrator(config, fakeDocker).createContainer(request);
  const label = sent?.Labels['sereus.strand-ws-port'];
  const bindings = sent?.HostConfig.PortBindings ?? {};
  const published = (containerPort: number) => Number(bindings[`${containerPort}/tcp`]?.[0]?.HostPort);
  return {
    env: sent?.Env ?? [],
    strandWsPort: label === undefined ? undefined : Number(label),
    hostPorts: { p2p: published(4001), ws: published(4002) },
  };
}

const dockerConfig: DockerConfig = { image: 'test-image', portRange: { start: 15000, end: 15099 } };

/** The parsed `CADRE_PUBLIC_PORTS` of an env, or `undefined` when the variable is absent. */
function publicPortsOf(env: string[]): Record<string, number> | undefined {
  const entry = env.find(e => e.startsWith('CADRE_PUBLIC_PORTS='));
  return entry === undefined ? undefined : JSON.parse(entry.slice('CADRE_PUBLIC_PORTS='.length));
}

describe('buildNodeEnv matches what DockerOrchestrator actually sends', () => {
  it('produces the exact Env array DockerOrchestrator passes to docker.createContainer', async () => {
    const request: OrchestratorCreateRequest = {
      ...base,
      strandFilter: 'strand-a',
      resources: { storageQuotaBytes: 1024 },
      push: { fcm: { projectId: 'p', clientEmail: 'e', privateKey: 'k' }, cooldownMs: 10 },
      join: { kind: 'claim', secret: 's3cret' },
    };

    const { env, strandWsPort } = await captureOrchestratorCreate(request, dockerConfig);

    expect(env).toEqual(buildNodeEnv({ request, resources: request.resources, strandWsPort }));
  });

  it('carries the config default resources when the request omits its own', async () => {
    const config: DockerConfig = { ...dockerConfig, defaultResources: { storageQuotaBytes: 4096 } };

    const { env, strandWsPort } = await captureOrchestratorCreate(base, config);

    expect(env).toContain('CADRE_STORAGE_ALLOTMENT=4096');
    expect(env).toEqual(buildNodeEnv({ request: base, resources: config.defaultResources, strandWsPort }));
  });

  it('carries docker.connectionCounts into the container it creates', async () => {
    // The field is optional on the spec, so a create path that forgot to pass it would compile
    // and type-check while leaving every container on the provider's own defaults.
    const config: DockerConfig = { ...dockerConfig, connectionCounts: { maxConnections: 64 } };

    const { env } = await captureOrchestratorCreate(base, config);

    expect(env).toContain('CADRE_MAX_CONNECTIONS=64');
  });

  it('lets the request resources override the config default', async () => {
    const config: DockerConfig = { ...dockerConfig, defaultResources: { storageQuotaBytes: 4096 } };
    const request: OrchestratorCreateRequest = { ...base, resources: { storageQuotaBytes: 1024 } };

    const { env } = await captureOrchestratorCreate(request, config);

    expect(env).toContain('CADRE_STORAGE_ALLOTMENT=1024');
    expect(env.some(e => e === 'CADRE_STORAGE_ALLOTMENT=4096')).toBe(false);
  });
});

describe('what a provider-hosted container is told about where it is', () => {
  it('names the published strand port and the provider public host with no port on it', async () => {
    const config: DockerConfig = { ...dockerConfig, publicHost: 'provider.example.com' };

    const { env, strandWsPort } = await captureOrchestratorCreate(base, config);

    // The strand nodes expand the declared host against the port they bound, so the port they
    // are told to bind has to be the one the provider published them at.
    expect(strandWsPort).toBeTypeOf('number');
    expect(env).toContain(`CADRE_STRAND_WS_PORT=${strandWsPort}`);
    expect(env).toContain('CADRE_PUBLIC_HOSTS=/dns4/provider.example.com');
  });

  it('names the published ports the declared host is reachable on, and no others', async () => {
    const config: DockerConfig = { ...dockerConfig, publicHost: 'provider.example.com' };

    const withStrand = await captureOrchestratorCreate(base, config);

    // The control node binds 4001/4002 inside the container; Docker published them at other
    // numbers, so those are what it must advertise the public host on.
    expect(publicPortsOf(withStrand.env)).toEqual({
      '4001': withStrand.hostPorts.p2p,
      '4002': withStrand.hostPorts.ws,
      // Published at its own number, so its entry is the identity.
      [String(withStrand.strandWsPort)]: withStrand.strandWsPort,
    });

    // A full port range leaves the container no strand port: its strand nodes bind WebSocket
    // ports of their own, which are in no entry and so advertised at no public address.
    const fullRange: DockerConfig = { ...config, portRange: { start: 15000, end: 15003 } };
    const noStrand = await captureOrchestratorCreate(base, fullRange);
    expect(noStrand.strandWsPort).toBeUndefined();
    expect(publicPortsOf(noStrand.env)).toEqual({
      '4001': noStrand.hostPorts.p2p,
      '4002': noStrand.hostPorts.ws,
    });
  });

  it('declares no host at all without docker.publicHost, and still names the strand port', async () => {
    const { env, strandWsPort } = await captureOrchestratorCreate(base, dockerConfig);

    expect(env).toContain(`CADRE_STRAND_WS_PORT=${strandWsPort}`);
    expect(env.some(e => e.startsWith('CADRE_PUBLIC_HOSTS='))).toBe(false);
    expect(env.some(e => e.startsWith('CADRE_APPEND_ANNOUNCE_ADDRS='))).toBe(false);
    // A port map for a host nobody advertises would say nothing, so none is emitted.
    expect(publicPortsOf(env)).toBeUndefined();
  });
});
