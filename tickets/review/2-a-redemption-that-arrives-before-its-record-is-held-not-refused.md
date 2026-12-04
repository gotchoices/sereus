description: A machine answering an invitation now waits a few seconds for the records that authorize the join, instead of turning the guest away and making it come back later. Review the hold's bounds, its wake source, and the deadline arithmetic that had to grow to contain it.
architecture: docs/strands/formation.md#the-formation-protocol
files: packages/cadre-core/src/formation-hold.ts (new — the whole design), packages/cadre-core/src/strand-formation-deadlines.ts (`holdMs`, `responderClampReserveMs`), packages/cadre-core/src/strand-formation-protocol.ts (`openedAtOf`, `handleStream`, `runSession`, `holdForRecords`, `FormationListenerOptions.holdForRecordArrival`), packages/cadre-core/src/strand-formation-manager.ts, packages/cadre-core/src/strand-solicitation.ts, packages/cadre-core/src/cadre-node.ts (`formationReadinessReads`, `armFormationHold`, `initializeStrandSolicitation`, teardown), packages/cadre-core/src/index.ts, packages/cadre-core/test/formation-hold.spec.ts, packages/cadre-core/test/formation-hold-helpers.ts, packages/cadre-core/test/strand-formation-deadlines.spec.ts, packages/cadre-core/test/strand-formation-protocol.spec.ts, packages/integration-tests/src/scenarios/strand-formation-e2e.integration.ts (one comment figure), docs/strands/formation.md, docs/network/deadlines.md, docs/architecture.md, .release-notes.pending.md
----

# What landed

A responder holds a redemption that is only EARLY — one whose four records were written seconds ago on the inviting phone — instead of refusing it at once, then answers through its existing path unchanged. The second half of the direction `a-proof-that-arrives-before-its-record-is-held-not-refused` stated in `docs/architecture.md` → "Trust and admission", which now names three places that hold.

**The hold is one new module, `formation-hold.ts`,** and the listener calls it as one awaited hook between the consent check and the token check. Nothing below that call changed: the same rejection sites produce the same codes and reasons. Five of them become the answer after a wait — `token-unknown`, `host-strand-unknown`, `host-party-key-missing`, `host-strand-not-running`, and `host-strand-unavailable` for a database still building. `host-strand-invite-refused` is deliberately not held (it is learnt only by attempting the write) and `spent` ends a hold at once.

**The classifier is `decideFormationReadiness`, shared with the `/sereus/formation-ready/1.0.0` probe,** over the same four reads. `CadreNode.formationReadinessReads()` is the new single source of those reads; `answerFormationReadiness` now calls it too, so the probe's answer and the hold's decision cannot drift.

**One allowance per session** — `recordArrivalHoldMs`, 7,000 ms at the default declaration — drawn down across whatever gaps the session meets, walks included. Each wake re-walks, so one allowance covers a session whose token row lands and whose strand row is then still missing.

**The wake source is the control store's change feed**, a second hand-wired subscription beside `CadreNode.armStrandWatchStorageTrigger`, debounced at the same 250 ms, citing `debt-table-watch-misses-a-tables-first-row` at both sites. A node whose control node exposes no storage repo logs once and holds nothing.

**Hold cap 32**, under the listener's 100-session cap; over it nothing is held, not even walked.

**The token hold, and only it, is clamped** to one round trip before its connection's provisional-admission horizon (`tokenHoldHorizonMs` = `relayedRequestBudgetMs(L) - L`). `register`'s handler now reads `connection.timeline.open` beside `remoteAddr` and threads it through.

**The ladder gained a rung.** `FormationDeadlines.holdMs`; `initiatorAwaitResponseMs` = hold + work + grace + margin (195,500 ms at the default, from 188,500); `sessionMs` 220,500 ms (from 213,500). The listener's `precedingMs` now includes `holdMs`. No wire field and no public API shape changed; `holdForRecordArrival` is an optional hook forwarded only when wired, the same posture as `resolveStrandAddrs`.

# One deliberate deviation from the ticket, with its arithmetic

The ticket's "The ladder gains a rung" says **"`responderClampReserveMs` subtracts `holdMs` as well"**. That is wrong, and following it would have broken the invariant the reserve exists for. **The reserve is unchanged.** The derivation, which is now written out on the function:

Measure from the moment the joiner sends its contact frame. The reply lands at `hold + validation + L + budget` = `budget + hold + margin`, and the joiner's clamped await-response is `session - dial`. So the responder's budget must satisfy `budget ≤ session - dial - margin - hold`, and since `session = dial + hold + work + grace + margin`, that is `budget ≤ work + grace` — the same requirement as before the hold existed. The responder's own room is `session - precedingMs` = `session - awaitContact - hold - validation`, so

