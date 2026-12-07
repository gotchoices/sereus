description: Every workspace (strand) on a machine needs two ports of its own, so a node serving many workspaces needs a large port block and fills a home router's port-mapping table. Find out whether all of a machine's strand nodes can accept WebSocket connections on one shared port, routed by the address each dialer already holds, and settle the port design for tickets 2–5 before they are built.
architecture: docs/network/strand-addressing.md, docs/architecture.md
files: packages/cadre-core/src/strand-network-config.ts, packages/cadre-core/src/node-transports.ts, packages/cadre-core/src/node-default-transports.ts, packages/cadre-core/src/strand-port-block.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-rn (WebSocket dialing), tickets/implement/2-cadre-host-gives-each-hosted-node-a-strand-port-block.md, tickets/implement/4-cadre-host-makes-strand-ports-reachable-from-outside.md, tickets/implement/5-provider-publishes-a-strand-port-block-per-container.md
----

Research before build, at the maintainer's request, from the plan of `hosted-strand-nodes-reachable-at-a-stable-external-address` (issue #80). Tickets 2–5 wait on this one.

## Why

Each strand runs its own libp2p node with its own peer id. That separation is load-bearing:
- the unnamespaced admission and change-notification protocols rely on it for isolation (`docs/strands/lifecycle.md`);
- closed-strand admission is decided per connection;
- hibernation stops the strand's node.

So merging strands into one libp2p node is out of scope.

The plan as written gives every strand node its own TCP and WebSocket port, from a block the manager hands out. That has two costs:
- **The block bounds how many strands a node can be reached for.** A hibernating strand keeps its ports. Ticket 2's default is 8 ports, which is 4 strands, and a node serving hundreds of strands would need hundreds of forwarded ports.
- **UPnP takes two entries per open strand.** A home router's table (32–128 entries) fills at roughly 16–64 open strands.

Sharing a port can't work for TCP without a custom transport: nothing at the start of a libp2p connection names which peer it is for. Before encryption is agreed there is only multistream-select, and the dialer's first Noise message carries only a temporary key.

WebSocket is different. The HTTP upgrade request carries a path, so one listener could hand each connection to the right strand node. Phones dial only WebSocket, so this covers the case cross-party traffic depends on most.

## Questions to answer

1. **Listening.** Can several js-libp2p nodes in one process accept WebSocket connections through one shared HTTP server, each on its own path? The installed version is `@libp2p/websockets` 10.1.21. Look for an option to pass an external `http.Server`, or to handle the upgrade ourselves and hand the socket to the right node's transport. If neither exists, decide whether a small transport wrapper would do, or whether this needs an upstream change; an upstream change goes to `blocked/` as an outside dependency.
2. **Dialing.** Does the dialing side honour a path in the multiaddr (`/ws/http-path/<...>` or the equivalent the installed `@multiformats/multiaddr` and `@libp2p/websockets` understand)? This has to work on every platform that dials WebSocket: Node, React Native (`@serfab/cadre-rn`), NativeScript and the browser. Check that the path survives the peer store, FRET address records, formation's address snapshot and the strand-addr RPC, all of which carry multiaddrs.
3. **The path's contents.** Plain `/ws` has no TLS, so the path is visible on the wire. Use the strand node's peer id, which the dialer already holds from `/p2p/`, rather than the strand id, so an observer does not learn which strands a machine serves. Confirm that nothing else is lost by that.
4. **TCP.** Decide what happens to cross-party TCP:
   - keep a port per strand for TCP inside the block;
   - drop TCP from what a strand node advertises outside the LAN;
   - or keep it unmapped.

   Measure what the choice costs between two servers, where TCP is used today.
5. **Relay and circuit addresses.** A circuit address through a relay ends in the strand node's peer id. Confirm that a shared WebSocket listener doesn't change how relayed connections reach the right node.
6. **Hibernation.** A hibernated strand's path has no node behind it. Decide what the shared listener answers: refuse the upgrade, or hold the connection while the strand wakes. Strand wake on an inbound dial exists today only through the strand's own port.

## Output

Choose one of two outcomes:
- **Sharing works.** Rewrite tickets 2, 4 and 5, and add a cadre-core implement ticket for the shared listener. Most likely: one WebSocket port per node, or per machine, plus whatever TCP needs per question 4. Then set ticket 2's block default to what TCP still needs, if anything.
- **Sharing doesn't work, or costs too much.** Record why in this ticket's successor and in `docs/network/strand-addressing.md` → "Limits and accepted tradeoffs", if that section exists. Leave tickets 2–5 as they are, except ticket 2's default block size: the maintainer was offered 64 ports (32 strands per node) in place of 8, and should confirm.

Either way, put the reason a strand node has its own port or shares one in the doc that owns strand addressing.
