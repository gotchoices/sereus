/**
 * The node side of where a notice may go (`../address.ts`): a host name is refused when any
 * address it resolves to is private, so a public-looking name pointed at loopback or the LAN
 * cannot reach this machine's own network.
 */
import { lookup } from 'node:dns/promises';
import { isPrivateAddress } from '../address.js';

/**
 * Why notices may not go to `hostname` (it resolves to a private address, or to none), or
 * undefined when every address it resolves to is public.
 *
 * NOTE: time of check is not time of use. `fetch` resolves the name again, and a name whose
 * records change between the two (DNS rebinding, short TTLs) can still land on a private
 * address. Closing that needs the request pinned to the checked address, which `fetch` offers no
 * portable way to do; accepted for now (sereus `docs/cadre/notifier.md` → "Limits and accepted
 * tradeoffs").
 */
export async function privateResolution(hostname: string, signal: AbortSignal): Promise<string | undefined> {
	if (signal.aborted) return 'the send was stopped';
	// A name that does not resolve throws: the send fails as unreachable and is tried again later.
	const addresses = await lookup(hostname, { all: true, verbatim: true });
	const inside = addresses.find((a) => isPrivateAddress(a.address));
	if (inside) return `${hostname} resolves to a private address (${inside.address})`;
	if (!addresses.length) return `${hostname} resolved to no address`;
	return undefined;
}
