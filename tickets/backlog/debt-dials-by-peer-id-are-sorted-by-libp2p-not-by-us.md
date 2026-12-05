description: When two machines can only reach each other through a relay and no direct path between their networks exists, a reconnection can waste about 23 seconds trying an address that cannot work. The networking library decides which of a machine's addresses to try first whenever we hand it only the machine's name, and it prefers exactly the address that fails slowest.
architecture: docs/network/relay.md#direct-connections-over-webrtc
files: packages/cadre-core/src/peer-dial.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/peer-addr-book.ts, packages/cadre-core/src/strand-admission-protocol.ts, docs/network/relay.md
tradeoffs: Every place a dial is waited on today either dials address-by-address or is handed a filtered list, so this buys a class-level guarantee and the removal of workarounds rather than a user-visible fix; and the clean route needs an option added in a sibling repository (`@optimystic/db-p2p`), which this repo cannot change.
----

# One rule, applied in libp2p's sorter instead of in every list we write

## The rule and the two ways to hold it

`docs/network/relay.md` → "Direct connections over WebRTC" states a single rule: a dial whose result something waits for goes through the relay, and the WebRTC path is an extra attempted separately. A machine listening on `/webrtc` publishes two addresses per relay — the plain relayed one, and a WebRTC one signalled through the same relay — and where no direct path between the two networks exists the WebRTC one answers nothing for about 23 s. libp2p's own address sorter ranks that address *ahead* of the plain relayed one, because its relay matcher counts only an exact `p2p-circuit` as relayed and `/p2p-circuit/webrtc` is not one.

Two ways to hold the rule. Cadre-core holds it the first way today:

- **Per list.** Every list that reaches a dial is ordered, or has the WebRTC entries removed, before it gets there. That is `peer-dial.ts` (`directBeforeRelayed`, `webrtcLast`, `withoutWebrtcAddrs`), `peer-addr-book.ts` (`withoutWebrtcAddrsPerPeer`), and the call sites in `cadre-node.ts`, `strand-admission-protocol.ts` and `strand-formation-protocol.ts`.
- **At the seam.** Give the libp2p node one address sorter that applies the rule, and every dial it makes is ordered whether the caller passed addresses, a peer id, or nothing at all.

The first way cannot be complete, and the reason is not a missed call site: libp2p's identify replaces a peer's stored addresses with the set that peer publishes about itself, as soon as the two machines have connected. So whatever a list we wrote left out comes back, and from then on it is libp2p's sorter that chooses.

## What is measured

Both strand nodes of `webrtc-ice-failure-falls-back-to-relay` hold the *other* machine's `/p2p-circuit/webrtc` address in their address book moments after the strand becomes writable — immediately after a pass that deliberately wrote only the relayed one (ticket `a-strand-seed-dial-leaves-out-the-webrtc-address`, review pass; a temporary probe of each node's peer store, not kept).

What is **not** measured is a dial actually paying the 23 s from that stored address. Every dial cadre-core waits on today is either address-by-address (`dialPeerAddrs`) or handed a list it filtered, which is why the exposure is a latent one rather than a failing test. The paths that would pay it are the ones that dial by bare peer id below cadre-core: `@optimystic/db-p2p`'s cluster and repo stream paths, and FRET's maintenance dials.

## Why this is one ticket and not several

The three symptoms below are one site — whoever sorts a dial's addresses — and each is a workaround for the same missing guarantee:

- A strand node's address book is written WebRTC-free, which holds only until the two machines first connect (`cadre-node.ts` → `mergeStrandPeerAddrs`, `remergeStrandFretRecords`).
- The control node's once-per-start bootstrap dial carries an accepted-tradeoff note instead of a fix, because it dials by peer id and a stalled job there is joined by every later dial of the same machine (`cadre-node.ts` → `dialControlBootstrapPeers`).
- A cadre invitation ranks addresses per machine, so one machine's WebRTC address can stand ahead of the next machine's relayed one (`docs/network/relay.md` → "Limits and accepted tradeoffs").

## What the fix needs, and the part this repo does not own

libp2p takes `connectionManager.addressSorter`, a comparator that **replaces** its `defaultAddressSorter` for both a dial by peer id and a list dial. Cadre-core builds neither of its nodes directly: both come from `@optimystic/db-p2p`'s `createLibp2pNode`, which forwards `inboundUpgradeTimeout`, `dialTimeout` and `addressDialTimeout` from its own options but not a sorter. So the clean route needs that one option exposed upstream, in a repository this workspace treats as read-only (`tickets/rules/sibling-repos.md`).

An in-repo alternative exists and should be weighed rather than assumed: cadre-core already listens for `peer:identify` (`webrtc-upgrade.ts`), so it could re-write a peer's stored addresses after identify has replaced them. That fights identify on every push, leaves a window between the two, and would have to not starve the background WebRTC upgrade, which reads a connected peer's stored addresses on its catch-up pass.

A replacement sorter must also decide what happens to the ordering `defaultAddressSorter` provides today (public before private), which this repo has already found harmful in one case — `peer-dial.ts`'s module comment records a host whose only reachable address was sorted last.

## What a reader would want from it

- One statement that holds for every dial, whatever it was handed: a WebRTC address is tried only after the addresses that reach the same machine without ICE.
- The per-list filters kept only where they say something the sorter cannot — a joiner's admission proof, for instance, where an open relayed connection is not handed back while a WebRTC address is in the list.
- `docs/network/relay.md`'s "Dials by peer id cannot be ordered from here" and the three limits above retired, not reworded.
