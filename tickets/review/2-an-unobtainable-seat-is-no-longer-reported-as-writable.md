description: A device that joins an invitation-only shared workspace but cannot be admitted to it is now told so plainly, with the reason, instead of being told the join succeeded and finding out at its first refused write. Built and tested; needs a review pass.
architecture: docs/strands/first-sync.md#what-the-app-sees
files: packages/cadre-core/src/strand-seat-outcome.ts (new), packages/cadre-core/src/strand-membership-reconciler.ts (`decide`, `reportMembershipDecision`, `onMembershipDecided`, the six decide sites, the two stop sites), packages/cadre-core/src/strand-instance-manager.ts (`recordSeatDecision`, `publishToApp`, `whenWritable`, `unobtainableSeatReason`, `seatReportIsNews`, `describeSeat`, `armMembershipReconciler`, `releaseRuntime`, `rekeyParty`, `StartStrandConfig.onWritable`), packages/cadre-core/src/cadre-node.ts (`handleStrandWritable`, `addStrand`, `whenStrandWritable`), packages/cadre-core/src/types.ts (`StrandInstance.seat`, `CadreNodeEvents`), packages/cadre-core/src/index.ts, packages/cadre-core/src/edge-node/strands.ts, packages/cadre-core/test/strand-instance-manager-membership.spec.ts, packages/cadre-core/test/strand-membership-reconciler.spec.ts, packages/cadre-core/test/strand-first-sync-gate.spec.ts, docs/strands/first-sync.md, docs/strands/membership.md, docs/api.md, .release-notes.pending.md
difficulty: hard
----

**From [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75), endpoint E1.** Implemented from `tickets/implement/2-an-unobtainable-seat-is-no-longer-reported-as-writable.md`.

# What was built

A closed-strand joiner's database was withheld twice — once for its first sync, then until the membership loop decided the party's seat. `releaseMembershipPublishHold` treated the loop's two answers identically, so `'unobtainable'` resolved every writable waiter, resolved `addStrand` and fired `strand:writable`, whose documented meaning is "the app may write". The app learned the truth at its first write, which the remaining members refuse.

Now the seat travels with a reason, is recorded on the instance, and decides what the waiters and the event say.

## The vocabulary, in one module

`packages/cadre-core/src/strand-seat-outcome.ts` (new, ~125 lines, imports nothing):

- `StrandSeatOutcome = 'seated' | 'unobtainable'`.
- `StrandSeatUnobtainableReason` — the nine values the ticket's table named: `not-admitted`, `invitation-dead`, `invitation-half-committed`, `strand-sealed`, `needs-another-party`, `party-key-unreadable`, `party-key-undecodable`, `party-removed`, `loop-stopped`.
- `StrandSeat` — a discriminated union, so a seated strand cannot carry a reason and an unobtainable one cannot lack one.
- `seatUnobtainableRemedy(reason)` — the remedy sentence, exported so an app can render it from the event (which carries only the reason, no message).
- `StrandSeatUnobtainableError` with `strandId` and `reason`; its message names the reason and the remedy, says the strand stays launched and readable while writes are refused, and says calling again changes nothing. Its class doc contrasts it with `StrandAwaitingFirstSyncError`, since the same two calls can throw either.

## The reconciler carries the reason

`decide(outcome, reason?)` keeps the first-decision-of-a-pass-wins rule and now records `passReason` with `passDecision`. The six `decide('unobtainable')` sites each name their dead end, and the two stop sites that reach an end before step 2 ever decides name theirs at the stop: step 1's self-revocation (`party-removed`) and `resolveKeyPair`'s undecodable key (`party-key-undecodable`). `reportMembershipDecision` reports `reason ?? 'loop-stopped'`, so the residual is left to exactly one stop — the public `stop()`, which the runtime makes when releasing the loop. `onMembershipDecided` takes `(outcome, reason?)` and stays synchronous; the NOTE about the receiver was updated to the new method name.

## The manager records it and answers honestly

`releaseMembershipPublishHold` is now `recordSeatDecision` — the name had to change with the job. It runs whether or not a hold is held:

- builds the `StrandSeat` union once and records it on `StrandInstance.seat`;
- releases a held database for **either** outcome, as before;
- on a database already published, announces only a **change** of outcome or reason (`seatReportIsNews`), so a loop re-deciding every poll interval does not re-emit all day — and so a first `'seated'` on an already-writable strand is not a spurious `strand:writable`. An `'unobtainable'` → `'seated'` change is announced, which is how a party admitted by hand stops being reported as unseated;
- with no database either way, records and announces nothing.

`publishToApp` resolves its waiters for a seated or undecided strand and rejects them with `StrandSeatUnobtainableError` for an unobtainable one; `whenWritable`'s fast path for an already-published database rejects the same way, so both orderings of a waiter and the decision reach one answer. `StartStrandConfig.onWritable` takes `(strandId, seat?)`.

## What the node emits

`strand:writable` keeps its meaning and fires only for a seated or undecided strand. `strand:seat-unobtainable: { strandId, reason }` fires in its place. `handleStrandWritable`'s other work — the idle timer, the replica's sApp id, a pending key rotation — runs for both outcomes, because it is about a database that now exists.

## Documentation

`docs/strands/first-sync.md` → "What the app sees" gained two items (the rejection, the event). `docs/strands/membership.md` → "How the runtime completes a join" gained "A seat it cannot obtain is reported, not reported as writable", and "The seat comes before the first write" now states the new promise. `docs/api.md` lists the error and the event. `.release-notes.pending.md` carries the breaking change.

