description: The self-hosting manager now hands every node it runs its own block of shared-workspace ports, out of one range an operator can forward in a single router rule, and it notices when the address it told a node about has changed and restarts that node.
architecture: docs/hosting/cadre-host.md#ports
files:
  - packages/cadre-provider/src/service/port-allocator.ts (`PortBlock`, `allocateBlock`, `releaseBlock`, `reserveBlock`, `heldPartOf`), exported from `src/index.ts`
  - packages/cadre-host/src/orchestrator/host-process-orchestrator.ts (`strandPortAllocator`, `allocateStrandBlock`, `assertStrandPortRange`, `HeldPorts`, `reserveAllocations` / `releaseAllocations`, the `CADRE_STRAND_PORT_*` env block)
  - packages/cadre-host/src/orchestrator/port-allocator.ts (`reusedStrandPortBlock`)
  - packages/cadre-host/src/orchestrator/types.ts (`HostProcessConfig.strandPortRange` + `.strandPortBlockSize`, `Handle` / `ManagedNodeInfo` `.declaredHosts` + `.strandPortBlock`)
  - packages/cadre-host/src/orchestrator/state-store.ts (`PersistedHandle.declaredHosts` + `.strandPortBlock`)
  - packages/cadre-host/src/nat/address-watch.ts (`ExpectedNodeAddresses`, `staleFields`), packages/cadre-host/src/nat/nat-service.ts (`publish`)
  - docs/hosting/cadre-host.md ("Ports", "The declared host every node inherits", one "Limits and accepted tradeoffs" bullet), packages/cadre-host/README.md
  - packages/cadre-provider/src/service/__tests__/port-allocator.test.ts, packages/cadre-host/src/nat/__tests__/{address-watch,nat-service}.test.ts, packages/cadre-host/src/__tests__/{orchestrator,orchestrator-ports,orchestrator-env-scrub}.test.ts
----

# What landed