```
reserve = room - required = dial + margin - awaitContact - validation
```

with `holdMs` appearing in both terms and cancelling. Subtracting it a second time raises the ceiling from 171,000 ms to 178,000 ms at the default, so a configured budget large enough to clamp would put a clamped responder's reply exactly one allowance (7 s) after the joiner gave up. The ticket's own formula block, which puts `holdMs` inside `initiatorAwaitResponseMs` and therefore inside `sessionMs`, is what makes the cancellation correct; the prose sentence ("the joiner's clock did not move") contradicts that block.

**This is the one thing to check hardest in review.** It is pinned by a new test that clamps a responder budget at four declarations and asserts `clamped + holdMs + margin ≤ sessionMs - dialMs`, plus that the derived default still sits at the ceiling un-clamped. Both arms fail if the reserve moves either way.

# Use cases to test, validate and exercise

**The case this exists for.** An inviting phone founds a closed strand, publishes a bound invitation naming its always-on machine, hands the invitation out and closes. The guest redeems through the always-on machine within seconds. Before: `host-strand-unknown` or `host-party-key-missing` on the first request, and the guest's retry minutes later. Now: the first request is held, the strand row lands in the always-on machine's control store, the hold re-walks and the same contact is approved. `packages/cadre-core/test/strand-formation-protocol.spec.ts` → "holds a redemption whose host-strand row is missing, and approves once it lands" drives exactly that at the listener's unit level; the end-to-end proof is an arm already on `debt-join-through-a-sibling-machine-unscenarioed`.

**What an operator sees** on `sereus:cadre:formation-hold`:

- `formation session #3 (token ab12cd): holding for up to 7000ms (gaps: strand-record)`
- `formation session #3 (token ab12cd): held 412ms, ending with answerable`
- `formation session #4 (token ef34gh): held 7000ms, ending with gaps: membership-key`
- `redemption ab12cd: over the hold cap (32) — the normal path answers at once`
- `formation session #5 (token ij56kl): the token hold ends 6000ms early, at this connection's provisional-admission horizon`
- once at construction, on a node with no storage repo: `record-arrival holds are inert: the control node exposes no storage repo…`
- at teardown: `releasing 2 held redemption(s)`

`FormationHold.heldCount` is the diagnostic surface beside `FormationListener.activeCount`. Nothing is exposed as an event or on any public call.

**Timing changes to expect in formation scenarios.** Every redemption now costs one readiness walk (four control reads on held blocks) before the token check, whether or not it holds. A machine that is genuinely missing something costs the joiner up to 7 s more per attempt. A joiner whose responder accepts the contact and then stalls waits 195.5 s instead of 188.5 s, and the whole session 220.5 s instead of 213.5 s — so a scenario asserting on a stalled responder's wall clock needs that much more headroom. `strand-formation-e2e`'s one comment figure was refreshed; no test budget there needed raising.

**Confirmed by inspection, unchanged, as the ticket asked.** `dialFormationByMachine` tries the invitation's machines strictly one at a time (`for … await dialFormation`), so a hold lengthens one machine's session and nothing stacks behind it. `PendingJoinRunner`'s `baseDelayMs` is `2 * deadlines.dialMs` (and `spentConfirmDelayMs` `2 * sessionMs`, which grew with the session), every attempt is a fresh `formStrand`, and `MAX_BACKGROUND_ATTEMPTS` is 2 — so a retry is scheduled after a held attempt returns, never during it.

# Tests

Four added or extended; each pins a named piece of the specification on a branch that can go either way.

| Test | What it verifies |
| --- | --- |
| `strand-formation-deadlines.spec.ts` → "keeps every layer strictly inside the one above it" (extended) | The strict ordering with the new rung at four declarations, and that `initiatorAwaitResponseMs` is exactly hold + work + grace + margin |
| `strand-formation-deadlines.spec.ts` → "leaves a clamped responder budget room for its hold allowance and the reply" (new) | Both clamping formulas: a clamped budget's reply lands inside the joiner's clamped wait, and the derived default is not clamped. The reserve-arithmetic guard described above |
| `strand-formation-deadlines.spec.ts` → "fits a whole hold allowance inside a fresh connection provisional-admission horizon" (new) | `holdMs < tokenHoldHorizonMs` at every declaration, so the clamp never cuts a hold on a freshly opened connection |
| `strand-formation-protocol.spec.ts` → "holds a redemption whose host-strand row is missing, and approves once it lands" (new) | The behaviour the ticket exists for: nothing validated while the row is missing (`tokenChecks === 0`, `heldCount === 1`), the store feed wakes the session, the same contact is then approved |
| `formation-hold.spec.ts` → "ends a token hold at the earlier of its allowance and the connection's provisional horizon" (new) | Both arms of the clamp: a connection 24 s old ends at 1,000 ms, a fresh one at the full 7,000 ms |
| `formation-hold.spec.ts` → "holds nothing over its cap, with no readiness walk and no slot taken" (new) | The denial-of-service argument: over the cap, immediate, unwalked, no slot |
| `formation-hold.spec.ts` → "ends every live hold when it stops" (new) | Teardown never waits a hold out |

