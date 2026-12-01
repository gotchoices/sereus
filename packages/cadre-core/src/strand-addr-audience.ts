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
import { classifyDialAddress, type DialAddressKind } from './node-claim-payload.js';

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
	/** The addresses this audience may be told, in the order they were given. */
	readonly addrs: string[];
	/** One `<addr> (<kind>)` line per withheld address; empty when nothing was withheld. */
	readonly withheld: readonly string[];
}

/**
 * The audience for another party's machine that reached this node at `remoteAddr` — the
 * `remoteAddr` of the libp2p connection its formation request arrived over. `undefined` for a
 * caller that has no connection to read, which counts as no evidence of a shared network.
 */
export function otherPartyAudience(remoteAddr: string | undefined): StrandAddrAudience {
	return { party: 'other', reachedFrom: reachOf(remoteAddr) };
}

/**
 * Of `addrs` — one strand node's own advertised addresses — the ones `audience` may be told.
 * Order is preserved, so a relayed-first ordering survives.
 *
 * An `own` audience is told all of them. Across a party boundary:
 *
 * - a `public` or `name` address always crosses: that is what a machine elsewhere can dial;
 * - a `relay` or `webrtc` address always crosses: its host is the relay's, reachable to whoever
 *   holds a reservation path to it, and the recipient dials the destination through it;
 * - a `private` address crosses only when the recipient reached this node from loopback or from
 *   a private host, which is the evidence that the two machines share a network;
 * - a `loopback` address crosses only when the recipient reached this node from loopback, which
 *   means it is running on this machine. From anywhere else it names the recipient's own
 *   loopback and is never dialable;
 * - an address the classifier cannot place (unparsable, the unspecified address, a transport it
 *   does not know) is withheld rather than guessed about.
 */
export function strandAddrsForAudience(addrs: readonly string[], audience: StrandAddrAudience): StrandAddrSelection {
	if (audience.party === 'own') {
		return { addrs: [...addrs], withheld: [] };
	}
	const kept: string[] = [];
	const withheld: string[] = [];
	for (const addr of addrs) {
		const kind = classifyDialAddress(addr, { includeTcp: true });
		if (crossesPartyBoundary(kind, audience.reachedFrom)) {
			kept.push(addr);
		} else {
			withheld.push(`${addr} (${kind ?? 'unclassifiable'})`);
		}
	}
	return { addrs: kept, withheld };
}

/** One address's verdict for {@link strandAddrsForAudience}. */
function crossesPartyBoundary(kind: DialAddressKind | undefined, reachedFrom: StrandAddrReach): boolean {
	switch (kind) {
		case 'name':
		case 'public':
		case 'relay':
		case 'webrtc':
			return true;
		case 'private':
			return reachedFrom !== 'elsewhere';
		case 'loopback':
			return reachedFrom === 'loopback';
		default:
			// NOTE: an address whose transport the classifier does not place never crosses. It
			// places tcp, ws/wss, a relay hop and webrtc, which is every transport a strand node
			// listens on today; add one to that listen set and `classifyComponents` in
			// `node-claim-payload.ts` has to learn its host component, or its addresses silently
			// stop reaching other parties.
			return false;
	}
}

/**
 * What `remoteAddr` says about where the peer that dialed in is.
 *
 * A relayed address (`/p2p-circuit`) carries the RELAY's host, not the peer's, so by itself it is
 * no evidence at all. It is read as evidence only when the relay hop's OWN host is loopback or
 * private: such a relay cannot be reached from off that network, so both ends are on it. This is
 * what keeps a local test relay local and a public relay public — a joiner behind a public relay
 * is told only public and relayed addresses even when it happens to share a network with this
 * machine, which is the safe direction to be wrong in.
 */
function reachOf(remoteAddr: string | undefined): StrandAddrReach {
	if (remoteAddr === undefined) {
		return 'elsewhere';
	}
	const kind = classifyDialAddress(remoteAddr, { includeTcp: true });
	if (kind === 'relay' || kind === 'webrtc') {
		return reachOf(relayHopOf(remoteAddr));
	}
	return kind === 'loopback' || kind === 'private' ? kind : 'elsewhere';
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
