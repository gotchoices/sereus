description: On a deliberately slow, phone-like link a new member of an invitation-only workspace takes about six minutes to become able to write, which was close enough to the limit one test allowed that the test failed on a busy machine. The test's allowance was raised to match what the wait actually costs, and the documentation now says how long it is and what an app should expect.
architecture: docs/strands/membership.md
files: packages/integration-tests/src/scenarios/joiner-first-commit-over-slow-relay.integration.ts, packages/cadre-core/src/strand-first-sync-gate.ts, packages/cadre-core/src/strand-instance-manager.ts, docs/strands/membership.md, docs/strands/formation.md, docs/network/deadlines.md
----

# The joiner's writable budget now covers the seat it waits for

No behaviour changed, in either stage. The landed deliverable is one test constant, a renamed constant, several comment rewrites, four documentation claims and two `NOTE:`s. The investigation that justifies the number is in `ticket(fix): joiner-not-writable-on-a-slow-link-after-seat-hold` (four timed runs, three shortenings checked and closed); the implement stage applied it as `ticket(implement): joiner-writable-budget-covers-the-seat-on-a-slow-link`; this review pass re-measured rather than re-investigated.

## What landed

**The test budget.** `joiner-first-commit-over-slow-relay.integration.ts`'s per-arm wait for the joiner to become writable went from 600_000 to 1_200_000 ms — about 2.5x the worst of now eight measured runs, where 600_000 left 1.3x and a loaded box spent it. The constant is now called `WRITABLE_MS`, not `FIRST_SYNC_MS`: since `joiner-is-seated-before-its-database-is-published` it bounds the sync, the party's seat and this machine's binding, and the old name was the reason its comment had to explain itself.

**The scenario's doc comment** records the wait to writable as measured (331 s to 469 s over eight runs on 2026-11-30) and what it decomposes into, in one place; the constant's `NOTE:` now carries only the sizing argument, what was checked and closed, and where to look when one times out.

**`docs/strands/membership.md` → "Limits and accepted tradeoffs"** keeps "A joiner waits for its seat before it may write" with its claim and its rejected alternative, and a second item beside it carries the cost on a congested link and what it is made of. The wrong figure ("tens of seconds on a slow link") is gone.

**`docs/strands/formation.md` → "What the app sees"** says what an app on such a link should expect: the sync, the seat and the binding together run to about the default budget and can exceed it, so a joiner there waits on `strand:writable` rather than reading the rejection as a fault.

**`docs/network/deadlines.md`** — the row for `DEFAULT_STRAND_FIRST_SYNC_TIMEOUT_MS` now says the budget covers a closed strand's seat as well as the first sync, and the limits section says the seat is inside that budget but outside the harness it is measured from.

**Two `NOTE:`s in cadre-core.** On `StrandInstanceManager.loopDatabase`: overlapping the seat with the first-sync gate's remaining probe reads would gain nothing while Quereus runs one statement at a time per `Database`; revisit if Quereus runs them concurrently. On `DEFAULT_STRAND_FIRST_SYNC_TIMEOUT_MS`: every sample its sizing rule is applied to is an open strand, so the rule is sized off part of what the budget bounds — measure a closed-strand join before applying the rule to one.

`DEFAULT_STRAND_FIRST_SYNC_TIMEOUT_MS` itself was deliberately not raised: it is an app-facing default whose rejection is retryable and now documented.

## Review findings

Read the implement diff first, then the fix ticket's investigation, then the code. Every magnitude below was either re-derived from the fix stage's own table or measured in this pass.

**Correctness of the claims the change rests on — checked, one wrong.**

