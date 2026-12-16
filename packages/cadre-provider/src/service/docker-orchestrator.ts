/**
 * Docker-based orchestrator implementation.
 */

import Docker from 'dockerode';
import debug from 'debug';
import type { DockerConfig } from '../config/types.js';
import type {
  ContainerRunState,
  OrchestratorCreateRequest,
  OrchestratorCreateResult,
  OrchestratorStats,
  RecoverableOrchestrator,
} from './orchestrator.js';
import { CONTAINER_PORTS, buildNodeEnv, hostComponent, publicNodeAddrs } from './container-env.js';
import { PortAllocator, allocatePortSet } from './port-allocator.js';
import { parseCpuLimit, parseMemoryLimit } from './resource-limits.js';

const log = debug('cadre:provider:docker');

/** Label carrying the provider's container id on both containers and volumes. */
const CONTAINER_ID_LABEL = 'sereus.container-id';

/**
 * Label carrying the container's shared strand WebSocket port.
 *
 * Containers outlive the provider process (`unless-stopped`) and Docker is the only record of
 * their ports, so a restart reads them back from the daemon. The four fixed ports are found by
 * their in-container number; this one is the container's own number, so there is nothing to look
 * it up by — hence the label.
 */
const STRAND_WS_PORT_LABEL = 'sereus.strand-ws-port';

/** Path inside the image that holds all durable node-local state (see the Dockerfile's `DATA_DIR`). */
const DATA_MOUNT_TARGET = '/data';

/**
 * Name of the durable per-container volume mounted at `/data`.
 *
 * Named (rather than the image's anonymous `VOLUME ["/data"]`) so the provider
 * can find and delete it, and so recreating a container under the same provider
 * container id — an image upgrade — re-attaches the same state and therefore
 * the same libp2p identity. Provider container ids are `ctr_<nanoid16>` and
 * nanoid's alphabet (`A-Za-z0-9_-`) is entirely legal in a Docker volume name.
 */
export function volumeNameFor(containerId: string): string {
  return `cadre-${containerId}-data`;
}

/**
 * Docker's `State.FinishedAt` for a container that has never exited is Go's
 * zero time (`0001-01-01T00:00:00Z`), not an empty string — parsing it naively
 * yields a valid `Date` in year 1 and would report a phantom exit. Anything at
 * or before the Unix epoch is that sentinel (no container exits in 1969), as is
 * an absent or unparseable value.
 */
function parseDockerFinishedAt(finishedAt: string | undefined): Date | undefined {
  if (!finishedAt) return undefined;
  const at = new Date(finishedAt);
  const ms = at.getTime();
  return Number.isNaN(ms) || ms <= 0 ? undefined : at;
}

/**
 * A container's host ports, allocated in this order. Reordering changes which
 * host port each key gets from a fresh range, so a key added later goes on the end.
 */
const CONTAINER_PORT_KEYS = ['health', 'metrics', 'p2p', 'ws'] as const;
type ContainerHostPorts = Record<(typeof CONTAINER_PORT_KEYS)[number], number>;

/**
 * The image's own in-container ports, held back from the host-port range for the life of the
 * process.
 *
 * A container's strand port is published at its own number and is therefore bound INSIDE the
 * container too, where the image already binds these four — and `resolveStrandWsPort` fails node
 * start rather than degrading, so a `docker.portRange` that happens to cover one of them would
 * otherwise rent a node that never comes up. `markUsed` ignores a port outside the range, so the
 * default 10000..20000 loses nothing.
 *
 * The hold has to be permanent, which reserving at construction alone does not make it: a
 * container inherited across a provider restart may hold one of these numbers as its own host
 * port, and releasing that on removal would hand it out again. {@link
 * DockerOrchestrator.releasePort} is where that is refused.
 */
const IMAGE_PORTS: ReadonlySet<number> = new Set(Object.values(CONTAINER_PORTS));

/**
 * Everything `createContainer` took from the host-port range for one container — what
 * `removeContainer` gives back, and what a restart rebuilds from the daemon.
 */
interface HeldPorts {
  /** The four fixed listeners' host ports, by key. */
  fixed: Partial<ContainerHostPorts>;
  /** The shared strand WebSocket port, `undefined` when the range was full at create. */
  strandWs: number | undefined;
}

