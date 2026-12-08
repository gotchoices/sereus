description: A node run by the self-hosting manager behind a home router can now be reached for the workspaces it shares, because the one port those workspaces answer on is opened on the router alongside the node's own two, with an instruction telling the operator what to forward when the router will not do it automatically.
architecture: docs/hosting/cadre-host-nat.md
files: packages/cadre-host/src/nat/nat-mapping-table.ts, packages/cadre-host/src/nat/nat-service.ts, packages/cadre-host/src/nat/reachability.ts, packages/cadre-host/src/nat/types.ts, packages/cadre-host/src/nat/nat-store.ts, packages/cadre-host/src/hosted/hosted-node-watcher.ts, packages/cadre-host/src/hosted/hosted-node-service.ts, packages/cadre-host/src/bin/host.ts, packages/cadre-host/src/bin/nat-output.ts, packages/cadre-host/src/orchestrator/host-process-orchestrator.ts, packages/cadre-host/ui/src/routes/Connectivity.svelte, packages/cadre-host/ui/src/components/NodeReachabilityCard.svelte, packages/cadre-host/ui/src/lib/reachability.ts, docs/hosting/cadre-host-nat.md, docs/hosting/cadre-host.md
difficulty: hard
----

# Review: cadre-host makes its nodes' strand ports reachable from outside

Implemented from `tickets/implement/4-cadre-host-makes-strand-ports-reachable-from-outside.md` on 2026-12-07. `yarn lint`, `yarn workspace @serfab/cadre-host typecheck`, `yarn workspace @serfab/cadre-host test` (469 passed, 7 skipped, 56 files) and `yarn workspace @serfab/cadre-host build` (server + Svelte UI) all pass. `@serfab/cadre-core` was rebuilt because a doc citation in its `src/types.ts` moved; `@serfab/integration-tests` typechecks against the new cadre-host types.

## What now happens

A hosted node's row in the NAT mapping table holds **three** routes instead of two: its libp2p TCP port, its libp2p WebSocket port, and the one shared WebSocket port every strand it serves is published on. All three are mapped, renewed and released on the same schedule, through the same `PortMapper`, under the same unmap grace.

The strand port is mapped only once the node's own `/status` reports it bound the number cadre-host assigned it, and only at that number: a router that grants a different external port has the mapping given up and the route records why. Where UPnP is unavailable the operator declares the host-wide range forwarded once (`strandRangeForwarded`), and every node's strand port then reads as a `manual` route at its own number. With a route to the strand ports, cadre-host declares a port-less host (`CADRE_PUBLIC_HOSTS`) in `lan` mode too, which is what each strand node expands against the port it bound — the thing that makes a hosted node's strands joinable from another party.

## Where the pieces are

