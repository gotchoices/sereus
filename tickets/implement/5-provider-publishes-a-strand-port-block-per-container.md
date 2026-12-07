description: A node rented from a hosting provider cannot be reached for any of its shared workspaces, because the container publishes only four fixed ports and the workspaces listen on others. Publish a block of workspace ports per container and tell the node the provider's public name.
prereq: strand-nodes-take-their-listen-ports-from-a-configured-block, cadre-host-gives-each-hosted-node-a-strand-port-block, feat-strand-nodes-share-one-websocket-port
architecture: docs/hosting/provider.md#what-the-provider-sees
files: packages/cadre-provider/src/service/docker-orchestrator.ts, packages/cadre-provider/src/service/container-env.ts, packages/cadre-provider/src/service/port-allocator.ts, packages/cadre-provider/src/config/types.ts, packages/cadre-provider/src/config/schema.ts, packages/cadre-provider/src/service/__tests__/container-env.test.ts, docs/hosting/provider.md
difficulty: medium
----

# A provider-hosted container publishes a strand port block

Last of five tickets from the plan of `hosted-strand-nodes-reachable-at-a-stable-external-address` (issue #80). Independent of the two cadre-host NAT tickets; it needs ticket one for the child-side configuration field and ticket two for `PortAllocator.allocateBlock`.

## The gap

`DockerOrchestrator` publishes four container ports per container: health and metrics on loopback, and the control node's libp2p TCP and WebSocket ports on every interface. The strand nodes inside the container listen on ports Docker does not publish, so another party cannot reach any strand a rented node serves. The control node's public address reaches it as `CADRE_APPEND_ANNOUNCE_ADDRS`, which names a port and is therefore not inherited by a strand node — and `CADRE_PUBLIC_HOSTS`, the one announce-shaped setting a strand node does inherit, is never set by the provider at all.

## What changes

### A strand port block per container, published one to one

Each container gets a contiguous block from the same `PortAllocator` the four fixed ports come from, and the block is published **at its own numbers**: host port equals container port. That is what makes the block usable — the strand node inside the container binds a port out of the block and derives its own advertised address by expanding the declared host against it, so a translated host port would advertise an address that reaches nothing.

So, unlike the four fixed ports, a container's strand ports differ per container. That is fine: nothing about them is baked into the image. `ExposedPorts` and `HostConfig.PortBindings` gain one entry per block port, with no `HostIp` so they publish on every interface, as `p2p` and `ws` already do.

Block size is configurable, `docker.strandPortBlockSize`, default 8 — two ports per strand node (TCP and WebSocket), so four strands. It bounds how many strands a rented node can be reached for, which makes it a number the provider operator should see in the docs beside the plan limits.

Docker networking stays as it is. Host networking would publish the whole container, which breaks the loopback-only health and metrics ports and the in-container addresses that let containers on one Docker network reach each other; a published range keeps both.

### The container is told where it is

`container-env.ts` gains two things in `buildNodeEnv`:

- `CADRE_STRAND_PORT_START` / `CADRE_STRAND_PORT_END` — the block, so the node's strand listeners take their ports from it.
- `CADRE_PUBLIC_HOSTS=<hostComponent(publicHost)>` when the provider knows its public host — the port-less prefix every node in the container, strand nodes included, expands against the ports it bound itself. `hostComponent` already produces exactly that shape and is already used to build the control node's announce addresses.

With no `docker.publicHost` configured, neither the announce addresses nor the declared host is set and nothing changes: the container's nodes advertise their in-container addresses only, as today.

### The block survives a provider restart

Containers outlive the provider process (`unless-stopped`) and Docker is the only record of their ports, which is why `rehydratePorts` reserves every labelled container's host ports from its `PortBindings`. A block has to be recovered the same way, and inferring it from the bindings is guesswork, so record it: a new container label `sereus.strand-port-range` carrying `<start>-<end>`, read on rehydrate and reserved with `reserveBlock`.

Per the project's no-backwards-compatibility rule, a container created before this change simply has no label and no block. Its strands were unreachable anyway; it keeps its four published ports and nothing else.

`removeContainer` releases the block the way it releases the port set, after `settlePortRehydration` — a rehydration pass that listed the container may still be about to reserve its block, and releasing first would strand it.

**A full port range does not fail a create.** `allocateBlock` throwing is caught and the container is created with no block and no `CADRE_STRAND_PORT_*`: its strands take operating-system ports inside the container, unreachable from outside, which is where they are today. Refusing to rent a node because a port range is full would be worse. The failure is logged with the range and the block size.

## Edge cases & interactions

- **The block must not overlap another container's ports**, and allocation happens before anything is created; `allocateBlock` marks the run used atomically. Verified by the block tests in `cadre-host-gives-each-hosted-node-a-strand-port-block`.
- **A full range** creates the container without a block, logged. By inspection of the catch at the call site.
- **Rehydration races a removal.** The block release goes through the existing `settlePortRehydration` wait, in the same place the port-set release does. By inspection.
- **A container the daemon no longer has** (404 during rehydrate) is skipped as it already is, so no block is reserved for it. By inspection.
- **A malformed or missing label.** A label that does not parse as two integers with `end >= start` is ignored with a log line, exactly as a missing one is: the alternative is a create that fails because of an unreadable label on somebody else's container. By inspection.
- **Published-port count.** Each container now publishes 4 + blockSize ports, so Docker installs that many forwarding rules (and, where the userland proxy is on, that many proxy processes). At the default that is 12 per container. Record it as a `NOTE:` at the `PortBindings` site with the condition: if a provider ever runs hundreds of containers on one host and the rule count becomes a problem, drop to one shared range with per-container sub-blocks behind a single `iptables` rule.
- **A provider fronting tenants with a TLS proxy.** The existing `NOTE:` in `container-env.ts` says such a provider would announce the proxy's address instead of the published ports. Extend it: a declared host plus a published block does not fit that deployment either, since the proxy terminates the connection, so such a provider sets no `publicHost` and its tenants' strands need a relay.
- **The node's own bind-failure fallback.** If a block port is somehow taken inside the container, the strand takes an operating-system port and is unreachable; the published block entry for the unused port is harmless. By inspection.
- **Quota and resource limits** are untouched: a port is not a metered resource here. By inspection.

## Tests

No new specs. Everything this ticket adds is shape the types already hold, or the block allocator that ticket two tests. Two existing tests gain expectations:

- `packages/cadre-provider/src/service/__tests__/container-env.test.ts`: the new `CADRE_STRAND_PORT_START` / `CADRE_STRAND_PORT_END` and `CADRE_PUBLIC_HOSTS` lines, and that neither the declared host nor the announce addresses appear with no `publicHost`.
- The docker-orchestrator test that asserts the create options: the block's `ExposedPorts` and `PortBindings` entries and the label.

## TODO

- Add `docker.strandPortBlockSize` to the provider config types and schema (positive integer, default 8), with a doc comment saying it bounds how many strands a rented node is reachable for.
- Allocate a block per create from the existing `PortAllocator` with `allocateBlock`; catch exhaustion and create without one, logged.
- Add the block's `ExposedPorts` and `PortBindings` entries (host port equals container port, no `HostIp`), with the `NOTE:` about the published-port count.
- Add the `sereus.strand-port-range` label; read and `reserveBlock` it in `rehydratePorts`; ignore a missing or malformed label with a log line.
- Release the block in `removeContainer`, after `settlePortRehydration`, beside the port-set release.
- Extend `NodeEnvSpec` and `buildNodeEnv` in `container-env.ts` with the strand block and the declared host; extend the TLS-proxy `NOTE:` as described.
- Extend the two existing tests' expectations.
- Docs: `docs/hosting/provider.md` — say in "What the provider sees" that each container publishes a strand port block at its own numbers and gets the provider's public host as its declared host, what the block size bounds, and that a provider without a configured public host leaves its tenants' strands reachable only inside the Docker network. Add the limits to that document's "Limits and accepted tradeoffs": the block bounds reachable strands per rented node, a full range rents a node whose strands are unreachable, and a TLS-fronted provider needs a relay instead.
- `packages/cadre-provider/README.md`: the new config field and its default.
- Run `yarn lint` and `yarn workspace @serfab/cadre-provider test`.
