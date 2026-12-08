import { describe, it, expect, vi } from 'vitest';
import type Docker from 'dockerode';
import { DockerOrchestrator } from '../docker-orchestrator.js';
import type { PortAllocator } from '../port-allocator.js';
import type { DockerConfig } from '../../config/types.js';
import type { OrchestratorCreateRequest } from '../orchestrator.js';
import { daemonStubs } from './fake-docker.js';

const request: OrchestratorCreateRequest = {
  containerId: 'ctr_1',
  partyId: 'party-1',
  nodeClass: 'device',
};

/** Private surface we read to prove ports were freed back to the allocator. */
type OrchestratorInternal = {
  portAllocator: PortAllocator;
};

/** DockerConfig with a tiny port range so a single leak exhausts the pool. */
function config(start: number, end: number): DockerConfig {
  return { image: 'test-image', portRange: { start, end } };
}

/** The subset of dockerode's create options this test asserts on. */
type CreateOpts = {
  Env: string[];
  ExposedPorts: Record<string, unknown>;
  Labels: Record<string, string>;
  HostConfig: { PortBindings: Record<string, Array<{ HostIp?: string; HostPort: string }>> };
};

describe('DockerOrchestrator port-leak on provisioning failure', () => {
  it('releases all ports when docker.createContainer rejects', async () => {
    let fail = true;
    const fakeDocker = {
      createContainer: vi.fn(async () => {
        if (fail) throw new Error('docker create failed');
        return { id: 'cid-ok', start: vi.fn(async () => {}), remove: vi.fn(async () => {}) };
      }),
      getContainer: vi.fn(),
      ...daemonStubs(),
    } as unknown as Docker;

    // Exactly the four fixed ports, with none to spare for a strand port: a leak from the
    // first attempt would exhaust the range.
    const orch = new DockerOrchestrator(config(10000, 10003), fakeDocker);

    await expect(orch.createContainer(request)).rejects.toThrow('docker create failed');

    // Ports were freed — a second (non-failing) create still finds the four it must have.
    fail = false;
    const result = await orch.createContainer(request);
    expect(result.dockerId).toBe('cid-ok');
  });

  it('releases ports and force-removes the partial container when start rejects', async () => {
    let startFails = true;
    const removeSpy = vi.fn(async () => {});
    const fakeDocker = {
      createContainer: vi.fn(async () => ({
        id: 'cid-partial',
        start: vi.fn(async () => {
          if (startFails) throw new Error('start failed');
        }),
        remove: removeSpy,
      })),
      getContainer: vi.fn(),
      ...daemonStubs(),
    } as unknown as Docker;

    const orch = new DockerOrchestrator(config(10000, 10003), fakeDocker);

    await expect(orch.createContainer(request)).rejects.toThrow('start failed');
    // The created-but-unstarted container's reserved name + labels are freed.
    expect(removeSpy).toHaveBeenCalledWith({ force: true });

    // Ports freed too: a retry within the tiny range succeeds.
    startFails = false;
    const result = await orch.createContainer(request);
    expect(result.dockerId).toBe('cid-partial');
  });

  it('releases partially-allocated ports when the range cannot satisfy the request', async () => {
    const createSpy = vi.fn();
    const fakeDocker = { createContainer: createSpy, getContainer: vi.fn(), ...daemonStubs() } as unknown as Docker;

    // Only 2 ports available, but the four fixed ports are not optional.
    const orch = new DockerOrchestrator(config(10000, 10001), fakeDocker);

    await expect(orch.createContainer(request)).rejects.toThrow('No available ports in range');
    // Allocation failed before reaching Docker.
    expect(createSpy).not.toHaveBeenCalled();

    // Both briefly-taken ports are back.
    const { portAllocator } = orch as unknown as OrchestratorInternal;
    expect(portAllocator.has(10000)).toBe(false);
    expect(portAllocator.has(10001)).toBe(false);
  });

  it('records ports and returns endpoints on success, and rents the node when no strand port is left', async () => {
    const removeSpy = vi.fn(async () => {});
    const createSpy = vi.fn(async (_opts: CreateOpts) => ({
      id: 'cid-1',
      start: vi.fn(async () => {}),
      remove: removeSpy,
    }));
    const fakeDocker = { createContainer: createSpy, getContainer: vi.fn(), ...daemonStubs() } as unknown as Docker;

    // Exactly the four fixed ports: the strand port cannot be had, which is logged and never
    // fatal — refusing to rent an always-on node over a full port range would be worse.
    const orch = new DockerOrchestrator(config(10000, 10003), fakeDocker);

    const result = await orch.createContainer(request);
    expect(result.dockerId).toBe('cid-1');
    expect(result.healthEndpoint).toMatch(/^http:\/\/localhost:\d+\/health$/);
    expect(removeSpy).not.toHaveBeenCalled();

    // The container runs with the four published ports and is told no strand port, so each of
    // its strand nodes binds one of its own inside the container instead.
    const opts = createSpy.mock.calls[0]![0];
    expect(Object.keys(opts.HostConfig.PortBindings)).toEqual(['8080/tcp', '9090/tcp', '4001/tcp', '4002/tcp']);
    expect(opts.Labels['sereus.strand-ws-port']).toBeUndefined();
    expect(opts.Env.some(e => e.startsWith('CADRE_STRAND_WS_PORT='))).toBe(false);

    // The four fixed ports are now held/recorded — the range is exhausted on the next create.
    await expect(orch.createContainer(request)).rejects.toThrow('No available ports in range');
  });

  it('confines health and metrics to loopback and publishes the strand port at its own number', async () => {
    const createSpy = vi.fn(async (_opts: CreateOpts) => ({
      id: 'cid-secure',
      start: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
    }));
    const fakeDocker = { createContainer: createSpy, getContainer: vi.fn(), ...daemonStubs() } as unknown as Docker;

    // Five ports: the four fixed listeners and the strand port, which is therefore 10004.
    const orch = new DockerOrchestrator(config(10000, 10004), fakeDocker);
    await orch.createContainer(request);

    const opts = createSpy.mock.calls[0]![0];
    const bindings = opts.HostConfig.PortBindings;
    // Health and metrics are loopback-only; the libp2p TCP and WebSocket ports stay
    // reachable on all interfaces.
    expect(bindings['8080/tcp']![0]!.HostIp).toBe('127.0.0.1');
    expect(bindings['9090/tcp']![0]!.HostIp).toBe('127.0.0.1');
    expect(bindings['4001/tcp']![0]!.HostIp).toBeUndefined();
    expect(bindings['4002/tcp']![0]!.HostIp).toBeUndefined();
    // The strand port is published on every interface at its OWN number — host port equals
    // container port, which is what makes the address its strand nodes derive reach them — is
    // declared exposed, since the Engine API does not add a bound port to the exposed set, and
    // is named by a label, the only thing that tells a restarted provider which binding it is.
    expect(bindings['10004/tcp']).toEqual([{ HostPort: '10004' }]);
    expect(opts.ExposedPorts).toHaveProperty('10004/tcp');
    expect(opts.Labels['sereus.strand-ws-port']).toBe('10004');
    expect(opts.Env).toContain('CADRE_STRAND_WS_PORT=10004');
  });
});

