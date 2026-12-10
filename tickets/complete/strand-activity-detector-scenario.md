description: A new end-to-end test proves that an always-on machine given push credentials wakes a party's sleeping phone by itself when another machine writes to a shared database, with no code from the app's developer.
architecture: docs/strands/hibernation.md#server-fan-out
files: packages/integration-tests/src/scenarios/strand-activity-wakes-hibernating-member.integration.ts (new), packages/integration-tests/src/harness/node-fixtures.ts, packages/integration-tests/src/scenarios/push-wake-e2e.integration.ts, packages/cadre-core/src/push-fanout.ts, packages/cadre-core/test/strand-activity-detector.spec.ts, docs/strands/hibernation.md, docs/contributing/topology-coverage.md
----

# A detected arrival wakes a hibernating member, over a real network

The detector and its wiring landed in `strand-activity-detector`. This ticket added the end-to-end scenario that proves the whole chain with no caller, plus its coverage-map row. Reviewed and landed.

## What landed

**`packages/integration-tests/src/scenarios/strand-activity-wakes-hibernating-member.integration.ts`** (new, one test). One party, three `CadreNode`s on a real libp2p network in one process, one open strand:

- **Phone A** (`nodeClass: 'device'`) is the party's sole owner. It founds the open strand with `foundStrand` (publishing the `Strand` row under its owner key) and writes the rows.
- **The always-on machine** (`nodeClass: 'server'`, loopback listener, `hostUnclaimedStrands: true`) is given `CadreNodeConfig.push` with a fake notifier the test holds. It never calls `addStrand`: it runs the strand as a storage replica with no app schema.
- **Phone B** (`nodeClass: 'device'`, `hibernation: true`) joins the strand from the row its watcher discovered, then hibernates.

Nothing in the file calls `pushWake`, `notifyStrandActivity` or `recordStrandActivity`. Phone A writes; the always-on machine's storage change feed reports the arrival; its fan-out dials phone B over the control network; phone B's strand comes back up.

**`packages/integration-tests/src/harness/node-fixtures.ts`** — two additive `ControlNodeOpts` fields, both plain pass-throughs into `CadreNodeConfig`:

- `push` — the platform-push seam, so a scenario can hand a node a test-held `PushNotifier`. Without it a node builds no fan-out at all, so nothing it detects wakes anybody.
- `hibernationTimeouts` — `hibernation.customTimeouts`, so a scenario can park the hibernation check-in chain past its own runtime.

**`docs/contributing/topology-coverage.md`** — one row under "Offline mode and hibernation", naming the shape and three limits (platform push delivery is only recorded as unreached; no closed strand; no cross-party writer).

## Why the ownership is the other way round from the scenario it copies

`strand-always-on-replica-survives-phone-loss` makes the always-on machine the party owner. This scenario cannot: a party has exactly one owner, and publishing a `Strand` row needs an owner signer, so the machine that founds the strand must be the owner — and this scenario needs phone A to found it. Phone A therefore holds the owner key and vouches for the other two machines, which is also the shape the reference React Native app runs. The file's header says this, so the next reader does not re-derive it.

## Review findings

### What was checked

The implement diff (`ticket(implement): strand-activity-detector-scenario`) was read in full before the handoff summary: the scenario file, the two `ControlNodeOpts` additions and where they land in `controlNodeConfig`, and the coverage-map row. Then each claim the test's value rests on was traced to the source that makes it true, rather than taken from the handoff:

- **Only the always-on machine can wake anybody**, which is what makes phone B's `strand:waking` attributable at all. `CadreNode.start` builds `PushFanoutService` only when `config.push` is set, and neither phone is given push — so phone A and phone B run detectors that emit `strand:activity-detected` locally and fan out to nobody.
- **The negative's mechanism is the arming point**, as the file's header claims and not as the implement ticket originally specified. `StrandInstanceManager.publishDatabase` arms the detector, so a first join's whole-store catch-up is behind the arm; and an open strand arms no membership reconciler, so a replica of one writes nothing at launch. Both confirmed in source.
- **The parked check-in actually bites.** Three things had to line up and all three do: `createSignedSAppConfig` pins `latencyHint: 'interactive'`, so the `customTimeouts.interactive` override is the entry `HibernationManager.getTimeouts` reads; `checkInInterval` is documented as the delay to the *first* check-in, so 600 s parks the whole chain past the file's 240 s budget; and had the sApp left the hint unset the override would still have applied, because `defaultLatencyHint` is `'interactive'`. Without this the scenario's `active` assertion would have been ambiguous against a 30 s check-in.
- **The new `hibernationTimeouts` JSDoc is accurate** in saying the field is never read without `hibernation`: every `HibernationManager` entry point short-circuits on a disabled config.
- **The 30 s wake budget is not racing a trailing delay.** The fan-out's per-strand debounce is leading-edge, so the first trigger fans out at once; the 10 s figure only drops a *second* trigger. The observed 7–9 s runs agree.
- **The harness change is config-identical for every existing caller**: both fields are spread in only when set, and the hibernation block keeps its old value and shape.
- Happy path, the negative checkpoint, the failure paths, and the interaction with `push-wake-e2e` (the one other scenario the harness change touches) were read. The implement pass's own falsification — `push` removed from the always-on machine, test fails at exactly the wake wait — is the right control and is recorded in its log.

