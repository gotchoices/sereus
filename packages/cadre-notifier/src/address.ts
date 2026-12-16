/**
 * Where a notice may be sent. Any member of a party can name the address (a registration row, a
 * test request), and an always-on machine sends to it, so an address that reaches the machine's
 * own network would let a member use that machine against it: cadre-host's management API on
 * loopback, the home LAN, a cloud metadata service. Only `https` to a public host is sent to
 * (sereus `docs/cadre/notifier.md` → "Where a notice may go").
 *
 * Platform-neutral: this judges the URL and any IP literal in it. A machine that can resolve
 * names also judges what the name resolves to (`./node`).
 */

/** Why a notice may not go to `url`; undefined when it may. */
export type NoticeTargetProblem = 'unreadable' | 'not-https' | 'private-address';

export interface NoticeTarget {
	/** The host to send to, without brackets around an IPv6 literal. */
	hostname: string;
	/** Whether `hostname` is an IP literal (nothing to resolve). */
	literal: boolean;
}

/** The host `url` names when a notice may be sent there, or why not. */
export function noticeTarget(url: string): { ok: true; value: NoticeTarget } | { ok: false; problem: NoticeTargetProblem } {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		// Unparseable input is the answer here, not a fault: the caller reports it as `unreadable`.
		return { ok: false, problem: 'unreadable' };
	}
	if (parsed.protocol !== 'https:') return { ok: false, problem: 'not-https' };
	// The WHATWG parser has already turned every IPv4 spelling (`2130706433`, `0x7f.1`) into
	// dotted decimal and every IPv6 literal into its canonical bracketed form.
	const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
	if (host === 'localhost' || host.endsWith('.localhost')) return { ok: false, problem: 'private-address' };
	const hostname = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
	const literal = ipv4Bytes(hostname) !== null || ipv6Groups(hostname) !== null;
	if (literal && isPrivateAddress(hostname)) return { ok: false, problem: 'private-address' };
	return { ok: true, value: { hostname, literal } };
}

/**
 * Whether an IP address (dotted IPv4, or IPv6 in any textual form, zone allowed) is loopback,
 * private, link-local, CGNAT, unique-local or unspecified, directly or as an IPv4-mapped,
 * -compatible or NAT64 IPv6 address. Text that is not an address counts as private: the caller
 * refuses what it cannot judge.
 */
export function isPrivateAddress(address: string): boolean {
	const v4 = ipv4Bytes(address);
	if (v4) return privateV4(v4);
	const v6 = ipv6Groups(address);
	if (!v6) return true;
	return privateV6(v6);
}

function privateV4([a, b]: number[]): boolean {
	return a === 0 // "this network", including the unspecified address
		|| a === 10
		|| a === 127
		|| (a === 100 && b! >= 64 && b! <= 127)
		|| (a === 169 && b === 254)
		|| (a === 172 && b! >= 16 && b! <= 31)
		|| (a === 192 && b === 168);
}

function privateV6(g: number[]): boolean {
	const embedded = embeddedV4(g);
	if (embedded) return privateV4(embedded);
	return (g[0]! & 0xffc0) === 0xfe80 // link-local fe80::/10
		|| (g[0]! & 0xfe00) === 0xfc00; // unique-local fc00::/7
}

/**
 * The IPv4 address an IPv6 address carries in its last 32 bits, for the forms that reach it:
 * mapped (`::ffff:a.b.c.d`), compatible (`::a.b.c.d`, which also covers `::` and `::1`) and
 * NAT64 (`64:ff9b::a.b.c.d`).
 */
function embeddedV4(g: number[]): number[] | null {
	const zeroPrefix = (n: number) => g.slice(0, n).every((x) => x === 0);
	const mapped = zeroPrefix(5) && g[5] === 0xffff;
	const compatible = zeroPrefix(6);
	const nat64 = g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0);
	if (!mapped && !compatible && !nat64) return null;
	return [g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff];
}

/** Strict dotted-decimal IPv4 as four bytes, or null. */
function ipv4Bytes(text: string): number[] | null {
	const parts = text.split('.');
	if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p))) return null;
	const bytes = parts.map(Number);
	return bytes.every((b) => b <= 255) ? bytes : null;
}

/** IPv6 text (RFC 4291 section 2.2 forms, an optional `%zone` dropped) as eight 16-bit groups, or null. */
function ipv6Groups(text: string): number[] | null {
	const address = text.replace(/%.*$/, '');
	if (!address.includes(':')) return null;
	const halves = address.split('::');
	if (halves.length > 2) return null;
	const side = (s: string): number[] | null => {
		if (s === '') return [];
		const out: number[] = [];
		const parts = s.split(':');
		for (const [i, p] of parts.entries()) {
			if (i === parts.length - 1 && p.includes('.')) {
				const v4 = ipv4Bytes(p);
				if (!v4) return null;
				out.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!);
			} else if (/^[0-9a-f]{1,4}$/i.test(p)) {
				out.push(parseInt(p, 16));
			} else {
				return null;
			}
		}
		return out;
	};
	const head = side(halves[0]!);
	const tail = halves.length === 2 ? side(halves[1]!) : [];
	if (!head || !tail) return null;
	if (halves.length === 1) return head.length === 8 ? head : null;
	const fill = 8 - head.length - tail.length;
	return fill >= 1 ? [...head, ...new Array<number>(fill).fill(0), ...tail] : null;
}
