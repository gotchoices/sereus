/**
 * Who a strand node's own addresses are being told to, and which of them may cross.
 *
 * `CadreNode.getStrandMultiaddrs` serves two consumers with very different audiences. The
 * strand-address RPC (`strand-addr-protocol.ts`) answers the party's OWN other machines, often
 * on the same network, so a private address is exactly right there. A formation result's
 * `strandAddrs` (`strand-formation-protocol.ts`) goes to a machine in ANOTHER party, anywhere on
 * the internet. libp2p advertises loopback and every private interface on sight, so the list a
 * node holds is dominated by addresses only its own network can reach, and `/ip4/127.0.0.1/…`
 * sent across a party boundary names the recipient's own loopback rather than the sender.
 *
 * This module is the audience rule, pure so it can be read and tested on its own. It reuses
 * `node-claim-payload.ts`'s classifier rather than restating it, so "where could this address be
 * dialed from" has ONE answer in the package; that module applies the analogous rule to a phone
 * claiming a node. `docs/network/strand-addressing.md` → "Another party's nodes: addresses
 * carried by formation" is the rule it serves.
 */
import { multiaddr } from '@multiformats/multiaddr';
import { classifyDialAddress } from './node-claim-payload.js';

/**
 * Where another party's machine reached this node from, as far as the remote address of its
 * connection shows: this very machine, a network this machine is also on, or anywhere else
 * (which includes an address that says nothing either way).
 */
export type StrandAddrReach = 'loopback' | 'private' | 'elsewhere';

/**
 * Who is being told a strand node's addresses. Stated wherever that list is produced, so nothing
 * gets the cross-party answer by forgetting to ask which audience it is.
 *
 * - `own` — the party's own other machines, over the membership-gated strand-address RPC. Every
 *   address passes: a sibling on the same network needs exactly the private ones.
 * - `other` — a machine in another party, over a formation result. What crosses depends on
 *   `reachedFrom`; see {@link strandAddrsForAudience}.
 */
export type StrandAddrAudience =
	| { readonly party: 'own' }
	| { readonly party: 'other'; readonly reachedFrom: StrandAddrReach };

/** The party's own other machines. A constant, so the RPC's audience is fixed by its type. */
export const OWN_PARTY_AUDIENCE: StrandAddrAudience = { party: 'own' };

/** What {@link strandAddrsForAudience} kept, and what it withheld, so the caller can log it. */
export interface StrandAddrSelection {
	/** The addresses this audience may be told, in the order {@link strandAddrsForAudience} gives. */
	readonly addrs: string[];
	/** One `<addr> (<how widely it can be dialed>)` line per withheld address; empty when none was. */
	readonly withheld: readonly string[];
}

/**
 * The audience for another party's machine that reached this node at `remoteAddr` — the
 * `remoteAddr` of the libp2p connection its formation request arrived over. `undefined` for a
 * caller that has no connection to read, which counts as no evidence of a shared network.
 *
 * NOTE: accepted tradeoff — a joiner arriving through a TLS proxy shows the proxy's address,
 * usually loopback or on the LAN, so it is read as sharing this machine's network and told the
 * private addresses too. That costs a remote joiner a few failed dials and discloses LAN addresses
 * to someone holding a valid invitation. Reading every such connection as remote was declined: it
 * would hide the LAN address from a joiner who really is on the network, who could then fail to
 * connect where the router has no hairpin routing. Revisit if a proxy's connections can be told
 * apart from local ones.
 */
export function otherPartyAudience(remoteAddr: string | undefined): StrandAddrAudience {
	return { party: 'other', reachedFrom: reachOf(remoteAddr) };
}

/**
 * Of `addrs` — one strand node's own advertised addresses — the ones `audience` may be told.
 *
 * An `own` audience is told all of them, in the order given. For another party the addresses
 * dialable from anywhere come first, each group keeping its given order, because the result is
 * then cut to a fixed length (`MAX_STRAND_ADDRS` in `strand-formation-protocol.ts`) and a machine
 * with many interfaces would otherwise lose the ones a remote joiner needs. Across a party
 * boundary an address crosses only when the recipient is somewhere that address can be dialed
 * from ({@link dialReachOf}):
 *
 * - one dialable from anywhere always crosses: that is what a machine elsewhere can reach;
 * - one dialable only on the network it names crosses when the recipient reached this node from
 *   loopback or from a private host, which is the evidence that the two machines share a network;
 * - one dialable only on this machine crosses only when the recipient reached this node from
 *   loopback, which means it is running here. From anywhere else it names the recipient's own
 *   loopback and is never dialable;
 * - one this rule cannot place is withheld rather than guessed about.
 */
