description: When a device joins an invitation-only shared workspace but cannot actually be admitted to it, the app is currently told the join succeeded and the workspace is ready to write to; it only finds out at the first write, which is refused. The app should be told plainly that the join did not complete, and why.
prereq: first-sync-rule-gets-its-own-document
architecture: docs/strands/first-sync.md#what-the-app-sees
files: packages/cadre-core/src/strand-seat-outcome.ts (new), packages/cadre-core/src/strand-membership-reconciler.ts (`decide`, `reportMembershipDecision`, `onMembershipDecided`, `ensureMembershipUnderOwnKey`, `leaveInviteStaged`, `seatPendingKey`, `handleConsumeFailure`), packages/cadre-core/src/strand-instance-manager.ts (`releaseMembershipPublishHold`, `publishToApp`, `whenWritable`, `StartStrandConfig.onWritable`), packages/cadre-core/src/cadre-node.ts (`handleStrandWritable`, `whenStrandWritable`, `addStrand`), packages/cadre-core/src/types.ts (`StrandInstance`, `CadreNodeEvents`), packages/cadre-core/src/index.ts, packages/cadre-core/src/edge-node/strands.ts (`attachStrandWhenWritable`), docs/strands/first-sync.md, docs/strands/membership.md, docs/api.md, .release-notes.pending.md
difficulty: hard
----

**From [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75), endpoint E1.** The reporter read the join path on master at `2e17d993`.

# A seat the membership loop cannot obtain is reported to the app as a writable strand

## What happens today

A closed-strand joiner's database is withheld from the app twice: once for its first sync, and then again until the membership loop has decided whether this party has a seat in the strand (`StrandInstanceManager.membershipPublishHolds`). The loop reports one of two answers through `onMembershipDecided`: `'seated'`, or `'unobtainable'` — meaning no pass of that loop can seat the party without somebody else acting.

`releaseMembershipPublishHold` treats the two identically. It logs which one it got and then calls `publishToApp` either way, so for `'unobtainable'`:

- every `whenStrandWritable` waiter resolves, and `addStrand` resolves,
- `strand:writable` fires, whose documented meaning is that the app may now write,
- and the app discovers the truth at its first write, which the remaining members refuse because this party holds no `Strand.Member` row.

The reconciler's own doc explains why the database is released rather than held forever — the party is a member under its current key or it is not, and no waiting by this machine changes that — and that reasoning is sound. What is missing is that the app is never told.

One sub-case is partly reported already: `strand:rejoin-blocked` fires for a party that looks removed and has been handed a fresh invitation. It fires from the escalation path, before any seat decision, and covers one of the nine ways a seat comes back unobtainable.

## The rule this serves

A join either completes within a bound, or a distinct outcome naming the step and the cause reaches the app. Reporting success for a strand the app cannot write to is the worst case the rule exists to catch, which is why this ticket leads the set.

## What to build

### A seat outcome with a reason, in one module

A new `packages/cadre-core/src/strand-seat-outcome.ts` holds the vocabulary, so neither `strand-instance-manager.ts` nor `cadre-node.ts` grows (both carry open size-debt tickets) and the reconciler, the manager and the node share one definition:

- `StrandSeatOutcome = 'seated' | 'unobtainable'`.
- `StrandSeatUnobtainableReason`, one value per way the loop reaches a dead end, each with a different remedy:

