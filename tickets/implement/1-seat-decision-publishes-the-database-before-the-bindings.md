description: When someone joins an invitation-only workspace, their app is kept waiting after the join has already succeeded, while the machine finishes some follow-up bookkeeping records. On a slow phone connection that adds over a minute before they can type anything. Hand the app its data as soon as the membership itself is confirmed.
architecture: docs/strands/membership.md#how-the-runtime-completes-a-join
files: packages/cadre-core/src/strand-membership-reconciler.ts (`doPass`, `attempt`, `reportMembershipDecision`), packages/cadre-core/src/strand-instance-manager.ts (`releaseMembershipPublishHold`, `publishToApp`), packages/cadre-core/test/strand-membership-reconciler.spec.ts, docs/strands/membership.md, docs/strands/formation.md, packages/integration-tests/src/scenarios/joiner-first-commit-over-slow-relay.integration.ts
difficulty: medium
----

# The seat decision is reported when the seat is decided, not when the whole pass ends

## What is wrong

A machine joining a closed strand with a staged invitation does not get its database handed to the app until the membership loop reports that the party's seat is decided (`StrandInstanceManager.membershipPublishHolds`, the hold `joiner-is-seated-before-its-database-is-published` added). The decision is made at step 2 of a pass, when the `Member` row is visible locally — either already there, or just committed by redeeming the invitation. But the loop reports it from `doPass`'s `finally`, after the whole pass has run: this machine's own `MemberPeer` binding (one strand commit), the sibling reconcile (one control read, one `MemberPeer` scan, possibly writes), and this machine's own `StrandPeer` publish (one control write).

None of that is needed before the app writes. The joiner's own writes are served by the admission proof its party key signs once the `Member` row exists, which `docs/strands/membership.md` → "Who the strand's machines will talk to" describes as covering exactly this case: "a machine whose sibling's binding for it has not replicated to the peer it dialled", standing 30 minutes, "time for the binding to replicate".

On a fast link the gap is milliseconds. On the congested link `joiner-first-commit-over-slow-relay`'s frame-capped arm models, it is the second-largest phase of the whole join.

## Measured

One run of that arm (a 20 ms per-frame cap with the event loop 70% busy, process-wide) on an idle Windows machine, 2026-12-01, `addStrand` to writable 452.1 s — the ninth run of the series whose first eight gave 331-469 s. Taken from the `sereus:cadre:timing`, `sereus:cadre:strand-first-sync`, `sereus:cadre:strand-membership-reconciler` and `sereus:cadre:strand-manager` channels, against the `joiner writable after` line:

| phase | duration |
| --- | --- |
| seed resolve, then a first database build that failed with no strand peer reachable | 21.0 s |
| the `UNREACHABLE_JOIN_RETRY_MS` wait before the build is retried | 5.0 s |
| the retried build: `connectToStrand`, hydrating the founder's catalog of 19 tables | 47.2 s |
| the first-sync probe: one tree-refreshing read per table, 19 tables, serialized | 261.1 s |
| the redemption commit (`Member` and `ConsumedInvite`) | 45.6 s |
| **the rest of that same pass, before the hold was released** | **72.2 s** |

The last row is what this ticket removes: 72.2 s of 452.1 s, 16%. The 261.1 s row is `plan/2-joiner-pulls-every-table-because-the-catch-up-push-fails`, which also owns the end-to-end target of about 180 s; the first two rows are parked in `backlog/debt-joiner-database-build-retries-on-a-blind-timer`.

## What to change

`StrandMembershipReconciler.attempt` calls `reportMembershipDecision()` as soon as `ensureMembership` has returned, before `ensureBinding`. `doPass`'s `finally` keeps its call, as the backstop for every pass that never reaches `attempt` — the step-1 self-revocation stop, an undecodable party key, and the early return of a pass refused because the loop had already stopped. A per-pass latch makes the pair report at most once, which is what `StrandMembershipReconcilerDeps.onMembershipDecided` already promises ("The loop reports once per pass with no bookkeeping of its own").

Nothing moves on the manager side. `releaseMembershipPublishHold` is already idempotent, and `publishToApp` is already synchronous and safe to call from the loop's chain.

Two properties the change keeps, and the reason each holds:

- **`joiner-is-seated-before-its-database-is-published`'s guarantee holds.** Every `decide('seated')` site runs after the `Member` row is visible: in the redeeming arm the `consumeInvite` commit has already returned, and in the already-member arm the row was read. So the app's first transaction still cannot compete with the redemption for the one serialized `Database`.
- **The invitation is still spent under the hold.** `burnLeftoverInvite` runs inside `ensureMembership`, so an already-member pass holding a leftover credential still burns it before the app can take the database. Reporting the decision from inside `decide()` instead would have let the app's first write race that burn; reporting after `ensureMembership` returns deliberately does not.

What becomes concurrent is `registerMemberPeer` and the app's first transaction. That race already exists for every later pass of this loop and is already handled: the write passes `joinOpenTransaction: false`, so Quereus refuses it with `StrandTransactionBusyError` having written nothing, and the pass retries on the ladder (module doc, "Sharing the database with the app"). Nothing new is needed for it.

