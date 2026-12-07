description: One file in the self-hosting manager holds three jobs at once — talking to the router, tracking which ports are open, and reporting the result — and it is about to grow a fourth. Move the port-tracking job into its own file first, changing no behaviour.
prereq: cadre-host-gives-each-hosted-node-a-strand-port-block
architecture: docs/hosting/cadre-host.md#port-mapping
files: packages/cadre-host/src/nat/nat-service.ts, packages/cadre-host/src/nat/types.ts, packages/cadre-host/src/nat/reachability.ts, packages/cadre-host/src/nat/__tests__
difficulty: medium
----

# Split the mapping table out of `NatService`

Third of five tickets from the plan of `hosted-strand-nodes-reachable-at-a-stable-external-address` (issue #80). A preparation step with no behaviour change: it clears the way for `cadre-host-makes-strand-ports-reachable-from-outside`, which adds a second kind of mapped port to this file.

## Why now

`packages/cadre-host/src/nat/nat-service.ts` is 963 lines (`wc -l packages/cadre-host/src/nat/nat-service.ts`) and its own class doc says what to do about it:

> NOTE: this file holds the settings/DDNS glue, the mapping table and the status assembly together (about 890 lines; the stale-address check lives in `address-watch.ts` for that reason); when the next capability lands here, move the mapping table (`NodeEntry` through `releaseUpnpRoutes`) into its own module.

The next capability is the ticket after this one, which adds a per-strand-port route beside each node's two control-port routes. Doing the move first keeps that ticket's diff about strand ports instead of about a file that grew past 1,200 lines.

## What to move

A new module `packages/cadre-host/src/nat/nat-mapping-table.ts` owning the table and nothing else: `NodeEntry`, `NodePortPair`, the route constructors (`noRoute`, `directRoute`, `manualRoute`), `portsOf`, `samePorts`, `PORT_KINDS`, and the methods from `NodeEntry` through `releaseUpnpRoutes` — the reconcile pass over the node list, mapping, renewal, the unmap grace, and the per-port route state.

What stays in `NatService`: settings load and write, gateway discovery, external-IP detection and the CGNAT flag, DDNS, the change-listener fan-out, `AddressWatch` wiring, the status-snapshot assembly, and `NatHandlers`.

The seam between them is the table's inputs and outputs, and it should be stated explicitly rather than left implicit in shared fields: the table takes the node source, the port mapper, the clock, the lease TTL and a "mappings are wanted at all" predicate (today: `upnpEnabled` and the effective network mode), and it answers with the per-node routes the snapshot assembly reads. Keep the existing serialization — one promise tail across reconcile and renewal passes — inside the table, since that is the invariant the two passes depend on.

This is a move, not a redesign. Do not change what a route means, when a mapping is renewed, how long the unmap grace is, or what the snapshot contains. If the move turns up a defect, finish the move and report the defect in the handoff rather than fixing it in the same diff.

## Edge cases & interactions

- **Pass serialization.** The one promise tail that keeps a state-change pass and a timer pass from mapping a port twice, or unmapping one the other is mapping, must end up wholly inside the new module. Verified by the existing NAT tests, which cover concurrent passes; check that they still exercise the tail after the move rather than passing because nothing races any more.
- **Mappings outlive the host process.** `stop()` clears timers only and never unmaps; the split must not give the new module a `stop()` that tears mappings down. By inspection.
- **The unmap grace** is keyed on when a node was first seen stopped, which is table state; it must move with the table, not be recomputed from the node list. By inspection.
- **Status assembly** reads routes the table owns. Hand out a copy or a read-only view rather than the live entry, so a snapshot cannot be mutated by the next pass. By inspection of `getStatus`.
- **`NatError` codes and the handler surface** are unchanged, so the local-UI error mapping and the CLI output need no edits. Verified by the existing server tests.
- **Test placement.** Tests that exercise the table through `NatService` keep working through it; do not rewrite them against the new module just because it is now reachable. Add nothing new: the behaviour is unchanged and already covered.

## Tests

None new. This is a move; the existing `packages/cadre-host/src/nat/__tests__` suite is the check that it was faithful. A new test here would be a second copy of coverage that already exists.

## TODO

- Read the current `nat-service.ts` end to end and list the fields the table and the rest actually share, before moving anything.
- Create `packages/cadre-host/src/nat/nat-mapping-table.ts` with a module doc stating what it owns, what it is given, and that pass serialization lives here.
- Move the types, helpers and methods named above; leave settings, IP detection, DDNS, listeners and snapshot assembly in `NatService`.
- Give the table an explicit constructor-injected input set (node source, port mapper, clock, lease TTL, the mappings-wanted predicate) instead of reaching back into `NatService`.
- Update `packages/cadre-host/src/nat/index.ts` exports if any moved symbol was exported.
- Update the `NatService` class doc: drop the "move the mapping table" instruction, name the new module, and restate the file's remaining responsibilities and its new size.
- Run `yarn lint` and `yarn workspace @serfab/cadre-host test`; confirm the suite passes with no test edits beyond import paths.
