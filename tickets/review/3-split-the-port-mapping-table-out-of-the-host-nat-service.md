description: The self-hosting manager's connectivity file was doing three jobs at once; the port-tracking job now lives in its own file, with no change to what the manager does. Review the move for faithfulness.
prereq: cadre-host-gives-each-hosted-node-a-strand-port-block
architecture: docs/hosting/cadre-host.md#port-mapping
files: packages/cadre-host/src/nat/nat-mapping-table.ts, packages/cadre-host/src/nat/nat-service.ts, packages/cadre-host/src/nat/index.ts, packages/cadre-host/src/nat/__tests__/nat-service.test.ts
difficulty: medium
----

# Review: the mapping table is now its own module

Third of five tickets from the plan of `hosted-strand-nodes-reachable-at-a-stable-external-address` (issue #80). A preparation step for `cadre-host-makes-strand-ports-reachable-from-outside`, which adds a third kind of mapped port. **No behaviour change was intended**, so the review question is faithfulness, not design.

## What landed

`packages/cadre-host/src/nat/nat-mapping-table.ts` (new, 454 lines) owns the table: `NodeEntry`, `NodePortPair`, the route constructors (`noRoute`, `directRoute`, `manualRoute`), `portsOf`, `samePorts`, `PORT_KINDS`, `NAT_UNMAP_GRACE_MS`, `NAT_RECONCILE_INTERVAL_MS`, `NatNodeSource`, and the reconcile/renewal passes with their route state.

`nat-service.ts` went from 963 to 732 lines and keeps settings load and write, gateway discovery, external-IP detection and the CGNAT flag, DDNS, the change-listener fan-out, `AddressWatch` wiring, the status-snapshot assembly, `NatHandlers`, and the 5-minute probe timer.

### The seam, stated explicitly

The table is constructed with eight inputs and reaches for nothing else:

```ts
new NatMappingTable({
  nodeSource, portMapper, now, leaseTtlMs,
  /** Whether mappings are wanted at all; read afresh at every port's turn, never cached. */
  policy: () => ({ upnpInUse, gatewayFound, directMode }),
  manualForward: (nodeId, kind) => number | undefined,
  /** Every reconcile pass reports the ids the node source listed. */
  onNodesListed: (listed: ReadonlySet<string>) => void,
  /** End of every pass, with the routes settled, still on that pass's turn of the tail. */
  onPassComplete: () => void,
})
```

`NatService` reads the table back through two methods, both returning fresh objects:

- `listRoutes(): NodeRoutes[]` — every row in node-id order, for the snapshot assembly.
- `routeFor(nodeId, kind, internalPort): PortRoute | null` — one port, for the address prediction.

Pass scheduling lives wholly in the table: the one promise tail, the event-pass coalescing, the node state-change subscription, and the reconcile and renewal backstop timers. Composite callers fold their own work into that sequence through `run`, which hands its callback the unserialized passes so they are unreachable from outside it:

```ts
await this.table.run(async (pass) => {
  if (this.usesUpnp() && !this.gateway.found) await this.discoverGateway();
  await pass.reconcile({ mapMissing: true });
});
```

## Two deliberate deviations from the ticket, both worth a reviewer's eye

**1. A new test, where the ticket said "none new."** The ticket's edge-case list asked me to "check that they still exercise the tail after the move rather than passing because nothing races any more." I checked by removing the tail (`const next = begin()` in place of `const next = this.tail.then(begin, begin)`) and re-running: **all 26 specs passed.** The suite never proved the serialization, before the move or after — the fake router is order-insensitive and every assertion is on final state, so two concurrent passes produce the same routes as two sequential ones. Since the tail is the invariant the ticket named as the thing that must survive the move, and the one `cadre-host-makes-strand-ports-reachable-from-outside` builds a third route kind on top of, I pinned it rather than only reporting it:

- `nat-service.test.ts` → "holds a queued pass until the running one is done, rather than letting the two map at once". The fake router's `onMap` may now return a promise, which the fake awaits; the spec holds the router inside node `a`'s renewal, spawns node `b` in that window, and asserts that none of b's ports reached the router while the renewal was held. Driven through `NatService`, not against the new module, as the ticket required for test placement.
- Verified to discriminate: with the tail removed it is the **only** failing spec (1 failed, 26 passed), and it fails deterministically — the test holds the gate, so no amount of waiting changes the correct path's outcome.
- If a reviewer judges this outside the ticket's scope, the thing to keep is the measurement, not the spec: the tail is otherwise untested.

**2. `NatNodeSource` moved too, and it was not on the ticket's move list.** It describes the table's node-list input, so it went with the table. Public API is unchanged — same name and shape, re-exported from `nat/index.ts` and `@serfab/cadre-host`.

## The ticket's edge cases, each as verified

- **Pass serialization wholly inside the new module** — yes; `NatService` has no tail of its own and every composite goes through `table.run`. Now covered by the spec above (it was not before).
- **Mappings outlive the host process** — `NatMappingTable.stop()` clears the timers and the subscription and unmaps nothing. `portMapper.stop()` stayed in `NatService.stop()`, where it is client-resource release, not unmapping. By inspection.
- **The unmap grace** — `stoppedSince` is row state in the table, set by `reconcileNode`, never recomputed from the node list. By inspection.
- **Status assembly cannot be mutated by the next pass** — `listRoutes` and `routeFor` both run every route through a private `readRoute`, which spreads. This is *stricter* than before: the old `effectiveRoute` returned the live route object by reference whenever its lease had not expired. Nothing mutated routes in place (every write assigns a fresh object), so the change is a guarantee made explicit, not a bug fixed.
- **`NatError` codes and the handler surface** — untouched; `createNatHandlers` is byte-identical. The cadre-host server tests pass.
- **Test placement** — the existing specs still drive the table through `NatService`; the only edit to them beyond the new spec is the `NAT_UNMAP_GRACE_MS` / `NatNodeSource` import path.

## What to check, in rough order of payoff

1. **Faithfulness of `reconcileRoutes`.** The policy is now read once per port iteration rather than live at each of its three checks (`directMode`, `upnpInUse`, `gatewayFound`). My reasoning that this is equivalent: within one port's iteration every branch that contains an `await` ends in `continue`, so no await separates one policy read from the next. Worth a second reading — it is the one place the move could have changed semantics silently.
2. **The forwards-pruning split.** `forgetMissingNodes` was one method doing two things: releasing routes for nodes no longer listed (now the table's) and deleting their persisted manual forwards (now `NatService.forgetForwardsOfMissingNodes`, driven by `onNodesListed`). Both still run in the same pass, in the same order, over the same single read of the node list — the second loop still iterates the *settings* keys, so a forward left behind by a node that vanished while the host was down is still pruned.
3. **A narrowed window during `start()`.** `reconcileOnce` used to be gated on `NatService.started`, set at the first line of `start()`; the pass is now gated on the table's own `started`, set by `table.start()` at the *end* of `start()`. So a `reconcile()` racing `start()` now returns without doing anything, where before it ran a pass against a possibly-undiscovered router. Nothing in the tree does this, and the startup pass follows immediately, but it is a real difference and I did not preserve it.
4. **`debug` namespace.** The table logs under `cadre:host:nat-mapping`; `nat-service.ts` keeps `cadre:host:nat-service`. Check nothing greps for the old namespace expecting mapping lines.
5. **The probe timer.** It no longer goes through a shared `sweep` helper (the table has its own, bound to its own logger); `nat-service.ts` inlines `void this.redetect().catch(...)` with the same `probe pass failed:` message. One helper in each module rather than one shared — reviewer's call on whether that reads as duplication.

## Not done, deliberately

- **`docs/hosting/cadre-host.md` → "Port mapping" was left alone.** It opens "`NatService` keeps one table keyed by node id", which is still true at the level the docs operate: `NatMappingTable` is not a published export, and naming it would push an internal collaborator into a document that owns the model rather than the file layout. Reviewer's call.
- `nat-service.ts` is still 732 lines. The ticket's goal was to clear the way for the next ticket, which adds to `nat-mapping-table.ts`; what remains here is settings/DDNS glue plus status assembly, and most of the length is doc comments. Its class doc now names the new module and states the remaining responsibilities and the size, with the "move the mapping table" instruction dropped.

## Validation run

- `yarn lint` — clean (ESLint plus `check-docs`: 75 Markdown files OK).
- `yarn workspace @serfab/cadre-host exec tsc -p tsconfig.typecheck.json --noEmit` — clean.
- `yarn workspace @serfab/cadre-host test` — 56 files, **465 passed, 7 skipped**. No pre-existing failures surfaced, so `tickets/.pre-existing-error.md` was not written.
- `yarn workspace @serfab/cadre-host build:server` then `yarn workspace @serfab/integration-tests typecheck` — both clean, which is what confirms the moved public types still satisfy `integration-tests/src/harness/test-cadre-host.ts`.
