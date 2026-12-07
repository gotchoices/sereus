/**
 * Origin guard — defeats DNS-rebind attacks against the loopback listener.
 *
 * The listener is bound to 127.0.0.1 only, but a malicious page on
 * `evil.example.com` can still resolve its own hostname to 127.0.0.1 and
 * speak HTTP to us. We mitigate by requiring that:
 *   - `Host` is `127.0.0.1`, `localhost` or `[::1]` (case-insensitive), with
 *     any port or none,
 *   - `Origin` (when present) is that same host and port, so only a page
 *     served through this `Host` can call the API.
 *
 * The port is not checked against the bound port: a rebinding page cannot
 * forge `Host`, and accepting any port lets an SSH forward use whatever local
 * port is free.
 *
 * Forbidden requests return 403 with the standard error envelope.
 *
 * See docs/hosting/cadre-host.md → "Binding and origin policy".
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

export interface OriginGuardOptions {
  /** Allow these additional hosts (test harnesses, integrations). */
  extraAllowedHosts?: ReadonlyArray<string>;
}

const ALLOWED_HOSTNAMES = ['127.0.0.1', 'localhost', '[::1]', '::1'] as const;

export function registerOriginGuard(app: FastifyInstance, opts: OriginGuardOptions = {}): void {
  const extras = new Set((opts.extraAllowedHosts ?? []).map((e) => e.toLowerCase()));

  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    const hostHeader = (request.headers.host ?? '').toLowerCase();
    if (!isLoopbackHost(hostHeader) && !extras.has(hostHeader)) {
      return forbid(reply, `Host header "${request.headers.host ?? ''}" is not allowed`);
    }
    const origin = request.headers.origin;
    if (typeof origin === 'string' && origin.length > 0 && !isAllowedOrigin(origin.toLowerCase(), hostHeader, extras)) {
      return forbid(reply, `Origin "${origin}" is not allowed`);
    }
    return undefined;
  });
}

/** A loopback hostname, alone or with a port 1–65535. */
function isLoopbackHost(hostHeader: string): boolean {
  return ALLOWED_HOSTNAMES.some(
    (name) => hostHeader === name || (hostHeader.startsWith(`${name}:`) && isPort(hostHeader.slice(name.length + 1))),
  );
}

function isPort(text: string): boolean {
  return /^[0-9]{1,5}$/.test(text) && Number(text) >= 1 && Number(text) <= 65535;
}

/** Same origin as the request's `Host`, or a configured extra. */
function isAllowedOrigin(origin: string, hostHeader: string, extras: ReadonlySet<string>): boolean {
  return origin === `http://${hostHeader}` || origin === `https://${hostHeader}` || extras.has(origin);
}

function forbid(reply: FastifyReply, message: string): FastifyReply {
  return reply.code(403).send({ ok: false, error: { code: 'forbidden_origin', message } });
}