/**
 * A container an earlier provider process created before containers had a WebSocket
 * port; running or stopped, it holds 10000–10002 and keeps no fourth binding.
 */
const survivorInfo = {
  Id: 'old-1',
  Config: { Labels: { 'sereus.container-id': 'ctr_old' } },
  Mounts: [],
  HostConfig: {
    PortBindings: {
      '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '10000' }],
      '9090/tcp': [{ HostIp: '127.0.0.1', HostPort: '10001' }],
      '4001/tcp': [{ HostPort: '10002' }],
    },
  },
};

/**
 * A container created WITH a strand port: the four fixed bindings on 10000–10003, the strand
 * port published at its own number, and the label that is the only thing naming which of the
 * five it is.
 */
const strandSurvivorInfo = {
  Id: 'old-1',
  Config: { Labels: { 'sereus.container-id': 'ctr_old', 'sereus.strand-ws-port': '10004' } },
  Mounts: [],
  HostConfig: {
    PortBindings: {
      '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '10000' }],
      '9090/tcp': [{ HostIp: '127.0.0.1', HostPort: '10001' }],
      '4001/tcp': [{ HostPort: '10002' }],
      '4002/tcp': [{ HostPort: '10003' }],
      '10004/tcp': [{ HostPort: '10004' }],
    },
  },
};

/**
 * A container from a build whose `docker.portRange` covered the image's own in-container ports:
 * its libp2p host ports ARE 4001 and 4002. Config validation accepts such a range.
 */
const imagePortSurvivorInfo = {
  Id: 'old-1',
  Config: { Labels: { 'sereus.container-id': 'ctr_old' } },
  Mounts: [],
  HostConfig: {
    PortBindings: {
      '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '4000' }],
      '9090/tcp': [{ HostIp: '127.0.0.1', HostPort: '4003' }],
      '4001/tcp': [{ HostPort: '4001' }],
      '4002/tcp': [{ HostPort: '4002' }],
    },
  },
};

/**
 * A freshly started orchestrator over a daemon that still holds `survivor` as `old-1`. `held`
 * names the host ports that survivor occupies, and `range` covers them plus at least the four
 * fixed ports a create takes — widen it past that when the test is about the strand port too.
 */
