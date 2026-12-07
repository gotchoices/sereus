----
description: The self-hosting manager's connectivity file was doing three jobs at once; the port-tracking job now lives in its own file, with no change to what the manager does. Reviewed and landed.
architecture: docs/hosting/cadre-host.md#port-mapping
files: packages/cadre-host/src/nat/nat-mapping-table.ts, packages/cadre-host/src/nat/nat-service.ts, packages/cadre-host/src/nat/index.ts, packages/cadre-host/src/nat/__tests__/nat-service.test.ts
----

# The mapping table is its own module

Third of five tickets from the plan of `hosted-strand-nodes-reachable-at-a-stable-external-address` (issue #80). A preparation step for `cadre-host-makes-strand-ports-reachable-from-outside`, which adds a third kind of mapped port. No behaviour change was intended and none landed.

## What shipped

`packages/cadre-host/src/nat/nat-mapping-table.ts` (new) owns the table: the row state per node (running, when it was first seen stopped, the route each port holds), the reconcile and renewal passes, the unmap grace, and the three triggers those passes run behind — `start()`, a node state change, and the backstop timers. `NodeEntry`, `NodePortPair`, the route constructors (`noRoute`, `directRoute`, `manualRoute`), `portsOf`, `samePorts`, `PORT_KINDS`, `NAT_UNMAP_GRACE_MS`, `NAT_RECONCILE_INTERVAL_MS` and `NatNodeSource` moved with it.

`nat-service.ts` went from 963 to 732 lines and keeps settings load and write, gateway discovery, external-IP detection and the CGNAT flag, DDNS, the change-listener fan-out, `AddressWatch` wiring, the status-snapshot assembly, `NatHandlers`, and the 5-minute probe timer.

The seam is eight constructor inputs and two reads. The table is handed its node source, the router, the clock, the lease TTL, a `policy()` predicate (whether mappings are wanted at all), a `manualForward(nodeId, kind)` lookup, and two notification hooks (`onNodesListed`, `onPassComplete`); it reaches for nothing else. `NatService` reads it back through `listRoutes()` for the snapshot and `routeFor(nodeId, kind, internalPort)` for the address prediction, both returning fresh objects.

Pass scheduling lives wholly in the table — the one promise tail, the event-pass coalescing, the node state-change subscription, and both backstop timers. A caller whose work must not interleave with a pass folds it into the same sequence through `run`, which hands its callback the unserialized passes so they are unreachable from outside it:

```ts
await this.table.run(async (pass) => {
  if (this.usesUpnp() && !this.gateway.found) await this.discoverGateway();
  await pass.reconcile({ mapMissing: true });
});
```

Public API is unchanged. `NAT_UNMAP_GRACE_MS`, `NAT_RECONCILE_INTERVAL_MS` and `NatNodeSource` keep their names and shapes, re-exported from `nat/index.ts` and `@serfab/cadre-host` out of the new module.

## Review findings

Read the implement diff (`ticket(implement): split-the-port-mapping-table-out-of-the-host-nat-service`) before the handoff, which flagged five things to check and two deliberate deviations. All seven are resolved below. The review question was faithfulness, and the move is faithful: no behaviour difference survived scrutiny.

### Fixed in this pass

- **`sweep` made its three callers wrap `run` by hand, and the event trigger did not use it at all.** The helper took a `() => Promise<void>` thunk, so each of the reconcile timer, the renewal timer and the startup pass read `this.sweep('x', () => this.run((pass) => ...))` — two nested arrow layers to say "a fire-and-forget pass" — and `queueEventPass`, which could not nest that way because it resets its queued flag inside the callback, carried its own copy of the catch-and-log instead. `sweep` now takes the pass callback directly and serializes it itself, which collapses all three call sites by a layer (the reconcile timer's line was 148 characters) and lets `queueEventPass` go through it, deleting the duplicate `.catch`. The log line is identical: `sweep`'s `'%s pass failed'` with trigger `event` produces the same text the deleted copy did.
- **The `NatMappingPolicy` doc comment overstated where the predicate is read.** It said "read afresh at every port's turn", which is true of the reconcile pass and not of the renewal pass, which reads it once at the top and then either runs or skips whole. Reworded to say both, and to keep the reason the value is never held on the table (a settings write lands between the awaits of a pass).

### Parked as a tripwire, not filed

- **The `ws` nullability chain has one root, and it is a pre-release accommodation.** `portsOf` widens its parameter to `ws?: number` although `NodePorts.ws` is required, because a handle read back from an older `state.json` lacks it. That single accommodation is why `NodeEntry.routes.ws`, `NodeRoutes.ws` and `NodeReachability.ws` are nullable, why `kindsOf` exists, and why nine `entry.routes[kind]!` assertions do. Dropping it would make `routes` a total `Record<PortKind, PortRoute>` and retire all of that at once. Conditional on a release-policy call that is not this ticket's and not `cadre-host-makes-strand-ports-reachable-from-outside`'s either — that ticket adds strand routes as a parallel list, so the assertion count does not grow — so it is a `NOTE:` at `portsOf` in `nat-mapping-table.ts` with its revisit condition, not a ticket.

### Checked and found sound

- **`reconcileRoutes` is equivalent despite the changed read granularity** — the handoff's first and largest worry. The policy is now read once at the top of each port's iteration instead of live at each of its three checks (`directMode`, `upnpInUse`, `gatewayFound`). Equivalent, and provably so rather than by inspection: every branch inside one iteration that contains an `await` ends in `continue`, so no await can separate one of those reads from the next. The per-iteration granularity itself is unchanged — the old code read the same three values inside the same loop. One substitution needed its own argument: the old UPnP-off test was `!this.currentSettings.upnpEnabled` and the new one is `!policy.upnpInUse`, which is `!(upnpEnabled && mode === 'lan')`. They agree because the `directMode` branch above has already returned for `public` mode and `NetworkMode` is exactly `'lan' | 'public'` (`nat/types.ts`), so the mode is `lan` at that point.
- **The forwards-pruning split preserves the order and the single node-list read.** `forgetMissingNodes` was one method doing two jobs; releasing routes for unlisted nodes stayed in the table and deleting their persisted manual forwards became `NatService.forgetForwardsOfMissingNodes`, driven by `onNodesListed`. Both still run in the same pass, before the per-node loop, over one `listNodes()` call, in the same order — and the second loop still iterates the *settings* keys rather than the table rows, so a forward left behind by a node that vanished while the host was down is still pruned. A rejection from the route-release half still skips the forward half and the node loop, exactly as it did when they shared one method.
- **The narrowed `start()` window cannot be reached.** The handoff correctly identified that the reconcile gate moved from `NatService.started` (set at the first line of `start()`) to the table's own `started` (set at the end of it), so a `reconcile()` racing `start()` now returns without doing anything where before it ran a pass against a possibly-undiscovered router. `bin/host.ts` awaits `natService.start()` before it constructs `HostedNodeService`, starts the supervisor, wires `onNodeAddressesStale` or mounts the management API, so nothing exists yet that could call in; `putForward` — the one caller gated on `NatService.started` rather than the table's — is reachable only through that API. The new behaviour is also the better of the two, and the startup pass follows immediately either way. No change made.
- **The new `debug` namespace fits the convention and nothing depends on the old one.** The table logs under `cadre:host:nat-mapping`, which sits beside the eight other `cadre:host:nat-*` namespaces the subsystem already uses (`nat-port-mapper`, `nat-external-ip`, `nat-address-watch`, …) rather than nesting under `nat-service`. Nothing outside the source names any of them — no doc, README, UI or script greps for `cadre:host:nat-service` — and `DEBUG=cadre:host:*` still catches everything.
- **The probe timer's inlined `catch` is right as it is.** The handoff offered the one-helper-per-module split as a reviewer's call. `nat-service.ts` now has exactly one fire-and-forget timer, so a `sweep` helper there would have one call site; inlining it is correct, and the `sweep` rework above removed the shape that made the two look like a split of one thing.
- **Mappings still outlive the host process.** `NatMappingTable.stop()` clears the timers and the subscription and unmaps nothing; `portMapper.stop()` stayed in `NatService.stop()`, where it is client-resource release rather than unmapping. `UpnpPortMapper.stop()` deliberately forgets the gateway instead of calling `gateway.stop()`, which would delete every mapping this process made.
- **The status snapshot is now strictly safer.** `listRoutes` and `routeFor` run every route through a private `readRoute`, which spreads. The old `effectiveRoute` returned the live route object by reference whenever its lease had not expired, so snapshot objects handed to the UI and the change listeners aliased table state. Nothing mutated a route in place — every write assigns a fresh object — so this is a guarantee made explicit rather than a bug fixed, but it is the guarantee the next ticket's larger snapshot wants.
- **The unmap grace is unchanged.** `stoppedSince` is row state set by `reconcileNode` and never recomputed from the node list; a released row stays released without re-unmapping, because `releaseUpnpRoutes` only touches routes whose source is still `upnp`.
- **`NatError` codes and the handler surface are untouched.** `createNatHandlers` does not appear in the diff at all, and the moved symbols keep their names and shapes on the public surface. Confirmed end to end by `yarn workspace @serfab/integration-tests typecheck`, which checks `integration-tests/src/harness/test-cadre-host.ts` against the built `@serfab/cadre-host` types.

### The new spec: kept, and its claim independently verified

The ticket said "none new" and one landed — `nat-service.test.ts` → "holds a queued pass until the running one is done, rather than letting the two map at once". Kept, and the measurement behind it reproduced rather than taken on trust: with `const next = this.tail.then(begin, begin)` replaced by `const next = begin()` in `NatMappingTable.run`, that spec is the only failure in the file (1 failed, 26 passed), and it fails on the assertion the implementer named, with the two ports of node `b` reaching the fake router while node `a`'s renewal is still held. So the suite genuinely did not prove the serialization before the move, and now does. It earns its place by the project's bar: it pins the one invariant this ticket was asked to preserve, on real branching, at the layer the ticket required (driven through `NatService`, not against the new module), and it is deterministic — the test holds the gate, so the correct path's outcome does not depend on timing.

`NatNodeSource` also moved without being on the ticket's list, which is right: it describes the table's node-list input and nothing else uses it.

### No tests cut, and no other tests added

The 26 existing specs still drive the table through `NatService` and none of them restates the implementation or verifies a mock, so none was cut. Nothing else was added: everything the review checked above is either provable from the code (the policy-read equivalence, the `lan`-mode substitution), unreachable (the `start()` window), or already covered.

### Nothing filed, and why

No finding reached the filing bar. The two things fixed were minor and fixed here; the one class-level observation is conditional on a release-policy decision and went to a `NOTE:` instead, per the tripwire rule. Nothing latent turned up: the module is a verbatim move whose one real transcription risk (the policy read) proved equivalent, and the one unguarded `await` in it — `unmapRoute` calling `portMapper.unmap` with no try — is contained, because `UpnpPortMapper.unmap` logs and swallows every failure and so never rejects. Worth knowing for a future `PortMapper` implementation; not worth a ticket while there is one.

### Docs: checked, correctly left alone

`docs/hosting/cadre-host.md` → "Port mapping" opens "`NatService` keeps one table keyed by node id", which is still true at the level that document operates: `NatMappingTable` is not a published export, and the section describes the model (UPnP by default, a manual forward wins, leases, which nodes, shutdown unmaps nothing) rather than the file layout. Every file the change touched was read, plus the ones it should have touched — the surrounding doc sections, `packages/cadre-host/README.md` and the contributing docs name no NAT source file and no spec file, and nothing anywhere documents a `debug` namespace. The agreed deviation is recorded here rather than left silent. `cadre-host-makes-strand-ports-reachable-from-outside` rewrites this section anyway, and arrives with 50 words of headroom against the 6,000-word gate — a constraint its own ticket already carries.

## Validation

- `yarn lint` — clean (ESLint plus `check-docs`: 75 Markdown files OK).
- `yarn workspace @serfab/cadre-host exec tsc -p tsconfig.typecheck.json --noEmit` — clean.
- `yarn workspace @serfab/cadre-host test` — 56 files, 465 passed, 7 skipped. No pre-existing failures surfaced, so `tickets/.pre-existing-error.md` was not written.
- `yarn workspace @serfab/integration-tests typecheck` — clean, against the `@serfab/cadre-host` build the implement stage produced.
- Final sizes (`wc -l`): `nat-mapping-table.ts` 462, `nat-service.ts` 732. The latter's class doc states its own size and the two modules it split toward; the remaining length is settings/DDNS glue plus status assembly, most of it doc comments.
