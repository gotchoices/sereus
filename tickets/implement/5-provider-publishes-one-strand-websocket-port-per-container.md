description: A node rented from a hosting provider cannot be reached for any of its shared workspaces, because the container publishes only four fixed ports and the workspaces answer on another. Publish that one extra port per container and tell the node the provider's public name.
prereq: strand-nodes-publish-one-shared-websocket-port
architecture: docs/hosting/provider.md#what-the-provider-sees
files: packages/cadre-provider/src/service/docker-orchestrator.ts, packages/cadre-provider/src/service/container-env.ts, packages/cadre-provider/src/service/port-allocator.ts, packages/cadre-provider/src/service/__tests__/container-env.test.ts, docs/hosting/provider.md
difficulty: medium
----

# A provider-hosted container publishes its strand WebSocket port

The provider arm of the plan of `hosted-strand-nodes-reachable-at-a-stable-external-address` (issue #80), rewritten on 2026-12-07 for one shared WebSocket port per node. Independent of the cadre-host NAT work; it needs `strand-nodes-publish-one-shared-websocket-port` for the child-side setting.

## The gap

`DockerOrchestrator` publishes four container ports per container: health and metrics on loopback, and the control node's libp2p TCP and WebSocket ports on every interface. Every strand node inside the container publishes on one shared WebSocket port (`strand-nodes-publish-one-shared-websocket-port`), and Docker does not publish it, so another party cannot reach any strand a rented node serves. The control node's public address reaches it as `CADRE_APPEND_ANNOUNCE_ADDRS`, which names a port and is therefore not inherited by a strand node — and `CADRE_PUBLIC_HOSTS`, the one announce-shaped setting a strand node does inherit, is never set by the provider at all.

## What changes

### A fifth published port, at its own number

Each container gets one more port from the same `PortAllocator` the four fixed ports come from, published **at its own number**: host port equals container port. That is what makes it usable — the strand nodes inside the container publish the shared port and derive their advertised address by expanding the declared host against it, so a translated host port would advertise an address that reaches nothing.

So, unlike the four fixed ports, this one differs per container. That is fine: nothing about it is baked into the image. `ExposedPorts` and `HostConfig.PortBindings` gain one entry, with no `HostIp` so it publishes on every interface, as `p2p` and `ws` already do.

No new configuration: one port per container, always, because one port is what a node needs however many strands it serves. The earlier shape of this ticket needed a `docker.strandPortBlockSize` to bound how many strands a rented node could be reached for; that bound is gone.

Docker networking stays as it is. Host networking would publish the whole container, which breaks the loopback-only health and metrics ports and the in-container addresses that let containers on one Docker network reach each other; a published port keeps both.

### The container is told where it is

`container-env.ts` gains two things in `buildNodeEnv`:

- `CADRE_STRAND_WS_PORT` — the published port, so every strand node in the container answers on it.
- `CADRE_PUBLIC_HOSTS=<hostComponent(publicHost)>` when the provider knows its public host — the port-less prefix every node in the container, strand nodes included, expands against the ports it bound itself. `hostComponent` already produces exactly that shape and is already used to build the control node's announce addresses.

With no `docker.publicHost` configured, neither the announce addresses nor the declared host is set and nothing changes: the container's nodes advertise their in-container addresses only, as today.

### The port survives a provider restart

Containers outlive the provider process (`unless-stopped`) and Docker is the only record of their ports, which is why `rehydratePorts` reserves every labelled container's host ports from its `PortBindings`. The strand port is one of those bindings, so it is already reserved by that pass — but nothing would know which of the five it is, and `removeContainer` has to give it back and `buildNodeEnv` is not consulted on rehydrate. So record it: a new container label `sereus.strand-ws-port` carrying the number, read on rehydrate.

Per the project's no-backwards-compatibility rule, a container created before this change has no label and no strand port. Its strands were unreachable anyway; it keeps its four published ports and nothing else.

`removeContainer` releases the port the way it releases the port set, after `settlePortRehydration` — a rehydration pass that listed the container may still be about to reserve it, and releasing first would strand it.

**A full port range does not fail a create.** `allocate` throwing is caught and the container is created with no strand port and no `CADRE_STRAND_WS_PORT`: its strand nodes then each bind a WebSocket port of their own inside the container, unreachable from outside, which is where they are today. Refusing to rent a node because a port range is full would be worse. The failure is logged with the range.

## Edge cases & interactions

- **The port must not collide with another container's**, and allocation happens before anything is created; `PortAllocator.allocate` marks it used atomically. Covered by that allocator's existing tests.
- **A full range** creates the container without the port, logged. By inspection of the catch at the call site.
- **Rehydration races a removal.** The release goes through the existing `settlePortRehydration` wait, in the same place the port-set release does. By inspection.
- **A container the daemon no longer has** (404 during rehydrate) is skipped as it already is. By inspection.
- **A malformed or missing label.** A label that does not parse as one integer in the range is ignored with a log line, exactly as a missing one is: the alternative is a create that fails because of an unreadable label on somebody else's container. The port is still reserved by the binding sweep either way, so the only cost is that it is never released. Say that in the log line. By inspection.
- **Published-port count.** Five per container, so Docker installs five forwarding rules (and, where the userland proxy is on, five proxy processes) — one more than today, whatever the strand count. No `NOTE:` needed: the earlier shape's twelve-per-container was the reason that note existed.
- **A provider fronting tenants with a TLS proxy.** The existing `NOTE:` in `container-env.ts` says such a provider would announce the proxy's address instead of the published ports. Extend it: a declared host plus a published port does not fit that deployment either, since the proxy terminates the connection, so such a provider sets no `publicHost` and its tenants' strands need a relay.
- **The container's own bind failure.** If the published port is somehow taken inside the container, the node's shared listener refuses to start and the container is unhealthy — `strand-nodes-publish-one-shared-websocket-port` fails node start rather than degrading to per-strand ports, deliberately, so that a port the provider published is never silently unused. The provider needs no handling of its own beyond the health check it already has. By inspection.
- **Per-strand TCP ports inside the container** are operating-system ports, unpublished, and reach only other containers on the same Docker network. Unchanged and deliberate. By inspection.
- **Quota and resource limits** are untouched: a port is not a metered resource here. By inspection.

## Tests

No new specs. Everything this ticket adds is shape the types already hold, or the allocator the provider already tests. Two existing tests gain expectations:

- `packages/cadre-provider/src/service/__tests__/container-env.test.ts`: the new `CADRE_STRAND_WS_PORT` and `CADRE_PUBLIC_HOSTS` lines, and that neither the declared host nor the announce addresses appear with no `publicHost`.
- The docker-orchestrator test that asserts the create options: the fifth `ExposedPorts` and `PortBindings` entry and the label.

## TODO

- Allocate one strand port per create from the existing `PortAllocator`; catch exhaustion and create without one, logged with the range.
- Add its `ExposedPorts` and `PortBindings` entries (host port equals container port, no `HostIp`).
- Add the `sereus.strand-ws-port` label; read it on `rehydratePorts`; ignore a missing or malformed label with a log line saying the port stays reserved.
- Release the port in `removeContainer`, after `settlePortRehydration`, beside the port-set release.
- Extend `NodeEnvSpec` and `buildNodeEnv` in `container-env.ts` with the strand port and the declared host; extend the TLS-proxy `NOTE:` as described.
- Extend the two existing tests' expectations.
- Docs: `docs/hosting/provider.md` — say in "What the provider sees" that each container publishes one strand WebSocket port at its own number and gets the provider's public host as its declared host, that one port serves every strand the rented node holds, and that a provider without a configured public host leaves its tenants' strands reachable only inside the Docker network. Add to that document's "Limits and accepted tradeoffs": a full range rents a node whose strands are unreachable, and a TLS-fronted provider needs a relay instead. That document was 3,523 words of the 6,000-word gate on 2026-12-07, so there is room.
- `packages/cadre-provider/README.md`: the fifth published port and the label.
- Run `yarn lint` and `yarn workspace @serfab/cadre-provider test`.
