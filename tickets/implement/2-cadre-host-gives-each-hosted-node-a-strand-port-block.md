description: The self-hosting manager picks the ports for each node it runs, but not the ports those nodes use for shared workspaces. Have it hand each node its own block of workspace ports out of one range the operator can forward, and notice when the address it told a node about has changed.
prereq: strand-nodes-take-their-listen-ports-from-a-configured-block
architecture: docs/hosting/cadre-host.md#ports
files: packages/cadre-host/src/orchestrator/host-process-orchestrator.ts, packages/cadre-host/src/orchestrator/types.ts, packages/cadre-host/src/orchestrator/port-allocator.ts, packages/cadre-host/src/orchestrator/state-store.ts, packages/cadre-host/src/nat/address-watch.ts, packages/cadre-host/src/nat/nat-service.ts, packages/cadre-provider/src/service/port-allocator.ts, packages/cadre-host/src/__tests__/orchestrator-env-scrub.test.ts, docs/hosting/cadre-host.md
difficulty: medium
----

# cadre-host gives each hosted node a strand port block

Second of four tickets from the plan of `hosted-strand-nodes-reachable-at-a-stable-external-address` (issue #80). This one is the allocation and plumbing half on the cadre-host side: the manager starts owning the strand ports of the nodes it runs, and starts tracking the declared host it gave each node. Making those ports reachable from outside — UPnP, the manual forward, the reporting — is the next ticket, `cadre-host-makes-strand-ports-reachable-from-outside`.

## What changes

### One strand port range per host, carved into per-node blocks

`HostProcessConfig` gains two fields:

```ts
/** Ports the hosted nodes' strand listeners are taken from. Default 21000..21255. */
strandPortRange?: { start: number; end: number };
/** How many strand ports each hosted node gets. Default 64. */
strandPortBlockSize?: number;
```

One contiguous host-wide range, carved into a disjoint block per node, is what makes the next ticket's manual forward a single instruction: an operator forwards one range on the router and every node's strands are covered, whatever strands come and go. A per-node block is what lets the child allocate its own ports without talking to the manager — it gets `CADRE_STRAND_PORT_START` and `CADRE_STRAND_PORT_END` and does the rest itself (`strand-nodes-take-their-listen-ports-from-a-configured-block`).

The default range sits above the existing node port range (10000..20000) and is refused at construction when the two overlap, naming both — a node's control port and one of its own strand ports must never be the same number. Also refused: a block size larger than the range, a non-positive block size, an inverted range.

Why 64 as the block default, and 256 as the range: a strand node's two listen entries (TCP and WebSocket) take two ports, so 64 ports is 32 strands per node and 256 ports is 4 nodes. Both are enlargeable, and the next ticket reports the usage so an operator can see when to enlarge.

A wide default costs almost nothing, which is why these numbers are generous. The range is forwarded as one router rule, so its width is the same instruction whatever the number; and what the router's mapping table holds is driven by the ports that are actually bound, not by the range (`cadre-host-makes-strand-ports-reachable-from-outside` maps bound ports only, and only the WebSocket ones). The constraint that bites first is therefore that table, commonly 32 to 128 entries, which at one entry per open strand holds roughly 32 to 128 open strands across the whole machine. A narrow range would put a second, lower ceiling underneath it for no benefit. The numbers were settled by the research ticket `strand-nodes-share-one-websocket-port`, which also records why a strand node takes a port of its own rather than sharing one (`backlog/feat-strand-nodes-share-one-websocket-port`).

### Allocating a block

`PortAllocator` gains one method, in `packages/cadre-provider/src/service/port-allocator.ts` — the module whose own doc already calls it shared by both orchestrators, and cadre-provider needs the same method in ticket `provider-publishes-a-strand-port-block-per-container`:

```ts
/**
 * The lowest contiguous run of `size` free ports in the range, marked used.
 * Throws when the range holds no such run.
 */
allocateBlock(size: number): { start: number; end: number };
/** Give a block back. */
releaseBlock(block: { start: number; end: number }): void;
/** Hold a block during restart rehydration; ports outside the range are skipped, as `markUsed` does. */
reserveBlock(block: { start: number; end: number }): void;
```

cadre-host keeps a second `PortAllocator` over `strandPortRange`, separate from the node-port one, so a strand block can never be handed a control port.

### The block travels with the handle

`Handle` and `ManagedNodeInfo` gain:

```ts
/** The strand ports this node's strands are taken from; absent when the range had no room. */
strandPortBlock?: { start: number; end: number };
/** The declared hosts the child was started with (`CADRE_PUBLIC_HOSTS`). */
declaredHosts: string[];
```

Both are persisted with the handle in `state.json` and reserved on rehydrate, for the reason `reusedNodePorts` exists: a node that comes back on different strand ports is one whose strands' published addresses all went stale at once. A re-spawn reuses the dropped handle's block; `init()` reserves every persisted block before serving new allocations.

Allocation happens in the same synchronous, `await`-free window as `allocateNodePorts`, and the caller releases it on any throw out of `launchChild`, exactly as it does the node ports.

**A full range does not fail a spawn.** `allocateBlock` throwing is caught, logged, and the child starts with no `CADRE_STRAND_PORT_*` — its strands take operating-system ports and are not reachable from outside, which is where they are today. The next ticket reports it. Refusing to start an always-on node because a port range is full would be worse than starting it with the reachability it has now.

### The declared host becomes a tracked fact

`AddressWatch` today compares one thing per running node: the public addresses it was started announcing (`CADRE_APPEND_ANNOUNCE_ADDRS`) against what the host would hand out now, and asks for a restart when they differ. Nothing records or compares the second thing a child is given, `CADRE_PUBLIC_HOSTS` — the port-less host every node inside the child, strand nodes included, expands against the ports it bound itself. So a change that moves only the declared host reaches nothing already running.

That matters here because the next ticket makes cadre-host start declaring a host in `lan` mode once the strand range is reachable. Without this change, the moment the router mapping first succeeds reaches no running child, and the strands of every node started before it stay unreachable until someone restarts them by hand.

So: `AddressWatch.check` takes a second expectation and compares the declared hosts as a set too, under the same rate limit and the same fire-and-forget restart. One restart covers both differences.

This is the whole of the open backlog ticket `bug-hosted-node-keeps-stale-declared-hosts` (same root cause, same site). Say so in the handoff so it can be closed rather than re-planned; do not edit that ticket from here.

## Edge cases & interactions

- **The strand range overlapping the node port range** is refused at construction, naming both. Verified by a test.
- **A full strand range** starts the child with no block (fail-soft, logged). Verified by a test on `allocateBlock` exhaustion plus inspection of the catch at the call site.
- **A re-spawn** reuses the dropped handle's block, like its ports. Verified by a test: terminate and re-create keeps the same block.
- **A handle persisted before this change** has no block and no `declaredHosts`. Per the project's no-backwards-compatibility rule nothing special is done: `strandPortBlock` is absent, so a re-spawn allocates a fresh block (its strands' addresses move once, which is the cost of the upgrade), and `declaredHosts` reads as `[]`, so the first address check restarts the node once. By inspection.
- **Two spawns at once** cannot be handed overlapping blocks: allocation is synchronous inside the existing no-`await` window. By inspection — the ticket must not add an `await` to `launchChild`.
- **A block freed while a rehydration pass is in flight.** cadre-host rehydrates from its own `state.json`, synchronously in `init()`, not from an async daemon query as the provider does, so the provider's `settlePortRehydration` dance has no analogue here. By inspection.
- **`declaredHosts` and the restart rate limit.** A flapping router that keeps gaining and losing a mapping would ask for a restart per window per node; the existing 10-minute `NAT_ADDRESS_RESTART_MIN_INTERVAL_MS` already bounds that, and the second expectation shares it. By inspection.
- **A node in `spawning`, or stopped.** `AddressWatch.check` already skips anything not running. By inspection.
- **The block is not a secret and not trust-bearing** — it goes in `state.json` and the node list, like the ports beside it. By inspection.