Second of the five tickets from the plan of `hosted-strand-nodes-reachable-at-a-stable-external-address` (issue #80). cadre-host now owns the strand ports of the nodes it runs. Nothing maps or forwards them yet — that is `cadre-host-makes-strand-ports-reachable-from-outside`.

**One strand port range per host, carved into per-node blocks.** `HostProcessConfig` gained `strandPortRange` (default 21000..21255) and `strandPortBlockSize` (default 64). The orchestrator keeps a second `PortAllocator` over that range, separate from the node-port one, and refuses at construction when the two ranges overlap, when the block size is not a whole number above zero, when it is wider than the range, or when the range is inverted. A node's block reaches the child as `CADRE_STRAND_PORT_START` / `CADRE_STRAND_PORT_END`, which the child's own strand-port assignment reads (landed in `strand-nodes-take-their-listen-ports-from-a-configured-block`).

**Block methods on the shared allocator.** `allocateBlock(size)` takes the lowest contiguous free run and marks it used, so blocks pack against the bottom of the range; `releaseBlock` and `reserveBlock` give one back and hold one during rehydration. They live in `cadre-provider`'s `port-allocator.ts` — the module both orchestrators share — because `provider-publishes-a-strand-port-block-per-container` needs the same methods.

**The block travels with the handle.** `Handle`, `ManagedNodeInfo` and `PersistedHandle` gained `strandPortBlock` and `declaredHosts`; every persisted block is reserved in `init()` before any new allocation is served, and a re-spawn comes back on the dropped handle's block (`reusedStrandPortBlock`, which declines a block that is not a whole run inside the currently configured range). A full range is fail-soft: the child starts with no `CADRE_STRAND_PORT_*` at all and its strand nodes take operating-system ports, logged, never fatal.

**The declared host is now compared.** `AddressWatch.check` takes one expectation record per node — `ExpectedNodeAddresses`, the announced addresses and the declared hosts together — and compares both as sets, under the one rate limit and the one restart. `NatService.publish` supplies the declared hosts from `publicHosts()`.

That comparison is the whole of the backlog ticket `bug-hosted-node-keeps-stale-declared-hosts`, including the invariant it asked for rather than the narrow fix ("every address-shaped thing a child is spawned with should be recorded on that child's node record and compared by the staleness check"). Verified against that ticket's text during review and **closed**: its file was deleted from `backlog/` rather than re-planned. The reproduction it described — a `lan` → `public` switch whose announced addresses come out byte-identical — is pinned at the `NatService` seam.

## Review findings

Read the implement diff (`ticket(implement): cadre-host-gives-each-hosted-node-a-strand-port-block`) before the handoff. Lint, both typechecks and both test suites were run after the fixes below; all green (details at the end).

### Fixed in this pass

- **A corrupt `state.json` could hang the manager's startup.** `reserveBlock` and `releaseBlock` walked the block's own `start..end`, and that pair reaches them straight off a persisted handle — `init()` reserves it with no validation, where the node ports beside it are filtered per port by `markUsed`. A file corrupted or hand-edited to a large `end` would drive a loop of that length through calls that are no-ops outside the range anyway; at `Number.MAX_SAFE_INTEGER` the host never finishes `init()`. Both methods now walk `heldPartOf(block)` instead — the block clipped to the allocator's range, `null` when that is nothing or either end is not a whole number. Fixed at the allocator rather than at the caller, which is where the invariant belongs: it covers `cadre-provider`'s own future block caller and any other, and the clamp is exact because a port outside the range can never be in the used-set. One test case pins it (see below).
- **The two allocators were held and freed by two statements at five sites.** `releasePorts(h.ports)` followed by `if (h.strandPortBlock) this.strandPortAllocator.releaseBlock(...)`, repeated in `init`, `createContainer`'s unwind, `dropStaleHandle`, `restoreDroppedHandles` and `removeContainer` — a shape where the sixth site forgets one half, which is the same failure mode the closed backlog ticket above complained about for the spawn-time addresses. The two private helpers now take one `HeldPorts` record (both fields optional, so the part-finished allocation in the unwind uses the same call) and move the node ports and the strand block together.
- **The default range's stated rationale contradicted its own arithmetic.** The `DEFAULTS` comment said the range is "wide enough that the range is never the first ceiling a deployment meets: what bites first is the router's mapping table", and the document's bullet said "both defaults are wide because width costs nothing here". Neither is true of the range: 256 ports at 64 per node is **four nodes**, and the fifth gets no block, whatever the router's table holds. The block size is what the router-table argument actually justifies. Both the comment and the bullet now say which setting bounds what, and the bullet points at the limits section that owns the fail-soft consequence. The default itself was left alone — see the first item under *Recorded, not filed*.
- **Two stale sentences in the section the change touched.** `docs/hosting/cadre-host.md` → "The declared host every node inherits" still said a strand node "binds a port the operating system chose, so no mapping and no announce entry can name it", and gave that as the reason `lan` mode withholds the declared host. Both reasons changed with this work: the port now comes out of the node's block, and what is missing is that nothing reads back which strand took which, and nothing opens the strand range. Rewritten to say that. The equivalent sentence in `packages/cadre-host/README.md` was corrected by the implement pass; this section was not. Every other "operating system picks" claim in `docs/` was re-read and is still accurate: `strand-addressing.md`'s is about a node with no range configured, and `getting-started.md`'s is about a loopback listener.

### Recorded, not filed

- **The default range caps a host at four nodes with reachable strands**, against a node-port default that serves thousands. A fifth node starts and runs, with strands where they were before the range existed. Fine as a default and already fail-soft, but not something a reader should have to multiply out, so the measured ceiling is now stated in `docs/hosting/cadre-host.md` → "Ports" and in the `DEFAULTS` comment. The default is deliberately **not** widened here: `plan/3.4-feat-strand-nodes-share-one-websocket-port` was approved while this was being implemented and its second question is whether the per-node block stays at all and what to trim from tickets 1 and 2 if it does not. One shared port per node makes 256 ports hundreds of nodes, so changing the width now is churn against a decision already queued.
- **`host-process-orchestrator.ts` is at 1,280 lines** (`wc -l`), up about 155 with this change — larger than `nat-service.ts` (973), which carries a size `NOTE:` and has `split-the-port-mapping-table-out-of-the-host-nat-service` in `implement/`. A `NOTE:` in the same form now sits on the class docstring, naming the seam: the child-environment assembly (`scrubbedParentEnv`, `joinEnv`, `childListenAddrs`, `childPortBindings`, `buildChildConfig` and `launchChild`'s env block) is the one part that touches neither a handle nor an allocator. No ticket — the split is not due until the next capability lands in the file, and `debt-cadre-node-single-file-size` is specific to `cadre-node.ts`, not a theme ticket this could be an arm of.

### Checked and found sound

- **The allocation arithmetic**, by reading and by the specs. `allocateBlock`'s run measurement restarts after a used port, returns the lowest whole run, and holds nothing when it throws. Blocks are uniform in size, so a removed node's block is exactly what the next one takes — no fragmentation to reason about unless an operator changes `strandPortBlockSize` between runs, which costs only a node keeping a wider or narrower block than its neighbours.
- **Every acquire has its release.** All five handle-lifecycle sites were audited against the node-port calls they sit beside before being folded together; the `createContainer` unwind releases before `restoreDroppedHandles` re-reserves, in that order, for the reason the node ports need it. The drop → launch window is still free of `await` (`allocateStrandBlock` is synchronous and `launchChild`'s non-Promise return type remains the compile-time guard).
- **The two expectations are assembled from the same sources the spawn used.** `publicHostsFor` asks `cfg.publicHosts`, which `bin/host.ts` points at `NatService.publicHosts()`; `publish` reads that same method once outside the per-node closure, correctly, since the declared hosts name the machine and not a node. A handle persisted before this change reads as no declared hosts, so the first check in `public` mode restarts each node once — which is what it takes to learn whether it should have one, and is documented.
- **The fail-soft path really is absent, not empty.** The child's config check refuses an empty `CADRE_STRAND_PORT_START`, and `scrubbedParentEnv` strips every inherited `CADRE_*` key, so a child spawned over a full range sees neither variable even if the manager's own environment carries one. Pinned by the env-scrub spec.
- **Nothing outside `cadre-host` constructs a `ManagedNodeInfo`**, so making `declaredHosts` required breaks no consumer; the UI and the `/api/nodes` route read the record rather than building it, and `docs/hosting/cadre-host-api.md` does not enumerate a handle's fields, so the two additive fields owe it nothing.
- **The implementer's deviations from its own ticket** — the combined expectation record, `reusedStrandPortBlock` declining a block outside the range, and the README not listing the two new fields as `host.config.json` keys — were each re-derived and kept. The README call is right: `grep` confirms nothing threads even `portRange` from `host.config.json`, so listing the new fields would promise an operator a setting they cannot write.

### Tests

**No test was cut.** Each of the fourteen new or extended cases pins either a branching pure function (`allocateBlock`, `reusedStrandPortBlock`), a construction refusal with its own message, or a value that has to reach a real child's environment to be worth anything — none restates the implementation or asserts against a mock the repository owns.

**One case added**, for the defect found above: `port-allocator.test.ts` → "does no work outside the range for a block that names a vast end". It asserts the observable half (only the in-range ports move) and would fail as a timeout rather than hang on a regression, since the clamp is the only thing keeping the loop short.

Not covered, deliberately, as the handoff said: the `state.json` round-trip of the two new fields, and the `/api/nodes` passthrough. Both are shapes a type already holds.

### Known gaps, unchanged by this pass

- **No real `cadre-cli` child has been started with a block.** Both orchestrator specs use a fake CLI, so what is verified is that the right numbers reach the child's environment; that the child then binds inside its block is ticket one's landed behaviour with its own specs in `@serfab/cadre-core`. The two halves have not been exercised end to end, and nothing short of an integration scenario would do it.
- **`docs/hosting/cadre-host.md` is at 5,969 words** of the 6,000-word gate (`node scripts/check-docs.mjs`), up 19 net from the handoff's 5,950 after this pass trimmed its own additions back. The note on `cadre-host-makes-strand-ports-reachable-from-outside`, whose TODO calls for substantial additions to the same document, already says the document must be split or trimmed before it can take them.

## Validation

```
yarn lint                                   # eslint + check-docs, clean
yarn workspace @serfab/cadre-host typecheck # clean (covers the specs)
yarn workspace @serfab/cadre-provider typecheck
yarn workspace @serfab/cadre-provider test  # 32 files, 241 passed
yarn workspace @serfab/cadre-host test      # 56 files, 464 passed, 7 skipped
```

`yarn workspace @serfab/cadre-provider build` was needed before the cadre-host suite: its stale-build guard runs the provider's compiled output, and this pass edited the provider's source. No pre-existing failures surfaced.
