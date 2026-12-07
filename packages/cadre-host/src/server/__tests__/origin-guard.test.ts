import Fastify from 'fastify';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { registerOriginGuard } from '../origin-guard.js';

describe('origin guard', () => {
  let app: ReturnType<typeof Fastify>;

  beforeEach(async () => {
    app = Fastify();
    registerOriginGuard(app);
    app.get('/ping', async () => ({ ok: true, data: { pong: true } }));
  });

  afterEach(async () => {
    await app.close();
  });

  it('accepts 127.0.0.1:<port>', async () => {
    const res = await app.inject({ method: 'GET', url: '/ping', headers: { host: '127.0.0.1:8765' } });
    expect(res.statusCode).toBe(200);
  });

  it('accepts localhost:<port>', async () => {
    const res = await app.inject({ method: 'GET', url: '/ping', headers: { host: 'localhost:8765' } });
    expect(res.statusCode).toBe(200);
  });

  it('accepts case-insensitive localhost', async () => {
    const res = await app.inject({ method: 'GET', url: '/ping', headers: { host: 'LOCALHOST:8765' } });
    expect(res.statusCode).toBe(200);
  });

  it('rejects mismatched host', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/ping',
      headers: { host: 'evil.example.com' },
    });
    expect(res.statusCode).toBe(403);
    const body = res.json() as { ok: boolean; error: { code: string } };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe('forbidden_origin');
  });

  it('accepts a loopback host on another port (an SSH forward)', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/ping',
      headers: { host: '127.0.0.1:9999', origin: 'http://127.0.0.1:9999' },
    });
    expect(res.statusCode).toBe(200);
  });

  it('accepts [::1] with a port', async () => {
    const res = await app.inject({ method: 'GET', url: '/ping', headers: { host: '[::1]:8766' } });
    expect(res.statusCode).toBe(200);
  });

  it('rejects a loopback host with an invalid port', async () => {
    for (const host of ['127.0.0.1:', '127.0.0.1:0', '127.0.0.1:65536', '127.0.0.1:80x', 'localhost.evil.com:8765']) {
      const res = await app.inject({ method: 'GET', url: '/ping', headers: { host } });
      expect(res.statusCode, host).toBe(403);
    }
  });

  it('rejects an Origin on another loopback port (a different local site)', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/ping',
      headers: { host: '127.0.0.1:8765', origin: 'http://127.0.0.1:3000' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('accepts request with matching Origin', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/ping',
      headers: { host: '127.0.0.1:8765', origin: 'http://127.0.0.1:8765' },
    });
    expect(res.statusCode).toBe(200);
  });

  it('rejects request with mismatched Origin', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/ping',
      headers: { host: '127.0.0.1:8765', origin: 'http://evil.example.com' },
    });
    expect(res.statusCode).toBe(403);
  });
});
