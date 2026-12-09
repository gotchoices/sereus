description: An always-on machine now notices by itself when another machine writes to a shared database it stores, and wakes the party's sleeping phones without the app's developer writing any code for it.
architecture: docs/strands/hibernation.md#server-fan-out
files: packages/cadre-core/src/strand-activity-detector.ts (new), packages/cadre-core/src/strand-local-write.ts (new), packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/strand-membership-writer.ts, packages/cadre-core/src/strand-database.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/types.ts, packages/cadre-core/src/index.ts, packages/cadre-core/test/strand-activity-detector.spec.ts (new), packages/cadre-core/test/strand-local-write.spec.ts (new), packages/cadre-core/test/cadre-node.spec.ts, docs/strands/hibernation.md, docs/api.md, packages/cadre-cli/README.md, packages/cadre-host/README.md, packages/cadre-provider/README.md
----

# Landed: an always-on machine detects strand arrivals itself

Implemented by `ticket(implement): strand-activity-detector` (and a salvage commit of the same subject that only removed the pre-existing-failure report), reviewed in this pass. The end-to-end proof over a real network is `implement/1.5-strand-activity-detector-scenario`, which has not run yet and carries `prereq: strand-activity-detector`.

## What the feature does

A node that stores a strand's blocks subscribes to that strand's own storage change feed and reports, once per 250 ms window, that data it did not write has landed. `CadreNode` records the arrival as activity on the strand, emits `strand:activity-detected`, and triggers the push fan-out with the reason `detected`. So push credentials alone now wake a party's sleeping phones: nothing in cadre-cli, cadre-host or cadre-provider calls anything, and nothing in them changed.

This machine's own membership writes are excluded, so launching a strand sends no wake. A machine that stores none of the strand's blocks detects nothing, a hibernating strand detects nothing (its node is stopped), and an arrival cannot be attributed to the party that wrote it — the feed carries no writer identity, which `blocked/report-change-event-carries-no-writer-identity` asks upstream for.

## Review findings

### Checked

Read the implement diff before the handoff summary. Traced the detector's report-or-drop verdict, its coalescing window, its idempotent `arm`/`disarm` and the throw-swallowing around the handler; the arming point against every path that reaches `publishDatabase` (the probe's `synced` branch, the first-sync gate's `onHeaderHeld`, `ensureFounderBootstrap`, a hibernation resume's rebuild) and confirmed a storage replica with no app schema reaches all of them; the construction guard against the two existing subscribers of the same feed (`strand-first-sync-gate.ts`, `peer-join-backfill.ts`), which gate on `storageRepo !== undefined` for the same stated reason — a client's node builds none; the teardown order in `releaseRuntime`, where the disarm sits before the first `await` and before any `database.close()` or `libp2pNode.stop()`, and the failure rollback at the end of `buildStrandRuntime` that reaches the same code; and that `inLocalStrandWrite` belongs outside `refuseBehindOfflineQueue`, which throws without running anything.

Confirmed `execStrandTransaction` is the only strand write path in the package: both of its `db.exec` calls (the batch and the join-the-open-transaction retry) are inside the body the marker now wraps, and the founder bootstrap's `createEmptyCollections` step is the one strand write outside it — which the implementer's `NOTE:` already records with its unreachability argument.

Two interactions worth stating because they were checked and are **not** problems. **No wake loop.** Only a machine holding push credentials sends wakes, and its 5-minute per-(machine, strand) cooldown bounds the case where a woken phone's own resume writes something the waker then detects. **No unbounded wake rate.** The 250 ms window plus the fan-out's 10-second debounce bound a chatty strand; nothing new was needed.

### Found and fixed in this pass

**Major — the local-write marker was process-wide, keyed by strand id, so two nodes holding the same strand in one process masked each other's arrivals.** `strand-local-write.ts` held a module-level `Map<string, number>` keyed by strand id. Every integration scenario runs several `CadreNode`s in one process — `implement/1.5-strand-activity-detector-scenario` specifies three on one strand — so one node's membership write was in flight for the *other* node's detector too, and that detector would drop exactly the commit it exists to report. The scenario's positive assertion would have been timing-dependent and its negative assertion would have passed for the wrong reason.

This was the ticket's own specified design (`inLocalStrandWrite(strandId, body)`), and the handoff offered threading the strand id through the fourteen membership writers as the alternative — which would not have helped: a strand id is not unique per node either. Fixed at the representation instead, so the shared state cannot exist: `StrandLocalWrites` is one object per strand runtime, created in `buildStrandRuntime`, handed to that launch's database (`StrandDatabaseConfig.localWrites`, bound to the `Database` by the same `WeakMap` the original used) and to that launch's detector, and dropped in `releaseRuntime`. The detector module is unchanged — its `localWriteInFlight: () => boolean` dependency was already the right shape.

**Minor — `docs/api.md`'s event table did not list `strand:activity-detected`.** That table is where an app developer reads what the node's events promise; a new public typed event belongs in it. Added, under "Strand writes and schema" beside the two commit events.

**Minor — a comment claimed `execStrandTransaction` is "the sole `db.exec` site for a strand in the package".** There are two `exec` calls inside it. Reworded to "the one strand write path", which is the claim that matters.

