description: A machine joining an invitation-only workspace used to be kept waiting after its membership was already confirmed, while follow-up bookkeeping records were written. It is now handed its data as soon as the membership itself is confirmed, and the bookkeeping happens while the app is already usable.
architecture: docs/strands/membership.md#how-the-runtime-completes-a-join
files: packages/cadre-core/src/strand-membership-reconciler.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/test/strand-membership-reconciler.spec.ts, docs/strands/membership.md, docs/strands/formation.md
----

# The seat decision is reported when the seat is decided, not when the whole pass ends

## What landed

`StrandMembershipReconciler` used to report the party's seat from `doPass`'s `finally`, after a whole pass had run: this machine's own `MemberPeer` binding (one strand commit), the sibling reconcile (one control read, one `MemberPeer` scan, possibly writes), and this machine's own `StrandPeer` publish (one control write). `StrandInstanceManager` releases its membership publish hold on that report, so a joiner's app waited for all of it. It now reports as soon as step 2 has settled the seat, before any binding is written.

Three changes in `strand-membership-reconciler.ts`, from `ticket(implement): seat-decision-publishes-the-database-before-the-bindings`:

- `attempt` captures `ensureMembership`'s answer, calls `reportMembershipDecision()`, and only then returns-or-continues.
- `doPass`'s `finally` keeps its call as the backstop for every pass that never reaches `attempt` — the step-1 self-revocation stop, an undecodable party key, a throw inside step 2 that still stopped the loop, and a pass refused because the loop had already stopped.
- A per-pass latch, `decisionReported`, makes the pair report at most once. It is cleared at the head of `doPass`, ahead of the stopped/done early return, so a kick refused at a stopped loop still reports that loop's standing answer.

Nothing moved on the manager side; its doc comments were corrected. One test was added. `docs/strands/membership.md` and `docs/strands/formation.md` were corrected in four places (what `addStrand` resolving means, which machines an admission proof covers, and two items under "Limits and accepted tradeoffs").

## Review findings

### Checked, nothing found

- **The equivalence of the move.** Every `decide()` call site is inside step 2 or its `handleConsumeFailure`, so `passDecision` cannot change after `ensureMembership` returns. Moving the report to that line therefore changes only *when* the answer is reported, never *what* is reported — for every arm, including a pass that decides `'unobtainable'` with nothing staged and a pass that reports nothing because a redemption is still being retried.
- **The hold's two guarantees.** `burnLeftoverInvite` runs inside `ensureMembership` (both the already-member arm and `seatPendingKey`), so the invitation is still spent under the hold. Every `decide('seated')` site runs after the `Member` row is readable locally.
- **The receiver running inside a pass.** `releaseMembershipPublishHold` into `publishToApp` is synchronous end to end: it sets `instance.database`, deletes the hold with no `await` between (so the mutual-exclusion invariant holds), resolves `whenWritable` waiters, calls the app's `onWritable` and `database.reportPublished()`. A `reconcile()` it provoked would chain on the loop's own tail, so no re-entrancy, and `startDatabaseBackedLoops` is explicitly not re-entered by a hold release. The implement pass recorded the condition under which that stops being safe as a `NOTE:` at `reportMembershipDecision`; that is the right place and it stays.
- **A joiner that is seated but not yet bound.** `strand-revocation-enforcer.ts` derives "revoked" only from a `MemberPeer` binding whose `Member` row is gone, so an unbound machine is UNCLAIMED, not denied — `isSelfRevoked` stays false and step 1 does not stop the loop. The admission presenter re-sweeps at half the grant's life (`STRAND_ADMISSION_PRESENT_INTERVAL_MS`) and stops only on `onDone`, which needs the binding, so the proof under the seated party key carries the machine for as long as the binding is deferred. The starvation case — an app that writes without pause, busy-refusing step 3 pass after pass — is therefore bounded by replication latency, not by admission.
- **Escalation noise.** `noteAttemptOutcome` resets `unfinishedPasses` when no invitation is staged, and a successful redemption clears the slot, so a joiner whose first binding is busy-refused repeatedly does not trip the blocked-re-join warning.
- **Documentation already consistent elsewhere.** `docs/api.md` (the `addStrand` entry, the `strand:writable` event, the error table), `docs/getting-started.md`, `docs/strands/lifecycle.md` and `docs/strands/membership.md` → "Binding the party's machines" each describe the wait as the first sync and the seat, and never claimed the binding. The "the join is finished" comment in `strand-instance-manager.ts` is on `onDone`, which still fires after the binding. Nothing else needed changing.
- **The one new test earns its place, verified by mutation.** Removing the `attempt` call makes it report `['binding', 'decided:seated']` and fail; removing the `decisionReported` guard makes it and one other spec fail on the duplicate report; moving the latch reset below the stopped/done early return makes "an undecodable party key … answers every later kick" fail. So the contract, the once-only property and the one ordering subtlety in the diff are all covered. No test was cut: nothing in the diff's tests restates the implementation or verifies a mock (the `db.exec` spy passes through and reads the real write batches, the same pattern two existing specs use), and nothing was left unverified.

