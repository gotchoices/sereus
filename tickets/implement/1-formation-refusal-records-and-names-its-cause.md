description: When someone is turned away from joining a shared workspace with a vague "conflict, try again", nothing is written where the person running the inviting machine can see it, so the real reason is lost. Record the reason where an operator reads it, and give each cause the software can actually name its own answer instead of folding them all into the vague one.
architecture: docs/strands/formation.md#formation-rejection-codes
files: packages/cadre-core/src/strand-formation-manager.ts (`provisionAsResponder`'s catch-all, `provisionUnbound`), packages/cadre-core/src/member-redemption.ts (`constraintRefusal`, `writeFailureRefusal`, `ConstraintRefusalRow` — the helpers to reuse), packages/cadre-core/src/strand-formation-rejection.ts (`FormationRejectionCode`, `FORMATION_REJECTION_RETRYABLE`), packages/cadre-core/src/control-database.ts (`MissingHostStrandError`, `recordFormationUsage`, `redeemInvitation`, `ensureInitialized`), schemas/control.qsql (`FormationUsage` constraints), eslint.config.mjs (`TOKEN_CARRIER`), docs/contributing/gates.md (the `TOKEN_IN_LOG_GUARD` row and its "what the guards miss" bullet), docs/strands/formation.md (the rejection-code table), packages/cadre-core/test/strand-formation-consent.spec.ts (case (o) already produces a real conflict)
repro: verified
difficulty: hard
----

# A formation refusal records and names its cause

From [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75) and [PR #77](https://github.com/gotchoices/sereus/pull/77). Replaces the fix ticket `formation-conflict-refusal-hides-its-cause`.

## The defect, as reproduced

`StrandFormationManager.provisionAsResponder` wraps its whole provisioning body in one `try`. Three error classes are named above the catch-all (`FormationAbortedError` is rethrown, `FormationApprovalError` maps per failure, `InvitationExhaustedError` becomes `token-spent`); everything else becomes `{ code: 'conflict', reason: 'Formation conflict, retry' }` with the cause written only through `debug`, which a deployed node does not enable.

`packages/cadre-core/test/strand-formation-consent.spec.ts` case (o) already drives this: a reused joiner nonce fails the `FormationUsage` primary-key insert and the session answers `Formation conflict, retry`. Running that file prints nothing at all — 15 tests pass with an empty console. That is the reported defect reproduced at the lowest layer that shows it.

## Why the existing operator seam does not cover it

`ControlDatabase.lockedWithRetry` already reports every write it gives up on — declined or exhausted — through `setControlWriteAbandonedListener`, which `CadreNode` re-emits as `control:write-abandoned`, and which `cadre-cli`'s `start-node.ts` prints as a `Control write abandoned [formation-usage] …` warning. Because `cadre-host` runs each node as a `cadre-cli start` child whose stdout and stderr are the workdir's `node.log`, that line does reach a deployed node's log.

So the existing seam covers exactly one family — a failure of the consent write itself — and covers it without ever saying the word "formation", without the invitation's tag, and without saying that a joiner was turned away. Every other cause below reaches the catch-all with no console trace whatsoever. The new line therefore belongs at the formation site, not deferred to that event.

This also narrows the reported occurrence: either the silent cause was not the consent write, or the log that was read was not the child's `node.log`. Neither is worth chasing further here — the reporter could not reproduce it, and the point of this ticket is that the next occurrence names itself.

## What can actually reach the catch-all

Everything inside the `try`. `resolveStrand` and `requireRead` sit above it, so a throw there escapes to `runSession` and is answered `internal` instead.

**Through `authorizeBoundUsage`.** With no `ValidationUrl` on the invitation, `ControlFormationUsageRecorder.authorize` does nothing but abort checks, so nothing new arrives here. With one, `obtainApproval` raises only `FormationApprovalError` (named above) and `assertSeatFree`'s `countFormationUsage` is an unlocked control read whose failure is a transient cluster condition. An embedder's own recorder can throw anything.

**Through `issueBoundMembershipInvite`.** Nothing: it catches everything itself and returns its own codes.

**Through `authorized.record()`, the consent write.** Four distinguishable families:

- `ensureInitialized()` throws a plain `Error` *before* the write lock, so this one never reaches `lockedWithRetry` and never fires the abandonment event. Reachable: `CadreNode.stop()` closes the control database before it stops the control node, so the formation handler is still registered and serving on a node whose database is gone. A session already past `resolveStrand` when that lands arrives here.
- `MissingHostStrandError`, when the caller did not hand over the strand's stamp. The bound path does hand it over, so this is the `recordUsage` fallback — a recorder with no `authorizeUsage`. It is the same state `resolveStrand` reports as `missing`, which already has the `host-strand-unknown` code.
- A named CHECK refusal from the schema, each declined by the retry classifier and each a different state: `Authorized` (the invitation row expired, was removed, or its approval key is not enrolled), `StrandExists` (the host strand's row or stamp changed since `resolveStrand` read it), `PeerConsented` (the stored consent signature does not verify).
- A unique / primary-key collision on `FormationUsage.UsageStampId`: this redemption's nonce is already recorded here, or replicated in from a sibling machine that recorded it. **Reachable in production, and the worst of the set.** `dialFormationByMachine` sends the *same* contact to every machine of the inviting party in turn and hands over on any retryable refusal or lost reply, so a machine that recorded the row and then failed to deliver its reply is followed by a machine that refuses the nonce. Answered `conflict`, which `FORMATION_REJECTION_RETRYABLE` calls retryable, so the joiner keeps presenting a contact no machine can ever accept, until the invitation expires.
- A transient cluster failure the retry exhausted. This is the only family the present `conflict` describes correctly.

**Through `provisionUnbound`.** The same families from `redeemInvitation`, plus the `Strand.AuthorizedInsert` CHECK and a `Strand` id or stamp collision. Production never publishes unbound invitations (see the accepted-tradeoff `NOTE:` on `provisionUnbound`), but the path is live for the mock-transport tests and for embedders.

The catch-all's own comment — "reaching this catch-all means the failure was never retryable at the database layer to begin with (or the transient-cluster retry inside `ControlDatabase.lockedWithRetry` ran out)" — is wrong twice: the `ensureInitialized` family never reaches the database layer, and "the classifier declined it" is not the same claim as "retrying this formation is worth it". Replace it with the enumeration rather than extending it.

## The shape of the fix

Two protocols in this package already solve exactly this problem, and the helpers are generic: `member-redemption.ts` exports `constraintRefusal(error, table)` — a `[RegExp, Code, reason]` table read over the error's cause chain — and `writeFailureRefusal(error)`, which splits a non-constraint write failure into `conflict` (`isRetriableControlWriteFailure`) and `internal`. `cadre-invite-protocol.ts` and `owner-grant-protocol.ts` both end their write catch with `constraintRefusal(error, REDEEM_CONSTRAINT_CODES) ?? writeFailureRefusal(error)`. Formation should be the third user, not a third copy of the loop.

The one mismatch: those helpers return `{ accepted: false, code, reason }` and formation needs `{ approved: false, code, reason }`. Narrow the helpers to return the `{ code, reason }` pair and let each protocol wrap it, rather than adding a formation-shaped twin.

### The operator line

One `console.warn` at the catch-all, before the rejection is returned, naming the invitation by `secretTag` and never the token itself. Carry the rejection code that was chosen, the host strand id when there is one, and `describeThrown(err)`. Follow the `[sereus] ` prefix the warnings in `cadre-node.ts` use.

`escalateIfSelfRecordStale`'s comment says a third console condition in this library should go through `CadreNodeEvents` instead unless it "likewise degrades the whole party in silence". This one qualifies and is also not reachable through an event: `StrandFormationManager` is a standalone library object with no event surface, an embedder may have replaced the whole responder, and a refused join is a person standing at a door — the one thing an operator must be able to read afterwards. Record that argument at the site and update that comment's count, so the next reader does not have to re-derive it.

### The lint guard

`TOKEN_IN_LOG_GUARD` in `eslint.config.mjs` carries `log(…)`, `new …Error(…)` and `super(…)` as token carriers. A `console.warn` with a raw token passes unflagged today, which is exactly the line this ticket adds. Add `console.warn` and `console.error` to `TOKEN_CARRIER`, and make the direct-argument selector cover them too, so the new operator surface cannot later leak the credential. `docs/contributing/gates.md` carries the guard's row and its "what the guards miss" bullet; both need the same edit.

### Code assignments

Recommended, with the reasoning, so the implementer can re-derive rather than take it on faith:

| Cause | Code | Why |
| --- | --- | --- |
| `UsageStampId` already recorded | **new** `consent-already-recorded` | A state no machine of the party can ever accept with this contact. Needs its own name so a joiner can tell "present a fresh consent" from "wait and ask again". |
| `StrandExists` CHECK | `host-strand-unknown` | Same user-visible state as the `missing` resolution, which already carries that code and is already held. |
| `PeerConsented` CHECK | `consent-invalid` | Already the code for a consent signature that does not verify. |
| `Authorized` CHECK | `token-unknown` | This session's own `readToken` already found the row valid, so the row has since expired or been removed. The CHECK cannot tell those apart, and both mean "stop asking this machine": `token-unknown` is retryable, so the joiner moves on, and the next machine answers `token-spent` for a genuinely expired invitation. |
| `MissingHostStrandError` | `host-strand-unknown` | Same state, already named. |
| Control database closed or not initialized | `internal` | Retryable, which is right — another machine, or this one later, can answer. Give it its own reason text so the warning and the joiner agree. |
| Transient cluster failure, retries exhausted | `conflict` | The one case today's code describes correctly. |
| Anything else | `internal` | Genuinely unexpected; the warning carries the detail. |

**Open design call, to decide and record in the review handoff:** what `consent-already-recorded` gets in `FORMATION_REJECTION_RETRYABLE`. The flag drives two different retries — `dialFormationByMachine`'s hand-over to the next machine *with the same contact*, and `cadre-client`'s pending-join retry, which calls `formStrand` again and mints a *fresh* nonce. Trying the next machine is useless for this code; retrying the invitation is not. Recommend `true`, so `requestJoin` is not permanently dead-ended, plus a sentence in the doc saying the retry that helps is a fresh redemption. A `shouldTryNextMachine` refinement that stops the hand-over on this one code would be the complete answer and is deliberately out of scope: raise it as a tripwire, not inside this ticket.

## Documentation

`docs/strands/formation.md`'s rejection-code table gains the new code, and the `conflict` and `internal` rows change meaning. The budget is tight: the file counts about 5,670 of its 6,000-word limit (`yarn check:docs` is the gate), so prefer rewriting the `conflict` row over appending prose, and keep each new table cell under 50 words.

## Tests

These pay for themselves, and no more than these:

- The reproduction, at the layer that reproduces it. Case (o) of `strand-formation-consent.spec.ts` already produces the nonce collision over a real control database; extend it to assert the new code and reason and that the operator line was written (spy on `console.warn`), rather than adding a second case for the same behaviour.
- One case per *named* mapping a real database can produce from that same harness — the `StrandExists` and `Authorized` refusals. These are the branches with real logic in them.
- Nothing for the mapping table's registration, the enum entry, or the `FORMATION_REJECTION_RETRYABLE` row: a type and the existing parity assertions already carry those.
- `formation-token-redaction.spec.ts` is the home for "the new line carries no raw token" if the widened lint guard is not considered sufficient on its own; at most one case there.

## TODO

- Narrow `constraintRefusal` / `writeFailureRefusal` in `member-redemption.ts` to return the `{ code, reason }` pair, and update `cadre-invite-protocol.ts` and `owner-grant-protocol.ts` to wrap it.
- Add `consent-already-recorded` to `FormationRejectionCode` and `FORMATION_REJECTION_RETRYABLE`, with the retryability argument recorded at the site.
- Add a formation constraint table (the `FormationUsage` CHECK names and the `UsageStampId` collision) and rewrite `provisionAsResponder`'s catch-all as the named classes, then `constraintRefusal(...) ?? writeFailureRefusal(...)`.
- Name `MissingHostStrandError` as `host-strand-unknown` ahead of the table.
- Name the closed / uninitialized control database, with its own reason text.
- Add the `console.warn` at the catch-all: `secretTag` for the invitation, the chosen code, the host strand id when there is one, `describeThrown(err)`, and the `[sereus] ` prefix.
- Replace the catch-all's wrong comment with the enumeration, and record the console-surface argument there.
- Update `escalateIfSelfRecordStale`'s console-count comment in `cadre-node.ts`.
- Widen `TOKEN_CARRIER` in `eslint.config.mjs` to `console.warn` / `console.error`, and update both `TOKEN_IN_LOG_GUARD` entries in `docs/contributing/gates.md`.
- Update the rejection-code table in `docs/strands/formation.md`, within its word budget.
- Extend `strand-formation-consent.spec.ts` case (o); add the two new named-mapping cases.
- Run `yarn workspace @serfab/cadre-core test`, then `yarn lint` (which runs `yarn check:docs`).
