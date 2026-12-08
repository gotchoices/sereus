description: A node run by the self-hosting manager behind a home router can now be reached for the workspaces it shares, because the one port those workspaces answer on is opened on the router alongside the node's own two, with an instruction telling the operator what to forward when the router will not do it automatically.
architecture: docs/hosting/cadre-host-nat.md
files: packages/cadre-host/src/nat/nat-mapping-table.ts, packages/cadre-host/src/nat/nat-service.ts, packages/cadre-host/src/nat/reachability.ts, packages/cadre-host/src/nat/types.ts, packages/cadre-host/src/nat/nat-store.ts, packages/cadre-host/src/hosted/hosted-node-watcher.ts, packages/cadre-host/src/hosted/hosted-node-service.ts, packages/cadre-host/src/bin/host.ts, packages/cadre-host/src/bin/nat-output.ts, packages/cadre-host/src/orchestrator/host-process-orchestrator.ts, packages/cadre-host/ui/src/routes/Connectivity.svelte, packages/cadre-host/ui/src/components/NodeReachabilityCard.svelte, packages/cadre-host/ui/src/lib/reachability.ts, docs/hosting/cadre-host-nat.md, docs/hosting/cadre-host.md
----

# Complete: cadre-host makes its nodes' strand ports reachable from outside

Implemented in `ticket(implement): cadre-host-makes-strand-ports-reachable-from-outside`, reviewed 2026-12-07.

## What shipped

A hosted node's row in cadre-host's NAT mapping table holds three routes instead of two: its libp2p TCP port, its libp2p WebSocket port, and the one shared WebSocket port every strand it serves is published on. All three are mapped, renewed and released on the same schedule, through the same `PortMapper`, under the same unmap grace.

The strand port is mapped only once the node's own `/status` reports it bound the number cadre-host assigned it, and only at that number: a router that grants a different external port has the mapping given up, because a strand node derives its advertised address by expanding the declared host against the port it bound itself and no channel could tell it another number. Where UPnP is unavailable the operator declares the host-wide range forwarded once (`strandRangeForwarded` in `nat.json`, settable from the CLI and the Connectivity page), and every node's strand port then reads as a `manual` route at its own number. With a route to the strand ports, cadre-host declares a port-less host (`CADRE_PUBLIC_HOSTS`) in `lan` mode too — the thing that makes a hosted node's strands joinable from another party.

Design and limits are in `docs/hosting/cadre-host-nat.md`, which this change split out of `docs/hosting/cadre-host.md` (that document was 5,960 words of the 6,000-word gate). Every inbound link and source citation to a moved heading was repointed; `cadre-host.md` keeps a short `## NAT and DDNS` section pointing there, so the anchor other tickets cite stays live.

## Review findings

Read the implement diff first, then the handoff. Checked happy path, the strand-port state machine across every transition, the error paths, resource cleanup, both the CLI and UI surfaces, and every document the change touched.

### Fixed in this pass

- **A corrected strand-port report left the port unmapped for up to 30 minutes.** `refreshStrandSlot` kept whatever route the slot held once the node confirmed its port (`??=`). The only route an unconfirmed slot can hold is `unconfirmedStrandRoute`'s record of the node's disagreement, which carries an `error` — and `reconcileRoutes` reads a route with an error as a router failure and declines to ask for the port. So a node that reports no port (what a node whose shared listener binds after its `/status` first answers looks like) and then reports the right one had its strand port asked for only by the 30-minute renewal pass, while its status carried a now-false error. The slot now starts over when it becomes confirmed. Covered by *maps the strand port as soon as the node corrects its report*, which fails on the old code.
- **A strand reason stated something false and gave advice that could not work.** For a node that reported no bound port, the appended reason read "The strands this node serves answer on port 21001, which is not reachable from outside (the node reports no shared strand port bound…). On your router, forward TCP 21000-21255…" — the lead contradicted the parenthesis, and no router rule opens a port nothing is listening on (`reconcileRoutes` skips an unconfirmed slot whatever `strandRangeForwarded` says). `NodeRoutes` and `NodeVerdictInput` gained `strandWsPortConfirmed`, and `strandShortfall` now sends the unconfirmed cases to the node's own configuration and log with no router remedy. The confirmed-but-unrouted case keeps the range remedy unchanged. This also removed the one place the reason could offer a router remedy in `public` mode, where nothing needs forwarding.
- **Declaring the strand range forwarded did not re-route anything until the backstop pass.** `putSettings` ran a pass only when the UPnP toggle or the network mode moved, but `strandRangeForwarded` is read by the same `policy()` the table consults. The snapshot the call returns — exactly what `cadre-host nat settings --strand-range-forwarded` prints and what the Connectivity page shows after a save — carried the routes the old settings produced, for up to the 60-second reconcile interval. It now runs a pass, with the 10-second router discovery kept on the UPnP/mode arm alone: a strand range needs no router and is commonly declared *because* none answered, so that arm must not make the caller wait for a search. Covered by *re-routes the strand ports for the snapshot the strand-range write returns*, which fails on the old code.
- **`cadre-host nat status` offered a forward that cadre-host would then ignore.** `printStrandRange` printed the range forward and the `--strand-range-forwarded` command under a detected carrier-grade NAT, where `declaresHost()` does not believe a declared range (the accepted asymmetry recorded at that site and in the document). The UI already suppressed it. The CLI now prints the relay sentence instead, matching the page.
- **A source comment contradicted the code.** `host-process-orchestrator.ts` still said `CADRE_PUBLIC_HOSTS` is "set only in `public` network mode", which is the behaviour this ticket changed.
- **The duplicated forward sentence was under-counted.** The existing `NOTE:` at `forwardAdvice` named one other copy; the strand range added two more. Both `NOTE:`s now name all four and the single remedy that retires them (have the server send the ports to forward).
- **Test hygiene.** The four-case declared-host test depended on its last case running last, because all four rigs share one `nat.json` under the per-test temp root and only that case writes. Split so neither ordering nor the comment explaining it is needed.
- **A stale size claim.** `nat-service.ts`'s own line-count `NOTE:` read 780; the file is 800.

