description: The self-hosting manager now hands each node it runs its own block of shared-workspace ports out of one range an operator could forward, and notices when the address it told a node about has changed. Review the allocation, the persistence and the new comparison.
prereq: strand-nodes-take-their-listen-ports-from-a-configured-block
architecture: docs/hosting/cadre-host.md#ports
files: packages/cadre-provider/src/service/port-allocator.ts, packages/cadre-provider/src/index.ts, packages/cadre-host/src/orchestrator/host-process-orchestrator.ts, packages/cadre-host/src/orchestrator/types.ts, packages/cadre-host/src/orchestrator/port-allocator.ts, packages/cadre-host/src/orchestrator/state-store.ts, packages/cadre-host/src/nat/address-watch.ts, packages/cadre-host/src/nat/nat-service.ts, docs/hosting/cadre-host.md, packages/cadre-host/README.md
difficulty: medium
----

# cadre-host gives each hosted node a strand port block

Second of the tickets from the plan of `hosted-strand-nodes-reachable-at-a-stable-external-address` (issue #80). The allocation and plumbing half landed: cadre-host now owns the strand ports of the nodes it runs, and records the declared host it gave each one. Nothing maps or forwards those ports yet — that is `cadre-host-makes-strand-ports-reachable-from-outside`.

## What landed

**One strand port range per host, carved into per-node blocks.** `HostProcessConfig` gained `strandPortRange` (default 21000..21255) and `strandPortBlockSize` (default 64). `HostProcessOrchestrator` keeps a second `PortAllocator` over that range, separate from the node-port one, and refuses at construction when the two ranges overlap, when the block size is not a whole number above zero, when it is wider than the range, or when the range is inverted. A node's block reaches the child as `CADRE_STRAND_PORT_START` / `CADRE_STRAND_PORT_END`, which the child's own strand-port assignment reads (landed in `strand-nodes-take-their-listen-ports-from-a-configured-block`).

**Block methods on the shared allocator.** `PortAllocator.allocateBlock(size)` / `releaseBlock` / `reserveBlock`, plus an exported `PortBlock` type, in `packages/cadre-provider/src/service/port-allocator.ts` — the module both orchestrators share, because `provider-publishes-a-strand-port-block-per-container` needs the same methods.

**The block travels with the handle.** `Handle` and `ManagedNodeInfo` gained `strandPortBlock?` and `declaredHosts`; both are persisted in `state.json` and every persisted block is reserved in `init()` before new allocations are served. A re-spawn reuses the dropped handle's block, and a full range is fail-soft: the child starts with no `CADRE_STRAND_PORT_*` and its strand nodes take operating-system ports, logged, never fatal.

**The declared host is now compared.** `AddressWatch.check` takes one expectation record per node (`ExpectedNodeAddresses`: announced addresses plus declared hosts) and compares both as sets, under the one rate limit and the one fire-and-forget restart. `NatService.publish` supplies the declared hosts from `publicHosts()`. **This is the whole of the open backlog ticket `bug-hosted-node-keeps-stale-declared-hosts` — same root cause, same site. It can be closed rather than re-planned.** (This ticket did not edit it.)

## Use cases to validate

- **An operator forwards one range.** 21000–21255 covers every hosted node's strands, whatever strands come and go. Verify the blocks are disjoint and packed against the bottom of the range, so the ports actually in use are as few as the node count demands.
- **A node restarts and keeps its strand addresses.** A respawn must come back on the block it had, or every strand it serves publishes a new address at once. Check the persisted block, the `init()` reservation, and the re-spawn reuse together.
- **An operator switches `cadre-host nat settings --network` between `lan` and `public`.** Every running node should be restarted once, even though its announced addresses are byte-identical across the switch. That was the bug; the restart is now driven by the declared host.
- **A machine with the range full.** The next node still starts, with no block, and its strands are where they were before the range existed. Nothing reports the shortage yet (ticket 4 does).
- **An upgrade over an existing `state.json`.** Handles persisted before this change have no block and no declared hosts: a re-spawn gets a fresh block (its strands' addresses move once), and in `public` mode the first address check restarts each node once. By inspection — no spec covers the upgrade path.

## Deviations from the implement ticket, and why

- **`AddressWatch.check` takes one combined expectation record, not a second positional function.** The backlog ticket this closes asked for the invariant, not the narrow fix: "every address-shaped thing a child is spawned with should be recorded on that child's node record and compared by the staleness check." A record named `ExpectedNodeAddresses` makes a third such value impossible to add to the spawn without the check seeing it; two positional callbacks would not.
- **`reusedStrandPortBlock` declines a block that is not a whole run inside the configured range.** Not asked for. An operator who moves or narrows the range between runs would otherwise have a re-spawn reuse ports this allocator does not track, and the next node's fresh block could overlap a running child's. Declining means the node's strand addresses move once, which is what moving the range costs anyway.
- **`packages/cadre-host/README.md` does not list the two fields as configuration keys.** The TODO asked for that, but nothing threads `portRange` — let alone the new fields — from `host.config.json`; they are `HostProcessConfig` fields that only `src/bin/host.ts` can set, and it passes neither. Listing them in the README's `host.config.json` table would tell an operator they can set something they cannot. Instead the Reachability section's claim that a strand's port is "chosen by the operating system, which no forward and no mapping names" was corrected and now names the range and the per-node block. **If an operator-settable key is wanted, that is a new ticket, not a review finding against this one.**
- **One test beyond the ticket's list, at the `NatService` seam.** See below.

## Tests

New, with what each verifies:

| Spec | What it pins |
|---|---|
| `cadre-provider/src/service/__tests__/port-allocator.test.ts` → `PortAllocator blocks` (6 cases) | The lowest contiguous run is taken and the next block packs against it; a run broken by a used port is skipped for the next whole one; an exhausted range throws and holds nothing partially; a block size that is not a whole number above zero is refused; a released block is allocatable again; `reserveBlock` skips ports outside the range |
| `cadre-host/src/nat/__tests__/address-watch.test.ts` (new file, 2 cases) | A restart is asked for when only the declared hosts differ, and for nothing when both expectations match (order-insensitively) |
| `cadre-host/src/nat/__tests__/nat-service.test.ts` → "asks for a restart when the mode switch moves only the declared host" | The `lan` → `public` switch restarts the node **while the announced addresses stay byte-identical** — the reproduction of `bug-hosted-node-keeps-stale-declared-hosts` at the seam where the two expectations are assembled |
| `cadre-host/src/__tests__/orchestrator-ports.test.ts` → `reusedStrandPortBlock` (2 cases) | A dropped handle's block comes back (last handle wins); a missing, inverted, non-integer or out-of-range block is declined so a fresh one is allocated |
| `cadre-host/src/__tests__/orchestrator.test.ts` → `strand port configuration` (2 cases) | Construction refuses an overlapping range naming both, an over-wide block size, a non-positive block size and an inverted range |
| `cadre-host/src/__tests__/orchestrator-env-scrub.test.ts` → 2 new cases | Two children get disjoint blocks matching what their handles hold, passed as `CADRE_STRAND_PORT_START` / `_END`; a child spawned over a full range gets neither var (absent, not empty — an empty value would fail the child's config check) and still runs |

Extended: `orchestrator.test.ts`'s "comes back on its own ports **and strand port block** even when lower ones are free" — the discriminating case, since the removed sibling frees a lower block.

Why the extra `nat-service` case: the `AddressWatch` unit spec pins the comparison, but a wiring that supplied a constant `declaredHosts: []` would satisfy it while leaving the original bug in place. The behaviour the backlog ticket named lives at the seam, so it is pinned there.

Not covered, deliberately: the `state.json` round-trip of the two new fields (shape a type already holds), the `/api/nodes` passthrough (the route returns `listNodes()` whole), and the no-`await` window in `createContainer` (`launchChild`'s non-Promise return type is the compile-time guard).

## Validation run

```
yarn lint                                   # eslint + check-docs, clean
yarn workspace @serfab/cadre-host test      # 56 files, 464 passed, 7 skipped
yarn workspace @serfab/cadre-provider test  # 32 files, 240 passed
yarn workspace @serfab/cadre-host typecheck # clean (covers the specs)
```

No pre-existing failures surfaced.

## Known gaps for the reviewer

- **No real `cadre-cli` child was started with a block.** Both orchestrator specs use a fake CLI, so what is verified here is that the right numbers reach the child's environment. That the child then binds inside its block is ticket one's landed behaviour with its own specs in `@serfab/cadre-core`; the two halves have not been exercised end to end.
- **`docs/hosting/cadre-host.md` is at 5,950 words against the 6,000-word gate.** A note saying so is appended to `cadre-host-makes-strand-ports-reachable-from-outside`, whose TODO calls for substantial additions to that document.
- **The block may not survive the plan above it.** `plan/3.4-feat-strand-nodes-share-one-websocket-port` was approved by the maintainer while this ticket was being implemented, and tickets 3.5, 4 and 5 are now gated on it. That plan's second question is explicitly whether the per-node block stays at all, and it is the plan's job to answer it and file any trim as its own implement ticket. **Not a review finding here:** this ticket's work is what the plan reasons about, and the shared-port design still needs a port per node from somewhere.
- The `NOTE:` about `nat-service.ts`'s size was refreshed to "about 970 lines"; the split it asks for is `split-the-port-mapping-table-out-of-the-host-nat-service`.