### Tripwires parked

- `strand-local-write.ts`, at the marker's coarseness `NOTE:` — extended with what a write that never settles costs: it blinds the detector for as long as it hangs, bounded by the runtime's own lifetime, because the marker now dies with the runtime. The marker's two existing `NOTE:`s (coarse overlap, and the unmarked `createEmptyCollections` step) were re-read and kept.
- `docs/strands/hibernation.md` → "Limits and accepted tradeoffs", a new item: **a phone that stores a strand's blocks stays awake while others write to it.** `strandCohortMember` defaults to on for the `device` preset, so detection is not limited to always-on machines: arrivals restart a phone's idle timer and wake an `idle` strand, and a strand another party writes to steadily never reaches `hibernating`. The implement ticket specified recording activity on an arrival and justified it for always-on nodes only; the consequence for phones was never weighed. Kept, with the reason and the revisit condition stated. No single code site owns it, so it is in the doc rather than a comment.
- `backlog/debt-cadre-node-doc-at-its-word-budget` — appended a measured arm. `docs/cadre/node.md` is at **5,978** of its 6,000-word budget (measured by appending 100 throwaway words and reading the number the gate printed, then subtracting). The client-node list under "A node that holds no strand blocks" should have gained one item — a client detects no arrival, by the same mechanism as the two restated facts already in that list — and the 42-word item failed the gate at 6,021, so it was dropped. The fact is stated once, in `hibernation.md`'s limits.

### Tests

Kept all four of the implementer's and added two. The four pin what is invisible from outside the module and has real branching: the coalescing fold plus the arming point, the report-or-drop verdict in both directions, the cancelled window on disarm, and (in `cadre-node.spec.ts`) that the handler emits the report and sends the wake with the reason `detected` rather than `activity` — a distinction the implement ticket named explicitly and no type enforces. None of them tests registration, the event type or the launch-config plumbing, which was the right call.

Added `packages/cadre-core/test/strand-local-write.spec.ts`, two cases, at the lowest layer that reproduces the defect above: one node's write marks only its own runtime and leaves the other node's unmarked; and a refused write releases its mark, because membership writes are refused routinely (a busy offline queue, someone else's open transaction) and a mark left behind would make the strand permanently undetectable on that machine with nothing to recover it.

### Not filed

No tickets. Everything above was either fixed in this pass or parked as a tripwire. The one thing outside this ticket's reach — a change event that names its writer — already has `blocked/report-change-event-carries-no-writer-identity`, and the `docs/cadre/node.md` size wall already has its own backlog ticket, so both were recorded as evidence on what exists rather than filed again.

### Still unproven

**There is no end-to-end proof.** Every claim here rests on unit tests over fakes plus reading the runtime. That a detected arrival reaches `PushFanoutService` and wakes a hibernating phone over a real network, that the arming point is early enough and late enough, and that 250 ms really folds one multi-collection commit, are all `implement/1.5-strand-activity-detector-scenario`'s to show. The hibernate/resume path (disarm on release, a fresh detector armed at the next publish) is asserted only by reading the code; the detector's own disarm behaviour is unit-tested.

## Validation

- `yarn lint` (eslint + `yarn check:docs`): green, 76 Markdown files OK.
- `yarn workspace @serfab/cadre-core typecheck`: the only error is the pre-existing `src/link-budget.ts(205,37)`, Arm B of `blocked/optimystic-sibling-checkout-behind-declared-range`. Everything in this change typechecks.
- `yarn workspace @serfab/cadre-core test`: 214 files, **2,790 passed, 64 failed, 1 skipped**. The 64 are the same 64 in the same 16 files the implement pass measured, all of them the linked Quereus 6.1.0's `CHECK constraint failed: Authorized`. Nothing was skipped, disabled or loosened. The implement pass's report of them was deleted untriaged by its salvage commit, so this pass recovered it, folded it into `tickets/.pre-existing-known.md` as a delta tracked by that blocked ticket, and appended the measurement to the ticket's Arm A — rebuilding the sibling checkout moved the symptom from "no suite can start" to "the signature-constraint suites fail", and the decision the ticket parks is unchanged. No `tickets/.pre-existing-error.md` was written, because the root cause is tracked.
- The six specs this change touches or could affect run green whole: 108 of 108.
- `yarn workspace @serfab/cadre-core build` still fails on the same `link-budget.ts` error, so `dist` was not rebuilt. The specs import from `src`; the integration scenario in `1.5` will need that resolved.

## Docs

- `docs/strands/hibernation.md` → **Server fan-out** (two triggers, both meeting the same debounce), **What counts as activity** (a detected arrival), **Limits and accepted tradeoffs** (five items: a machine holding no blocks, a hibernated strand, no writer attribution, an arrival dropped with an overlapping membership write, and the phone item this review added; the two false items were deleted).
- `docs/api.md` → the `strand:activity-detected` row, added by this review.
- `packages/cadre-cli/README.md`, `packages/cadre-host/README.md`, `packages/cadre-provider/README.md`: the credentials are all that is needed; no remaining reference to `passive-strand-activity-fanout-detector` outside `tickets/`.
