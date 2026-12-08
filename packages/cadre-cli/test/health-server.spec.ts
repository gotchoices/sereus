import { describe, it, expect, afterEach, vi } from 'vitest';
import { toString as uint8ToString } from 'uint8arrays';
import { validatePublicReach } from '@serfab/cadre-core';
import { HealthServer, type HealthServerOptions, type HealthStatus } from '../src/server/health.js';
import type { CadreNode, PublicReach } from '@serfab/cadre-core';

/**
 * Minimal scriptable CadreNode stand-in for the health server. Records
 * applySeed calls so tests can assert the auth gate actually blocks delivery.
 */
class MockNode {
  applySeedCalls: unknown[] = [];
  readonly isRunning = true;
  readonly partyId = 'party-xyz';
  get peerId() { return { toString: () => '12D3KooWSelf' }; }

  connectionPaths = { total: 0, relayed: 0, direct: 0, stuckOnRelay: 0, byTransport: {} as Record<string, number>, paths: [] };

  strandPorts = { bound: [23870], sharedWsPort: 23871 };

  getStrands() { return new Map(); }
  getMultiaddrs(): string[] { return ['/ip4/127.0.0.1/tcp/4001']; }
  getConnectionPaths() { return this.connectionPaths; }
  strandPortReport() { return this.strandPorts; }

  async applySeed(seed: unknown) {
    this.applySeedCalls.push(seed);
    return { success: true, peersAdded: 1 };
  }
}

/** base64url-encode a seed object the way the real CLI/provider does. */
function encodeSeed(seed: unknown): string {
  return uint8ToString(new TextEncoder().encode(JSON.stringify(seed)), 'base64url');
}

const TOKEN = 'super-secret-seed-token';
const SEED = encodeSeed({ partyId: 'party-xyz', peers: [] });