## Tests

Two new unit specs, plus extensions to existing ones. No spec for the environment wiring on its own: `orchestrator-env-scrub.test.ts` already asserts the exact child environment, so the two new variables are one more expectation in a test that exists.

- `allocateBlock` / `releaseBlock` / `reserveBlock` in `packages/cadre-provider/src/service/__tests__`: the lowest contiguous run is taken; a run broken by a used port is skipped for the next whole one; a range with no run of the size throws; a released block is allocatable again; `reserveBlock` skips ports outside the range.
- `AddressWatch` asks for a restart when only the declared hosts differ, and does not when both expectations match.
- Extend `orchestrator-env-scrub.test.ts` with `CADRE_STRAND_PORT_START` / `CADRE_STRAND_PORT_END`, and `orchestrator.test.ts`'s re-spawn case with the block being reused.

## TODO

- Add `allocateBlock`, `releaseBlock` and `reserveBlock` to `PortAllocator` in `packages/cadre-provider/src/service/port-allocator.ts`, with the module doc extended to say the block methods serve the strand ports of both orchestrators.
- Add `strandPortRange` and `strandPortBlockSize` to `HostProcessConfig` with the defaults and the construction-time validation (overlap with `portRange`, block size versus range size, inverted range).
- Build the second `PortAllocator` in `HostProcessOrchestrator`; allocate a block per spawn inside the existing synchronous window; release it on throw and on removal; reuse a dropped handle's block on re-spawn.
- Add `strandPortBlock` and `declaredHosts` to `Handle` and `ManagedNodeInfo`; persist both in `state.json`; reserve every persisted block in `init()`.
- Pass `CADRE_STRAND_PORT_START` / `CADRE_STRAND_PORT_END` in the child environment block, with a comment saying what the child does with them and pointing at `docs/network/strand-addressing.md` → "A strand node rebinds the port it last bound".
- Record the declared hosts the child was started with on the handle, and give `AddressWatch.check` the second expectation; wire `NatService`'s check to supply it from `publicHosts()`.
- Write the two unit specs; extend the two existing orchestrator tests.
- Docs: `docs/hosting/cadre-host.md` — extend "Ports" with the strand port range and the per-node block (what the range bounds, what happens when it is full, that the range must not overlap the node port range), and extend "The declared host every node inherits" to say the declared host is now compared like the announced addresses and a change restarts the node. Add an item to that document's "Limits and accepted tradeoffs" for the fail-soft full range.
- `packages/cadre-host/README.md`: the two new configuration fields and their defaults.
- Run `yarn lint`, `yarn workspace @serfab/cadre-host test`, `yarn workspace @serfab/cadre-provider test`.
