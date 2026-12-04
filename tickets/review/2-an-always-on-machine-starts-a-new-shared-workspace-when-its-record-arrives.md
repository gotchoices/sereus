description: A person's always-on machine now picks up a new shared workspace as soon as its record reaches that machine, instead of taking up to five minutes to notice. Until it noticed, nobody else could be let in through it.
architecture: docs/strands/lifecycle.md#reactive-strand-management
files: packages/cadre-core/src/cadre-node.ts (`STRAND_WATCH_STORAGE_DEBOUNCE_MS`, `armStrandWatchStorageTrigger`, `noteControlStorageChanged`, `disarmStrandWatchStorageTrigger`, the call in `start()` and the drop in `cleanup()`), packages/cadre-core/src/strand-watcher.ts (`refresh` doc), packages/integration-tests/src/scenarios/closed-join-through-inviters-always-on.integration.ts (new), docs/cadre/control-convergence.md, docs/strands/lifecycle.md, docs/contributing/topology-coverage.md, .release-notes.pending.md
----

**From [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75), endpoint E9.** A machine that hosts every strand of its party took up to `DEFAULT_STRAND_WATCH_BACKSTOP_MS` (five minutes) to start a strand another machine of the party had just founded. Until it runs the strand it cannot answer a closed-strand join through it — issuing the joiner's membership invitation needs the strand live there — so an invitation naming that machine could be answered by nobody but the founding phone for those five minutes, and a phone that has gone to the background is not there to answer it.

## What landed

**A second trigger for `StrandWatcher`, on the control node's storage-wide change feed.** `CadreNode.armStrandWatchStorageTrigger` subscribes `(controlNode as Libp2pNodeWithRepo).storageRepo.onAnyCollectionChange` — the same seam the control catch-up and the strand first-sync gate already use — and each event arms a 250 ms window (`STRAND_WATCH_STORAGE_DEBOUNCE_MS`) whose expiry calls `StrandWatcher.refresh()`. Only the first event of a window arms a timer; the rest join it, and the run itself goes through the watcher's existing single-flight and coalescing rule. The table watch and the five-minute backstop are untouched.

Why the feed rather than the table watch: the Optimystic plugin arms a table's replicated-change reporting on that table's first full initialization, and on an always-on machine the `Strand` collection did not exist anywhere in the party when the watcher's first read touched it, so the first row the table ever receives raises no table event there. The blocks have to land in this node's store before the row can be read at all, and the feed fires for every block that lands however it arrived (a commit this node took part in, or a catch-up push), so one trigger covers that case without needing to know which of the two readings in the implement ticket was the live one.

**Subscribed after `strandWatcher.start()`, dropped in `cleanup()` before `strandWatcher.stop()`.** `start()` arms its own first read rather than performing it, so a block landing between the two is read by that first run; `cleanup()` runs on the `start()` catch path as well as on `stop()`, so a failed bring-up leaves no listener behind. A node with no storage repo logs one line and runs on the table watch and the backstop exactly as before.

**Docs.** `docs/cadre/control-convergence.md` → "What it hears and does not hear" gained the third case (a replicated change to a table whose collection did not yet exist in the party when this `Database` first read it) and its consumer table names the new trigger; `docs/strands/lifecycle.md` → "Reactive strand management" gained the paragraph under "When the watcher runs"; `.release-notes.pending.md` gained a section.

