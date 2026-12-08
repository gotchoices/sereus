description: A node run by cadre-host advertises its public address on every workspace port it opens, whether or not the router has opened that port, and before it has. Have cadre-host tell each node which of its ports are reachable from outside, and at which outside port number, so the node advertises only addresses that work and can accept a router that changes the port number.
prereq: cadre-host-makes-strand-ports-reachable-from-outside
architecture: docs/hosting/cadre-host-nat.md#public-addresses-per-node, docs/network/strand-addressing.md#a-nodes-own-public-address
files: packages/cadre-host/src/nat/nat-service.ts, packages/cadre-host/src/hosted/hosted-node-service.ts, packages/cadre-host/src/orchestrator/host-process-orchestrator.ts, packages/cadre-cli/src/server/health.ts, packages/cadre-core/src/strand-network-config.ts, packages/cadre-core/src/public-address.ts, docs/hosting/cadre-host.md, docs/network/strand-addressing.md
----

Sixth ticket from the plan of `hosted-strand-nodes-reachable-at-a-stable-external-address` (issue #80), added at the maintainer's direction that port information has to flow both ways between cadre-host and the nodes it runs.

## What already flows

- **Manager to node: which ports to use.** cadre-host gives each node a strand port block in `CADRE_STRAND_PORT_START` and `CADRE_STRAND_PORT_END` (tickets `cadre-host-gives-each-hosted-node-a-strand-port-block` and `strand-nodes-take-their-listen-ports-from-a-configured-block`).
- **Node to manager: which ports are bound.** The node's `/status` reports `node.strandPorts`, and `NatService` maps only bound ports (`cadre-host-makes-strand-ports-reachable-from-outside`).

## What does not

What the router did never reaches the node: whether each port is mapped, and at which external number. The node expands the declared host against every port it bound. `cadre-host-makes-strand-ports-reachable-from-outside` accepts four costs because of this:

1. **A strand that has just opened** is advertised at its public address before it is mapped, for up to one `/status` poll (15 s for a connected node) plus one NAT pass. Dials in that window fail.
2. **A port whose mapping was refused** (a full router table, a port held by another device) is still advertised at the public host.
3. **A translated grant is refused.** The router may offer an external port different from the internal one. That mapping is removed and recorded as an error, because the node cannot be told to advertise the other number.
4. **The control node also expands the declared host** against its internal port, producing a wrong address whenever the router translated that port. The correct one is published beside it through `CADRE_APPEND_ANNOUNCE_ADDRS`, which a node reads only at start.

## What this adds

A channel from cadre-host into each running node. It names, per bound port, whether that port is reachable from outside and at which external port. The node then advertises the declared host only for reachable ports, at their external number, and re-advertises when the set changes. That removes all four costs above, and lets ticket 4's rule against translated grants be relaxed: accept the grant and advertise the external number.

## Questions the plan must settle

1. **Transport.** One option is a token-protected `POST` on the child's health server, beside `POST /seed`, which is the existing precedent for a manager-to-child write. The alternatives are a file in the child's workdir that the node watches, or a stdin/IPC message. Pick one that works the same way for a respawned child, and say how the token is provisioned (`CADRE_STARTUP_TOKEN` exists).
2. **What the node does without it.** A node that has received nothing, whether cadre-cli run alone, a provider container, or a manager that predates this, keeps today's behaviour of expanding against every bound port. Decide whether the first message switches the node into "advertise only what the manager confirmed" for the rest of the process, and what a restart resets.
3. **Where the filter applies.** Public-host expansion is applied at start and on each reconcile pass (`docs/network/strand-addressing.md` → "A node's own public address"). Find the one place to apply a per-port reachable set to both control and strand nodes, and confirm that a change takes effect without restarting the node. Restarting is what `AddressWatch` does today for the control node's announce addresses. If a live update works there too, drop that restart.
4. **Staleness.** The manager re-sends on every change and on reconnect after a respawn. Decide what the node does if the manager goes away: keep the last set, or revert to expanding everything.
5. **cadre-provider.** It publishes its whole block when it creates the container, so every port in the block is reachable from the start and no channel is needed. Confirm the provider needs no change beyond declaring the host, and say so in `docs/hosting/provider.md`.

Update ticket 4's limits items in `docs/hosting/cadre-host.md` as each cost goes away.

## Note (2026-12-07, from the plan of `feat-strand-nodes-share-one-websocket-port`): this shrinks to one port per node

The maintainer decided to build the shared strand WebSocket port, so by the time this ticket is planned every strand node of a node publishes on **one** WebSocket port per node, and the per-strand port block is gone. That changes this ticket's size and most of its reasons, so plan it against the tree rather than against the four costs listed above:

- **"What does not" shrinks to one port.** The channel carries one fact per node — is the shared port reachable from outside, and at which external number — not a per-port set.
- **Cost 1 is already gone.** The shared listener binds at node start rather than when a strand opens, so there is no window in which a newly opened strand is advertised before it is mapped. `cadre-host-makes-strand-ports-reachable-from-outside` no longer accepts it.
- **Cost 2 is one port**, not a set: a refused mapping means the node's strands are unreachable from outside altogether, which is a plainer thing to report.
- **Cost 3 is the one worth the channel.** The rule against translated grants exists only because the node cannot be told another number; this is what relaxes it.
- **Cost 4 is unchanged** — it is about the control node's own port.
- **A fifth cost arrives**, and it is the remaining reason the filter is needed: a strand node still expands the declared host against the per-strand TCP port it bound, which is deliberately never mapped, so every strand node publishes one address that cannot be dialed from outside. Question 3 ("where the filter applies") has to cover it.

Question 5 (cadre-provider) is settled in the direction it guessed: the provider publishes the container's one strand port when it creates the container, so every port is reachable from the start and no channel is needed. Confirm against `provider-publishes-one-strand-websocket-port-per-container` and say so in `docs/hosting/provider.md`.