function restartedOver(
  survivor: { inspect: unknown },
  held: readonly number[] = [10000, 10001, 10002],
  range: { start: number; end: number } = { start: 10000, end: 10006 },
) {
  const createSpy = vi.fn(async (_opts: CreateOpts) => ({
    id: 'cid-new',
    start: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
  }));
  const listContainers = vi.fn(async () => [{ Id: 'old-1' }]);
  const fakeDocker = {
    createContainer: createSpy,
    getContainer: vi.fn(() => ({ ...survivor, remove: vi.fn(async () => {}) })),
    ...daemonStubs(),
    listContainers,
  } as unknown as Docker;
  const orch = new DockerOrchestrator(config(range.start, range.end), fakeDocker);
  const { portAllocator } = orch as unknown as OrchestratorInternal;
  const survivorPortsHeld = () => held.map(port => portAllocator.has(port));
  return { orch, createSpy, listContainers, survivorPortsHeld };
}

describe('DockerOrchestrator port bookkeeping after a provider restart', () => {
  it("reserves a surviving container's ports before allocating, and frees them when it is removed", async () => {
    const { orch, createSpy, listContainers, survivorPortsHeld } =
      restartedOver({ inspect: vi.fn(async () => survivorInfo) });

    await orch.createContainer(request);

    const bindings = createSpy.mock.calls[0]![0].HostConfig.PortBindings;
    expect(['8080/tcp', '9090/tcp', '4001/tcp', '4002/tcp'].map(port => bindings[port]![0]!.HostPort))
      .toEqual(['10003', '10004', '10005', '10006']);
    // `all: true` — a stopped container gets its bindings back when Docker restarts it.
    expect(listContainers).toHaveBeenCalledWith({ all: true, filters: { label: ['sereus.container-id'] } });

    await orch.removeContainer('old-1');
    expect(survivorPortsHeld()).toEqual([false, false, false]);
  });

  it("reserves a surviving container's strand port, named by its label, and frees it on removal", async () => {
    // The survivor holds 10000–10004, so the create's own five come after it.
    const { orch, createSpy, survivorPortsHeld } = restartedOver(
      { inspect: vi.fn(async () => strandSurvivorInfo) },
      [10000, 10001, 10002, 10003, 10004],
      { start: 10000, end: 10009 },
    );

    await orch.createContainer(request);

    // Reserved: the new container's strand port is the next free number, not the survivor's.
    expect(createSpy.mock.calls[0]![0].Labels['sereus.strand-ws-port']).toBe('10009');

    // Given back: the label is what lets a restarted provider release the fifth port too.
    await orch.removeContainer('old-1');
    expect(survivorPortsHeld()).toEqual([false, false, false, false, false]);
  });

  it("never hands out the image's own in-container ports, even once a container that held one is removed", async () => {
    // A range that covers 4001/4002. A strand port is bound INSIDE the container as well as on
    // the host, so one of those numbers would collide with the image's own listener and
    // `resolveStrandWsPort` fails node start outright — the rented node would never come up.
    const { orch, createSpy, survivorPortsHeld } = restartedOver(
      { inspect: vi.fn(async () => imagePortSurvivorInfo) },
      [4001, 4002],
      { start: 4000, end: 4014 },
    );

    await orch.createContainer(request);
    // Held back at construction, so the first create cannot have taken either.
    expect(survivorPortsHeld()).toEqual([true, true]);

    // The survivor's removal gives its other host ports back but not these two: the hold belongs
    // to the process, not to whichever container happened to be bound at those numbers.
    await orch.removeContainer('old-1');
    expect(survivorPortsHeld()).toEqual([true, true]);

    await orch.createContainer(request);
    const strandPorts = createSpy.mock.calls.map(call => call[0].Labels['sereus.strand-ws-port']);
    expect(strandPorts).toHaveLength(2);
    expect(strandPorts).not.toContain('4001');
    expect(strandPorts).not.toContain('4002');
  });

  // The pass listed `old-1` before the removal and records its ports after it:
  // releasing without waiting for the pass would find nothing and strand them.
  it("frees a removed container's ports that a pass in flight records after the removal", async () => {
    let finishPassInspect!: () => void;
    const passInspectGate = new Promise<void>(resolve => { finishPassInspect = resolve; });
    const inspect = vi.fn(async () => survivorInfo)
      .mockImplementationOnce(async () => { await passInspectGate; return survivorInfo; });
    const { orch, survivorPortsHeld } = restartedOver({ inspect });

    const created = orch.createContainer(request);
    await vi.waitFor(() => expect(inspect).toHaveBeenCalledTimes(1));
    const removed = orch.removeContainer('old-1');
    await vi.waitFor(() => expect(inspect).toHaveBeenCalledTimes(2));
    finishPassInspect();
    await Promise.all([created, removed]);

    expect(survivorPortsHeld()).toEqual([false, false, false]);
  });
});