| Reason | The loop's situation | What an app can say |
| --- | --- | --- |
| `not-admitted` | No member row under the party's key and nothing staged to redeem | Nobody has admitted this party; ask for an invitation |
| `invitation-dead` | The staged invitation was expired, cancelled or consumed elsewhere | Ask the inviter for a fresh invitation |
| `invitation-half-committed` | The redemption was reported half-committed and dropped | Ask for a fresh invitation; the old one is spent |
| `strand-sealed` | The strand refuses every further admission | Nobody can be admitted; nothing to retry |
| `needs-another-party` | A key replacement is pending and neither key is seated, with nothing staged | The strand's host has to re-invite this party |
| `party-key-unreadable` | A key replacement is pending whose key this machine cannot read | Another machine of this party has to finish it |
| `party-key-undecodable` | The party's stored key does not decode | A local fault; the key store needs attention |
| `party-removed` | This machine is in the strand's deny set and the loop stopped | A remaining manager has to admit this party's key |
| `loop-stopped` | The loop stopped for a reason none of the above names | Read the log; nothing here can proceed |

- `StrandSeatUnobtainableError`, carrying `strandId` and `reason`, whose message names the reason and the remedy and says plainly that the strand stays launched and readable while writes are refused. Not retryable by repeating the call: unlike `StrandAwaitingFirstSyncError`, waiting longer changes nothing. Say so in the class doc, because the two errors come out of the same call.

### The reconciler carries the reason

`decide(outcome)` becomes `decide(outcome, reason?)` — `'seated'` takes none — and keeps its first-decision-of-a-pass-wins rule. Map each existing `decide('unobtainable')` call site to the table above: `ensureMembershipUnderOwnKey`'s no-invitation branch, `leaveInviteStaged`, `seatPendingKey`'s neither-seated branch, and `handleConsumeFailure`'s `half-committed`, `sealed` and `dead-invite` arms. The `reportMembershipDecision` backstop — a pass that decided nothing and ends with the loop stopped — needs the reason recorded where the stop happens (the step-1 self-revocation stop, the undecodable-key stop), with `loop-stopped` as the residual rather than the common answer.

`StrandMembershipReconcilerDeps.onMembershipDecided` takes the reason alongside the outcome. It is still called synchronously inside a pass, so the receiver must stay synchronous and must not re-enter the loop — the NOTE on `reportMembershipDecision` says why; keep it true and keep the NOTE current.

### The manager records it and answers the waiters honestly

`releaseMembershipPublishHold` becomes a decision recorder that runs whether or not a hold is held, because a seat decided after the database went out is the case that has to be able to correct itself:

- Record the outcome and reason on the instance (`StrandInstance.seat`).
- Release a held database as today — for both outcomes. The database still goes to the app: reads work, and withholding it forever was rejected for good reason.
- `publishToApp` resolves its waiters for a seated or undecided strand and **rejects** them with `StrandSeatUnobtainableError` for an unobtainable one. `whenWritable`'s fast path for an already-published database rejects the same way, so a later `addStrand` or `whenStrandWritable` gets the same answer rather than an instant success.
- When a later pass turns `'unobtainable'` into `'seated'` on a database already published, the recorded outcome changes and the strand becomes writable in the app's eyes for the first time. That path has to notify, or a party admitted by hand stays reported as unseated for the life of the process.

`StartStrandConfig.onWritable` takes the seat alongside the strand id, since `CadreNode` decides from it which event to emit.

### What the node emits

Keep `strand:writable` meaning exactly what it means now — the app may write — and emit it only for a seated or undecided strand. Add `'strand:seat-unobtainable': { strandId: string; reason: StrandSeatUnobtainableReason }`, emitted in its place.

De-duplicate on the recorded outcome and reason, not per report: the loop reports once per pass and an idle pass re-arms on the flat poll interval, so an app would otherwise get the same event every poll interval for as long as the strand runs. Emit on a change of outcome or reason, and nothing while both stand.

`handleStrandWritable`'s other work — re-arming the idle timer, recording the replica's sApp id, driving a pending key rotation — must keep running for both outcomes. It is about a database that now exists, not about writability.

`attachStrandWhenWritable` already rethrows anything that is not `StrandAwaitingFirstSyncError`, so the new error propagates to the app unchanged. That is the wanted behaviour; name it in the helper's doc so a reader is not left guessing which of the two errors they are looking at.

### Documentation

