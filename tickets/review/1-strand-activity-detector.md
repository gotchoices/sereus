description: An always-on machine now notices by itself when another machine writes to a shared database it stores, and wakes the party's sleeping phones without the app's developer writing any code for it.
architecture: docs/strands/hibernation.md#server-fan-out
files: packages/cadre-core/src/strand-activity-detector.ts (new), packages/cadre-core/src/strand-local-write.ts (new), packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/strand-membership-writer.ts, packages/cadre-core/src/strand-database.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/types.ts, packages/cadre-core/src/index.ts, packages/cadre-core/test/strand-activity-detector.spec.ts (new), packages/cadre-core/test/cadre-node.spec.ts, docs/strands/hibernation.md, packages/cadre-cli/README.md, packages/cadre-host/README.md, packages/cadre-provider/README.md
difficulty: hard
----

# Review: an always-on machine detects strand arrivals itself

Implemented from `implement/1-strand-activity-detector`. The end-to-end proof over a real network is `implement/1.5-strand-activity-detector-scenario`, which is still to run and carries `prereq: strand-activity-detector`.

## What landed

**`packages/cadre-core/src/strand-activity-detector.ts` (new).** `StrandActivityDetector` holds one strand's subscription to the strand node's storage-wide change feed (`storageRepo.onAnyCollectionChange`) and one coalescing window, and nothing else — no node, no database, no fan-out. `arm()` subscribes, `disarm()` unsubscribes and cancels a pending window; both idempotent, and `arm()` never re-arms after a `disarm()`. The listener does counter work and arms a timer and nothing else, which it must: it runs inside Optimystic's synchronous change dispatch. The window reports one `StrandActivityDetected { strandId, events }` after `DEFAULT_STRAND_ACTIVITY_COALESCE_MS` (250), and a throw out of the handler is logged and dropped.

**`packages/cadre-core/src/strand-local-write.ts` (new).** The marker that excludes this machine's own writes: a per-strand in-flight counter, plus a `Database` → strand id binding (see the deviation below).

**Wiring.** `StrandInstanceManager` builds one detector per strand runtime in `buildStrandRuntime`, keeps it in `activityDetectors` beside `firstSyncGates` and `backfills`, **arms it at stage 1 of `publishDatabase`**, and disarms and drops it in `releaseRuntime`. A new launch-config callback `StartStrandConfig.onActivityDetected` carries the report; the handler is looked up in `launchConfigs` at call time, so a hibernation resume's config is the one that reports. `CadreNode` passes a handler that records activity on the instance, emits the new `strand:activity-detected` event, and calls `notifyStrandActivity(strandId, 'detected')`.

**Stale comments corrected.** `notifyStrandActivity`'s doc comment no longer claims Optimystic exposes no passive hook; `StrandInstance.lastActivity` now lists a detected arrival.

**Nothing in cadre-cli, cadre-host or cadre-provider changed**, as the ticket said. `CadreNode` always passes `onActivityDetected`, and it already builds `PushFanoutService` whenever `CadreNodeConfig.push` is set, so push credentials alone are now enough.

## The one deviation from the ticket, and why

The ticket specified `inLocalStrandWrite(strandId, body)` and said "the writer's functions reach the strand id already; thread it in if the one `execStrandTransaction` signature does not have it." **That premise is wrong and worth checking in review.** Every writer in `strand-membership-writer.ts` is handed a bare Quereus `Database` and its own params; none has a strand id, and `execStrandTransaction` has no route to one. Threading it in meant adding a parameter to fourteen exported writers and about twelve call sites across six files, for a marker — a wide change to signatures that are about membership rows.

What landed instead keeps the counter keyed by strand id exactly as specified, and records which strand a database belongs to where the two actually meet:

```ts
export function bindStrandDatabase(db: Database, strandId: string): void;
export function inLocalStrandWrite<T>(db: Database, body: () => Promise<T>): Promise<T>;
export function localStrandWriteInFlight(strandId: string): boolean;
```

`StrandDatabase.initialize` calls `bindStrandDatabase` right after `new Database()`; `execStrandTransaction` wraps its body in `inLocalStrandWrite(db, …)`; the detector reads `localStrandWriteInFlight(strandId)`. The binding is a `WeakMap<Database, string>`, which is the shape the Sereus Quereus plugin's `offlineControllerOf` already uses for the same problem (a writer handed a bare `Database` needing something about its composition). A database bound to no strand runs the body **unmarked** rather than refusing — over-reporting activity is the safe direction.