### Found and fixed in this pass

- **`enrollMachine` leaked a started `CadreNode` on any failure** (`strand-activity-wakes-hibernating-member.integration.ts`). It started the node and returned it to the caller, which only then recorded it in `handles` for teardown — so a throw or timeout in any of the four awaits between (applying the seed, the outbound-connection wait, the peer-row convergence wait, the two membership assertions) left a live libp2p node and open storage behind, with `stopAll` unable to see it. `startOwnerPhone` in the same file already got this right, which is what made the inconsistency visible. Fixed by passing the handles and the slot into `enrollMachine` and recording the node *before* it starts, and by typing the slot as `Exclude<keyof Handles, 'owner'>` so phone A's handle cannot be clobbered by a wrong argument. Affects failing runs only — a green run tears down identically.
- **`docs/strands/hibernation.md` → "Server fan-out" attributed launch-silence entirely to the own-write exclusion** ("The node's own membership writes are excluded, so launching a strand sends no wake"), which is only half the mechanism and not the half this scenario's negative assertion exercises. The arming point — watching starts when the strand's database is published — appeared nowhere in the docs, only in the detector's source comment. Rewritten to name both. This is the ticket's own anchor section, so it was in scope; it is a gap `strand-activity-detector` left rather than anything this ticket introduced.
- **A raw NUL byte in `packages/cadre-core/src/push-fanout.ts`** — `cooldownKey` joined its two ids on a literal control character typed into the source rather than the escape sequence. Consequence: `grep`, `file` and ripgrep classify the whole file as binary and skip it in content search, which is how a reviewer loses a file. It was the only such byte in the entire source tree, so there is no class here to generalise. Replaced with the escape (the emitted string is byte-identical, confirmed against the rebuilt output) and the existing JSDoc now says why the separator is NUL and why it must stay escaped. Outside this ticket's diff; fixed here because it is one character and it impeded this review.
- **A stranded JSDoc block in `push-wake-e2e.integration.ts`**: the comment describing `bringUpHibernatingStrand` sat above `awaitPushedWake`, separated from its own function by that function's body. Moved back onto the function it describes.

### Recorded as a tripwire, not filed

- **`push-wake-e2e`'s 30 s wake wait is the `interactive` check-in base.** A wake that ever took that long there would be indistinguishable from the check-in resuming the strand by itself — a pass for the wrong reason, not a flake. Harmless today because every wake in that file is an explicit call that lands in under a second, and the fix is now cheap (the `hibernationTimeouts` opt this ticket added). `NOTE:` at `awaitPushedWake` naming the condition and the fix.
- The implement pass's own tripwire at `ROWS_PER_PHASE` — if that write phase ever spans more than one leaf per collection, a pushed block can advance after the first-sync gate opened and report as activity — was checked and stands as written. Worth adding that the failure mode is loud rather than silent: a block landing after the arm reports activity, which fails the checkpoint assertion. It cannot make the test pass for the wrong reason.

### Weighed and declined