Deliberately NOT added, per the ticket: a test per held code (the five share one wrapper and one allowance), a test that the hook is wired in `cadre-node.ts`, a test re-asserting a rejection code the hold does not touch.

Non-vacuity checked by hand on the two that could be vacuous: removing the clamp from `boundFor` makes the near arm resolve at 7,000 ms instead of 1,000; removing the cap check makes the second hold walk and take a slot.

# Known gaps and things to look at

- **The reserve arithmetic above.** Re-derive it independently rather than taking this handoff's word.
- **Every redemption now pays one readiness walk**, four control reads, before the token check — including every redemption that would have been answered at once. In steady state those reads touch held blocks and consult nobody, but it is a real new cost on the happy path and it is not measured. Not parked as a tripwire because it is unconditional, not conditional; if it should be avoided, the shape would be to skip the walk when the listener could cheaply know the records are all here, which nothing currently can.
- **A hold against a stream the joiner dropped runs to its bound.** `ControlStream` carries no close signal, so the session's abort fires only when the session ends or its deadline passes. Parked as a `NOTE:` tripwire at `FormationListener.handleStream`, citing the same gap `StrandAdmissionService.handleStream` already records.
- **A responder swapped for one declaring a different link keeps the first hold's allowance.** `armFormationHold` builds once per node, so one subscription is held per node rather than per responder; stated on the function. Only reachable through a second `initializeStrandSolicitation` with a different `formationConfig.linkRoundTripMs`.
- **The `strandFilter`-excludes-the-host-strand case costs the full allowance on every redemption** and then refuses as before. Accepted and recorded in `docs/strands/formation.md` → "Limits and accepted tradeoffs"; a readiness walk cannot tell "not launched yet" from "will never launch here".
- **`docs/network/deadlines.md`'s formation provisioning-budget row did not need its numbers refreshed**, contrary to the ticket: `provisionWorkMs + provisionGraceMs` is still 171,000 ms. Its cell gained a sentence saying the hold is not inside it instead.

# Tripwires parked

- `FormationListener.handleStream` — nothing shortens a hold when the joiner drops the stream; the remedy, if held sessions ever show as load, is a close signal on `ControlStream`, not a shorter allowance.
- `CadreNode.armFormationHold` and `formation-hold.ts`'s module doc — the second hand-wired instance of the control-store-feed workaround, citing `debt-table-watch-misses-a-tables-first-row` so the sweep finds both sites.

# Validation run

- `yarn lint` — clean (includes `check-docs`: 75 files OK).
- `yarn workspace @serfab/cadre-core typecheck` — clean. `build` — clean, then `typecheck` clean for `@serfab/cadre-client`, `@serfab/cadre-cli`, `@serfab/cadre-host` and `@serfab/integration-tests` against the rebuilt `dist`.
- `yarn workspace @serfab/cadre-core test` — 206 files, **2,794 passed, 1 skipped, 1 failed**. The one failure is pre-existing and not this ticket's: `control-schema-drift.spec.ts` has been red since `0366b351` (the preceding ticket, `review: skip`), whose whole diff is one line of `packages/cadre-core/src/control-schema.ts` that was not mirrored into `schemas/control.qsql`. Reported in `tickets/.pre-existing-error.md` with the one-line fix and the dead doc citation it also leaves behind. Nothing was skipped or loosened. Ran twice, same single failure both times.
- No integration scenario run: real-network and outside a ticket's time; the arm that would prove this end to end is on `debt-join-through-a-sibling-machine-unscenarioed`.

# Review focus, in order

1. The `responderClampReserveMs` derivation and its test, against the ticket's contradictory sentence.
2. `runHold`'s loop: the ordering of the stopped/abort check, the walk, the clamp and the wait; the `HoldWaiter` latch against a notify or an abort arriving mid-walk; and that the `finally` is the only place a slot is released.
3. That no rejection site changed — the diff of `runSession` below the hook call should be empty but for the inserted await.
4. `stop()` against a hold mid-walk, and the teardown ordering in `stopInternal` (handler unregistered, then the hold stopped).
5. The docs: `formation.md`'s new section against what the code does, and the three observable-timing claims in its tradeoffs list.
