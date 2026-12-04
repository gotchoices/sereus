description: A machine answering an invitation now waits a few seconds for the records that authorize the join, instead of turning the guest away and making it come back later.
architecture: docs/strands/formation.md#the-formation-protocol
files: packages/cadre-core/src/formation-hold.ts, packages/cadre-core/src/strand-formation-deadlines.ts, packages/cadre-core/src/strand-formation-protocol.ts, packages/cadre-core/src/strand-formation-manager.ts, packages/cadre-core/src/strand-solicitation.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/index.ts, packages/cadre-core/test/formation-hold.spec.ts, packages/cadre-core/test/formation-hold-helpers.ts, packages/cadre-core/test/strand-formation-deadlines.spec.ts, packages/cadre-core/test/strand-formation-protocol.spec.ts, docs/strands/formation.md, docs/network/deadlines.md, docs/architecture.md, .release-notes.pending.md
----

# What landed

A formation responder now holds a redemption that is only EARLY — one whose four records were written seconds ago on the inviting phone — instead of refusing it at once, then answers through its existing path unchanged. This is the second half of the direction `docs/architecture.md` → "Trust and admission" states, which now names three places that hold.

The hold is one new module, `packages/cadre-core/src/formation-hold.ts`, called as one awaited hook (`FormationListenerOptions.holdForRecordArrival`) between the consent check and the token check. No rejection site below that call changed: the same five retryable codes — `token-unknown`, `host-strand-unknown`, `host-party-key-missing`, `host-strand-not-running`, and `host-strand-unavailable` for a database still building — become the answer after a wait rather than at once. `host-strand-invite-refused` is deliberately not held, and `token-spent` ends a hold immediately.

It classifies with `decideFormationReadiness`, the same walk the `/sereus/formation-ready/1.0.0` probe answers with, over the same four reads; `CadreNode.formationReadinessReads()` is the new single source of those reads, so the probe's answer and the hold's decision cannot drift. One allowance per session (`recordArrivalHoldMs`, 7,000 ms at the default declaration) is drawn down across whatever gaps the session meets, re-walking on each wake. The wake source is the control store's own change feed, debounced at 250 ms — a second hand-wired instance of the `debt-table-watch-misses-a-tables-first-row` workaround. At most 32 redemptions are held at once, under the listener's 100-session cap. The token gap, and only it, is clamped to one round trip before its connection's provisional-admission horizon (`tokenHoldHorizonMs`).

The deadline ladder gained a rung, `FormationDeadlines.holdMs`: `initiatorAwaitResponseMs` is 195,500 ms (from 188,500) and `sessionMs` 220,500 ms (from 213,500) at the default declaration. No wire field and no public API shape changed.

Implement commit: `ticket(implement): a-redemption-that-arrives-before-its-record-is-held-not-refused`, plus the salvage commit that followed it.

# Review findings

The implement diff was read first, then the handoff: the new module line by line, the deadline arithmetic re-derived independently, every call site, both specs, and all four docs the change touches.

## The thing the ticket got wrong, and the implementer got right

The ticket instructed that `responderClampReserveMs` "subtracts `holdMs` as well". **Re-derived from scratch, and the implementer's refusal is correct.** With `reserve = dial + margin - awaitContact - validation` and `precedingMs = awaitContact + hold + validation`, the ceiling `provisionCeilingMs` produces is

```
session - preceding - reserve = session - hold - dial - margin = work + grace
```

because `session = dial + hold + work + grace + margin`. `holdMs` sits in the room and in the required end and cancels; the ceiling is 171,000 ms at the default, exactly the derived default, so nothing is clamped. Subtracting `holdMs` a second time gives 178,000 ms, and a clamped responder's reply would then land 7,000 ms after the joiner's clamped await-response (`session - dial` = 195,500 ms) expired. The joiner's `awaitResponseMs` clock was checked at its source — `exchangeContact`, armed immediately after `writeFrame(contact)` — which is the measurement point the derivation assumes. The spec test "leaves a clamped responder budget room for its hold allowance and the reply" fails in both directions if the reserve moves.