- **No end-to-end coverage of the in-flight write marker**, which the implement ticket explicitly handed to review. Declined. Reaching it end-to-end needs a closed strand, because only a closed strand's replica writes membership rows at launch; that admission path has a flake history, and the behaviour is already pinned at the layer that reproduces it (`strand-activity-detector.spec.ts` → "drops a window written entirely by this machine, and reports a mixed one"). A second test of one behaviour at an order of magnitude more runtime is what the project's testing rule exists to refuse. Recorded as an accepted-tradeoff `NOTE:` at that spec, with its revisit conditions (the marker's shape changing from "a write is in flight" to a per-arrival match, or a closed-strand always-on scenario landing for other reasons and making the assertion nearly free), so the next reviewer does not re-discover and re-file it. The coverage map's "Not covered" column already records the absence.
- **The enrollment helpers are hand-rolled rather than built on `harness/topology.ts`.** `startOwnerPhone` and `enrollMachine` are near-copies of `strand-always-on-replica-survives-phone-loss`'s, and the same idiom (authorize the peer, exchange a seed, wait for the outbound connection, wait for the peer row to converge) appears in about twenty scenario files. Not filed: the topology builder exists and would be the DRY path, but its per-machine spec is documented as deliberately narrow and carries none of the four knobs this shape needs (`hibernation`, `hibernationTimeouts`, `push`, `hostUnclaimedStrands`), so using it would have meant widening the builder for one scenario. The duplication is pre-existing and project-wide, this ticket is its fourth instance rather than its cause, and nothing in the current release anchors the sweep.
- **`recordingNotifier()` living in the scenario rather than the harness**, and **`PHONE_BLOCK_FLOOR` at 4 against 42 blocks observed**: both already reasoned in the handoff and both right. One user today for the notifier; the floor guards against zero, which is the failure `block-store-probe.ts` exists to prevent, and the comment at the constant says so.

### Tests

**No tests added.** The one defect found is a failure-path resource leak inside a test file — there is no product behaviour to assert about it, and the thing it affects (a failing test tears its own nodes down) is test hygiene, not a contract. Three of the four fixes are comment- or docs-only.

**No tests cut.** The ticket added exactly one test, and it covers a contract nothing else does: the detector to fan-out to wake chain with no caller. `push-wake-e2e` covers the caller-driven wake and cannot substitute — removing the caller is the whole point. The detector's own branching (coalescing, own-write exclusion, arm and disarm) stays unit-tested where it belongs, and this ticket touched none of it.

### Validation run in this pass

- `yarn lint` (which runs `check:docs`) — clean, after every edit above. The new coverage-map row's two prose cells measure 48 and 43 words against the gate's 50-word cell limit, so they pass but leave little room; the gate fails loudly if anyone widens them.
- `yarn workspace @serfab/integration-tests typecheck` and `yarn workspace @serfab/cadre-core typecheck` — both clean.
- `yarn workspace @serfab/cadre-core build` — clean, and the rebuilt output for `push-fanout` was read back to confirm the NUL fix emits the same key string with no raw control byte.

### Validation OWED — blocked on a sibling's build

**The test runs could not be executed in this pass.** Every suite that touches a strand runs real compiled output, and the stale-build guard refused all of them: `@quereus/quereus` dist is stale, its source edited after the last build.

`../quereus` is read-only from here (`tickets/rules/sibling-repos.md`) and was being actively edited throughout this pass: four modified files uncommitted, fifteen sources newer than its built entry point, the newest source edit at 17:27 against a last build at 17:18. Building it from here would have compiled another agent's unfinished work into what every test in this repo runs against, so it was not built. Retried for about six minutes across the pass; it never cleared. The guard's own design comment names this exact case as its accepted cost, so it is not reported through `tickets/.pre-existing-error.md` — it is not a test failure.

What is owed, for whoever next has a fresh sibling build:

- `yarn workspace @serfab/integration-tests test strand-activity-wakes-hibernating-member` — the scenario, which the implement pass ran green twice (7.1 s and 9.3 s of test time) on the file before this pass's one logic change to it.
- `yarn workspace @serfab/integration-tests test push-wake-e2e` — comment-only change in this pass; 4 of 4 green in the implement pass.
- `yarn workspace @serfab/cadre-core test push-fanout` and `yarn workspace @serfab/cadre-core test strand-activity-detector` — the two `cadre-core` files touched here, one a byte-equivalent escape plus a comment, the other a comment alone.

The risk this leaves is small and specific. Of the four fixes, three cannot change behaviour (two comments, one docs paragraph) and the fourth — the `push-fanout` escape — was verified equivalent both at the string level and in the compiled output. The one real logic change, `enrollMachine` recording its node for teardown before it starts, typechecks and runs on the failure path only: a green run constructs the same three nodes in the same order and tears them down in the same order. It cannot alter what the test asserts; it can only stop a *failing* run from leaking a node. If the scenario is red on the next run with a fresh sibling build, the first thing to rule out is the sibling's own change, not this one.

## Gaps carried forward (unchanged from the implement handoff, and still accurate)

- **The negative pins the detector's arming point, not the replica's own membership writes.** See "Weighed and declined" above for why no closed-strand scenario was filed.
- **Only run alone, on an idle box.** Both implement-pass runs were single-file. The file has not run under full-suite load, where three `CadreNode`s plus three strand nodes compete with everything else. The 240 s budget against 7–9 s of observed test time is the margin for that, sized from the `TIME BUDGET` note in `harness/topology.ts`; if it ever expires under load, the budget is the thing to look at before the scenario.
- **The fan-out's own timers are left at their defaults** — 250 ms coalescing, 10 s debounce, 5-minute per-(machine, strand) cooldown — so the scenario does exactly one round and would have to shorten the cooldown through the node config to do two. Nothing here needs two.
