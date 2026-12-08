description: A node rented from a hosting provider could not be reached for any of its shared workspaces, because its container published only four fixed ports and the workspaces answer on another. Each container now publishes that one extra port and is told the provider's public name.
architecture: docs/hosting/provider.md#what-the-provider-sees
files: packages/cadre-provider/src/service/docker-orchestrator.ts, packages/cadre-provider/src/service/container-env.ts, packages/cadre-provider/src/service/__tests__/container-env.test.ts, packages/cadre-provider/src/service/__tests__/orchestrator-port-leak.test.ts, docs/hosting/provider.md, packages/cadre-provider/README.md
----

# Complete: a provider-hosted container publishes its strand WebSocket port

Implemented in `ticket(implement): provider-publishes-one-strand-websocket-port-per-container`, reviewed 2026-12-07. The provider arm of issue #80; the child-side setting it feeds (`network.strandWsPort`) landed earlier as `strand-nodes-publish-one-shared-websocket-port`.

## What shipped

Each container publishes a fifth host port, taken from the same `docker.portRange` as the four fixed ones: the one WebSocket port every strand the rented node serves answers on, told apart by the node's peer id in the upgrade request's path. It alone is published at its own number — host port equal to container port — because a strand node derives the address it advertises by expanding its declared host against the port it bound itself, so a translated host port would advertise an address that reaches nothing. The container is told that number as `CADRE_STRAND_WS_PORT`, and with `docker.publicHost` set it is also told the provider's host with no port on it as `CADRE_PUBLIC_HOSTS`; naming no port is what makes a strand node inherit it, where an announced address does not.

The number is recorded on the container as the label `sereus.strand-ws-port`, because containers outlive the provider process and Docker is the only record of their ports: a restart reserves every host port each labelled container binds and reads the strand one back from the label, so a removal gives all five back. A create over a full port range still rents the node, with the four fixed ports and no strand port — its strands are then unreachable from outside the Docker network, which is where they sit on a provider with no public host at all.

The design and its limits are in `docs/hosting/provider.md` → "What a container is told about where it is" and "Limits and accepted tradeoffs"; the operator-facing figures are in `packages/cadre-provider/README.md`.

## Review findings

Read the implement diff first, then the handoff. Checked the happy path, the restart path, the exhausted-range path, the unreadable-label path, resource cleanup on both create-failure arms, the host/container port duality the fifth port introduces, and every document the change touched.

### Fixed in this pass

- **The permanent hold on the image's own in-container ports was not permanent.** The implementer added a constructor `markUsed` over `CONTAINER_PORTS` (8080, 9090, 4001, 4002) so a `docker.portRange` covering one of them could not hand it to a container as a strand port — which is bound inside the container as well as on the host, where the image already holds it. But `releaseHeldPorts` gave such a number straight back when a container the provider inherited across a restart happened to hold it as its own host port, and config validation (`config/schema.ts`) accepts a range that covers them. The consequence is not a degradation: cadre-core's `resolveStrandWsPort` refuses a shared port that `network.listenAddrs` already names and fails node start, so the next container handed 4001 or 4002 would be a rental that never comes up. Every release now goes through a `releasePort` that refuses the four, named as the module constant `IMAGE_PORTS`, which also drops this file's last use of `releasePortSet` (still used by cadre-host, so nothing became dead). Covered by *never hands out the image's own in-container ports, even once a container that held one is removed*, which fails on the old code.
- **The parked tripwire and its Limits bullet both understated the dead-address gap.** Both named only the control node's in-container 4001 and 4002. Each strand node also expands the declared host against the operating-system TCP port it bound, which Docker publishes at no number at all — a third arm that ticket `provider-tells-its-container-which-ports-are-published` names in its own text. The `NOTE:` beside the `CADRE_PUBLIC_HOSTS` line and the "A container's nodes also announce addresses that reach nothing" bullet now cover all of it.
- **The full-range contract was unverified.** "A create over a full range still rents the node, with four published ports and no `CADRE_STRAND_WS_PORT`" is a Limits bullet with no assertion behind it, and the handoff listed it as deliberately uncovered — but the existing success test already runs over a range of exactly four ports, so it was that case all along. It gained the three assertions and a name that says so, rather than a new test.
- **A false comment on the test helper `restartedOver`** claimed its default range is wide enough for the survivor's ports plus "the five a create takes". 10000–10006 is seven ports and the survivor holds three, so the first restart test's create gets its four fixed ports and no strand port.