/**
 * Every in-container port, declared exposed on create. The Engine API, unlike
 * `docker run -p`, does not add a bound port to the exposed set, so without this
 * publishing would depend on the operator's image declaring `EXPOSE`.
 *
 * The strand port is a parameter rather than part of a module constant because, alone among the
 * five, its in-container number differs per container. Nothing about it is baked into the image.
 */
function exposedPortsFor(strandWsPort: number | undefined): Docker.ContainerCreateOptions['ExposedPorts'] {
  return {
    ...Object.fromEntries(CONTAINER_PORT_KEYS.map(key => [`${CONTAINER_PORTS[key]}/tcp`, {}])),
    ...(strandWsPort === undefined ? {} : { [`${strandWsPort}/tcp`]: {} }),
  };
}

/**
 * Which host port each of a container's ports is published at, and on which interface.
 *
 * Health and metrics are bound to the host's loopback only: the provider, which reads them via
 * `http://localhost:<port>`, is their only reader, and a bare `HostPort` would bind `0.0.0.0` and
 * publish them to the network. The libp2p TCP (4001) and WebSocket (4002) ports and the shared
 * strand WebSocket port intentionally stay on all interfaces — peers must reach them remotely.
 *
 * The strand port alone is published at its OWN number, host port equal to container port, so its
 * entry in the port map the container is told (`CADRE_PUBLIC_PORTS`) is the identity and the
 * strand nodes inside need no translation for the port they bound themselves
 * (`docs/hosting/provider.md` → "What a container is told about where it is").
 */
function portBindingsFor(ports: ContainerHostPorts, strandWsPort: number | undefined): Docker.PortMap {
  return {
    [`${CONTAINER_PORTS.health}/tcp`]: [{ HostIp: '127.0.0.1', HostPort: String(ports.health) }],
    [`${CONTAINER_PORTS.metrics}/tcp`]: [{ HostIp: '127.0.0.1', HostPort: String(ports.metrics) }],
    [`${CONTAINER_PORTS.p2p}/tcp`]: [{ HostPort: String(ports.p2p) }],
    [`${CONTAINER_PORTS.ws}/tcp`]: [{ HostPort: String(ports.ws) }],
    ...(strandWsPort === undefined ? {} : { [`${strandWsPort}/tcp`]: [{ HostPort: String(strandWsPort) }] }),
  };
}

/**
 * The host ports `createContainer` bound, read back from an inspect's
 * `HostConfig.PortBindings` — the exact inverse of that write. Not from a list
 * result's `Ports`, which Docker fills only for running containers: a stopped
 * one keeps its bindings and gets them back when it restarts. A key with no
 * binding (a container from a build that published fewer ports) is left out.
 */
function hostPortsOf(info: Docker.ContainerInspectInfo): Partial<ContainerHostPorts> {
  const bindings: Docker.PortMap = info.HostConfig.PortBindings ?? {};
  const ports: Partial<ContainerHostPorts> = {};
  for (const key of CONTAINER_PORT_KEYS) {
    const hostPort = bindings[`${CONTAINER_PORTS[key]}/tcp`]?.[0]?.HostPort;
    if (hostPort !== undefined) ports[key] = Number(hostPort);
  }
  return ports;
}

/**
 * Every host port a container binds, whatever in-container port it is bound to — the superset
 * {@link hostPortsOf} cannot express, because a container's strand WebSocket port is its own
 * number and so has no fixed key to look up. What a live container holds must not be handed out
 * again, whichever of its ports it is.
 *
 * A binding Docker was left to fill in itself carries no host port and reads as `NaN` or `0`,
 * neither of which the allocator holds: it keeps nothing below its range.
 */
function boundHostPortsOf(info: Docker.ContainerInspectInfo): number[] {
  const bindings: Docker.PortMap = info.HostConfig.PortBindings ?? {};
  return Object.values(bindings)
    .flatMap(entries => entries ?? [])
    .map(binding => Number(binding.HostPort))
    .filter(port => Number.isInteger(port));
}

/**
 * The shared strand WebSocket port a container was created with, from its
 * {@link STRAND_WS_PORT_LABEL} label. `undefined` for a container created before containers had
 * one, and for a label that does not read as a whole port.
 *
 * An unreadable label is logged and ignored rather than fatal: the alternative is a create that
 * fails because of a label somebody else wrote on a container wearing our container-id label.
 * {@link boundHostPortsOf} reserves the port either way, so the only cost is that it is never
 * given back.
 */
