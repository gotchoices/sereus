/**
 * CLI smoke test for the `nat` subcommand. Spawns a stub HTTP server playing
 * the role of cadre-host's management API and asserts the CLI:
 *   - GETs /nat/status
 *   - POSTs /nat/test
 *   - PUTs /nat/ddns with the expected body
 *   - PUTs /nat/settings
 *   - PUTs /nat/nodes/:nodeId/forward with only the keys the flags name
 *   - Exits non-zero when the host is not reachable
 *   - Exits 2 when the reply carries no `x-cadre-host` header (gotchoices/sereus#85)
 *
 * The stub sends that header on every reply, as the real server's `onSend` hook
 * does (`src/server/service-marker.ts`) — without it the CLI would refuse every
 * case here as a reply from another program.
 *
 * Relies on `yarn build` having produced dist/bin/host.js.
 */

import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const binPath = resolve(here, '../../dist/bin/host.js');

// These smoke tests cold-start the built CLI as a child process (Node boot +,
// for some, an HTTP server). That comfortably exceeds vitest's 5s default under
// heavy parallel load, so give the subprocess generous headroom.
// NOTE: on Windows the cold start alone is about 9 s with the file alone, nearly all of
// it module resolution for the `@serfab/cadre-core` import graph. Under `yarn check`'s
// parallel load one run went past 30 s, so the headroom is 60 s. If the start time grows
// again, shrink the CLI's import graph (lazy-load what `nat` never touches) rather than
// raising this further.
vi.setConfig({ testTimeout: 60_000 });

interface StubServer {
  server: Server;
  port: number;
  requests: Array<{ method: string; url: string; body: string }>;
  setResponse(handler: (req: IncomingMessage, res: ServerResponse) => void): void;
}

const DEFAULT_STATUS = {
  upnpEnabled: true,
  gateway: { found: true, lanAddress: '192.168.1.20', routerExternalIp: '203.0.113.5', lastError: null },
  externalIp: '203.0.113.5',
  externalIpDetectedAt: new Date().toISOString(),
  cgnatDetected: false,
  directReachability: 'reachable',
  lastTestedAt: null,
  nodes: [
    {
      nodeId: 'owner',
      running: true,
      verdict: 'mapped',
      reason: null,
      tcp: { internalPort: 4001, externalPort: 4001, source: 'upnp', leaseExpiresAt: null, error: null },
      ws: { internalPort: 10001, externalPort: 10001, source: 'upnp', leaseExpiresAt: null, error: null },
      publicAddrs: ['/ip4/203.0.113.5/tcp/4001', '/ip4/203.0.113.5/tcp/10001/ws'],
    },
  ],
  ddns: {
    providerId: 'duckdns',
    hostname: 'foo.duckdns.org',
    externallyManaged: false,
    lastUpdateAt: null,
    lastUpdateOk: null,
    lastError: null,
  },
};

async function startStub(): Promise<StubServer> {
  const requests: StubServer['requests'] = [];
  let handler: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => {
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.setHeader('x-cadre-host', '0.0.0-stub');
    res.end(JSON.stringify(DEFAULT_STATUS));
  };

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({ method: req.method ?? '', url: req.url ?? '', body: Buffer.concat(chunks).toString('utf8') });
      handler(req, res);
    });
  });

  await new Promise<void>((resolveStart) => server.listen(0, '127.0.0.1', () => resolveStart()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    server,
    port,
    requests,
    setResponse: (h) => { handler = h; },
  };
}

function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [binPath, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('close', (code) => resolveRun({ code: code ?? -1, stdout, stderr }));
  });
}

let stub: StubServer;

beforeEach(async () => {
  if (!existsSync(binPath)) {
    throw new Error(`cadre-host bin not built at ${binPath}; run \`yarn build\` first`);
  }
  stub = await startStub();
});

afterEach(async () => {
  await new Promise<void>((resolveClose) => stub.server.close(() => resolveClose()));
});