**Worth a reviewer's judgement:** this is a module-level registry, which is hidden coupling of a kind the threaded parameter would not have. The alternative is the fourteen-signature change. If review prefers the explicit thread, the only part that moves is the two lines in `execStrandTransaction` and `StrandDatabase.initialize`; the detector and the counter are unaffected.

## Use cases to test, validate and exercise

- **The thing this ticket exists for.** An always-on node with `CadreNodeConfig.push` set, storing a strand as a replica (no app schema). Another machine writes. Nothing calls `notifyStrandActivity` or `recordStrandActivity`. The party's hibernating phone comes up. This is `1.5-strand-activity-detector-scenario`'s job and is **not proven yet** — see "Known gaps".
- **The negative that gives it value.** The replica's own membership writes at launch (`execStrandTransaction`: the reconciler's `MemberPeer` binding, a redemption, the founder bootstrap) must send **no** wake. Covered by a unit test over the marker; the scenario asserts it end to end.
- **A first join over an empty store.** The whole-store catch-up push advances every block, so the feed floods. Arming at `publishDatabase` is what keeps that silent. Unit-tested as "subscribed to nothing before `arm()`".
- **A client node** (`roles.strandCohortMember: false`). No `storageRepo`, so no detector is built at all. By construction; worth a reviewer reading the guard against the first-sync gate's identical one.
- **A hibernate/resume cycle.** `releaseRuntime` disarms and drops; the resume's `buildStrandRuntime` builds a fresh detector, disarmed until its database is published again. Not covered by a test — see "Known gaps".
- **A chatty strand.** The detector reports once per 250 ms window; the fan-out's 10-second debounce and 5-minute per-(machine, strand) cooldown bound the wakes after that. No new bound was added.

## Tests

Four, as the ticket specified. Each line is what the test pins, not what it does.

`packages/cadre-core/test/strand-activity-detector.spec.ts` (new), over a fake storage feed and a hand-cranked clock:

- *folds one commit's several collection events into a single report* — one multi-collection commit produces exactly one report with `events` counting them, a later arrival starts a fresh window, and before `arm()` the detector is subscribed to nothing (the arming point).
- *drops a window written entirely by this machine, and reports a mixed one* — the local-write exclusion, both directions: all-inside is dropped, one-event-outside still reports.
- *reports nothing after disarm, with a window still pending* — the pending timer is cancelled, the feed subscription is released, and a later event reports nothing.

`packages/cadre-core/test/cadre-node.spec.ts` (one case added to the existing fake-`PushFanoutService` harness):

- *a detected arrival emits the report and drives the fan-out with the reason "detected"* — the handler's two observable effects, and that the reason distinguishes this trigger from `recordStrandActivity`'s.

No test was written for the registration, the event type, or the launch-config plumbing: a type and a read of `buildStrandRuntime` settle those.

## Validation run

- `yarn lint` (eslint + `yarn check:docs`): **green**, 76 Markdown files OK.
- `yarn workspace @serfab/cadre-core typecheck` (includes `test/`): the **only** error is the pre-existing `src/link-budget.ts(205,37)` — `Libp2pConnectionTimeouts` renamed in the linked `../optimystic`, Arm B of `blocked/optimystic-sibling-checkout-behind-declared-range`. Everything added here typechecks.
- `yarn workspace @serfab/cadre-core test`: **2,788 passed, 64 failed, 1 skipped** across 213 files. The new spec passes (3 of 3 in isolation) and `cadre-node.spec.ts` passes whole (52 of 52 in isolation).
- The 64 failures are **pre-existing and have one root cause**: the linked `../quereus` checkout is at **6.1.0** while six packages here declare `^5.7.1`, and the engine now reports a different one of several violated deferred CHECK constraints — every reported failure in the log is `CHECK constraint failed: Authorized`, which is precisely what `test/control-constraint-helpers.ts`'s own NOTE says to diagnose as an engine reporting change and never paper over. Six of the sixteen failing files exercise only the control database's signature constraints and cannot reach anything this ticket touched. Written up in `tickets/.pre-existing-error.md`, pointing at the existing blocked ticket rather than asking for a new one. Log: `tickets/.logs/1-strand-activity-detector.test.log`. **Nothing was skipped, disabled, or loosened.**
- `yarn workspace @serfab/cadre-core build` fails on the same `link-budget.ts` error, so `dist` was not rebuilt. Specs import from `src`, so the unit runs above are unaffected; the integration scenario in `1.5` will need that resolved.