- **`docs/strands/formation.md` overstated the consequence.** It said the rejection on a congested link "is expected rather than exceptional, because the sync, the seat and the binding together outlast the default budget". The default budget is 360 s and the eight measured waits are 331, 338, 353, 355, 356, 357, 388 and 469 s — seven of the eight are *under* it. Fixed in this pass to say the wait runs to about that budget and can exceed it, which is what the runs show.
- **The first-sync range in the scenario header excluded its own worst sample** (stated "250 s to 280 s" against a measured 252/272/282 s). Fixed to 252–282 s, and the two steps the header had not named (the refused first build, `strandDatabase.initialize`) moved into it so the decomposition has one home.
- **The constant's `NOTE:` misstated which gate fires on the fast arms.** It claimed each fast arm's own per-test timeout fires first; the 100 ms arm's timeout is 1_800_000, so the raised 1_200_000 fires first there. Rewritten to say which applies to which, and that it never decides a run because writable lands in seconds on all three.
- **The Quereus serialization claim, which both `NOTE:`s and two of the three closed shortenings rest on, holds.** `execStrandTransaction` in `strand-membership-writer.ts` documents that `exec(..., { transaction: true })` runs the whole batch "under a single hold of Quereus's execution mutex" and that "no other caller's statement can run inside it"; `control-database.ts` says a read "queues on the database's exec mutex". So a probe read and a membership commit cannot proceed together, and there is nothing to overlap. The cited accepted tradeoff for the third shortening is real, at `strand-membership-reconciler.ts:806`.
- **`loopDatabase`'s `NOTE:` is accurate and correctly placed**, beside the comment that already explains why the gate's database is excluded.

**Docs the change should have touched and did not — two, both fixed inline.** `docs/network/deadlines.md` states what each budget covers, in a table and in a limits section, and is the doc this ticket's own `architecture:` neighbours; its row for the first-sync budget still said "a joining machine's whole first sync" after the seat moved inside it. Both are corrected above. Checked and found already correct: `docs/api.md` (both the `addStrand` entry and the error table already name the seat), `docs/strands/hibernation.md`, `docs/cadre/node.md`, `docs/concepts.md`, and `docs/getting-started.md` — the last because its tutorial strand is `Type: 'o'`, so its first-sync-only wording is right for what it shows.

**Source hygiene.** The constant's comment was 18 lines restating the header's measurement range and decomposition; one home now holds each. `strand-first-sync-gate.ts`'s accepted-tradeoff `NOTE:` said `strand:writable` "fires the moment the sync lands", which on a closed strand is the moment the seat is decided — corrected without touching the decision it records. Ragged lines left by both stages reflowed; the doc citation added in this pass uses the repo's `` `docs/<path>.md` → "Heading" `` form. File sizes are unchanged in kind: the scenario is 725 lines (`wc -l`), its doc comment long but the one place the measurement lives.

**Tests — none added, none cut.** The implement stage added none and owed none: nothing changes behaviour, and the reproduction is the arm whose budget was raised. Nothing in the existing arms restates the implementation or verifies a mock, so there was nothing to cut. The one contract this pass could have pinned — that writable lands inside some ceiling — is load-sensitive by construction, which is why the budget was raised rather than tightened; it is parked as a tripwire instead (below).

**Tripwires parked, not filed.**

- At `WRITABLE_MS`: nothing asserts a ceiling on the time itself, so a change that merely doubled the wait would read as a longer `joiner writable after …` line, not as a failure; reading those lines across runs is the only signal of a creeping regression, and a suspected one needs a measured series, not a tighter constant.
- At `DEFAULT_STRAND_FIRST_SYNC_TIMEOUT_MS`: its sizing rule's samples are all open strands, so a margin over them is not spare for the seat.
- The `loopDatabase` overlap note from the implement stage stands as filed.

**One ticket filed.** `blocked/decide-how-long-a-joining-app-keeps-waiting` — the app-facing consequence neither earlier stage weighed. `attachStrandWhenWritable`, the join helper `docs/api.md` and the React Native kit point every edge app at, waits `DEFAULT_STRAND_PATIENCE_MS` (240 s) after `addStrand`'s 360 s budget rejects, so an app taking the defaults gives a join 600 s in total — 1.28x the worst measured wait, the same margin this ticket judged too thin for a test constant. Its comment was sized against a first sync overshooting by about 30 s, from before the seat moved inside the same wait, and unlike the gate's budget it has no re-measure rule and cannot see the budget it follows. Filed `blocked/` rather than fixed because it is an app-facing default with no rule to apply, which is where the fix ticket also routed a change to `DEFAULT_STRAND_FIRST_SYNC_TIMEOUT_MS`; the ticket carries a recommended default, the alternatives rejected, and the fact that no real-device closed-strand sample exists.