describe('HealthServer', () => {
  let server: HealthServer | null = null;
  let node: MockNode;

  async function startServer(options: Omit<HealthServerOptions, 'healthPort' | 'metricsPort'> = {}): Promise<{ base: string; metricsBase: string }> {
    node = new MockNode();
    // Port 0 + healthBoundPort/metricsBoundPort lets the suite run without a fixed port.
    server = new HealthServer({ healthPort: 0, metricsPort: 0, ...options });
    server.attach(node as unknown as CadreNode);
    await server.start();
    return {
      base: `http://127.0.0.1:${server.healthBoundPort}`,
      metricsBase: `http://127.0.0.1:${server.metricsBoundPort}`,
    };
  }

  afterEach(async () => {
    if (server) await server.stop();
    server = null;
  });

  function postSeed(base: string, headers: Record<string, string> = {}, body = JSON.stringify({ seed: SEED })) {
    return fetch(`${base}/seed`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
  }

  describe('with no seed token (default)', () => {
    it('POST /seed is not registered → 404, applySeed never called', async () => {
      const { base } = await startServer();
      const res = await postSeed(base, { authorization: `Bearer ${TOKEN}` });
      expect(res.status).toBe(404);
      expect(node.applySeedCalls).toHaveLength(0);
    });

    it('liveness/readiness probes stay reachable unauthenticated', async () => {
      const { base } = await startServer();
      expect((await fetch(`${base}/health`)).status).toBe(200);
      expect((await fetch(`${base}/ready`)).status).toBe(200);
      expect((await fetch(`${base}/status`)).status).toBe(200);
    });

    it('GET /metrics reports cadre_connections_total and drops the retired cadre_peers_connected alias', async () => {
      const { metricsBase } = await startServer();
      const res = await fetch(`${metricsBase}/metrics`);
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain('cadre_connections_total ');
      expect(body).not.toContain('cadre_peers_connected');
      expect(body).not.toContain('\n\n\n');
    });

    it('GET /metrics reports live connection counts and only in-use transports', async () => {
      const { metricsBase } = await startServer();
      node.connectionPaths = {
        total: 3, relayed: 1, direct: 2, stuckOnRelay: 1,
        byTransport: { tcp: 2, webrtc: 0, ws: 1 },
        paths: [],
      };
      const body = await (await fetch(`${metricsBase}/metrics`)).text();
      expect(body).toContain('cadre_connections_total 3');
      expect(body).toContain('cadre_connections_relayed 1');
      expect(body).toContain('cadre_connections_direct 2');
      expect(body).toContain('cadre_connections_stuck_on_relay 1');
      expect(body).toContain('cadre_connections_by_transport{transport="tcp"} 2');
      expect(body).toContain('cadre_connections_by_transport{transport="ws"} 1');
      // Zero-count transports are filtered out rather than emitted as an all-zero series.
      expect(body).not.toContain('transport="webrtc"');
    });

    it('GET /metrics emits well-formed Prometheus text: HELP, TYPE, then samples per block', async () => {
      const { metricsBase } = await startServer();
      node.connectionPaths = { total: 1, relayed: 0, direct: 1, stuckOnRelay: 0, byTransport: { tcp: 1 }, paths: [] };
      const body = await (await fetch(`${metricsBase}/metrics`)).text();
      expect(body.startsWith('\n')).toBe(false);
      expect(body.endsWith('\n')).toBe(false);

      const blocks = body.split('\n\n');
      expect(blocks.length).toBeGreaterThan(1);
      for (const block of blocks) {
        const [help, type, ...samples] = block.split('\n');
        const name = /^# HELP (\S+) \S/.exec(help ?? '')?.[1];
        expect(name, `bad HELP line: ${help}`).toBeTruthy();
        expect(type, `bad TYPE line for ${name}`).toMatch(new RegExp(`^# TYPE ${name} (gauge|counter)$`));
        expect(samples.length, `no samples for ${name}`).toBeGreaterThan(0);
        for (const sample of samples) {
          expect(sample, `bad sample for ${name}`).toMatch(
            new RegExp(`^${name}(\\{[^}]*\\})? -?\\d+(\\.\\d+)?$`),
          );
        }
      }
    });
  });

  describe('with a seed token configured', () => {
    it('rejects a missing bearer (401) without calling applySeed', async () => {
      const { base } = await startServer({ seedToken: TOKEN });
      const res = await postSeed(base);
      expect(res.status).toBe(401);
      expect((await res.json()).error).toBe('unauthorized');
      expect(node.applySeedCalls).toHaveLength(0);
    });

    it('rejects a wrong bearer (401) without calling applySeed', async () => {
      const { base } = await startServer({ seedToken: TOKEN });
      const res = await postSeed(base, { authorization: 'Bearer wrong' });
      expect(res.status).toBe(401);
      expect(node.applySeedCalls).toHaveLength(0);
    });

    // A node refusing its orchestrator's credential is otherwise invisible in the
    // node's own log — the loan just never gets seeded.
    it('logs why a seed request was refused, never the presented token', async () => {
      const { base } = await startServer({ seedToken: TOKEN });
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await postSeed(base);
        await postSeed(base, { authorization: 'Bearer presented-but-wrong' });
        const lines = errors.mock.calls.map((args) => args.join(' '));
        expect(lines).toEqual([
          '✗ Seed request refused (401): no bearer token presented',
          '✗ Seed request refused (401): bearer token does not match this node\'s seed token',
        ]);
        expect(lines.join('\n')).not.toContain('presented-but-wrong');
      } finally {
        errors.mockRestore();
      }
    });

    it('applies the seed once with the correct bearer (200)', async () => {
      const { base } = await startServer({ seedToken: TOKEN });
      const res = await postSeed(base, { authorization: `Bearer ${TOKEN}` });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true, peersAdded: 1 });
      expect(node.applySeedCalls).toHaveLength(1);
    });

    it('rejects an over-large body (413) without calling applySeed', async () => {
      const { base } = await startServer({ seedToken: TOKEN });
      const huge = JSON.stringify({ seed: 'x'.repeat(300 * 1024) });
      const res = await postSeed(base, { authorization: `Bearer ${TOKEN}` }, huge);
      expect(res.status).toBe(413);
      expect(node.applySeedCalls).toHaveLength(0);
    });

    it('rejects a body missing the seed field (400) without calling applySeed', async () => {
      const { base } = await startServer({ seedToken: TOKEN });
      const res = await postSeed(base, { authorization: `Bearer ${TOKEN}` }, JSON.stringify({}));
      expect(res.status).toBe(400);
      expect(node.applySeedCalls).toHaveLength(0);
    });

    it('rejects a malformed JSON body (400) without calling applySeed', async () => {
      const { base } = await startServer({ seedToken: TOKEN });
      const res = await postSeed(base, { authorization: `Bearer ${TOKEN}` }, '{not json');
      expect(res.status).toBe(400);
      expect(node.applySeedCalls).toHaveLength(0);
    });

    it('does not expose /seed to non-POST methods (404) — the method guard is not auth', async () => {
      const { base } = await startServer({ seedToken: TOKEN });
      const res = await fetch(`${base}/seed`, { method: 'GET', headers: { authorization: `Bearer ${TOKEN}` } });
      expect(res.status).toBe(404);
      expect(node.applySeedCalls).toHaveLength(0);
    });

    it('still serves probes unauthenticated', async () => {
      const { base } = await startServer({ seedToken: TOKEN });
      expect((await fetch(`${base}/health`)).status).toBe(200);
      expect((await fetch(`${base}/status`)).status).toBe(200);
    });
  });

  /**
   * The route a same-machine manager replaces the machine's public reach on. The callbacks
   * stand in for `start.ts`'s, which keep the value across the node replacement a claim causes;
   * the validation is cadre-core's own, so a refusal here is the refusal a real node gives.
   */
  describe('PUT /public-reach', () => {
    let reach: PublicReach;

    function putReach(base: string, body: unknown, headers: Record<string, string> = {}) {
      return fetch(`${base}/public-reach`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
    }

    async function statusReach(base: string): Promise<PublicReach> {
      return ((await (await fetch(`${base}/status`)).json()) as HealthStatus).node.publicReach;
    }

    async function startWithReach(): Promise<string> {
      reach = { hosts: [] };
      const { base } = await startServer({
        startupToken: TOKEN,
        publicReach: () => reach,
        applyPublicReach: (next) => {
          reach = validatePublicReach(next);
          return reach;
        },
      });
      return base;
    }

    it('refuses a request with no bearer (401), leaving the value in force', async () => {
      const base = await startWithReach();
      const res = await putReach(base, { hosts: ['/dns4/home.example.net'] });
      expect(res.status).toBe(401);
      expect(await statusReach(base)).toEqual({ hosts: [] });
    });

    it('puts the body in force with the startup token (200), and /status then reports it', async () => {
      const base = await startWithReach();
      const res = await putReach(
        base,
        { hosts: ['/dns4/home.example.net'], ports: { 10003: 10003, 21000: 31000 } },
        { authorization: `Bearer ${TOKEN}` },
      );
      expect(res.status).toBe(200);
      const applied = { hosts: ['/dns4/home.example.net'], ports: { 10003: 10003, 21000: 31000 } };
      expect(await res.json()).toEqual({ publicReach: applied });
      expect(await statusReach(base)).toEqual(applied);
    });

    it('refuses a reach cadre-core rejects (400), leaving the last accepted one in force', async () => {
      const base = await startWithReach();
      const authorized = { authorization: `Bearer ${TOKEN}` };
      await putReach(base, { hosts: ['/dns4/home.example.net'] }, authorized);

      // A host naming a port is the refusal the field exists to prevent: `publicHosts` entries
      // are expanded against the ports a node bound, so one carrying its own means nothing.
      const res = await putReach(base, { hosts: ['/dns4/home.example.net/tcp/443'] }, authorized);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toContain('network.publicHosts');
      expect(await statusReach(base)).toEqual({ hosts: ['/dns4/home.example.net'] });
    });

    it('is not registered without a startup token (404), whatever bearer is presented', async () => {
      const { base } = await startServer({ seedToken: TOKEN });
      const res = await putReach(base, { hosts: [] }, { authorization: `Bearer ${TOKEN}` });
      expect(res.status).toBe(404);
    });
  });
});