### Checked, no change

- **The strand shortfall is suppressed when a control port also fails.** Deliberate and documented, and no information is lost: the `Strands` line in `cadre-host nat status` and the `Strands` row in the node card report the strand state independently of the verdict.
- **A respawn onto a different strand port shows a wrong sentence briefly.** The row is rebuilt with no report, and the watcher's pre-respawn report is read until the poke-driven poll lands. Self-correcting within one poll, which the orchestrator's state change triggers at once, and — with the first fix above — the port is then mapped on that same pass. Not worth plumbing a report invalidation.
- **`strandRangeForwarded` outranks `directMode`,** so `public` mode plus a declared range labels the strand route `manual` rather than `direct`. Same port number either way, and the control ports have always behaved this way.
- **The accepted tradeoffs stand.** The carrier-grade-NAT asymmetry (`declaresHost()`) and the map/unmap pair a persistently translating router costs (`releaseTranslatedStrandPort`) each carry a `NOTE:` at their site with a stated revisit condition; neither condition has tripped, so neither was re-opened.
- **Resource cleanup and error handling.** The strand-report subscription is released in `NatService.stop()`; the watcher's report map is pruned in `forgetRemoved` alongside the other two; `releaseTranslatedStrandPort` and the per-node reconcile both contain their own throws. The late-bound wiring in `host.ts` now builds the hosted-node service before `natService.start()`, and nothing is spawned in between, so the "started before anything is spawned" invariant holds.
- **The management API needed no change.** `PUT /nat/settings` passes its body through as `Partial<Omit<NatSettingsFile, 'version' | 'forwards'>>`, which the new key joined, and `NatStore` validates and defaults it.

### No tickets filed, and no new tripwires

Nothing met the filing bar. The two findings that would have been candidates for a ticket — the unmapped-until-renewal window and the false reason text — are both fixed here, at the one site each, and are pinned by the two tests above. Nothing conditional surfaced that was not already parked at its site by the implementer, so no `NOTE:` was added.

### Tests

Two added, both for defects found here, both verified to fail on the implement commit. One existing fixture gained the new `strandWsPortConfirmed` field. Nothing was cut: the implementer's four specs each pin a distinct branch of the plan (the identity-port rule, a refusal, the two unconfirmed cases, the four arms of the declared-host condition) and none restates the implementation or verifies a mock.

**No test was added for the UI helpers** (`strandRouteLabel`, `strandRangeInstruction`, `strandPortsInUse`) that the handoff flagged as testable. The package's precedent is that none of their siblings is tested either — `ui/__tests__/` covers the API client, events, hosted-node labels, overall status and the router, and `routeLabel`, `forwardInstruction` and `manualPortText` have no specs — and the branching these mirror is covered end to end by the nat-service specs. `debt-cadre-host-ui-component-tests` already owns that gap on the board. Likewise nothing was added for the status-snapshot fields, the settings key or the CLI printer: those are shape and wiring. The printer's rendered output was instead driven by hand against three sample snapshots (not forwarded, CGNAT detected, declared forwarded) to confirm the new block and the `Strands` line read correctly.

## Validation

`yarn lint` (ESLint plus `check:docs`, 76 Markdown files), `yarn workspace @serfab/cadre-host typecheck`, `yarn workspace @serfab/cadre-host test` (472 passed, 7 skipped, 56 files), `yarn workspace @serfab/integration-tests typecheck`, and `yarn workspace @serfab/cadre-host build` (server and Svelte UI) all pass. No pre-existing failures surfaced.

## Not covered by any automated check

A real end-to-end check needs a router with UPnP, two hosted nodes and a second party. Short of that, these paths were reasoned through and read but not executed: the `strandRangeForwarded` round trip through a live `nat.json` and the one restart per node it should cause, a node that has never answered `/status`, and a node started with a full strand range. The Connectivity page's new card, row and checkbox build but were not exercised in a browser.
