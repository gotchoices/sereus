/**
 * A TLS front as an operator writes it: the `name:port` a reverse proxy answers `wss://` on
 * for one of a node's plain WebSocket ports (`docs/hosting/cadre-host-nat.md` → "Ports
 * reached through a TLS front").
 *
 * One string in `nat.json`, the management API and the status, and this is its only parser.
 * Nothing here is Node-only, so the CLI and the web page can use it too.
 */

import { isDnsHostname } from './address-resolver.js';
import type { TlsFrontKey } from './types.js';

export const TLS_FRONT_KEYS: ReadonlyArray<TlsFrontKey> = ['wsTls', 'strandTls'];

/** What a front must be, as every refusal of one words it. */
export const TLS_FRONT_SHAPE = 'a DNS name and a port, such as node.example.org:443';

export interface TlsFront {
  /** Lower-cased DNS name. */
  name: string;
  port: number;
}

/** `value` as a front, or null when it is not one. The port is required: there is no default. */
export function parseTlsFront(value: unknown): TlsFront | null {
  if (typeof value !== 'string') return null;
  const m = /^([^:]+):([1-9]\d{0,4})$/.exec(value.trim());
  if (!m) return null;
  const name = m[1]!.toLowerCase();
  const port = Number(m[2]);
  if (port > 65535 || !isDnsHostname(name) || endsInNumber(name)) return null;
  return { name, port };
}

/** The one stored and reported spelling, so that equal fronts are equal strings. */
export function formatTlsFront(front: TlsFront): string {
  return `${front.name}:${front.port}`;
}

/**
 * Whether the last label is all digits. A browser reads such a host as an IPv4 address, and
 * `isDnsHostname` accepts it; a certificate names a DNS name, so a front must be one.
 */
function endsInNumber(name: string): boolean {
  return /(?:^|\.)\d+$/.test(name);
}