## Known gaps — read these before trusting the above

- **No end-to-end proof.** Every claim above is from unit tests over fakes plus reading the runtime. That a detected arrival actually reaches `PushFanoutService` and wakes a hibernating phone over a real network is `1.5-strand-activity-detector-scenario` and has not been run. If review wants one thing checked by hand, it is that.
- **The hibernate/resume path is untested.** `disarm()` in `releaseRuntime` and the fresh detector on resume are asserted only by reading the code. The detector's own disarm behaviour is unit-tested; that `releaseRuntime` calls it, and that a resume re-arms at the publish, is not.
- **The arming point is a correctness claim with one test.** The spec pins "not subscribed before `arm()`"; that `publishDatabase` is the right place to call `arm()` — rather than, say, a point where a late whole-store push could still flood — is an argument, not a measurement. The scenario will show it or not.
- **Nothing measures the 250 ms window against a real multi-collection commit.** The ticket's reasoning (the catch-all feed is never held, so one commit's events arrive within that commit's own call) was read out of Optimystic's `StorageRepo`, not observed. If the window turns out to be too short, the symptom is two wakes for one transaction, bounded by the fan-out's debounce — annoying, not broken.
- **Party-vs-other-party origin is not delivered**, by design: the feed carries no writer identity and none is reachable from this repository. `blocked/report-change-event-carries-no-writer-identity` asks upstream for it. A wake therefore goes out for another machine of this party's write as readily as for another party's.

## Tripwires parked in code

- `strand-local-write.ts`, at the marker: the counter is coarse, so a remote arrival landing inside one of this machine's own membership writes is attributed to the write and dropped. Accepted; revisit condition stated (a machine that writes a strand continuously), with the fix named (match the feed's action ids, which needs the upstream change above).
- `strand-local-write.ts`, same place: the founder bootstrap's `createEmptyCollections` step does not go through `execStrandTransaction` and is therefore unmarked. Unreachable with a detector listening today — it runs only while `Strand.Header` is absent, and the detector arms only once the database is published — with the cost if it ever becomes reachable (one wake for this machine's own founding) and what to do then.

## Docs

- `docs/strands/hibernation.md` → **Server fan-out**: two triggers now, detected and explicit, both meeting the same debounce; the explicit call is kept and its remaining purpose stated.
- → **What counts as activity**: a new item for data another machine wrote landing on a strand this node stores, and the section's opening sentence corrected (cadre-core does not observe the app's own SQL, but it does observe arrivals).
- → **Limits and accepted tradeoffs**: *"Activity is reported, not detected"* and *"None of this repo's always-on programs reports activity"* deleted — both false now. Four items in their place, one claim each: a machine holding no blocks detects nothing; a hibernated strand detects nothing; an arrival cannot be attributed to its writer; an arrival overlapping this machine's own membership write is dropped.
- `packages/cadre-cli/README.md`, `packages/cadre-host/README.md`, `packages/cadre-provider/README.md`: each now says the credentials are all that is needed and the node sends a wake by itself; the `passive-strand-activity-fanout-detector` citation is gone from all three. No remaining reference to that slug outside `tickets/`.

## Review checklist

- The `Database` → strand id registry versus threading the strand id through the writers (above). This is the one design call that differs from the ticket.
- That the detector's construction guard (`node.storageRepo && config.onActivityDetected`) matches the first-sync gate's reasoning about a client node.
- That arming at stage 1 of `publishDatabase` rather than `publishToApp` is right for a joiner withheld for its party's seat.
- That `releaseRuntime` disarms the detector early enough — it sits with the backfill, before the database closes and the node stops.
- Whether `inLocalStrandWrite` belongs outside `refuseBehindOfflineQueue` (it is: the refusal runs nothing).
- Whether the four unit tests are the right four, and whether any of them is testing wiring a type already enforces.