function strandWsPortLabelOf(info: Docker.ContainerInspectInfo): number | undefined {
  const label = info.Config?.Labels?.[STRAND_WS_PORT_LABEL];
  if (label === undefined) return undefined;
  const port = Number(label);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    log('Container %s carries an unreadable %s label (%s); its strand port stays reserved for the life of this process',
      info.Id, STRAND_WS_PORT_LABEL, label);
    return undefined;
  }
  return port;
}

/**
 * Docker orchestrator using dockerode.
 */
export class DockerOrchestrator implements RecoverableOrchestrator {
  private readonly docker: Docker;
  private readonly config: DockerConfig;
  private readonly portAllocator: PortAllocator;
  private readonly containerPorts = new Map<string, HeldPorts>();
  private portsRehydrated: Promise<void> | undefined;

  constructor(config: DockerConfig, docker?: Docker) {
    this.config = config;
    this.docker = docker ?? new Docker({ socketPath: config.socketPath });
    this.portAllocator = new PortAllocator(
      config.portRange?.start ?? 10000,
      config.portRange?.end ?? 20000
    );
    for (const port of IMAGE_PORTS) this.portAllocator.markUsed(port);
    log('DockerOrchestrator initialized with socket: %s', config.socketPath);
  }

  /**
   * Ensure the durable `/data` volume for `containerId` exists.
   *
   * Returns `true` only when THIS call created it. A pre-existing volume is
   * re-attached untouched and reported as not-ours, so the create failure path
   * never destroys the state of a container being recreated (image upgrade).
   * Any inspect error other than "not found" is rethrown rather than guessed
   * at — provisioning failing is far cheaper than deleting a tenant's identity.
   */
  private async ensureVolume(containerId: string, partyId: string): Promise<boolean> {
    const name = volumeNameFor(containerId);
    try {
      await this.docker.getVolume(name).inspect();
      log('Reusing existing volume %s', name);
      return false;
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode !== 404) throw err;
    }