## Edge cases & interactions

Each is to be covered by the change and checked by the reviewer. How each is verified is stated; most are settled by inspection, and only one earns a test.

- **The app's first write races this machine's own `MemberPeer` write.** Expected: the loop's write is refused busy, written nothing, retried on the ladder; the binding lands a pass later. Verified by inspection against `isTransactionBusy` and `handleConsumeFailure`'s `busy` arm, plus the frame-capped arm, which commits the joiner's seat batch with the binding possibly still outstanding.
- **A pass decides `'unobtainable'` with nothing staged.** `ensureMembership` returns false and the pass ends there, so the report fires at the same instant it does today. Verified by inspection.
- **A pass that stops at step 1, or whose party key does not decode.** Never reaches `attempt`; the `finally` backstop must still report `'unobtainable'` so a hold nothing answers cannot withhold the database for the life of the runtime. Verified by the existing specs around that backstop — do not delete them.
- **A pass refused because the loop had already stopped or latched done.** `doPass`'s early return reports the last pass's standing decision. Unchanged; verified by inspection.
- **A pass that throws inside `ensureMembership`.** No decision was made, so neither call reports and the database stays withheld for a later pass. Verified by the existing spec "reports the seat only once it is decided: nothing while a redemption is still being retried".
- **Double reporting.** The latch is the guard. Verified by a spec asserting one call per pass.
- **A rotation is pending.** `leaveInviteStaged` and `seatPendingKey` both `decide()` inside `ensureMembership`, so their burn and their `kickRotationDriver` stay under the hold and only the binding steps move out. Verified by inspection plus the existing rotation specs.
- **A quiesce or release lands between the report and the end of the pass.** `releaseRuntime` closes and forgets the held database; the publish has already run, so `instance.database` is set and then torn down — the same window as today, moved earlier rather than widened. Verified by inspection against `releaseRuntime`.
- **A founder, an open strand, or a machine with nothing staged.** No hold is taken, so nothing changes. Verified by inspection of `holdsPublishForMembership`.

## Tests

One new test, in `packages/cadre-core/test/strand-membership-reconciler.spec.ts`: a pass whose redemption succeeds reports `'seated'` **before** `registerMemberPeer` is called, and reports exactly once. That is the whole contract of this ticket on logic that branches, it is at the layer that owns the decision, and it is what a later edit would otherwise silently undo.

Nothing else earns one. The admission-proof rule it leans on is `#69`'s and already covered; the busy-refusal retry is existing behaviour with existing coverage; the frame-capped arm is the reproduction and already exists — it is re-run as a measurement, not changed.

## Documentation

`docs/strands/membership.md` → "Limits and accepted tradeoffs" currently says, of the joiner's wait, "`addStrand` waits for the party's seat and this machine's binding as well as the first sync". The binding half stops being true. The same section's next item ("On a congested link that wait is minutes") keeps its claim but its decomposition changes.

That document is at its 6,000-word budget — the review of `joiner-writable-budget-covers-the-seat-on-a-slow-link` measured 2 words of headroom — so an edit there must replace words, not add them. `yarn check:docs`, part of `yarn lint`, is the gate.

`docs/strands/membership.md` → "How the runtime completes a join" states the rule as "The seat comes before the first write"; that stays correct and wants one clause saying the bindings follow the publish rather than preceding it. `docs/strands/formation.md` → "What the app sees" describes what the wait is made of and needs the same correction.

## TODO

- Read `strand-membership-reconciler.ts`'s module doc sections "Contract" and "Sharing the database with the app", and `strand-instance-manager.ts`'s `publishDatabase` / `releaseMembershipPublishHold`, before editing either.
- Add the per-pass reported latch to `reportMembershipDecision`, cleared where `passDecision` is cleared at the head of a pass.
- Call `reportMembershipDecision()` in `attempt`, after `ensureMembership` has returned and before `ensureBinding`, for both of its outcomes.
- Update the module doc: the "Contract" bullet that says the redemption lands before the app's first transaction should say what is now outside the hold and why the admission proof covers it.
- Add the one spec above; run `@serfab/cadre-core`'s `strand-membership-reconciler.spec.ts`, `strand-instance-manager-membership.spec.ts` and `strand-first-sync-gate.spec.ts`.
- Rebuild `@serfab/cadre-core` so the integration suite runs against the edit, then run the frame-capped arm once in the foreground with no redirection: `DEBUG='sereus:cadre:timing,sereus:cadre:strand-membership-reconciler,sereus:cadre:strand-manager' yarn workspace @serfab/integration-tests exec vitest run src/scenarios/joiner-first-commit-over-slow-relay.integration.ts -t 'busy event loop'`. It takes about nine minutes. Record the phase table for that run in the handoff, as the table above is recorded.
- Correct the two documentation claims named above, replacing words in `membership.md` rather than adding them; run `yarn lint`.
- Hand off honestly: this ticket alone does not reach the 180 s target, and the handoff should say what the arm measured and which phase now dominates.
