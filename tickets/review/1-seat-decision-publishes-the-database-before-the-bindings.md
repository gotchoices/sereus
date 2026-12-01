description: A machine joining an invitation-only workspace used to be kept waiting after its membership was already confirmed, while follow-up bookkeeping records were written. It is now handed its data as soon as the membership itself is confirmed, and the bookkeeping happens while the app is already usable.
architecture: docs/strands/membership.md#how-the-runtime-completes-a-join
files: packages/cadre-core/src/strand-membership-reconciler.ts (`doPass`, `attempt`, `reportMembershipDecision`, `decisionReported`), packages/cadre-core/src/strand-instance-manager.ts (`membershipPublishHolds` doc comment), packages/cadre-core/test/strand-membership-reconciler.spec.ts, docs/strands/membership.md, docs/strands/formation.md
difficulty: medium
----

# The seat decision is reported when the seat is decided, not when the whole pass ends

## What landed

`StrandMembershipReconciler` used to report the party's seat from `doPass`'s `finally`, after a whole pass had run: this machine's own `MemberPeer` binding (one strand commit), the sibling reconcile (one control read, one `MemberPeer` scan, possibly writes), and this machine's own `StrandPeer` publish (one control write). `StrandInstanceManager` releases its membership publish hold on that report, so a joiner's app waited for all of it.

It now reports as soon as step 2 has settled the seat, before any binding is written.

Three small changes in `strand-membership-reconciler.ts`:

- `attempt` captures `ensureMembership`'s answer, calls `reportMembershipDecision()`, and only then returns-or-continues. Both outcomes report — a pass that decided `'unobtainable'` with nothing staged reports at the same instant it did before.
- `doPass`'s `finally` keeps its call, as the backstop for every pass that never reaches `attempt`: the step-1 self-revocation stop, an undecodable party key, a throw inside step 2 that still stopped the loop, and the early return of a pass refused because the loop had already stopped.
- A new per-pass latch, `decisionReported`, makes the pair report at most once — which is what `StrandMembershipReconcilerDeps.onMembershipDecided` already promised. It is cleared at the very head of `doPass`, **ahead of** the stopped/done early return rather than beside `passDecision`, because a kick refused at a stopped loop is its own report of that loop's standing answer and must not be latched out by the pass that first made it. There is a comment at the site saying so; it is the one ordering subtlety in the diff and the place to look hardest.

Nothing moved on the manager side. `releaseMembershipPublishHold` was already idempotent and `publishToApp` already synchronous.

## What a reviewer should check

**The two properties the change had to keep.**

- *The hold's guarantee.* Every `decide('seated')` site runs after the `Member` row is visible — the redeeming arm after `consumeInvite`'s commit returned, the already-member arm after the row was read — so the app's first transaction still cannot compete with the redemption for the one serialized `Database`.
- *The invitation is still spent under the hold.* `burnLeftoverInvite` runs inside `ensureMembership`, so it is before the new report, not after it. Reporting from inside `decide()` instead would have let the app's first write race that burn. Worth confirming by reading `ensureMembershipUnderOwnKey` and `seatPendingKey`: both `decide()` and then burn, and the report is after the function returns.

**What became concurrent, deliberately:** `registerMemberPeer` and the app's first transaction. That race already existed for every later pass — the loop's writes pass `joinOpenTransaction: false`, so Quereus refuses with `StrandTransactionBusyError` having written nothing and the pass retries on the ladder (module doc, "Sharing the database with the app"). The joiner's *first* binding is newly subject to it, which the module doc now says.

**Why the app does not need the binding:** the joiner's own writes are served by the admission proof its party key signs once the `Member` row exists — `docs/strands/membership.md` → "Who the strand's machines will talk to", 30 minutes, "time for the binding to replicate". That section's wording was widened from "a machine whose sibling's binding for it has not replicated" to "a machine not yet bound, or whose binding has not replicated", because the joiner's own binding is now sometimes not written at all when it dials.

**Edge cases, each settled by inspection unless noted.** These were enumerated in the implement ticket and are worth re-walking:

- A pass deciding `'unobtainable'` with nothing staged — `ensureMembership` returns false, the report fires where it always did.
- A pass stopping at step 1, or whose party key does not decode — never reaches `attempt`; the `finally` backstop reports `'unobtainable'`. Covered by the existing specs "stops without writing when the enforcer flags this party as revoked…" and "an undecodable party key is terminal with a log, never a throw, and answers every later kick". The second also asserts that a *second* kick at the stopped loop reports again — that is the case the latch-reset ordering exists for, and it passes.
- A pass that throws inside `ensureMembership` — neither call reports, the database stays withheld for a later pass. Covered by "reports the seat only once it is decided: nothing while a redemption is still being retried".
- A rotation pending — `leaveInviteStaged` and `seatPendingKey` both `decide()` inside `ensureMembership`, so their burn and their `kickRotationDriver` stay before the report.
- A quiesce between the report and the end of the pass — `releaseRuntime` closes and forgets the held database; the publish has already run, so the same window as before, moved earlier rather than widened.
- A founder, an open strand, or a machine with nothing staged — no hold is taken (`holdsPublishForMembership`), nothing changes.

