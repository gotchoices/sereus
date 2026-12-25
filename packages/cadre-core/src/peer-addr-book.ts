/**
 * Merging verified cadre addresses into a libp2p node's **address book** (its
 * peerStore), so that every layer below cadre-core which dials by bare peer id
 * — Optimystic's cluster client, repo client, FRET ping/announce, all funnelling
 * into `libp2p.dialProtocol(peerId, …)` — has an address to use for a sibling
 * whose connection has dropped, instead of failing with `NoValidAddressesError`
 * until the reconcile pass the drop starts re-dials it.
 *
 * Shared by the control-cohort reconcile pass and the strand one (both in
 * `CadreNode`): each resolves a peer's addresses its own way and then needs
 * exactly this write.
 *
 * Two exports, in the order a caller uses them: {@link groupAddrsByPeerId} turns
 * a flat address list into per-peer groups (the strand path starts from the
 * peer-agnostic union the strand-addr RPC returns), and {@link mergePeerAddrs}
 * writes one peer's group.
 *
 * {@link dialTargetsFor} is here for the same reason the grouping is: it is the other place a
 * flat address list becomes something to dial, and the control protocols that ask a named
 * sibling something must agree on the order they try a peer id and its addresses in.
 * {@link withoutWebrtcAddrsPerPeer} is here for that reason as well: it is `peer-dial.ts`'s
 * per-machine WebRTC rule asked of a flat list, which needs this module's attribution to know
 * which entries belong to the same machine.
 */

import debug from 'debug';
import { peerIdFromString } from '@libp2p/peer-id';
import type { PeerId, PeerStore } from '@libp2p/interface';
import { multiaddr, CODE_P2P, CODE_P2P_CIRCUIT, type Multiaddr } from '@multiformats/multiaddr';
import { addrKind } from './peer-dial.js';

const log = debug('sereus:cadre:peer-addr-book');

/** Outcome of one address-book merge, for logging and tests. */
export type MergeAddrsResult = 'merged' | 'skipped' | 'failed';

/**
 * The slice of a libp2p node {@link mergePeerAddrs} touches. Structurally
 * satisfied by `Libp2p`; narrow so a caller (or a test) can pass a bare
 * peerStore holder.
 */
export interface PeerAddrBookHost {
  peerStore: PeerStore;
}

/**
 * Write `addrs` into `host`'s address book for `peerId`, best-effort. `peerId`
 * may be the string form callers hold (a `CadrePeer.PeerId` column, a strand-addr
 * RPC result); parsing it is part of the best-effort contract below, so no caller
 * has to wrap this in a second try/catch of its own.
 *
 * - **Empty `addrs` writes nothing** and reports `'skipped'`. That is how a
 *   revoked / stale / untrusted peer's existing entry is allowed to age out on
 *   its own: the caller resolves `[]` for it, and nothing here refreshes it.
 * - Otherwise the addresses are merged into the entry (`'merged'`), which keeps
 *   its protocols, metadata, tags and peer-record envelope.
 * - Any throw (unparsable peer id, datastore failure, a peerStore double without
 *   `merge`) is logged and folded to `'failed'`. Callers are best-effort loops:
 *   an address-book failure must never abort a reconcile pass.
 *
 * The store hides an address one hour (`MAX_ADDRESS_AGE`) after it was first
 * observed, and a merge before then does not extend that. The first merge after it
 * stores the address as new, so an address is hidden for at most the time between
 * two of the caller's passes. That needs `@libp2p/peer-store` 12.0.37 or later: an
 * older store keeps the original timestamp, and the address never comes back. The
 * `libp2p` floor this package declares guarantees it, and so does the
 * `@optimystic/db-p2p` floor, whose own `libp2p` is the one a cadre node runs.
 *
 * NOTE: raising the store's own `maxAddressAge` (libp2p forwards `init.peerStore`
 * straight into `persistentPeerStore`) would close that gap, and is deliberately
 * NOT done: expiry is load-bearing here. Only *verified* addresses come through this
 * helper, and the design relies on everything else — the cold-start seed entries,
 * identify-learned addresses — still ageing out on the stock schedule. A global age
 * bump would keep those alive too.
 */
