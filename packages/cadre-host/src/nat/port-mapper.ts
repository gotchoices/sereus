import { BlockList } from 'node:net';
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';
import debug from 'debug';
import { Client, type UpnpInfo } from '@runonflux/nat-upnp';

import { NatError } from './types.js';

const log = debug('cadre:host:nat-port-mapper');

/**
 * Default lease TTL: 1 hour. A router that keeps only permanent mappings (UPnP
 * error 725) is asked again with no lease by the client library, so its mappings
 * last until they are deleted or the router restarts.
 */
export const DEFAULT_LEASE_TTL_MS = 60 * 60 * 1000;

/** Default renewal cadence: half the TTL, so two renewals per lease. */
export const DEFAULT_REFRESH_MS = 30 * 60 * 1000;

/** How long to listen for a UPnP gateway's SSDP answer before giving up. */
export const GATEWAY_DISCOVERY_TIMEOUT_MS = 10_000;

/** Bound on one SOAP call to the router (map, unmap, external IP). */
export const GATEWAY_OPERATION_TIMEOUT_MS = 10_000;

/** What `discover()` learned about the router. */
export interface GatewayInfo {
  /** This machine's address on the router's subnet — the address mappings point at. */
  lanAddress: string;
  /** The router's own LAN address. */
  routerHost: string;
}

export interface PortMapRequest {
  internalPort: number;
  protocol: 'tcp' | 'udp';
  /** Lease TTL in milliseconds. */
  ttlMs: number;
}

/** Result of a successful map(). */
export interface PortMapResult {
  /** The external port the router granted — may differ from the internal port. */
  externalPort: number;
  leaseExpiresAt: Date;
}

/**
 * Wrapper around the UPnP client. An interface so tests inject a fake instead
 * of a router.
 */
export interface PortMapper {
  /**
   * Find the router. Resolves null when no gateway answered within the
   * discovery timeout; throws `NatError('router_unreachable')` when one did but
   * cannot be used (no local interface shares its subnet).
   */
  discover(): Promise<GatewayInfo | null>;
  /**
   * Ask the router to map `internalPort` to the same external port. The router
   * may grant another; the returned `externalPort` is the one that counts.
   * Throws `NatError('mapping_failed')` on refusal.
   */
  map(req: PortMapRequest): Promise<PortMapResult>;
  /** Remove a mapping installed by this process. Never throws. */
  unmap(internalPort: number, protocol: 'tcp' | 'udp'): Promise<void>;
  /** The WAN address the router reports, or null when it cannot be asked. */
  externalIp(): Promise<string | null>;
  /** Release client resources. Does not unmap. Idempotent. */
  stop(): Promise<void>;
}

/** Signal that aborts after `ms`; the timer is cleared by `done()` so it never holds the process open. */
function deadline(ms: number): { signal: AbortSignal; done(): void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`timed out after ${ms} ms`)), ms);
  timer.unref();
  return { signal: controller.signal, done: () => clearTimeout(timer) };
}

/**
 * Pick the IPv4 address of the local interface whose subnet contains the router.
 *
 * Not `mapAll`: that maps on every local address and leaves stray mappings for
 * VPN and container interfaces. The address returned is the one a user is told
 * to forward to, so it must be the one on the router's own network.
 */
export function pickLanAddress(
  routerHost: string,
  interfaces: Record<string, NetworkInterfaceInfo[] | undefined> = networkInterfaces(),
): string | null {
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal || !entry.cidr) continue;
      const prefix = Number(entry.cidr.split('/')[1]);
      if (!Number.isInteger(prefix)) continue;
      const subnet = new BlockList();
      try {
        subnet.addSubnet(entry.address, prefix, 'ipv4');
        if (subnet.check(routerHost, 'ipv4')) return entry.address;
      } catch (err) {
        log('skipping interface entry %s (%s): %s', entry.address, entry.cidr, (err as Error).message);
      }
    }
  }
  return null;
}

/**
 * UPnP port mapper over `@runonflux/nat-upnp`.
 *
 * It searches for `InternetGatewayDevice:1`. A gateway answers a search for its
 * device type at its own version or any lower one, so that one search finds
 * UPnP 1.0 and 2.0 routers alike, and mappings go through whichever of
 * `WANIPConnection:2`, `WANIPConnection:1` or `WANPPPConnection:1` the router
 * offers. (`@achingbrain/nat-port-mapper`, used before, searched for version 2
 * only, so a 1.0 router never answered.)
 *
 * Each `discover()` starts a fresh client, so the router is found anew; the
 * client keeps it (`cacheGateway`) for the map, unmap and external-IP calls that
 * follow, and searches again only when the router stops answering.
 */