describe('cadre-host nat status', () => {
  it('GETs /nat/status and renders the snapshot', async () => {
    const result = await runCli(['nat', 'status', '--port', String(stub.port)]);
    expect(result.code).toBe(0);
    expect(stub.requests).toHaveLength(1);
    expect(stub.requests[0]!.method).toBe('GET');
    expect(stub.requests[0]!.url).toBe('/nat/status');
    expect(result.stdout).toContain('reachable');
    expect(result.stdout).toContain('203.0.113.5');
    expect(result.stdout).toContain('owner: mapped');
    expect(result.stdout).toContain('foo.duckdns.org');
  });

  it('--json prints raw JSON', async () => {
    const result = await runCli(['nat', 'status', '--port', String(stub.port), '--json']);
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.directReachability).toBe('reachable');
  });

  it('exits 2 when cadre-host is unreachable', async () => {
    const port = stub.port;
    await new Promise<void>((resolveClose) => stub.server.close(() => resolveClose()));
    const result = await runCli(['nat', 'status', '--port', String(port)]);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/cadre-host start|Failed to reach/);
  });

  // gotchoices/sereus#85: with the configured port taken by another program, the
  // host binds elsewhere and the CLI reached nginx, printing its 404 page as
  // `cadre-host returned 404: …`. A reply with no marker header is now named as
  // another program's and exits 2, not 1.
  it('exits 2 and names the address when the reply is not from cadre-host', async () => {
    stub.setResponse((_req, res) => {
      res.statusCode = 404;
      res.setHeader('content-type', 'text/html');
      res.end('<html><head><title>404 Not Found</title></head><body>nginx</body></html>');
    });
    const result = await runCli(['nat', 'status', '--port', String(stub.port)]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(`http://127.0.0.1:${stub.port}`);
    expect(result.stderr).toMatch(/is not cadre-host/);
    // The old failure mode: the foreign body reported as a cadre-host error.
    expect(result.stderr).not.toMatch(/cadre-host returned 404/);
  });
});

describe('cadre-host nat test', () => {
  it('POSTs /nat/test', async () => {
    const result = await runCli(['nat', 'test', '--port', String(stub.port)]);
    expect(result.code).toBe(0);
    expect(stub.requests[0]!.method).toBe('POST');
    expect(stub.requests[0]!.url).toBe('/nat/test');
  });
});

describe('cadre-host nat ddns set', () => {
  it('PUTs /nat/ddns with provider + hostname + token', async () => {
    const result = await runCli([
      'nat', 'ddns', 'set', 'duckdns',
      '--hostname', 'foo.duckdns.org',
      '--token', 'TOK',
      '--port', String(stub.port),
    ]);
    expect(result.code).toBe(0);
    expect(stub.requests[0]!.method).toBe('PUT');
    expect(stub.requests[0]!.url).toBe('/nat/ddns');
    const body = JSON.parse(stub.requests[0]!.body);
    expect(body.providerId).toBe('duckdns');
    expect(body.hostname).toBe('foo.duckdns.org');
    expect(body.config).toEqual({ token: 'TOK' });
  });

  it('exits 1 when --hostname is missing', async () => {
    const result = await runCli([
      'nat', 'ddns', 'set', 'duckdns',
      '--token', 'TOK',
      '--port', String(stub.port),
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/--hostname/);
  });

  it('exits 1 when --token is missing on a non-TTY stdin', async () => {
    const result = await runCli([
      'nat', 'ddns', 'set', 'duckdns',
      '--hostname', 'foo.duckdns.org',
      '--port', String(stub.port),
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/--token/);
  });
});

describe('cadre-host nat ddns external', () => {
  it('PUTs /nat/settings with externallyManaged=true', async () => {
    const result = await runCli([
      'nat', 'ddns', 'external',
      '--hostname', 'mydomain.example.com',
      '--port', String(stub.port),
    ]);
    expect(result.code).toBe(0);
    expect(stub.requests[0]!.method).toBe('PUT');
    expect(stub.requests[0]!.url).toBe('/nat/settings');
    const body = JSON.parse(stub.requests[0]!.body);
    expect(body.ddns.hostname).toBe('mydomain.example.com');
    expect(body.ddns.externallyManaged).toBe(true);
  });
});

describe('cadre-host nat settings', () => {
  it('PUTs /nat/settings with --no-upnp', async () => {
    const result = await runCli([
      'nat', 'settings',
      '--no-upnp',
      '--port', String(stub.port),
    ]);
    expect(result.code).toBe(0);
    expect(stub.requests[0]!.url).toBe('/nat/settings');
    expect(JSON.parse(stub.requests[0]!.body)).toEqual({ upnpEnabled: false });
  });
});

describe('cadre-host nat forward', () => {
  it('PUTs a TLS proxy as typed and a cleared one as null, leaving other keys out', async () => {
    const result = await runCli([
      'nat', 'forward', 'owner',
      '--ws-tls', 'Node.example.org:443',
      '--clear-strand-tls',
      '--port', String(stub.port),
    ]);
    expect(result.code).toBe(0);
    expect(stub.requests[0]!.method).toBe('PUT');
    expect(stub.requests[0]!.url).toBe('/nat/nodes/owner/forward');
    expect(JSON.parse(stub.requests[0]!.body)).toEqual({ wsTls: 'Node.example.org:443', strandTls: null });
  });
});