## Defect found and fixed inline

**`CadreNode` could arm a second record-arrival hold after teardown, leaking a control-store subscription.** The hook was wired as `(this.formationHold ?? this.armFormationHold()).hold(request)`, and `cleanup()` stops the hold and sets the field to `null`. libp2p's `unhandle` stops new streams but lets an invocation already inside the handler run on, and such a session can be waiting out `awaitContactMs` (7 s at the default) when the node stops. Its contact frame then arrives, the consent check passes, and the hook builds a *fresh* `FormationHold` whose `storageRepo.onAnyCollectionChange` subscription nothing is left to drop — for the life of the node object, which is exactly the leak class the adjacent strand-watcher comment guards against. Fixed by extracting the hook into `CadreNode.holdRedemptionForRecords`, which declines once `strandSolicitationService` is `null`: the field `cleanup()` clears immediately before stopping the hold, and the one predicate that is never transiently null during a responder swap. The teardown comment now cites the guard rather than claiming the unregistered handler is sufficient on its own.

## Doc correction

`docs/strands/formation.md` → "Limits and accepted tradeoffs" claimed "Every gap is held for the same allowance, so an unknown token held to its bound and then refused takes exactly as long as one whose host-strand row never came." The token clamp makes that false on a connection that was already open a while: the invitation-row hold ends at the connection's horizon while every other gap runs the full allowance. The conclusion still holds — the joiner knows its own connection's age, and the two codes are already distinct on the wire — so the sentence was qualified rather than removed.

## Tests

The implementer's six tests were reviewed as code. **None cut** — each pins a named piece of the specification on a branch that can go either way, and the two that could be vacuous were re-checked. **One added**, for a contract the implement pass left unverified: `formation-hold.spec.ts` → "re-walks on a wake, so one allowance covers a second gap and lifts the token clamp". It is the design's distinguishing claim — the walk *advances*, so a session that held for its invitation row and whose host-strand row is then still missing is one session on one allowance — and it is also the only cover for `boundFor` recomputing per wait, which is what stops the clamp from cutting short a hold on a connection the gate has since admitted outright. Non-vacuity confirmed: dropping the `gaps.includes('invitation-record')` condition makes it fail (the hold ends at 1,000 ms instead of 7,000 ms) while the three pre-existing tests in that file still pass.

## Tripwire parked

`CadreNode.armFormationHold` — the hold's allowance comes from the node's own `network.linkRoundTripMs`, while the listener's `holdMs` rung comes from the responder's `formationConfig.linkRoundTripMs`, which `initializeStrandSolicitation` lets a caller override. They agree unless a caller overrides it; a responder declaring a *faster* link than its node would have a real hold outlasting the rung budgeted for it, eating into provisioning room. `NOTE:` at the function with the remedy — pass the declaration in from the responder's config, rather than shortening the allowance. The handoff claimed this was already stated on the function; it was not.

## Checked and found sound