`docs/strands/first-sync.md` → "What the app sees" owns what `addStrand` resolving and rejecting now mean, and the new event. `docs/strands/membership.md` → "How the runtime completes a join" owns the seat decision itself and already has the item "The seat comes before the first write", which states the old promise and has to state the new one. `docs/api.md` lists the error's fields beside the other formation and join errors. The breaking change — `addStrand` and `whenStrandWritable` now rejecting where they resolved, and `strand:writable` no longer firing for an unseated closed strand — goes in `.release-notes.pending.md`.

## Edge cases & interactions

- **An open strand, a founder, or a machine with nothing staged.** No hold is taken and no seat is decided, so `StrandInstance.seat` stays unset and everything resolves exactly as today. This is the overwhelmingly common path and the one a regression here would break. Verified by a unit test at the manager seam: a publish with no seat decision resolves its waiters.
- **A seat that becomes obtainable later.** A manager admits the party's key by hand, or a sibling redeems under the pending key. The loop keeps running for `not-admitted`, `needs-another-party` and `party-key-unreadable`, so a later pass reports `'seated'`; the strand must then become writable to the app. Verified by a unit test: a recorder that reports `'unobtainable'` and then `'seated'` produces one `strand:seat-unobtainable` and then one `strand:writable`.
- **A permanent dead end re-armed.** `strand-sealed` and the self-revoked stop are permanent stops; `rearm` is a no-op after the sealed one. Nothing re-reports, which is correct, and the recorded outcome stays readable on the instance. Verified by inspection.
- **A waiter racing the decision.** `whenWritable` can be called between the publish and the decision, or after both. Both orders must reach the same answer: the fast path reads the recorded outcome, and the slow path is settled by the publish. Verified by the unit test above plus inspection of the two orderings.
- **A quiesce between the hold and the decision.** `releaseRuntime` closes and forgets a held database, so a decision arriving afterwards has nothing to release — it must still not throw, and it must not publish a closed database. Verified by inspection; the existing early return covers it once the recorder is reordered, which is exactly the part to re-read.
- **Several reports in one pass.** `decisionReported` already caps a pass at one report; the de-duplication added here is a second, independent guard against the per-poll repeat. Verified by inspection.
- **An app listening only for `strand:writable`.** It now waits forever on an unseated join instead of being told a lie. That is the intended trade, and the release note has to say it so an app adds the second listener.
- **The reason for a decision taken before this party ever had a key.** `party-key-undecodable` is reached from a stop, not from step 2, so the reason has to be set at the stop site. Easy to miss and silently degrades every such case to `loop-stopped`. Verified by inspection of each stop site against the table.

Three unit tests total, no scenario. The behaviour is a decision table at one seam, every input of it is reachable from a fake recorder, and no part of it depends on the network. `packages/cadre-core/test/` already holds membership-reconciler and instance-manager specs to extend rather than new files.

## TODO

- Add `strand-seat-outcome.ts` with the outcome, the reason union and the error, and export all three from `index.ts`.
- Thread the reason through the reconciler's `decide`, its stop sites and `onMembershipDecided`, keeping the synchronous-receiver NOTE true.
- Turn `releaseMembershipPublishHold` into a seat-decision recorder: record on the instance, release a hold either way, and handle a decision that arrives after the publish.
- Resolve or reject the writable waiters by outcome, in both `publishToApp` and `whenWritable`'s fast path.
- Carry the seat through `StartStrandConfig.onWritable` and emit `strand:writable` or the new `strand:seat-unobtainable`, de-duplicated on outcome and reason.
- Note in `attachStrandWhenWritable`'s doc which of the two errors means what.
- Add the three unit tests named above.
- Update `docs/strands/first-sync.md`, `docs/strands/membership.md` and `docs/api.md`, and record the breaking change in `.release-notes.pending.md`.
- Run the build, `yarn lint` and the cadre-core test suite.