export function strandAddrsForAudience(addrs: readonly string[], audience: StrandAddrAudience): StrandAddrSelection {
	if (audience.party === 'own') {
		return { addrs: [...addrs], withheld: [] };
	}
	const fromAnywhere: string[] = [];
	const nearby: string[] = [];
	const withheld: string[] = [];
	for (const addr of addrs) {
		const reach = dialReachOf(addr);
		if (crossesPartyBoundary(reach, audience.reachedFrom)) {
			(reach === 'anywhere' ? fromAnywhere : nearby).push(addr);
		} else {
			withheld.push(`${addr} (${reach})`);
		}
	}
	return { addrs: [...fromAnywhere, ...nearby], withheld };
}

/** One address's verdict for {@link strandAddrsForAudience}. */
function crossesPartyBoundary(reach: DialReach, reachedFrom: StrandAddrReach): boolean {
	switch (reach) {
		case 'anywhere':
			return true;
		case 'shared-network':
			return reachedFrom !== 'elsewhere';
		case 'this-machine':
			return reachedFrom === 'loopback';
		case 'nowhere':
			return false;
	}
}

/**
 * How widely an address can be dialed: from anywhere on the internet, only from a machine on the
 * network it names, only from the machine it names, or not at all.
 */
type DialReach = 'anywhere' | 'shared-network' | 'this-machine' | 'nowhere';

/**
 * How widely `addr` can be dialed. Asked of this node's own addresses to decide which of them may
 * cross a party boundary, and of a peer's own address to decide how far away that peer is — one
 * reachable only from this machine names a peer running on it.
 *
 * A relayed or WebRTC address (`/p2p-circuit`) names the RELAY's host, not the destination's, so
 * it reaches exactly as widely as its relay hop does: a circuit through a public relay is dialable
 * from anywhere, one through `127.0.0.1` only from the machine running that relay. Reading the hop
 * is what keeps a local test relay local and a public relay public, and a multi-hop circuit
 * resolves by recursion on a strictly shorter prefix.
 *
 * NOTE: an address whose transport the classifier cannot place counts as `nowhere`, so it never
 * crosses a party boundary. It places tcp, ws/wss, a relay hop and webrtc, which is every
 * transport a strand node listens on today; add one to that listen set and `classifyComponents`
 * in `node-claim-payload.ts` has to learn its host component, or that transport's addresses
 * silently stop reaching other parties.
 */
function dialReachOf(addr: string | undefined): DialReach {
	if (addr === undefined) {
		return 'nowhere';
	}
	switch (classifyDialAddress(addr, { includeTcp: true })) {
		case 'name':
		case 'public':
			return 'anywhere';
		case 'relay':
		case 'webrtc':
			return dialReachOf(relayHopOf(addr));
		case 'private':
			return 'shared-network';
		case 'loopback':
			return 'this-machine';
		default:
			return 'nowhere';
	}
}

/**
 * What `remoteAddr` says about where the peer that dialed in is, which is {@link dialReachOf} of
 * that address: a peer at an address only this machine could dial is on this machine, one at an
 * address only a shared network could dial is on that network, and anything wider — or anything
 * the rule cannot place, a caller with no connection to read included — is no evidence at all.
 *
 * So a joiner behind a public relay is told only the addresses dialable from anywhere, even when
 * it happens to share a network with this machine, which is the safe direction to be wrong in.
 */
function reachOf(remoteAddr: string | undefined): StrandAddrReach {
	switch (dialReachOf(remoteAddr)) {
		case 'this-machine':
			return 'loopback';
		case 'shared-network':
			return 'private';
		default:
			return 'elsewhere';
	}
}

/**
 * The direct address of the last relay hop in `addr` — the prefix before `/p2p-circuit`, which is
 * the only part of a relayed address that names a host. `undefined` when `addr` does not parse or
 * ends at a bare `/p2p-circuit` naming no relay. Not {@link classifyDialAddress}'s business: it
 * classifies a whole address, and the question here is about one leg of it.
 */
function relayHopOf(addr: string): string | undefined {
	try {
		const hop = multiaddr(addr).decapsulate('/p2p-circuit');
		// A bare `/p2p-circuit` decapsulates to the empty multiaddr, which stringifies to "/".
		return hop.getComponents().length > 0 ? hop.toString() : undefined;
	} catch {
		return undefined;
	}
}