export async function mergePeerAddrs(
  host: PeerAddrBookHost,
  peerId: PeerId | string,
  addrs: Multiaddr[]
): Promise<MergeAddrsResult> {
  if (addrs.length === 0) {
    return 'skipped';
  }
  try {
    const id = typeof peerId === 'string' ? peerIdFromString(peerId) : peerId;
    await host.peerStore.merge(id, { multiaddrs: addrs });
    return 'merged';
  } catch (error) {
    log('mergePeerAddrs: address-book write for %s failed: %o', peerId.toString(), error);
    return 'failed';
  }
}

/**
 * Group multiaddr strings by the peer id in their final `/p2p/` component — the
 * attribution step between a flat, peer-agnostic address list and the per-peer
 * writes {@link mergePeerAddrs} takes.
 *
 * The **last** `/p2p/` component is the addressed peer, not the first: a relayed
 * address (`…/p2p/<relay>/p2p-circuit/p2p/<dst>`) names the relay first and the
 * destination last, while a direct address (`…/tcp/…/p2p/<dst>`) names only the
 * destination. Taking the last therefore attributes both shapes to the peer the
 * address actually reaches.
 *
 * Three shapes are dropped rather than attributed, because none of them names a
 * peer the address reaches: one that does not parse, one carrying no `/p2p/`
 * component at all (a peer advertising a bare listen addr), and one whose
 * `p2p-circuit` comes AFTER its last `/p2p/` (`…/p2p/<relay>/p2p-circuit`) — that
 * last one is a relay hop with the destination missing, so its trailing peer id
 * is the RELAY's and filing it under the relay would claim the relay is reachable
 * at a circuit leading nowhere. Duplicates collapse within a group. Insertion
 * order is preserved, both between groups and inside one.
 */
