description: A home server behind an ordinary router cannot share a workspace with another person, because each workspace listens on a network port the router does not forward, and that port changes on every restart. Decide whether home servers should be reachable directly (stable, forwarded ports) or through a relay, so the work can be planned.
architecture: docs/hosting/cadre-host.md#what-each-network-mode-makes-joinable
files: packages/cadre-core/src/strand-network-config.ts, packages/cadre-host (port allocation, UPnP mapping, `CADRE_PUBLIC_HOSTS` in `lan` mode), tickets/backlog/feat-cadre-host-children-reserve-on-a-relay.md, docs/network/strand-addressing.md
----

**Blocked: architecture decision for the maintainer. Unblocked by choosing a direction below.** From [gotchoices/sereus#80](https://github.com/gotchoices/sereus/issues/80), a discussion issue. The reporter has an Ubuntu box behind a UPnP router with a DuckDNS name and offers to test and help implement.

## The gap

Behind a home router, UPnP or a manual forward covers only the control node's two ports. Each strand node binds an OS-chosen port, which changes on every restart and hibernation wake. In `lan` mode cadre-host deliberately advertises no public host, so strand nodes advertise private addresses only. Another party therefore cannot reach a home cadre-host's strands at all. `docs/hosting/cadre-host.md` already records this ("Behind a router, control ports forwarded or mapped by UPnP — No").

The backlog ticket `feat-cadre-host-children-reserve-on-a-relay` assumes this matters only behind carrier-grade NAT. #80 points out that it applies to every home router whenever another party is involved, and that a casual user's most likely setup is a home cadre-host.

## Options

1. **Relay reservation for each strand node of a node without a public address** (the backlog ticket, promoted). It works behind every NAT including carrier-grade, uses no router entries, and survives port changes, because the circuit address stays the same. The cost is a relay in the data path for cross-party traffic, plus relay capacity that grows with strand count.
2. **Manager-allocated port blocks.** cadre-host gives each node a block of ports, each strand keeps the same port across restarts and wakes, and the block is mapped over UPnP or forwarded once. Traffic is direct, with no relay. The costs: home routers often allow only 32–128 UPnP entries, and a node with hundreds of strands (two ports each) exceeds that even with hibernation limiting how many are open. It does nothing for carrier-grade NAT, and it needs port bookkeeping in two packages.
3. **Dynamic ports mapped on demand.** Nodes report their open strand ports, and the manager maps and unmaps them as they appear. Joiners whose address went stale re-resolve through the control node's fixed port, which needs an invitation-authorized strand-addr (#23). It is direct and has no fixed block, but has the same UPnP-entry limit and the most moving parts.

## Recommended default

**Option 1 as the baseline for any node without a public address, plus stable per-strand ports everywhere.**
- Stable ports are needed anyway: `plan/a-restarted-strand-node-is-reachable-where-its-peers-look` (PR #78) loses messages because a restarted strand node moves its port.
- With stable ports in place, option 2 becomes a later optimization for direct traffic on homes with few strands, not a requirement.
- The relay baseline is the only option that also covers carrier-grade NAT and scales past the router's UPnP table.

## If nothing is decided

Home cadre-hosts keep failing every cross-party join silently. The docs say so, but a casual user will not read them.

## Reversibility

High. A relay reservation is additive: dropping it later for a direct path changes only which addresses a node advertises. Port blocks commit cadre-host's configuration format and the user's router setup, so they are harder to walk back.