**The scenario this is measured by is now in the tree.** [PR #74](https://github.com/gotchoices/sereus/pull/74) is still open and its branch has diverged far from master (it reverts `docs/strands/first-sync.md`, the eslint config and ~20 tickets), so it cannot be merged as it stands. Per the implement ticket's own instruction, the scenario was taken from that branch into `packages/integration-tests/src/scenarios/closed-join-through-inviters-always-on.integration.ts` rather than copied a third time, with its `it.fails` marker on the 150 ms arm removed and its header comment rewritten to say what the arm now measures. `docs/contributing/topology-coverage.md` gained its row, and the "Not covered" bullet narrowed to the two arms `debt-join-through-a-sibling-machine-unscenarioed` still owns (the same topology on an open strand, and whether the addresses the always-on machine discloses are reachable from outside the test machine).

## How to validate

The scenario is the reproduction. It needs no flags.

```
yarn workspace @serfab/integration-tests test src/scenarios/closed-join-through-inviters-always-on.integration.ts
```

Three arms: loopback, a 150 ms pipelined link, and a 20 ms per-frame cap with the event loop 70% busy. `-t "150 ms"` runs the measured arm alone. `READY_MS` stretches the wait for "ready to hand out"; `INVITER_LINGER_MS` keeps the phone on past it.

**Measured, this machine, 2026-12-04.** The number to read is the scenario's `ready to hand out after N` line: that is the time from founding until a commit of the strand was held by another machine, which the always-on machine cannot do before it starts the strand.

| Arm | Before (trigger disabled) | After |
|---|---|---|
| 150 ms pipelined | never discovered; `not running` at the 180 s budget, 3 of 3 before-runs in PR #74 put discovery at ~300 s with the budget raised | ready at **4.2 s / 3.9 s / 4.3 s**; joiner committed 9.3 / 9.0 / 9.4 s from founding; 3 of 3 pass |
| loopback | (passed before, unchanged) | ready at 2.7 s; committed 3.8 s from founding |
| 20 ms serial, 70% busy | (passed before, unchanged) | ready at 152 s; committed 198 s from founding; 249 s wall clock |

The before row was taken by replacing the `armStrandWatchStorageTrigger()` call with a no-op, rebuilding `@serfab/cadre-core`, and running the arm once; the call and the build were restored afterwards and `git status` checked. One before-run, not three — each costs 190 s and the arm's failure mode is unambiguous (the always-on machine had not *discovered* the strand at all).

**The read cost the change introduces.** One run of the 150 ms arm with `DEBUG='sereus:cadre:strand-watcher,sereus:cadre:node'` logged **26** `queryStrands()` reads across all three nodes in the process over ~12 s, never more than four in any one second: the 250 ms window plus the watcher's single-flight rule collapse the arrival burst rather than producing one read per block. That is the measurement for the implement ticket's "a burst during a store catch-up" edge case.

**Other gates.** `yarn build` (all workspaces), `yarn lint` (eslint + `check:docs`), and `yarn workspace @serfab/cadre-core test` (204 files, 2774 tests) all pass. No pre-existing failure surfaced, so no `.pre-existing-error.md` was written.

**No unit test.** The change is one subscription plus one debounce on a seam with an existing precedent; a test of it would assert that a listener was registered, which the bar excludes. The edge cases are covered by inspection and by the measured run, as the implement ticket set out.

## Known gaps, for the reviewer

- **The new scenario adds about 270 s of wall clock to the default integration run** (6 s + 14 s + 249 s), nearly all of it the 20 ms busy arm. That arm came over from PR #74 unchanged and covers a different concern from this ticket — "ready to hand out" firing while the always-on machine's copy is still `syncing` with no database, which the join survives by its retries. Whether it should be opt-in behind an environment variable, as `relay-round-trip-measure` is, is a judgement call worth making; it was not made here.
- **PR #74 is still open.** If a maintainer merges it, its scenario file and the one added here are the same path. Only the maintainer can close or re-point that pull request.
- **The 250 ms window is reasoned, not swept** — it matches what the control catch-up debounces the same feed with, and the `NOTE:` at the site says which direction to move it.
- **The read-cost number above is from one three-node, single-process run**, not from a real catch-up of a large control store. A party with many strands and many machines would read more; nothing measured that.
- **The trigger is unconditional.** Every node subscribes, including one whose `strandFilter` is `none` and one that hosts no strands, which the implement ticket decided deliberately (the extra reads are the same shape). A node with no storage repo subscribes nothing and logs once.
- **Tripwire parked, not filed.** `armStrandWatchStorageTrigger`'s `NOTE:` records that the feed is unfiltered and that each event does carry a `collectionId`, so filtering to the `Strand` and `JoinedStrand` collections is the next step if the re-read ever shows up as cost — not possible today because that id is derived inside the Optimystic plugin and nothing in cadre-core can compute the id of a named table's collection.

## What to check

- The subscribe/unsubscribe pairing: `armStrandWatchStorageTrigger` is called once in `start()` after the watcher exists, and `disarmStrandWatchStorageTrigger` runs in `cleanup()` — which both `stop()` and the `start()` catch path await — before the watcher is stopped and dropped. A stop()→start() cycle must hold one listener, not one per session.
- That a more frequent trigger does not become a faster launch-retry ladder: `StrandWatcher.poll()`'s per-candidate `nextAttemptAt` gate is the one place a higher run rate could change behaviour, and it is unchanged.
- The two docs claims about the plugin's reporting: the new bullet in `docs/cadre/control-convergence.md` asserts that a read of a table whose collection does not exist anywhere cannot initialize it and so arms no reporting. That is the reading the measured before-run is consistent with; it was not confirmed against the plugin's source.
- Whether the `## Added 2026-12-03` section of `backlog/debt-join-through-a-sibling-machine-unscenarioed` should now be rewritten, since the scenario it describes as living in a pull request is in the tree. That ticket's own first and second arms (the open-strand topology, and the non-loopback address assertion) are still open and were left untouched.