- **`nat-mapping-table.ts`** — the whole mapping change. `PortKind` (`tcp` | `ws`) stayed as it was and a wider internal `RouteSlot` (`tcp` | `ws` | `strand`) replaced it inside the table, so the per-node `forwards` map and its validation are untouched. `refreshStrandSlot` reads the report into the row each pass; `strandConfirmed` is the single predicate that gates mapping, renewal and the slot's own state; `unconfirmedStrandRoute` builds the route that says what is wrong. The identity-port rule is in `mapRoute` and `releaseTranslatedStrandPort`.
- **`nat-service.ts`** — `NatServiceOptions.strandPorts` (the `StrandPortSource`), subscribed in `start()` and released in `stop()` so a report change triggers a pass; `declaresHost()` holds the new `lan`-mode condition; the snapshot gained `strandRange` / `strandRangeForwarded`.
- **`hosted-node-watcher.ts`** — keeps the latest `/status` strand-port report per node id in memory, drops it with the record, and emits the existing `changed` notification when the port moves. `HostedNodeService.strandPortsOf` exposes it.
- **`host.ts`** — the two services reach each other late-bound (the NAT service is the hosted-node service's address source; the hosted-node service is where the NAT service learns the reports), so the hosted-node service is now built **before** `natService.start()`. Also adds `cadre-host nat settings --strand-range-forwarded` / `--no-strand-range-forwarded`.
- **`NatNodeSource` gained `strandPortRange()`** — the range is the orchestrator's own fact, and the snapshot and every remedy sentence name it. `HostProcessOrchestrator`'s private `strandPortRange` field was renamed `strandRange` to free the method name.

## What to test by hand

A real check needs a router with UPnP, two hosted nodes and a second party; short of that, these are the paths worth exercising.

- **`cadre-host nat status` behind a router.** A `Strand ports:` block appears with the range, the ports in use, the LAN address to forward to, and the command to run afterwards; each node block gained a `Strands` line. Rendered output was checked by driving `printNatStatus` against a sample snapshot — nothing automated covers the printer.
- **The Connectivity page.** A `Strand ports` card (LAN mode only) with the range, what is in use and the forward instruction; a `Strands` row in each node card; a new "I forwarded the strand port range on my router" checkbox beside the UPnP one, saved through `PUT /nat/settings`. The UI builds; **no UI test covers any of it.**
- **`strandRangeForwarded` end to end.** Set it, confirm `nat.json` carries it, confirm each node's strand route reads `manual` at its own number and that no UPnP mapping is attempted for it, confirm `publicHosts()` starts answering in `lan` mode, and confirm the running nodes are restarted once (rate-limited to one per node per 10 minutes).
- **A node that has not answered `/status` yet.** Its strand route is null and its reason says the node has not reported binding the port. Nothing should be mapped. By inspection only.
- **A node whose child was given no strand port** (fill the range, or shrink it with `strandPortRange`): `strandWsPortAssigned` is null and the reason says the range was full. `orchestrator-env-scrub.test.ts` already covers the allocation side; the reachability sentence is not covered.

## Tests added

Four specs in `packages/cadre-host/src/nat/__tests__/nat-service.test.ts`, each on branching the plan named:

- *releases a strand port the router moved to another external number…* — the identity-port rule: the route carries the granted number in its error, the delete is asked for, and the node's two control routes keep their mappings.
- *records a refused strand port on its own route…* — a router with room for two ports: the control ports map, the strand route carries the refusal, and the reason names the host-wide range rather than the one port.
- *maps no strand port the node did not confirm…* — two cases in one spec: a node reporting another number, and one reporting none. Neither port is asked of the router (asserted on `mapCalls`), and each route and reason says which case it is.
- *declares a host only when the strand ports behind it are reachable* — the rule the whole feature turns on, four cases: a UPnP gateway found, carrier-grade NAT, no resolvable public host, and UPnP off with the range declared forwarded.

One existing spec was **rewritten**, not just adjusted: *asks for a restart when the mode switch moves only the declared host* relied on `lan` mode declaring nothing, which is exactly what this ticket changes. It now isolates the same property by flipping `strandRangeForwarded` with the control ports on identity-number manual forwards, so the declared host is still the only value that moves. Worth reading as a spec, not as a mechanical fixture update.

Fixtures touched: `FakeNodes` in the nat-service spec gained `strandPortRange()` and an optional strand assignment on `add`/`restart`; `statusBody` in the hosted-node spec gained `strandPorts` (its `/status` stub was missing a field `HealthStatus` requires, which is why six specs failed before it was added); `SAMPLE_CONNECTIVITY` and one `NodeReachability` literal gained the new fields.

No test was added for the status-snapshot fields, the settings key, the CLI printer or the UI: those are wiring and shape, as the plan said.

## Known gaps and things to look at

- **A wrongly detected CGNAT cannot be overridden for strands.** A per-node forward is believed under a detected CGNAT (the detection can misfire); a declared strand range is not — `declaresHost()` checks CGNAT first, as the plan specified, so no host is declared and every node's strands stay unjoinable until the detection clears. Recorded as a `NOTE:` at `declaresHost()` and as a limit in the document. It is an asymmetry a reviewer may judge differently from the plan; the alternative costs every strand node a dead address whenever the detection is right.
- **The strand reason text for a node with no `strandPorts` source wired.** `host.ts` always wires it, but a `NatService` built without it reports every assigned port as "not reported bound by the node yet" forever. Not reachable in production; flagged because the default is `undefined` rather than refused.
- **A persistently translating router costs one map/unmap pair per node per renewal cycle,** and the useless mapping lingers until its one-hour lease because the mapping library's delete names the internal port as the external one. Parked as a `NOTE:` at `releaseTranslatedStrandPort`; retrying is still right, since the conflict can clear.
- **`strandRangeForwarded` wins over `directMode`** in `reconcileRoutes`, so in `public` mode a declared range makes the strand route read `manual` rather than `direct`. Same port number either way, so only the label differs — and the control ports have always behaved this way. Not a `NOTE:`; named here so it is not read as an oversight.
- **No UI test at all** for the new card, row, checkbox or helpers (`strandRouteLabel`, `strandRangeInstruction`, `strandPortsInUse` in `ui/src/lib/reachability.ts`). The `ui/__tests__/` directory exists and the helpers are pure, so they are testable if a reviewer judges the branching worth pinning — `strandRangeInstruction` has four exit conditions.
- **Two copies of the forward sentence still exist.** `forwardAdvice` in `nat-output.ts` and `forwardInstruction` in the UI's `reachability.ts` already carried a `NOTE:` about this for the control ports; the strand range now adds a third and fourth copy of the same shape (`printStrandRange` and `strandRangeInstruction`). The existing `NOTE:`'s remedy — have the server send the port list — would cover all of them.

## Documentation

`docs/hosting/cadre-host.md` was 5,960 words of the 6,000-word gate, so **the NAT section was split into its own document**, `docs/hosting/cadre-host-nat.md` (3,059 words), with `cadre-host.md` down to 4,222 and keeping a short `## NAT and DDNS` section that points there — the anchor stays live for the tickets and docs that cite it. The NAT-owned limits moved with it. Every inbound link and source citation to a moved heading was updated: `docs/README.md`, `AGENTS.md`, `docs/network/relay.md`, `docs/network/strand-addressing.md`, `docs/hosting/cadre-host-api.md`, `packages/cadre-host/README.md`, `packages/cadre-core/src/types.ts`, four cadre-host source files, `Connectivity.svelte`, and three open tickets (`feat-cadre-host-children-reserve-on-a-relay`, `feat-cadre-host-nat-pmp-mapping`, `6-cadre-host-tells-each-node-which-strand-ports-are-reachable`).

Content changes a reviewer should read against the code: "Port mapping" gained *The strand port has three rules of its own*; "Manual port forwarding" gained the range forward and that both records are trusted and unverified; "Reachability verdict" explains why the verdict does not move; "The declared host every node inherits" states the three-part `lan`-mode condition; "What each network mode makes joinable" now answers yes for the behind-a-router row and the relay sentence is scoped to carrier-grade NAT alone. `docs/network/strand-addressing.md` needed only its cross-link repointed — its "A node's own public address" prose already described what this ticket ships.