### Minor, fixed in this pass

- **The call-site comment restated two facts the module doc now owns.** Ten lines at `reportMembershipDecision()`'s call site repeated the "The seat alone is what the database waits on" bullet and the "Sharing the database with the app" section, both amended by the same diff — three copies to drift apart. Trimmed to the two facts that are only true *at that line* (the burn above must stay under the hold, the bindings below must not), with a pointer to the bullets for the rest.
- **"the binding then lands a pass later" was optimistic.** The busy refusal recurs for as long as the app keeps a transaction open, so the binding lands on the first pass that finds none open, however many rungs away that is. Corrected, with the admission-proof reason it costs replication latency rather than admission.

### Conditional concerns, parked as tripwires

None new. The two the diff raises were already recorded by the implement pass as `NOTE:`s at their sites — the receiver running synchronously inside a pass, at `reportMembershipDecision`, and the accepted tradeoff keeping the redemption and the binding as separate commits, at `attempt`. Neither revisit condition has tripped.

### Filed as evidence on an existing ticket

- **`docs/strands/membership.md` measures 5,999 words against the gate's 6,000.** Measured with the counter in `scripts/check-docs.mjs` (it excludes code fences). This ticket's four doc corrections were paid for by replacing words, as required, but the next fact added there cannot be. `backlog/debt-cadre-node-doc-at-its-word-budget` already owns this class and already carries a second arm for this document (5,998 words at the previous review); the new measurement was appended to that arm rather than filed as a ticket of its own.

### The measurement the ticket asked for, and the failure under it

The ticket asked for one run of `joiner-first-commit-over-slow-relay`'s 20 ms frame-cap, 70%-busy arm with its phase table. The implement pass ran it alone on an idle box and it **failed its 1,200 s wait budget**, because the one phase this ticket does not touch — the redemption commit — took 1,046.7 s against 45.6 s measured for the same arm earlier the same day. `addStrand` was rejected while `consumeInvite` was still in flight, two minutes before it returned, so no behavioural line of the diff had run on the deciding pass; every line of it runs after `ensureMembership` returns.

The review pass did not re-run that arm: one invocation is about 22.5 minutes of wall clock, past what an agent can hold in the foreground. It needs a human or CI, and it needs the redemption-commit regression resolved first or the join never reaches the publish.

**The implement pass's report of that failure had been lost.** The salvage commit `ticket(implement): seat-decision-publishes-the-database-before-the-bindings (partial — salvaged from interrupted run)` deleted `tickets/.pre-existing-error.md` before any triage pass read it — the same loss `tickets/.pre-existing-known.md` records for `strand-admission-snapshot` on 2026-11-29. This review restored the file verbatim with a header saying it is carried forward and was not re-observed here, so the triage pass runs on it. The `one-off` record for this arm from 2026-11-30 does not cover it: that record is for a red under full-suite load and says a red alone is a regression, which is what happened.

**So the end-to-end saving is argued, not re-measured on this tree.** The 72.2 s the bindings cost on the baseline comes from the implement ticket's own measurement; what this review verifies is the ordering, at the unit layer.

## Validation

- `yarn lint` (ESLint + `check:docs`): green, before and after the review's edits.
- `@serfab/cadre-core` full unit suite on the implement tree: 202 files, 2,757 passed, 1 skipped — green. `test/strand-membership-reconciler.spec.ts` re-run after the review's edits: 54 passed.
- Three mutations run to confirm the new coverage is load-bearing (above); the source was restored from a copy after each.

## Still open

This ticket alone does not reach the plan's end-to-end target of about 180 s. On the implement ticket's baseline the bindings were 72.2 s of 452.1 s, and the dominant phase is now the first-sync probe at 261.1 s — one tree-refreshing read per table over 19 tables, serialized — owned by `plan/2-joiner-pulls-every-table-because-the-catch-up-push-fails`. The seed resolve and the blind retry wait are parked in `backlog/debt-joiner-database-build-retries-on-a-blind-timer`.