# Two changes the ticket did not name

Both were needed for correctness; they are the first places to look.

**A teardown's parting report must not be recorded as the party's seat.** `releaseRuntime` stops the loop without awaiting `settle()`, and the pass that stop cuts short reports `'unobtainable'` on its way out with no reason of its own (the existing comment in `releaseRuntime` already called this hazard out for the hold). The ticket's "the existing early return covers it" holds only when a hold **was** held — then `instance.database` is unset. It does not hold for a published database being closed: `instance.database` is still set during the `close()` await. Left alone, every hibernation of a closed strand with a live loop could emit `strand:seat-unobtainable (loop-stopped)` and leave a stale unseated seat for the next resume's publish to reject waiters with.

So `releaseRuntime` and `rekeyParty` now **drop the loop from `membershipReconcilers` before stopping it**, and the report seam in `armMembershipReconciler` checks the reporting loop is still the registered one (identity, through a small holder object, not mere presence — so a straggler outliving a quiesce-then-resume cannot answer for the runtime that replaced it).

**`addStrand` had to consult the seat.** `isAwaitingFirstSync` answers false once the database goes to the app, so a retried `addStrand` on an unobtainable strand resolved instead of rejecting. It now also waits when `unobtainableSeatReason(instance)` is set, and the wait's fast path turns that into the rejection.

# Judgment calls to check

- **`StrandSeat` is a union, not two fields.** `decide(outcome, reason?)` and `onMembershipDecided(outcome, reason?)` keep the two-argument shape the ticket specified; the manager normalises into the union at one site, where `reason ?? 'loop-stopped'` is a structural guard (a reconciler always names one). If the reviewer prefers the pair everywhere, the union is the thing to unpick.
- **De-duplication lives in the manager, not the node.** The ticket put it under "What the node emits"; the recorded outcome is the manager's, so `seatReportIsNews` keeps one latch and the node's branch holds no state. The node's doc says where it is.
- **`StrandInstance.seat` is kept across a hibernation** rather than cleared in `releaseRuntime`, as the last answer this machine established. Consequence: a resume with nothing staged publishes straight through and rejects its waiters with the carried reason until the rebuilt loop re-decides (seconds later). The alternative — clear it — would report a strand writable at every resume until the loop caught up, which is the shape this ticket exists to remove. Worth a second opinion.
- **A machine with nothing staged now reports `not-admitted`.** No hold is taken for it, so `addStrand` still resolves as before, but once its first pass runs it emits `strand:seat-unobtainable (not-admitted)` and a later `addStrand` rejects. For a second machine of a joining party whose sibling has not yet redeemed, that is premature — honest at each moment, corrected by `strand:writable` when the `Member` row arrives, and exactly the ticket's "a seat that becomes obtainable later" case. Confirm that reading is wanted.

# Tests

Three new, two existing extended. Everything else in the decision table is inspection, as the ticket specified.

| Test | What it pins |
| --- | --- |
| `strand-instance-manager-membership.spec.ts`: "hands an UNOBTAINABLE seat's database over too, and rejects the waiters with the reason" | The database still reaches the app; the pending waiter rejects with `StrandSeatUnobtainableError` carrying `invitation-dead`; `instance.seat` records it; `onWritable` gets the seat; a later `whenWritable` rejects from the fast path |
| same file: "announces a seat that becomes obtainable later, and nothing while the same answer stands" | Four reports (`not-admitted`, `not-admitted`, `seated`, `seated`) produce exactly two announcements, in order, and the strand ends writable |
| same file: "leaves a launch with no seat decision writable" | The common path: no hold, no seat, the waiter resolves exactly as before seats existed |
| `strand-membership-reconciler.spec.ts`: the undecodable-key test, extended | `party-key-undecodable` reaches the receiver from the **stop site**, on the pass and again on a kick at the stopped loop. The ticket flagged this as the reason easiest to miss, since the stop is reached before step 2 can decide |
| `strand-first-sync-gate.spec.ts`: the gate-opens test, extended | `onWritable` carries an undefined seat for an ungated strand |

## Not covered by a test — verify by reading

- **Eight of the nine reasons' mapping to their decide sites.** Only `party-key-undecodable` is pinned. Read each `decide('unobtainable', …)` against the ticket's table.
- **The event names.** Nothing exercises `handleStrandWritable`'s branch; it is two lines with no state, and there is no `CadreNode`-level event test for `strand:writable` either.
- **The teardown guard and the reorder** in `releaseRuntime` / `rekeyParty`, and the identity check in `armMembershipReconciler`. The race is hard to drive from a unit test and the reasoning is in the comments at each site.
- **A quiesce landing between the hold and the decision**, and the seat carried across a hibernation.
- **No scenario and no integration run.** The behaviour is a decision table at one seam with no network in it, as the ticket argued. To see it end to end, a reviewer would need a closed strand, a joiner whose invitation is cancelled before its first pass, and a listener on both events.

# Validation run

- `yarn lint` (eslint + `check:docs`): clean.
- `yarn workspace @serfab/cadre-core build`, `… typecheck`: clean.
- `yarn workspace @serfab/cadre-core test`: **204 files, 2776 passed, 1 skipped**.
- `yarn build` and `yarn typecheck` across the workspace: clean (the new optional `StrandInstance` field and the new event key break no consumer).
- `npx knip`: no new unused export flagged for `strand-seat-outcome.ts`.
- No pre-existing failures surfaced; `tickets/.pre-existing-error.md` was not written.