**One thing the diff introduces that is not in the ticket's list:** the receiver of `onMembershipDecided` now runs *inside* a pass, synchronously, with the pass's remaining steps still to come. `releaseMembershipPublishHold` → `publishToApp` sets `instance.database`, resolves `whenWritable` waiters, calls the app's `onWritable` and `database.reportPublished()` — all synchronous, and any `rearm` it provoked chains behind this pass rather than re-entering it. A `NOTE:` at `reportMembershipDecision` records the condition under which that stops being safe (a receiver that awaits, or that drives this loop).

## Tests

One test added, `packages/cadre-core/test/strand-membership-reconciler.spec.ts`:

- **"reports the seat BEFORE it writes this machine's binding, exactly once"** — verifies the whole contract of this ticket: a pass whose redemption succeeds reports `'seated'` before `registerMemberPeer` runs, and reports once. Order is read off the strand's own transaction batches (the `db.exec` with `{ transaction: true }` whose SQL names `Strand.MemberPeer` is the binding), so it asserts the real write rather than a mocked module. Confirmed to fail without the change: with the `attempt` call removed it reports `['binding', 'decided:seated']`.

Nothing else earned one, and nothing was changed or removed. The admission-proof rule the change leans on is already covered; the busy-refusal retry is existing behaviour with existing coverage; the frame-capped integration arm is a measurement, not an assertion of this contract.

### Runs

- `@serfab/cadre-core` full unit suite: **202 files, 2,757 passed, 1 skipped.** Green.
- `yarn lint` (ESLint + `check:docs`): green.
- The frame-capped integration arm: **failed, upstream of this change.** See the next section — it is reported in `tickets/.pre-existing-error.md` and is not something to chase inside this review.

## The measurement this ticket asked for could not be taken

The ticket asked for one run of `joiner-first-commit-over-slow-relay`'s 20 ms frame-cap, 70%-busy arm, with the phase table recorded. It was run alone on an otherwise idle box and **failed its 1,200 s wait budget**, because the one phase this ticket does not touch — the redemption commit — took 1,046.7 s against the 45.6 s the ticket itself measured for the same arm earlier the same day:

| phase | this run | the ticket's run |
| --- | --- | --- |
| seed resolve, then a build with no strand peer reachable | 19.4 s | 21.0 s |
| the `UNREACHABLE_JOIN_RETRY_MS` wait | 5.1 s | 5.0 s |
| the retried build | 42.7 s | 47.2 s |
| the first-sync probe | 218.1 s | 261.1 s |
| the redemption commit | 1,046.7 s | 45.6 s |
| the bindings after the seat | never reached | 72.2 s |

Every phase before the redemption came in at or under its earlier figure. `addStrand` was rejected with `StrandAwaitingFirstSyncError` at 1,200,002 ms while `consumeInvite` was still in flight, two minutes before it returned — so no behavioural line of this diff had run on the deciding pass when the test failed. The diff cannot be the cause: every line of it runs after `ensureMembership` returns.

`tickets/.pre-existing-known.md` has a `one-off` record for this same arm and budget from 2026-11-30, but **under full-suite load**, with "alone the same arm passed in 425 s"; its confirm protocol says a red alone is a regression, which is what happened, so that record does not cover it. Full detail, the command, and the log path are in `tickets/.pre-existing-error.md` for the triage pass.

**Be honest about what this means for the review:** the 72.2 s saving is argued from the baseline measurement in the implement ticket plus the unit-level proof of ordering, not re-measured end to end on this tree. One invocation of that arm took about 22.5 minutes of wall clock here, which is past what an agent can hold in the foreground, so a re-measurement needs a human or CI — and it needs the redemption-commit regression resolved first, or the join will not reach the publish at all.

## Documentation

- `docs/strands/membership.md` → "How the runtime completes a join": "`addStrand` resolving means the join is finished rather than started" → "means the seat is in place, not the bindings that follow it".
- `docs/strands/membership.md` → "Who the strand's machines will talk to": the admission proof now explicitly covers a machine *not yet bound*, as well as one whose binding has not replicated.
- `docs/strands/membership.md` → "Limits and accepted tradeoffs": the joiner's wait is "the first sync and the party's seat, not the bindings that follow"; the congested-link item's decomposition is "then the redemption commit" rather than "then two membership commits" (and the redundant "none can overlap" was dropped, since "serialized" says it).
- `docs/strands/formation.md` → "What the app sees": "the sync, the seat and the binding together" → "the sync and the seat together".
- Source comments: the module doc's "Contract" gained a bullet for what is now outside the hold and why; "Sharing the database with the app" notes that a joiner's first binding is now subject to the busy refusal; `onMembershipDecided`'s contract, `passDecision`'s comment and `membershipPublishHolds`'s comment in `strand-instance-manager.ts` were corrected.

**`docs/strands/membership.md` is at 5,999 words against the 6,000-word gate — one word of headroom.** Words were replaced, not added, as the ticket required, but the next edit there has to free space first. `yarn check:docs` (part of `yarn lint`) is what will say so.

## Still open, named honestly

This ticket alone does not reach the plan's end-to-end target of about 180 s. Removing the post-seat bindings takes 72.2 s of the baseline's 452.1 s — 16%. On that baseline the dominant phase is now **the first-sync probe at 261.1 s**, one tree-refreshing read per table over 19 tables, serialized; that is `plan/2-joiner-pulls-every-table-because-the-catch-up-push-fails`, which owns the 180 s target. The first two phases (21.0 s of seed resolve and a 5.0 s blind retry wait) are parked in `backlog/debt-joiner-database-build-retries-on-a-blind-timer`.
