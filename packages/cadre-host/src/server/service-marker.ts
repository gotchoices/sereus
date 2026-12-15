/**
 * The header that says a reply came from cadre-host.
 *
 * The management API binds a loopback port, and a loopback port is not reserved
 * to anyone: another program may already hold the configured one, in which case
 * `startListening` moves the host to the next free port and the other program
 * keeps answering at the address a client expected. Without a marker a client
 * reads that program's reply as cadre-host's and reports its 404 page as a
 * cadre-host error (gotchoices/sereus#85).
 *
 * So every reply carries `x-cadre-host: <version>`, and `bin/api-target.ts`
 * checks for its presence before reading a body. Presence, not value: an older or
 * newer host still matches, and the version is only there for the message a
 * client prints.
 *
 * One `onSend` hook covers the whole instance — the `/api/*` routes, the
 * hand-rolled static mount's 404 and the origin guard's 403 — on GET and HEAD
 * alike. The one reply it cannot reach is `GET /api/events`, which hijacks the
 * socket and writes its own head; `events/sse-route.ts` sets the header there.
 *
 * See docs/hosting/cadre-host-api.md → "Who may call it".
 */

import type { FastifyInstance } from 'fastify';

import { packageVersion } from '../package-version.js';

export const SERVICE_MARKER_HEADER = 'x-cadre-host';

export function registerServiceMarker(app: FastifyInstance): void {
  app.addHook('onSend', (_request, reply, payload, done) => {
    reply.header(SERVICE_MARKER_HEADER, packageVersion);
    done(null, payload);
  });
}