    // Labelled so the volume is discoverable by label rather than by parsing names.
    await this.docker.createVolume({
      Name: name,
      Labels: { [CONTAINER_ID_LABEL]: containerId, 'sereus.party-id': partyId },
    });
    log('Created volume %s', name);
    return true;
  }

  /**
   * Run {@link rehydratePorts} once per process, handing every caller the same
   * promise. A rejected pass (daemon unreachable) is forgotten so the next call
   * retries it.
   */
  private ensurePortsRehydrated(): Promise<void> {
    this.portsRehydrated ??= this.rehydratePorts().catch((err: unknown) => {
      this.portsRehydrated = undefined;
      throw err;
    });
    return this.portsRehydrated;
  }

  /**
   * Wait out a rehydration pass already in flight, without starting one. A
   * removal calls this after the container is gone and before releasing its
   * ports: a pass that listed the container before then may still be about to
   * record its ports, and releasing first would strand them. A pass that starts
   * later cannot list it, and with no pass run yet its ports were never reserved,
   * so there is nothing to wait for. The pass's own failure belongs to the create
   * that started it.
   */
  private async settlePortRehydration(): Promise<void> {
    try {
      await this.portsRehydrated;
    } catch (err) {
      log('Port rehydration in flight during a removal failed: %O', err);
    }
  }

  /**
   * Reserve the ports of every container this orchestrator created, running or
   * not. They outlive the provider process (`unless-stopped`), and Docker is the
   * only record of their ports across a restart — no separate ledger is kept.
   * Filling `containerPorts` too lets `removeContainer` release a pre-restart
   * container's ports the same way as a fresh one's.
   *
   * Reserving reads the bindings, which name every published port including the strand one;
   * which of them IS the strand port comes from the label, and only the recorded one is ever
   * given back.
   */
  private async rehydratePorts(): Promise<void> {
    // The bare label key matches every container wearing it, whatever its value.
    const listed = await this.docker.listContainers({ all: true, filters: { label: [CONTAINER_ID_LABEL] } });
    // NOTE: inspects every labelled container at once; if a provider ever carries
    // thousands, bound the concurrency.
    const inspected = await Promise.all(listed.map(({ Id }) => this.inspectIfPresent(Id)));
    for (const info of inspected) {
      if (!info) continue;
      for (const port of boundHostPortsOf(info)) this.portAllocator.markUsed(port);
      this.containerPorts.set(info.Id, { fixed: hostPortsOf(info), strandWs: strandWsPortLabelOf(info) });
    }
    log('Rehydrated ports for %d existing container(s)', this.containerPorts.size);
  }

  /**
   * A container's inspect, or `undefined` when the daemon no longer has it
   * (404). Every other failure rethrows: a Docker outage must not read as
   * "nothing there".
   */
  private async inspectIfPresent(dockerId: string): Promise<Docker.ContainerInspectInfo | undefined> {
    try {
      return await this.docker.getContainer(dockerId).inspect();
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode !== 404) throw err;
      log('Container %s is gone (404)', dockerId);
      return undefined;
    }
  }

  /** Best-effort volume removal; a missing volume must never fail a termination. */
  private async removeVolume(name: string): Promise<void> {
    try {
      await this.docker.getVolume(name).remove();
      log('Removed volume %s', name);
    } catch (err) {
      log('Volume %s removal failed (continuing): %O', name, err);
    }
  }

  /**
   * Names of the durable volumes attached to a container, read from a live
   * inspect *before* removal — the container's own record is the only
   * authoritative source. Deliberately not an in-memory map like
   * `containerPorts`, which after a provider restart is empty until rebuilt from
   * the daemon; the container's own record needs no rebuild.
   *
   * Only the volume this orchestrator would itself have created for the
   * container's own id is returned, so an operator-attached mount is never
   * reaped. A container created before named volumes existed matches nothing
   * here; its anonymous volume is reaped by `remove({ v: true })` instead.
   */
  private async durableVolumesOf(container: Docker.Container): Promise<string[]> {
    try {
      const info = await container.inspect();
      const containerId = info.Config?.Labels?.[CONTAINER_ID_LABEL];
      if (!containerId) return [];
      const expected = volumeNameFor(containerId);
      return (info.Mounts ?? [])
        .filter(m => m.Type === 'volume' && m.Name === expected && m.Destination === DATA_MOUNT_TARGET)
        .map(() => expected);
    } catch (err) {
      log('Could not inspect %s for volumes before removal: %O', container.id, err);
      return [];
    }
  }

  /** The public addresses a container announces: none unless `docker.publicHost` is set. */
  private announceAddrsFor(ports: ContainerHostPorts): string[] {
    return this.config.publicHost === undefined ? [] : publicNodeAddrs(this.config.publicHost, ports);
  }

  /**
   * The port-less host a container's nodes declare themselves at, or `undefined` unless
   * `docker.publicHost` is set. Unlike {@link announceAddrsFor} it names no port, which is what
   * makes a strand node inherit it (`container-env.ts` → `NodeEnvSpec.declaredHost`).
   */
  private declaredHostFor(): string | undefined {
    return this.config.publicHost === undefined ? undefined : hostComponent(this.config.publicHost);
  }

  /**
   * The shared strand WebSocket port the container about to be created publishes, or `undefined`
   * when the range is full.
   *
   * Exhaustion is logged and never fatal: the container comes up with no `CADRE_STRAND_WS_PORT`,
   * and each of its strand nodes then binds a WebSocket port of its own inside the container,
   * unreachable from outside — which is exactly where they sit on a provider that configured no
   * public host at all. Refusing to rent a node because a port range filled up would be the worse
   * failure. `PortAllocator.allocate`'s message names the range.
   */
  private allocateStrandWsPort(containerId: string): number | undefined {
    try {
      return this.portAllocator.allocate();
    } catch (err) {
      log('Container %s publishes no strand port: %s', containerId, (err as Error).message);
      return undefined;
    }
  }

  /**
   * Give one host port back, unless it is one of {@link IMAGE_PORTS}, whose hold outlives every
   * container. `undefined` is a key the container bound nothing for.
   */
  private releasePort(port: number | undefined): void {
    if (port === undefined || IMAGE_PORTS.has(port)) return;
    this.portAllocator.release(port);
  }

  /** Give a container's whole holding back to the allocator — the inverse of its create. */
  private releaseHeldPorts(held: HeldPorts): void {
    for (const key of CONTAINER_PORT_KEYS) this.releasePort(held.fixed[key]);
    this.releasePort(held.strandWs);
  }

  async createContainer(request: OrchestratorCreateRequest): Promise<OrchestratorCreateResult> {
    log('Creating container for %s', request.containerId);

    // Pull image if needed
    if (this.config.pullPolicy === 'always') {
      await this.pullImage();
    }

    // Ports handed out before the live containers' ports are known would collide
    // with them, so a failed rehydration fails the create; the next one retries.
    await this.ensurePortsRehydrated();

    // Allocate ports atomically (releases partial allocations on failure).
    const ports = allocatePortSet(this.portAllocator, CONTAINER_PORT_KEYS);
    // One more, published at its own number, so another party can reach the strands this node
    // serves at all. One port however many strands it ends up holding.
    const strandWsPort = this.allocateStrandWsPort(request.containerId);
    const held: HeldPorts = { fixed: ports, strandWs: strandWsPort };

    const resources = request.resources ?? this.config.defaultResources ?? {};

    // Anything that throws between allocation and the successful record below
    // must release the ports, best-effort remove a partially-created container,
    // and drop a volume this attempt created — otherwise the bounded host-port
    // range leaks permanently and a failed provision strands a volume.
    let container: Docker.Container | undefined;
    let createdVolume = false;
    try {
      // The node mints its own identity key into this volume on first start, so
      // the key never crosses the provider/tenant boundary; the volume is what
      // makes it survive a restart.
      createdVolume = await this.ensureVolume(request.containerId, request.partyId);

      // Create container
      container = await this.docker.createContainer({
        name: `cadre-${request.containerId}`,
        Image: this.config.image,
        // NOTE: `Env` is fixed at create, so a container keeps announcing the
        // `publicHost` it was created under until it is recreated; changing the
        // config between provider restarts does not reach existing containers. Its PORTS need
        // no such update: Docker fixes a container's published ports when it creates it, and
        // they do not change while it lives.
        Env: buildNodeEnv({
          request,
          resources,
          appendAnnounceAddrs: this.announceAddrsFor(ports),
          strandWsPort,
          declaredHost: this.declaredHostFor(),
          hostPorts: ports,
          connectionCounts: this.config.connectionCounts,
        }),
        ExposedPorts: exposedPortsFor(strandWsPort),
        HostConfig: {
          PortBindings: portBindingsFor(ports, strandWsPort),
          // Durable per-tenant state (identity key, generated config,
          // bootstrap-peer store, trusted-owner anchor, storage) all live under
          // /data. `Mounts` rather than `Binds`: no host path to configure and
          // it works against a remote Docker daemon.
          Mounts: [
            { Type: 'volume', Source: volumeNameFor(request.containerId), Target: DATA_MOUNT_TARGET },
          ],
          // Both sources were checked with these parsers already (config defaults at provider
          // start, a request's own `resources` at the route), so `undefined` here means unset.
          Memory: resources.memoryLimit ? parseMemoryLimit(resources.memoryLimit) : undefined,
          NanoCpus: resources.cpuLimit ? parseCpuLimit(resources.cpuLimit) : undefined,
          NetworkMode: this.config.network,
          RestartPolicy: { Name: 'unless-stopped' },
        },
        Labels: {
          // The label `resolveDockerId` and `rehydratePorts` filter on — the only
          // containerId → handle mapping that survives a provider restart.
          [CONTAINER_ID_LABEL]: request.containerId,
          'sereus.party-id': request.partyId,
          'sereus.node-class': request.nodeClass,
          // Which of the published ports is the strand one, for a provider that restarts: the
          // bindings alone cannot say, since its in-container number is this container's own.
          ...(strandWsPort === undefined ? {} : { [STRAND_WS_PORT_LABEL]: String(strandWsPort) }),
        },
      });

      // Start container
      await container.start();
    } catch (err) {
      this.releaseHeldPorts(held);
      if (container) {
        // Free the reserved name + labels left by a created-but-unstarted container.
        try {
          await container.remove({ force: true });
        } catch (rmErr) {
          log('Cleanup of partial container failed: %O', rmErr);
        }
      }
      // Only a volume THIS attempt created — a pre-existing one belongs to the
      // container being recreated and still holds its identity.
      if (createdVolume) await this.removeVolume(volumeNameFor(request.containerId));
      throw err;
    }

    const dockerId = container.id;
    this.containerPorts.set(dockerId, held);

    log('Container %s started as %s', request.containerId, dockerId);

    return {
      dockerId,
      healthEndpoint: `http://localhost:${ports.health}/health`,
      metricsEndpoint: `http://localhost:${ports.metrics}/metrics`,
      p2pPort: ports.p2p,
    };
  }

  async stopContainer(dockerId: string): Promise<void> {
    log('Stopping container %s', dockerId);
    const container = this.docker.getContainer(dockerId);
    await container.stop({ t: 10 });
  }

  async removeContainer(dockerId: string): Promise<void> {
    log('Removing container %s', dockerId);
    const container = this.docker.getContainer(dockerId);

    // Read the attached volumes while the container still exists — removal
    // destroys the only authoritative record of what it was mounting.
    const volumes = await this.durableVolumesOf(container);

    // `v: true` reaps only ANONYMOUS volumes, which is exactly what containers
    // created before named volumes existed have; our named volume needs the
    // explicit removals below.
    await container.remove({ force: true, v: true });
    for (const name of volumes) await this.removeVolume(name);

    await this.settlePortRehydration();
    const held = this.containerPorts.get(dockerId);
    if (held) {
      this.releaseHeldPorts(held);
      this.containerPorts.delete(dockerId);
    }
  }

  async getStats(dockerId: string): Promise<OrchestratorStats> {
    const container = this.docker.getContainer(dockerId);
    const stats = await container.stats({ stream: false });

    const cpuDelta = stats.cpu_stats.cpu_usage.total_usage - (stats.precpu_stats?.cpu_usage?.total_usage ?? 0);
    const systemDelta = stats.cpu_stats.system_cpu_usage - (stats.precpu_stats?.system_cpu_usage ?? 0);
    const cpuPercent = systemDelta > 0 ? (cpuDelta / systemDelta) * 100 : 0;

    return {
      cpuPercent,
      memoryBytes: stats.memory_stats.usage ?? 0,
      networkRxBytes: Object.values(stats.networks ?? {}).reduce((sum, n) => sum + (n.rx_bytes ?? 0), 0),
      networkTxBytes: Object.values(stats.networks ?? {}).reduce((sum, n) => sum + (n.tx_bytes ?? 0), 0),
    };
  }

  async isRunning(dockerId: string): Promise<boolean> {
    try {
      const container = this.docker.getContainer(dockerId);
      const info = await container.inspect();
      return info.State.Running;
    } catch {
      return false;
    }
  }

  /**
   * Live run state from a single `inspect` — the same call `isRunning` makes,
   * but reporting the restart/exit history too so a caller can tell "still
   * starting" from "died and is being restarted forever".
   *
   * `undefined` means the daemon no longer has the container (404); every other
   * inspect failure rethrows, because a Docker outage read as "the child is
   * fine" is the far more expensive mistake.
   */
  async inspectRunState(dockerId: string): Promise<ContainerRunState | undefined> {
    const info = await this.inspectIfPresent(dockerId);
    if (!info) return undefined;

    const exitedAt = parseDockerFinishedAt(info.State.FinishedAt);
    return {
      running: info.State.Running,
      restartCount: info.RestartCount ?? 0,
      ...(exitedAt ? { exitedAt, exitCode: info.State.ExitCode } : {}),
    };
  }

  /**
   * The Docker handle currently carrying this provider container id, found by
   * the `sereus.container-id` label every created container wears.
   *
   * Asks the daemon rather than the in-memory `containerPorts` map on purpose:
   * after a provider restart the map is rebuilt only once a create triggers
   * `rehydratePorts`, and the reap can run before one — the daemon is
   * authoritative anyway. `all: true` so a container that exited (or never
   * got past creation) is still found — an orphan to reclaim is usually not
   * running.
   *
   * Errors are NOT swallowed: "the daemon could not answer" must not reach the
   * reap as "there is nothing to reclaim".
   *
   * NOTE: returns the FIRST match. Two containers cannot wear the same label
   * today — `createContainer` names them `cadre-<containerId>` and the daemon
   * refuses a duplicate name — so a second match means that invariant broke; if
   * containers ever stop being name-unique, reclaim every match instead.
   */
  async resolveDockerId(containerId: string): Promise<string | undefined> {
    const matches = await this.docker.listContainers({
      all: true,
      filters: { label: [`${CONTAINER_ID_LABEL}=${containerId}`] },
    });
    return matches[0]?.Id;
  }

  async getLogs(dockerId: string, tail = 100): Promise<string> {
    const container = this.docker.getContainer(dockerId);
    const logs = await container.logs({ stdout: true, stderr: true, tail });
    return logs.toString();
  }

  private async pullImage(): Promise<void> {
    log('Pulling image %s', this.config.image);
    await new Promise<void>((resolve, reject) => {
      this.docker.pull(this.config.image, {}, (err: Error | null, stream?: NodeJS.ReadableStream) => {
        if (err) return reject(err);
        if (!stream) return reject(new Error('No stream returned from pull'));
        this.docker.modem.followProgress(stream, (err2: Error | null) => err2 ? reject(err2) : resolve());
      });
    });
  }

}

