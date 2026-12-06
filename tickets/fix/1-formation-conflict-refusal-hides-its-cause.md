description: Once in six joins against a real server, a guest was turned away with a generic "conflict, retry" a second after the server had said it was ready to let them in. Nothing on the server recorded why, because that refusal's cause is written only to a debug log that is normally off. The cause should be recorded where an operator will see it, and ideally named.
files: packages/cadre-core/src/strand-formation-manager.ts (`provisionAsResponder`'s catch-all returning `code: 'conflict'`; `authorizeBoundUsage`, `issueBoundMembershipInvite`, `authorized.record()`), packages/cadre-core/src/formation-readiness-protocol.ts (`decideFormationReadiness`), packages/cadre-core/src/control-formation-recorder.ts (`assertSeatFree`), packages/cadre-core/src/control-database.ts (`lockedWithRetry`)
repro: none
----

**From [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75) and [PR #77](https://github.com/gotchoices/sereus/pull/77)** (sereus-chat on 2.1.0), reported as an observation, not reproduced.

## What was seen

Chat waits on cadre-client's `readiness(token)`, which is built on `whenInvitationAnswerable`, then closes the inviter. Six runs against a cadre-host 2.1.0 node on a VPS, closed strand:
- **Five** joined with the inviter off, 2–5 s after "ready".
- **One** saw readiness report "ready" at 6 s without ever reporting a gap. Formation was then refused 1 s later with the retryable `conflict` ("Formation conflict, retry"). The node's log had nothing about it. Three later runs did not reproduce it.

PR #77's scenario, which times `whenInvitationAnswerable` end to end in three link profiles, saw no refusals.

## Why nothing was logged

`provisionAsResponder` in `strand-formation-manager.ts` maps every failure it does not name onto `{ code: 'conflict', reason: 'Formation conflict, retry' }`. The cause is written only through `debug` (`log('provisionAsResponder failed …')`), which a deployed node does not enable. Its comment says reaching it means "the failure was never retryable at the database layer to begin with (or the transient-cluster retry inside `ControlDatabase.lockedWithRetry` ran out)". So the joiner is told to retry something the comment itself says retrying may not fix, and the operator has nothing to read.

## Expected

1. **The cause is recorded where an operator reads it.** That means `console.warn`, as `cadre-node.ts` and `joined-strand-store.ts` already use for conditions an operator must see, naming the token by `secretTag` and never the token itself (`TOKEN_IN_LOG_GUARD`).
2. **What can reach the catch-all is enumerated.** These are the failures a redemption can hit after readiness said "answerable". Readiness walks the redemption's pre-checks (`decideFormationReadiness`), so the candidates are what lies outside that walk:
   - `authorizeBoundUsage` (the control write of the usage row, through `lockedWithRetry`);
   - `issueBoundMembershipInvite` throwing rather than returning a rejection;
   - `authorized.record()`, including the same-node seat race noted at `ControlFormationUsageRecorder.assertSeatFree` and the `StrandExists` CHECK.

   Any of these that is a known, nameable state gets its own code, as #75's E3 did for the inviter-side steps. Only a truly unexpected throw stays `conflict`.
3. **Readiness and redemption do not disagree for a reason readiness could have checked.** If the walk turns up a precondition the redemption needs and readiness does not test — for example, a control write that cannot reach its cohort yet on a freshly started node — readiness should test it too. If it cannot be tested ahead of time, say so where `decideFormationReadiness` is documented.

A scenario reproducing the refusal is not required to close this, since the reporter could not reproduce it. The visible cause (1) is what lets the next occurrence be diagnosed. The reporter will report it with a log if it recurs.
