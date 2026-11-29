----
description: Since 1.22.0, a new member's first write to a shared database fails on a slow connection and only succeeds on retry, because the app is told it may write a moment before the new member has finished recording itself as a member.
architecture: docs/strands/membership.md
files: packages/cadre-core/src/strand-membership-reconciler.ts (`attempt`, `readPendingKeyState`, `ensureMembership`), packages/cadre-core/src/strand-instance-manager.ts (the publish seam that releases `whenWritable` and kicks the reconciler), packages/cadre-core/src/cadre-node.ts (`whenStrandWritable`), packages/integration-tests/src/scenarios/strand-workload-on-a-phone-link.integration.ts, docs/strands/formation.md
repro: static
----

# A joiner's first write races its own membership redemption

Reported as [gotchoices/sereus#65](https://github.com/gotchoices/sereus/issues/65) (kjeib), with a bisect and a trace. Also why the phone arm of #48's scenario no longer seats both parties.

## What happens

When a joiner's strand database is published to the app, two things start on the same database at the same instant: the app's first transaction (in the scenario, B's seat), and the membership reconciler's pass, which redeems B's staged invitation into its `Member` row (`consumeInvite`). The founder does not approve a write from a machine that is not a member yet. So B's first write succeeds only if the redemption commits first.

- **Good, `25fc1ac5` and before:** the pass's first await is `isStrandMember` (8 ms). The redemption starts at once, alongside the seat, and seat attempt 1 is approved.
- **Bad, from `6c73e360` (`ticket(implement): party-key-rotation-redeems-an-invitation-under-the-pending-key`, in 1.22.0):** `attempt` first awaits `readPendingKeyState()`, a control-database read. In that gap the seat transaction starts first, B's membership read waits behind the whole seat attempt (115 s), and the seat fails with `Failed to get super-majority: 1/2 approvals`. Attempt 2, after the redemption has landed, succeeds.
- **Reporter's experiment:** `6c73e360` with `readPendingKeyState()` replaced by `{ pending: false }` → `isStrandMember` 9 ms, redemption at once, seat attempt 1 commits.

Not dependent on the Optimystic or Quereus version (reporter checked both directions).

**repro: static.** The bisect, the trace and the experiment are the reporter's; we have not run them. Confirm with the reporter's command on an idle machine (about 6 minutes a run):

```
STRAND_WORKLOAD_PHONE=1 DEBUG='optimystic:*,sereus:cadre:strand-membership-reconciler' \
  yarn workspace @serfab/integration-tests exec vitest run strand-workload-on-a-phone-link -t 'seats both parties'
```

Expected on master: B's seat attempt 1 fails at about 115 s. The trace patch in the issue times each step of the pass.

## The root cause

B is reported writable before it is a member, so its first write has always depended on scheduling going the right way. `6c73e360` only exposed it. Reordering the reads (the reporter's option a) restores the old timing and leaves the race in place: any other await added ahead of the redemption, or a slower membership read, brings it back.

## Expected behaviour

A joiner of a **closed** strand whose own `Member` row is not yet present (it holds a staged invitation to redeem) does not publish its database, resolve `whenStrandWritable`, or emit `strand:writable` until the redemption has committed. The reporter's option (b). Then the app's first write is from a member, whatever the scheduling.

Cases the fix must keep right:

- A founder, an open strand (no `Member` rows), and a machine of a party that is already a member (a sibling machine, a restart) publish as today. They have nothing to redeem.
- While a party-key rotation is pending, `ensureMembership` may leave the invitation staged on purpose (`leaveInviteStaged`). Publishing must not wait forever on a redemption that will not happen. Decide what "writable" means for that machine and say so in the module doc.
- A redemption that fails (`handleConsumeFailure`) or a spent invitation must not leave the database withheld with no error: the waiter gets the existing retryable rejection, or the failure the reconciler already reports.
- The redemption needs the database to read and commit through. Holding it back from the app must not hold it back from the reconciler. Check the publish seam, which today both hands the database to the app and kicks the reconciler.
- Also do (a), reading the membership state before or alongside the pending-key read, if it is still cheaper after (b). Not required.

The scenario's phone arm seating both parties on its first attempt is the test; no new spec unless the fix adds a branch the scenario does not reach (the rotation-pending case above).
