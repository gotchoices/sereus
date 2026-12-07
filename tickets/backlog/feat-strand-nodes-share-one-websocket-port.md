description: Every shared workspace a machine serves needs a port of its own opened on the router, so a machine serving many workspaces fills a home router's table. One port for the whole machine would work, and has been proved to work, but every program that connects to a workspace would have to be taught the new address shape first.
architecture: docs/network/strand-addressing.md#where-the-port-comes-from
files: packages/cadre-core/src/node-default-transports.ts, packages/cadre-core/src/edge-node/edge-node.ts, packages/cadre-core/src/strand-port-block.ts, packages/reference-app-rn/src/cadre-phone.ts, packages/reference-app-web/src/lib/web-edge-platform.ts, packages/integration-tests/src/harness/node-fixtures.ts, packages/integration-tests/src/harness/dedicated-relay.ts
tradeoffs: It replaces a configuration problem (open more ports) with a connection problem (a node built with the standard WebSocket transport silently cannot dial a shared-port address), in the subsystem that is hardest to debug — and the port ceiling it removes is one most deployments never reach.
----

# One shared WebSocket port per machine, routed by path

Researched by the plan ticket `strand-nodes-share-one-websocket-port` (from the plan of `hosted-strand-nodes-reachable-at-a-stable-external-address`, issue #80) on 2026-12-07, against the versions then installed: `@libp2p/websockets` 10.1.21, `@multiformats/multiaddr-matcher` 3.0.2, `libp2p` 3.3.11.

**It works.** The mechanism was built and run, not reasoned about. What stops it from being worth building is the dialing side, and that is fixable upstream — see "When to revisit".

## The problem it would solve

A machine runs one libp2p node per strand, each with its own peer id, and that separation is load-bearing: the unnamespaced admission and change-notification protocols rely on it for isolation, closed-strand admission is decided per connection, and hibernation stops the strand's node. So each strand node binds its own ports, and a manager that wants them reachable has to open one router entry per bound port per strand.

With `strand-port-report-names-each-ports-transport` and `cadre-host-makes-strand-ports-reachable-from-outside` that is one entry per open strand. A home router's mapping table commonly holds 32 to 128 entries, so a machine runs out of router entries at roughly that many open strands, and each entry is renewed on a timer with one call. The existing route past that ceiling is a relay reservation per strand node (`feat-cadre-host-children-reserve-on-a-relay`), which costs no router entries and adds a hop.

One shared port per machine removes the ceiling: one entry, forwarded once, whatever strands come and go. Tickets 2, 4 and 5 of that plan would all get smaller — no block to allocate, no per-port routes, no range for an operator to forward.

## Why it has to be WebSocket, and how the routing works

Nothing at the start of a libp2p TCP connection says which peer it is for: before encryption is agreed there is only multistream-select, and the dialer's first Noise message carries a temporary key. So TCP cannot be shared without a transport of our own.

A WebSocket connection starts with an HTTP upgrade request, which carries a path. One HTTP server can therefore read the path and hand each connection to the right strand node. The path is the strand node's peer id, which the dialer already holds from the `/p2p/` component of the address it is dialing, so nothing new has to be distributed and an observer does not learn which strands the machine serves.

The address a strand node publishes becomes `/ip4/<host>/tcp/<shared port>/ws/http-path/<peer id>/p2p/<peer id>`.

## What was proved

A probe built the whole path and ran it: one `http.Server`, two libp2p nodes behind it on their own paths, and a third node dialing each by name.

- **The shared listener works with no fork of the transport.** `@libp2p/websockets`' `WebSocketListener` has a public `onUpgrade(req, socket, head)`, so a wrapper `Listener` can let the stock listener bind a throwaway loopback port for its own bookkeeping, register its `onUpgrade` with the shared server under a path, and override `getAddrs()` to publish the shared port and the path. The WebSocket-to-connection adaptation, the Noise and yamux upgrade, and the backpressure handling all stay upstream's.
- **A path-bearing address survives everything that carries it.** It round-trips through multiaddr parsing and bytes, comes back out of `getMultiaddrs()`, reaches the dialer, and appears as the connection's `remoteAddr`. `@multiformats/multiaddr-to-uri` already turns `/ws/http-path/abc` into `ws://host:port/abc`, so the dialing side needs no new URI code. This repository's own consumers read the host component or the last `/p2p/` component, neither of which the path disturbs: the cross-party audience filter (`strand-addr-audience.ts`), the address-book grouping (`peer-addr-book.ts`), the declared-host expansion (`public-address.ts`), the strand-address RPC and the formation snapshot all pass it through.
- **Routing by path cannot be used to impersonate.** Dialing one node's peer id at another node's path was refused by Noise with `EncryptionFailedError`. The path decides which node answers; the peer id still decides whether the connection stands.
- **Hibernation needs nothing clever.** The nodes cadre-host and cadre-provider run have the hibernation timers off, so a hosted machine has no hibernating strand to route to, and no wake is triggered by an inbound strand dial anywhere today — a wake arrives over the control network (`/sereus/strand-wake/1.0.0`) or as a push. So the shared listener should refuse the upgrade for a path it has no node for, which is what a closed port does today.
- **Relayed addresses are untouched.** A circuit address names the relay's host and ends in the strand node's peer id, and the strand node dials out to hold its reservation. An inbound shared listener changes nothing about it.

## What stops it

**The dialing side filters the address out.** `@libp2p/websockets` decides what it will dial with `WebSockets.exactMatch` from `@multiformats/multiaddr-matcher`, and that matcher's pattern is host, `/ws`, optional `/p2p` — an `/http-path` component makes `exactMatch` false. A node built with the stock transport refuses the address before it dials: in the probe, the stock dialer failed with `NoValidAddressesError` against the same address the wrapper-equipped dialer connected to. The listening side uses the same filter, and `WebSocketListener.listen` creates no HTTP server at all for an address neither branch matches, which is why the shared listener has to be given a plain `/ws` address to bind.

The fix inside this repository is a wrapper transport that widens `dialFilter` and `listenFilter`, and every program that builds a libp2p node has to use it: `node-default-transports.ts` and `edge-node.ts` in cadre-core, `reference-app-rn`, `reference-app-web`, `reference-app-ns`, and both integration-test harness builders. Three things make that worse than a list of edits.

- **`@optimystic/db-p2p` builds the default transport list for some nodes, and it is a sibling repository this project does not edit.** cadre-core deliberately leaves `transports` off when a node has no supervised relay slots and no WebRTC listen entry, and db-p2p then builds its own list with the stock transport. Closing that hole means making cadre-core always own the Node list.
- **Any embedder that builds its own node is affected, permanently.** The symptom is a correctly published address that some of our own nodes cannot dial, reported as "no valid addresses" — the silent-unreachability class that `relay-addrs.ts` exists to prevent, reappearing one layer up.
- **The address stops being dialable by anything but us.** Today a strand node's WebSocket address is ordinary and any libp2p implementation can dial it.

Weighed against a ceiling at 32 to 128 open strands per home machine, with a relay as the existing route past it, that is not worth paying now.

## When to revisit

The whole cost above comes from one upstream pattern. If `@multiformats/multiaddr-matcher`'s `WebSockets` and `WebSocketsSecure` accepted an optional `/http-path`, `@libp2p/websockets` would dial and listen on these addresses unchanged, every platform would work with the stock transport, and all that would remain to build is the shared listener in cadre-core. Reporting that upstream is the cheapest way to make this ticket worth doing; it is the third arm of `blocked/report-libp2p-websockets-buffered-amount`, which is where this project's js-libp2p reports wait for a human.

Revisit also if a deployment reports running out of router entries, or if `@libp2p/websockets` starts honouring the `server?: Server` option its listener already declares and never reads (same blocked ticket).

## What would be built, if it is

- A Node-only cadre-core module — a subpath module like `node-default-transports.ts`, since it names `node:http` — holding one HTTP server per configured shared port, a path-to-handler table, a refusal for an unknown path, and thin-waist expansion of the bound address (`getThinWaistAddresses` from `@libp2p/utils`) so a wildcard bind publishes the same host set the stock listener would.
- A wrapper transport whose listener registers the stock listener's `onUpgrade` under the node's peer id and publishes the shared address. It has to check at start that the method is there and throw naming it: the method is not part of the package's exported surface, so a dependency bump could rename it and the failure would otherwise be "no inbound strand connections".
- The dial-side filter widened wherever this repository builds a transport list, and a decision on cadre-core always owning the Node list.
- Then `cadre-host-gives-each-hosted-node-a-strand-port-block` loses the block, `cadre-host-makes-strand-ports-reachable-from-outside` maps one port, `provider-publishes-a-strand-port-block-per-container` publishes one port, and the per-strand TCP port stays what this research left it: bound, in the range, unmapped.

## What is accepted if it is built

- **The peer id of every strand node a machine serves becomes visible to a passive observer**, in the plaintext HTTP path. Noise encrypts both static keys today, so a passive observer learns no peer id; a port scan already reveals how many strand ports a machine has open, but it hands out no stable identifier. The strand id stays unexposed either way — a strand node's peer id is derived from the machine's identity key and the strand id, and is not invertible.
- **A translated router grant still breaks the address**, exactly as it does per port today: the node expands its declared host against the port it bound, and nothing can tell it a different external number until `cadre-host-tells-each-node-which-strand-ports-are-reachable` lands. One mapping is far likelier to be granted at its own number than many are.