export function groupAddrsByPeerId(addrs: string[]): Map<string, Multiaddr[]> {
  const groups = new Map<string, Multiaddr[]>();
  const seen = new Set<string>();
  for (const addr of addrs) {
    const attributed = attributeAddr(addr, 'groupAddrsByPeerId');
    if (!attributed) {
      continue;
    }
    const key = `${attributed.peerId}\n${addr}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const group = groups.get(attributed.peerId);
    if (group) {
      group.push(attributed.multiaddr);
    } else {
      groups.set(attributed.peerId, [attributed.multiaddr]);
    }
  }
  return groups;
}

/**
 * Parse one address and pull out the peer id it addresses (its last `/p2p/`
 * value); null when the address is unparsable or names no destination. Every case
 * is logged at the same level — an unattributable address is a sibling telling us
 * something we cannot use, which is worth seeing but never worth throwing over.
 * `caller` names the asking function in those logs, because the two callers do
 * opposite things with a null: one drops the entry, one passes it through.
 */
function attributeAddr(addr: string, caller: string): { peerId: string; multiaddr: Multiaddr } | null {
  let parsed: Multiaddr;
  try {
    parsed = multiaddr(addr);
  } catch (error) {
    log('%s: unparsable addr %s: %o', caller, addr, error);
    return null;
  }
  const peerId = lastAddressedPeerId(parsed);
  if (peerId === null) {
    log('%s: addr naming no destination peer: %s', caller, addr);
    return null;
  }
  return { peerId, multiaddr: parsed };
}

/**
 * The peer id a parsed address reaches: its last `/p2p/` value, or null when it
 * has none — or when a `p2p-circuit` sits after it, which makes that value the
 * relay's rather than a destination's (see {@link groupAddrsByPeerId}). Walking
 * backwards, meeting the circuit first is exactly that case.
 */
function lastAddressedPeerId(parsed: Multiaddr): string | null {
  const components = parsed.getComponents();
  for (let i = components.length - 1; i >= 0; i--) {
    const component = components[i];
    if (component.code === CODE_P2P_CIRCUIT) {
      return null;
    }
    if (component.code === CODE_P2P && component.value) {
      return component.value;
    }
  }
  return null;
}

/**
 * `addrs` without the entries that need a WebRTC session after the relay hop (`peer-dial.ts` →
 * `addrKind`), applied PER PEER: an entry is dropped only when the peer it addresses has another
 * entry that reaches it without ICE, so a machine reachable over WebRTC and nothing else keeps
 * its addresses and stays dialable.
 *
 * `peer-dial.ts` → `withoutWebrtcAddrs` is the same rule over ONE machine's addresses and carries
 * the whole argument for it. This is the shape for a flat, peer-agnostic list — a strand cohort
 * seed, the union a strand-addr RPC returns — where several machines are mixed together, so the
 * keep-them-if-they-are-all-there-is half of the rule has to be asked per machine rather than
 * over the list.
 *
 * Strings in, strings out, in the order given: these lists are handed on to consumers that parse
 * them themselves (`@libp2p/bootstrap` through a strand node's `bootstrapNodes`, the redial loop's
 * seed), so an entry this cannot attribute — unparsable, or naming no destination peer — is passed
 * through untouched rather than silently dropped. {@link groupAddrsByPeerId} is where those are
 * dropped, because a per-peer write is what follows it.
 */
export function withoutWebrtcAddrsPerPeer(addrs: readonly string[], label: string): string[] {
  const entries = addrs.map((addr) => {
    const attributed = attributeAddr(addr, 'withoutWebrtcAddrsPerPeer');
    return attributed === null
      ? { addr, peerId: null, needsIce: false }
      : { addr, peerId: attributed.peerId, needsIce: addrKind(attributed.multiaddr) === 'webrtc' };
  });
  const reachedWithoutIce = new Set(entries.filter((entry) => !entry.needsIce).map((entry) => entry.peerId));
  const kept = entries.filter((entry) => !(entry.needsIce && reachedWithoutIce.has(entry.peerId)));
  if (kept.length < entries.length) {
    log('%s: leaving out %d WebRTC address(es); a relayed address is what a dial of those peers waits on',
      label, entries.length - kept.length);
  }
  return kept.map((entry) => entry.addr);
}

/**
 * A peer as the control protocols address it: its id, and optionally the addresses a caller
 * already resolved for it. Structurally satisfied by each protocol's own peer type.
 */
export interface DialablePeer {
  peerId: string;
  addrs?: Multiaddr[];
}

/**
 * The dial targets for one peer, in the order a control protocol should try them: the peer id
 * first, then the explicit addresses.
 *
 * Dialing by peer id lets libp2p reuse an already-open connection, which is the common case
 * for a co-cadre machine; the explicit addresses are the fallback for one that is not
 * connected. An unparsable peer id is skipped rather than throwing, so a caller that holds
 * addresses for it still reaches it.
 *
 * Shared by every one-frame control protocol that asks a named sibling something
 * (`strand-addr-protocol.ts`, `formation-readiness-protocol.ts`): the "reuse the open
 * connection, else the resolved addresses" policy is one decision, not one per protocol.
 */
export function dialTargetsFor(peer: DialablePeer): Array<PeerId | Multiaddr> {
  const targets: Array<PeerId | Multiaddr> = [];
  try {
    targets.push(peerIdFromString(peer.peerId));
  } catch (error) {
    log('dialTargetsFor: unparsable peer id %s, falling back to addrs: %o', peer.peerId, error);
  }
  if (peer.addrs) {
    targets.push(...peer.addrs);
  }
  return targets;
}

/** Short label for a dial target (peer id or multiaddr), for a log line or a failure list. */
export function describeDialTarget(target: PeerId | Multiaddr): string {
  return target.toString();
}

/**
 * The peerStore strips a trailing `/p2p/<peerId>` from every address it stores
 * whose LAST component is that id (`dedupe-addresses.js` → `stripPeerId`), so no
 * address round-trips with its suffix: a direct one is stored bare, and a relayed
 * one keeps only the hop up to its `p2p-circuit`. Comparing and de-duplicating on
 * this suffix-stripped form is therefore what matches what the store holds.
 * `CadreNode.claimNode` compares a QR code's addresses with a connection's remote
 * address on it for the same reason.
 */
export function addrKey(addr: string, peerId: PeerId): string {
  const suffix = `/p2p/${peerId.toString()}`;
  return addr.endsWith(suffix) ? addr.slice(0, -suffix.length) : addr;
}