### Checked, no change

- **Departure 2 belongs in this ticket.** The handoff asked whether holding back the image's ports should instead have been a config refusal. It should not: refusing a `portRange` that covers 8080, 9090, 4001 or 4002 would reject a configuration that works today, and the reservation costs nothing on the default range. Completed rather than reverted — see the first fix above. It also closes a quieter hole: `portBindingsFor` spreads the strand binding last, so a strand port equal to 4001 would have silently overwritten the libp2p TCP binding.
- **The unreadable-label branch accepting `1..65535` rather than the allocator's range.** Agree with the implementer. `PortAllocator.markUsed` and `release` are both no-ops outside the range, so an out-of-range recorded port is inert, and threading the range into a module function buys nothing.
- **The child side consumes both new variables.** `cadre-cli`'s env map carries `CADRE_STRAND_WS_PORT` → `network.strandWsPort` and `CADRE_PUBLIC_HOSTS` → `network.publicHosts`, and `resolveNodeNetwork` injects the shared listener and a transport list unconditionally, so the setting cannot fail a provider container's node start for want of either. `sharedStrandWsListenAddr` carries the interface from the container's own `/ip4/0.0.0.0/…/ws` listen entry, so the shared port binds on every interface inside the container and the published binding reaches it.
- **`publicHost` and `publicHosts` agree on what a host is.** The provider validates `docker.publicHost` at config load to parse as exactly one multiaddr host component, which is what cadre-core's `resolvePublicHosts` requires of a `CADRE_PUBLIC_HOSTS` entry; neither side can accept what the other refuses.
- **`boundHostPortsOf` is a strict superset of the reserve it replaced.** A binding Docker was left to fill in itself reads as `0` or `NaN`, neither of which any allocator range holds, so the empty-`HostPort` case contributes nothing.
- **The error paths release the whole holding.** Both the create-failure and start-failure arms go through `releaseHeldPorts`, and nothing between the allocation and the `try` can throw (`allocateStrandWsPort` swallows the only exhaustion), so the fifth port cannot leak the way the four could not.
- **The dead control-node and strand-node addresses are already tracked.** `provider-tells-its-container-which-ports-are-published` sits in `tickets/implement/` naming this ticket as a prereq and `CADRE_PUBLIC_PORTS` as the fix. A further instance of a tracked class is evidence, not a ticket, so nothing was filed; a site-claim grep over the board for `docker-orchestrator` found only that ticket and the unrelated `bug-provider-default-pull-policy-never-pulls`.
- **The integration-tests process orchestrator passing neither new field** leaves its real-network scenarios exactly as they were, which is right until `provider-tells-its-container-which-ports-are-published` decides what the identity mapping should be there.
- **File size.** `docker-orchestrator.ts` is 624 lines after this pass (`wc -l`). The repository's own size bar is `backlog/debt-cadre-node-single-file-size`, filed at 4,770 lines against a next-largest file under a third that size, so this is nowhere near it — no split, and not worth a tripwire either. The port bookkeeping is the cohesive third of the file that would move if one were ever wanted, and the next ticket in the chain is about to edit it.
- **Docs.** `docs/hosting/provider.md` and `packages/cadre-provider/README.md` were read in full against the new behaviour; the README's "five each … 2,000 containers" figure is right for the inclusive 10000–20000 default. `docs/hosting/cadre-host.md` → "Ports" was checked because it also counts a node's ports, and it is still accurate: four from the orchestrator's range plus one from the separate 21000–21255 range, which is cadre-host's different answer to the same problem.

### Tripwires parked

None new. The two the implementer parked were broadened rather than added to, and the one hole found here turned out to be a real latent defect rather than a conditional, so it was fixed instead of recorded.

### Tickets filed

None. The only major finding was the image-port release, which is a defect in this ticket's own diff and was fixed inline; everything else either already has a ticket or is a decision this review agrees with.

## Gates

`yarn lint` (eslint plus `check:docs`, 76 Markdown files OK), `yarn workspace @serfab/cadre-provider test` (32 files, 245 tests), its `typecheck` and `build`, and `yarn workspace @serfab/cadre-host test` (56 files, 472 passed, 7 skipped) all pass. No pre-existing failures surfaced.
