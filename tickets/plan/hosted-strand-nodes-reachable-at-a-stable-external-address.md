description: Another party cannot reach the workspaces (strands) on a node run by cadre-host behind a home router, or by cadre-provider in a container, because only the node's control ports are forwarded or published. Make every network a hosted node runs reachable directly, at an external address that stays the same across restarts and hibernation.
architecture: docs/hosting/cadre-host.md#what-each-network-mode-makes-joinable, docs/network/strand-addressing.md#a-strand-node-rebinds-the-port-it-last-bound
files: packages/cadre-core/src/strand-listen-ports.ts, packages/cadre-core/src/strand-listen-port-store.ts, packages/cadre-core/src/strand-network-config.ts, packages/cadre-host/src/orchestrator/host-process-orchestrator.ts, packages/cadre-host/src/nat/nat-service.ts, packages/cadre-host/src/nat/port-mapper.ts, packages/cadre-provider/src/service/port-allocator.ts, packages/cadre-provider/src/service/docker-orchestrator.ts, packages/cadre-provider/src/service/container-env.ts, docs/hosting/cadre-host.md, docs/hosting/provider.md, docs/network/strand-addressing.md, tickets/backlog/feat-cadre-host-children-reserve-on-a-relay.md
----

From [gotchoices/sereus#80](https://github.com/gotchoices/sereus/issues/80). The reporter has an Ubuntu box behind a UPnP router with a DuckDNS name, and offered to test and help implement.

## Decision (maintainer)

The purpose of cadre-host and cadre-provider is to host nodes at stable external addresses. That covers **every network the node runs, each strand included**, not only the control network. Traffic between parties goes direct. A relay reservation (`feat-cadre-host-children-reserve-on-a-relay`) is only the fallback for a machine that cannot get a forwarded port at all, such as one behind carrier-grade NAT. It is not the baseline.

## The gap today

- **cadre-host.** Its NAT layer maps or records only each node's control ports, TCP and WebSocket. Each strand node binds a port the OS assigns. Since `a-strand-node-rebinds-the-listen-port-it-last-used`, a strand node keeps that port across restart and wake, but the port is still the OS's choice and nothing forwards it. In `lan` mode, strand nodes therefore advertise private addresses only.
- **cadre-provider.** `DockerOrchestrator` publishes four fixed container ports (health, metrics, p2p, ws). Strand nodes inside the container bind ports Docker does not publish. Only the control node's address is passed in, through `appendAnnounceAddrs`, and strand nodes do not inherit that. A provider-hosted node's strands are therefore unreachable from another party too.
- Both docs say the route for this is a relay reservation per strand node (`docs/network/strand-addressing.md` → "A node's own public address", `docs/hosting/cadre-host.md` → "What each network mode makes joinable"). That text has to change with this work.

## Direction

The manager hands out strand ports; the OS no longer picks them.
- Each hosted node gets ports from the manager's range for its strands. Each strand keeps its port across restart, hibernation wake, and manager restart. This builds on the existing rebind store, with the manager choosing the port instead of the OS.
- The manager makes those ports reachable from outside:
  - **cadre-host:** UPnP-maps them, or reports them for a manual forward.
  - **cadre-provider:** publishes them on the Docker host.
- Strand nodes advertise the declared public host against those ports.

## Questions the plan must settle

1. **How a child learns its strand ports.** Choose between a port block in its config, which it allocates from and persists, and the manager assigning a port per strand. Also decide what happens when the block is used up: refuse to open the strand with a named error, or fall back to a relay.
2. **UPnP on cadre-host.** Choose between mapping only open strands (hibernation keeps the count down) and mapping the whole block. Home routers often allow only 32–128 entries, so decide how a full table is reported in the UI and in `reachability`.
3. **Manual forward on cadre-host.** One port range per host, shown in the UI and in `nat-output`. Decide how the operator sees which range to forward.
4. **Provider.** Docker can publish a range per container, or the provider can use host networking. Choose one, then size the block, since it limits how many strands a rented node can run. Check how `rehydratePorts` and `PortAllocator` handle a range.
5. **The relay fallback.** Decide when a node falls back to a relay: no gateway, a carrier-grade-NAT external IP, or a failed reachability check. Decide whether the relay ticket becomes a prereq of this one or stays in backlog.
6. **Splitting.** This work probably splits into tickets for cadre-core (externally assigned strand port), cadre-host (allocate, map, report), and cadre-provider (allocate, publish), plus the docs. Add an integration scenario only where one is buildable without a real router.