- **The hold changes no branch below it.** The diff of `runSession` past the inserted `await this.holdForRecords(...)` is empty, and `holdForRecords` swallows a hook throw and logs, so a broken hold costs the joiner only the refusal it would have had.
- **`runHold`'s loop.** The ordering of the stopped/abort check, the walk, the clamp and the wait is correct; `HoldWaiter` latches a notify or an already-aborted signal arriving mid-walk, which is why the waiter is registered before the first walk; the `finally` is the only place a slot is released; and the cap is read and the slot taken with no `await` between them, so the cap cannot be oversubscribed.
- **Resource cleanup.** Every `wait` clears its timer and removes its abort listener on all three exit paths; `stop()` drops the subscription, clears the debounce timer, and notifies over a copy of the set.
- **The token clamp's bound.** `tokenHoldHorizonMs` is `relayedRequestBudgetMs(L) - L` = `6L + 4,000`, above one allowance (`2L`) at every L > 0, so a hold on a freshly opened connection is never cut short.
- **Nothing is held without a wake source**, over the cap, after `stop()`, or on an already-ended session — each resolves immediately, and over the cap without even a walk.
- **No token reaches a log line**; every line names the `secretTag` digest.
- **Deliberately-not-held codes.** `spent` and `host-strand-invite-refused` are reachable only as the implementer describes, and a `waking` runtime stays answerable (a redemption wakes it), matching the probe.
- **The joiner's retry ladder does not stack behind a hold.** `dialFormationByMachine` dials the invitation's machines strictly one at a time, and `PendingJoinRunner` schedules its next attempt only after one returns.
- **Docs.** All four files read against the code: `formation.md`'s new section and its three new tradeoff items, `deadlines.md`'s two new invariant bullets (the `2L` against `6L + 4,000` relationship verified), `architecture.md`'s "three places hold", and the provisioning-budget row's claim that the hold is outside `provisionWorkMs + provisionGraceMs` — still 171,000 ms, verified, and the ticket's instruction to refresh those numbers was wrong. Every heading anchor resolves.
- **Source hygiene.** `formation-hold.ts` is 425 lines and every comment states a why, a constraint or a rejected alternative. `cadre-node.ts` is 13,054 lines; that belongs to `debt-cadre-node-single-file-size`, already open, and this change adds 25 net lines to it.

## Considered and not filed

- **Every redemption now pays one readiness walk — four control reads — before the token check**, including every redemption that would have been answered at once, and the invitation row is read twice per redemption (once by the walk's `readToken`, once by `validateToken`). Not filed: the duplication is the deliberate consequence of the accepted tradeoff `formation.md` already records ("A readiness probe does not consult a replaced formation responder"), which declined coupling the node's reads to the installed responder's recorder; and the cost is unmeasured with no cheaper shape available, so a ticket would carry an unmeasured magnitude and no root cause. The handoff flags it, and it is unconditional rather than conditional, so it is not a tripwire either.
- **`runSession` now takes five positional parameters.** Left as is: all five are genuinely per-session, the method is private, and bundling them into a context object would churn the whole listener for no behavioural gain.
- **The `strandFilter`-excludes-the-host-strand case costs the full allowance on every redemption.** Its site carries an accepted-tradeoff item in `formation.md` → "Limits and accepted tradeoffs" with a revisit condition that has not tripped. Left alone.
- **A hold against a stream the joiner dropped runs to its bound.** Already parked by the implement pass as a `NOTE:` at `FormationListener.handleStream`, citing the same `ControlStream` close-signal gap `StrandAdmissionService.handleStream` records. Verified present; nothing added.
- No end-to-end scenario was run: real-network and outside a ticket's time. The arm that would prove this is already on `debt-join-through-a-sibling-machine-unscenarioed`.

# Validation

- `yarn lint` (includes `check-docs`: 75 files OK) — clean.
- `yarn workspace @serfab/cadre-core typecheck` — clean. `build` — clean, then `typecheck` clean for `@serfab/cadre-client`, `@serfab/cadre-cli`, `@serfab/cadre-host` and `@serfab/integration-tests` against the rebuilt `dist`.
- `yarn workspace @serfab/cadre-core test` — 206 files, **2,795 passed, 1 skipped, 1 failed**. The one failure is pre-existing and not this ticket's: `control-schema-drift.spec.ts` has been red since `0366b351` (`the-retried-join-gets-its-own-document`, `review: skip`), whose one-line edit to `packages/cadre-core/src/control-schema.ts` was not mirrored into `schemas/control.qsql`. The implement pass reported it and the salvage commit `f63e98c8` deleted the report before any triage pass read it, so this review **re-created `tickets/.pre-existing-error.md`** with the confirmed repro, the one-line fix, and the dead doc citation it also leaves behind. Nothing was skipped or loosened.