**Nothing found in these categories, with the reason.** No defect in the happy path, an error path or a resource cleanup: the diff adds no statement to any of them — the only executable change in either stage is one numeric literal and a rename, both inside one test file. No type-safety or DRY finding in cadre-core: both of its edits are comments. No considered-and-declined finding re-opened: the two accepted-tradeoff `NOTE:`s this work touches (`strand-membership-reconciler.ts:806`, and the one at the first-sync budget) still state their own revisit conditions, and neither has tripped.

**One earlier known gap is closed, not by this pass.** The implement handoff reported `strand-workload-on-a-phone-link`'s phone workload arm red because its `it.fails` inverted expectation passed. `tess: triage pre-existing test failure` (`6a69e5cc`) resolved it: the arm is a plain `it` with three measured runs recorded in the scenario header, and `tickets/.pre-existing-error.md` is cleared. Not re-reported.

## What was run

Lint and typecheck, both clean:

- `yarn lint` (ESLint plus `check:docs`) — clean after every edit. `docs/strands/membership.md` is at 5,998 of its 6,000-word document budget, so it took no new words in this pass; `docs/network/deadlines.md` had room. The longest item touched is 115 words against a 120 limit, the longest table cell 21 against 50.
- `tsc --noEmit` on `@serfab/integration-tests` — clean, which is what checks the rename. `@serfab/cadre-core` rebuilt after its comment edits, so the integration suite ran against the edited tree and the stale-build guard stays green.
- `@serfab/cadre-core` `test/strand-first-sync-gate.spec.ts` — 18 passed, the suite that owns the constant whose comment changed.

The scenario itself, each call in the foreground:

| arm (`-t`) | result | joiner writable |
| --- | --- | --- |
| `busy event loop$` | pass, 434 s | 388.0 s |
| `loopback$ \| latency$ \| once it returns$` | 3 passed, 31 s of test time | 5.7 s and 8.8 s |

The three fast arms were run twice, before and after the cadre-core rebuild, and passed both times. The frame-capped arm's 388.0 s is the eighth run folded into the header's 331–469 s range; the log is `tickets/.logs/joiner-writable-budget-review.capped.log` until the directory prunes it.

The three remaining slow arms (`kept storage$`, `still on the slow link$`, and the hibernation one) were **not** re-run in this pass: the implement stage ran each alone and recorded 419 s and 387 s, nothing in this pass changes a statement either executes, and each costs about seven minutes against a 10-minute idle limit. `strand-workload-on-a-phone-link` was likewise not re-run — commit `6a69e5cc` ran it three times after the implement stage.

## Known gaps left behind, honestly

- **The budget is justified by eight runs on one Windows machine**, all 2026-11-30, 331 s to 469 s; 1_200_000 is about 2.5x the worst. A slower box could still exceed it. Nothing here makes the wait shorter, and the `NOTE:` says to look at the drop cycle and the link rather than raise the constant again.
- **The three closed shortenings were verified by reading, not by experiment** — by the mutex comments cited above, in this repo. If Quereus's behaviour differs from what `execStrandTransaction` documents, the `loopDatabase` `NOTE:` and part of the `WRITABLE_MS` `NOTE:` are wrong with it.
- **`docs/strands/membership.md` has 2 words of headroom** under its 6,000-word budget by `check:docs`'s own count (the implement handoff said 17). The next addition to that document needs a split by topic, and neither stage did one.
- **No real-device measurement of a closed-strand join exists.** Every figure in this ticket is from the harness arm (20 ms per-frame cap, event loop 70% busy, process-wide) on one machine. The filed `blocked/` ticket says the same and says what reading would settle it.