export class UpnpPortMapper implements PortMapper {
  private readonly description: string;
  private client: Client | null = null;
  private lanAddress: string | null = null;
  /** External port granted per internal port and protocol, so `unmap` deletes what `map` made. */
  private readonly granted = new Map<string, number>();

  constructor(opts: { description?: string } = {}) {
    this.description = opts.description ?? 'sereus-cadre-host';
  }

  async discover(): Promise<GatewayInfo | null> {
    this.client?.close();
    this.client = null;
    this.lanAddress = null;
    const client = new Client({ timeout: GATEWAY_DISCOVERY_TIMEOUT_MS, cacheGateway: true });
    const info = await this.findGateway(client);
    if (!info) {
      client.close();
      return null;
    }
    const routerHost = new URL(info.gateway.description).hostname;
    const lanAddress = pickLanAddress(routerHost);
    if (!lanAddress) {
      client.close();
      throw new NatError(
        'router_unreachable',
        `found a UPnP router at ${routerHost} but no local IPv4 interface shares its subnet`,
      );
    }
    this.client = client;
    this.lanAddress = lanAddress;
    log('discovered gateway %s (%s), mapping from %s', info.gateway.description, info.gateway.ssdpServer ?? 'unknown server', lanAddress);
    return { lanAddress, routerHost };
  }

  /**
   * Maps the internal port to the same external port with `AddPortMapping`. A port
   * another client already holds is refused (UPnP error 718) rather than moved, so
   * on success the external port is the internal one.
   */
  async map(req: PortMapRequest): Promise<PortMapResult> {
    const { client, lanAddress } = this.requireGateway();
    const op = deadline(GATEWAY_OPERATION_TIMEOUT_MS);
    try {
      await client.createMapping({
        public: req.internalPort,
        private: { port: req.internalPort, host: lanAddress },
        protocol: req.protocol,
        description: this.description,
        ttl: Math.ceil(req.ttlMs / 1000),
        signal: op.signal,
      });
      this.granted.set(grantKey(req.internalPort, req.protocol), req.internalPort);
      return { externalPort: req.internalPort, leaseExpiresAt: new Date(Date.now() + req.ttlMs) };
    } catch (err) {
      throw new NatError(
        'mapping_failed',
        `router refused the mapping for port ${req.internalPort}: ${(err as Error).message}`,
      );
    } finally {
      op.done();
    }
  }

  // NOTE: a port mapped by a previous host process is deleted too, since the delete
  // names the external port rather than a mapping this process tracked; one the router
  // no longer holds is a no-op (UPnP error 714, reported by the library as success).
  async unmap(internalPort: number, protocol: 'tcp' | 'udp'): Promise<void> {
    if (!this.client) return;
    const key = grantKey(internalPort, protocol);
    const op = deadline(GATEWAY_OPERATION_TIMEOUT_MS);
    try {
      await this.client.removeMapping({ public: this.granted.get(key) ?? internalPort, protocol, signal: op.signal });
      this.granted.delete(key);
    } catch (err) {
      log('unmap(%d) failed: %s', internalPort, (err as Error).message);
    } finally {
      op.done();
    }
  }

  async externalIp(): Promise<string | null> {
    if (!this.client) return null;
    const op = deadline(GATEWAY_OPERATION_TIMEOUT_MS);
    try {
      return await this.client.getPublicIp({ signal: op.signal });
    } catch (err) {
      log('externalIp() failed: %s', (err as Error).message);
      return null;
    } finally {
      op.done();
    }
  }

  /**
   * Forget the gateway. Closing the client deletes no mapping: hosted children keep
   * running across a host restart, so their mappings must outlive this process.
   */
  async stop(): Promise<void> {
    this.client?.close();
    this.client = null;
    this.lanAddress = null;
  }

  private requireGateway(): { client: Client; lanAddress: string } {
    if (!this.client || !this.lanAddress) {
      throw new NatError('router_unreachable', 'no UPnP gateway discovered');
    }
    return { client: this.client, lanAddress: this.lanAddress };
  }

  /**
   * The router that answers the SSDP search, or null when none did within the
   * discovery timeout.
   */
  private async findGateway(client: Client): Promise<UpnpInfo | null> {
    const search = deadline(GATEWAY_DISCOVERY_TIMEOUT_MS + 1_000);
    try {
      return await client.getGateway({ signal: search.signal });
    } catch (err) {
      if (search.signal.aborted || /timed out while searching/.test((err as Error).message)) return null;
      throw new NatError('router_unreachable', `UPnP discovery failed: ${(err as Error).message}`);
    } finally {
      search.done();
    }
  }
}

function grantKey(internalPort: number, protocol: 'tcp' | 'udp'): string {
  return `${protocol}:${internalPort}`;
}
