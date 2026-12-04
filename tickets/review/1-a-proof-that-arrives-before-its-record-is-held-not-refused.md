description: A machine asking to be let into a private shared workspace a moment too early is now made to wait a few seconds for the record that says yes, instead of being told no and having to come back. Needs a review pass over the waiting mechanism and the places it is written down.
architecture: docs/architecture.md#trust-and-admission
files: packages/cadre-core/src/link-budget.ts (`recordArrivalHoldMs`), packages/cadre-core/src/strand-admission-protocol.ts (`StrandAdmissionJudge`, `StrandAdmissionService.settle`/`holdForRecord`/`awaitRecord`/`requestRefresh`/`driveRefreshes`/`releaseHolds`, `judgeProof`, `AdmitVerdict`, `DEFAULT_MAX_CONCURRENT_HOLDS`), packages/cadre-core/src/strand-revocation-enforcer.ts (`onSnapshotRefreshed`, `notifySnapshotRefreshed`, `doRefresh`), packages/cadre-core/src/strand-instance-manager.ts (around line 2295, the `holdMs` wiring), packages/cadre-core/src/control-protocol-guard.ts (the accepted-tradeoff NOTE), packages/cadre-core/test/strand-admission-protocol.spec.ts, docs/architecture.md, docs/strands/admission.md, docs/cadre/control-security.md, docs/network/deadlines.md, .release-notes.pending.md
difficulty: hard
----

# What landed

The principle — **a machine that would refuse a request because a record it needs has not arrived yet holds the request open for a short bounded time instead** — is now stated in `docs/architecture.md` → "Trust and admission", and applied at the closed-strand admission exchange (`/sereus/strand-admit/1.0.0`).

**The figure.** `recordArrivalHoldMs(linkRoundTripMs)` = `CIRCUIT_REQUEST_ROUND_TRIPS * L`, 7,000 ms at the default declaration, with the reasoning and its deliberate separation from `cohortReadDeadlineMs` on the function. One row in `docs/network/deadlines.md` → "What cadre-core derives". The companion ticket `a-redemption-that-arrives-before-its-record-is-held-not-refused` uses the same function.

**The seam.** `StrandAdmissionJudge` gained `refresh(): Promise<void>` (the enforcer already had it) and `onSnapshotRefreshed(listener): () => void` (new on `StrandRevocationEnforcer`: one listener set fired from a `finally` at the end of `doRefresh`, so a failed read fires it too).

**The hold.** `StrandAdmissionService.decide` now delegates to a private `judgeProof` returning an `AdmitVerdict` — the status plus whether it is a "not yet". The two "not yet" verdicts (`unavailable` before the first membership read; `refused` for a proof that does not place) are held; a proof naming another peer or another strand is still refused at once. One hold subscribes before re-judging, asks for one refresh, re-judges the whole ladder on every refresh that settles, answers today's status at the bound, and is released by `shutdown()`. Hold cap `DEFAULT_MAX_CONCURRENT_HOLDS` = 16, clamped never to exceed the stream cap; over it the answer is the immediate one.

# How to exercise it

- **The case it exists for.** A closed strand whose joiner presents a proof naming a `Strand.Invite` or `Strand.Member` key the serving machine's snapshot does not carry yet: that machine now reads its membership rows once and answers `granted` on the first request, where before it answered `refused` and the joiner retried a second later. Unit-covered; the end-to-end proof is an arm on `debt-join-through-a-sibling-machine-unscenarioed`.
- **The launch window.** A proof reaching a machine before its first successful membership read is held and answered once that read succeeds, instead of `unavailable`.
- **The flood.** More than sixteen unplaceable proofs at once: the seventeenth gets today's answer immediately, with nothing subscribed and no refresh asked for.
- **Teardown.** `releaseRuntime` → `StrandAdmissionService.shutdown()` must leave no live hold; `heldCount` is the diagnostic surface (new, beside `activeCount`).
- **Log lines to watch** (`sereus:cadre:strand-admit`): `holding admission from <peer> for up to 7000ms (would answer refused now)`, then `held admission from <peer> answered granted`. Over the cap: `over the hold cap (16) — answering refused at once`.

# Tests added

Three, in `packages/cadre-core/test/strand-admission-protocol.spec.ts`, under a new `StrandAdmissionService — a request held until its record arrives` describe. Each drives the private `handleStream` over a `CapturingStream`, so the assertion is on the reply frame actually sent.

- *holds a proof it cannot place and grants it once the member row reaches this machine* — the behaviour the ticket exists for. A real `StrandRevocationEnforcer` over a mutable row read (`judgeOverArrivingKeys`), so the key is in storage and behind the snapshot when the request arrives; it verifies that the hold's one refresh is what resolves it, and that the grant actually moved `isAdmitted`.
- *holds a proof that arrives before the first membership read, and grants it once that read succeeds* — the other "not yet" arm, through `ready` turning true.
- *answers at once over the hold cap, with the status it would have given unheld* — pins the overflow branch, that no hold timer is armed for the overflowing request, that the held request's timer is exactly `recordArrivalHoldMs()` (the figure in use, not a restated constant), and that `shutdown()` ends a live hold with today's answer.

No test for the `holdMs` wiring, none per existing refusal code, no scenario — all three would be wiring or unchanged behaviour.

**One existing-test change worth a reviewer's eye.** The eight `StrandAdmissionPresenter` tests build their receiver through a new `answeringAtOnce(judge)` helper (`maxHolds: 0`) instead of `serviceOver(judge)`. Without it every presenter test waited out a real 7-second hold on each refusal, and four of them failed outright. Those tests are about what the presenter does with an answer, so a non-holding receiver is right — but it does mean they no longer run against the service's default hold configuration.

# Gaps and corrections, honestly

- **The ticket's deny-set claim does not match the code.** The edge-case table says the re-judge "runs the whole `decide` ladder against the new snapshot, so a deny-set peer is refused". That ladder has never consulted the deny set — it checks peer id, strand id, `ready`, then placement — so a hold, like today's immediate answer, can record a grant for a peer a refresh just revoked. The grant is inert: `isAdmitted` checks the deny set first. In practice a revoked peer cannot place at all, because its party's member key is no longer a member key. Left as it is rather than adding a deny-set rung, which would be a behaviour change outside this ticket; worth a decision either way.
- **A proof whose signature does not verify is held too.** `verifyAdmissionProof` answers one `false` for "key not in the snapshot" and for "signature does not hold", so the service cannot tell them apart. That is consistent with the uniform-hold rule — separating them is exactly the oracle the rule forbids — but it means a peer sending garbage signatures can occupy a hold slot for the bound. Bounded by the cap.
- **`refresh()` is serialized, not single-flight.** The ticket's mechanism section says "concurrent holds collapse into at most two reads" on `refresh()`'s own contract; they do not — each call appends another `doRefresh` to the chain, so N holds would have cost N sequential full reads. The collapse is implemented in the service instead (`requestRefresh` + `driveRefreshes`): one read in flight, plus one more queued for every hold that arrived while it ran, so a hold costs at most one read and no hold waits on a read that started before it did. Review this state machine specifically — it is the part the ticket did not specify.
- **The architecture principle names two holders, not three.** The formation responder does not exist yet and documenting it would describe unbuilt behaviour; ticket `a-redemption-that-arrives-before-its-record-is-held-not-refused` lists `docs/architecture.md` in its own files and adds its line there.
- **`onSnapshotRefreshed` fires after `tearDownRevoked`.** It is a `finally` at the very end of `doRefresh`, so a hold woken by a refresh that cut revoked sessions also waits on those `hangUp` calls. That keeps "the refresh settled" meaning what it already means to `refresh()`'s callers, and the delay is bounded by the hold. If the reviewer prefers the lower latency, the notify moves to two sites (after the snapshot assignment, and in the catch).
- **Asker side confirmed by inspection, unchanged in code.** A hold cannot stack retries: `presentTo` fans out with `Promise.all`, sweeps are serialized on one chain fifteen minutes apart, and a ladder rung is armed only after an outcome — so a hold delays one sweep by at most the hold. And a hold can turn a `refused` into an `unreachable` when the dial spent nearly the whole asker budget before the stream opened; both arm the same rung, so only the `outcome` field of a stall report differs. Recorded in `docs/strands/admission.md` → "Limits and accepted tradeoffs".
- **No integration scenario was run** (real-network, outside a ticket's time). Closed-strand join scenarios will now see each unplaceable presentation answered up to 7 s later, and a removed party's `strand:admission-stalled` about 50 seconds later than before (seven held offers: about 1 m 50 s against about 1 m). `docs/strands/admission.md` carries that magnitude, and the now-stale "seven offers in about a minute" in "What a refusal reports" was corrected.

# Tripwires parked (index for the review's findings)

- `strand-admission-protocol.ts`, `handleStream` doc — nothing shortens a hold when the asker drops the stream; `ControlStream` carries no close signal and the reply is already best-effort. If abandoned holds are ever seen crowding the stream cap, give `ControlStream` a closed signal rather than shortening the bound.
- `strand-admission-protocol.ts`, `requestRefresh` doc — the hold's refresh is the one database read an unplaced peer can cause; bounded at one read in flight and at most sixteen per hold bound (about two a second at the default). If a strand is ever seen reading its membership tables continuously, gate a hold's refresh on the snapshot's age rather than lowering the cap.
- `control-protocol-guard.ts` module doc — `NOTE: accepted tradeoff` recording that the control network's per-stream guard refuses immediately by design, with its three reasons and its revisit condition; the full text is in `docs/cadre/control-security.md` → "Limits and accepted tradeoffs".

# Validation run

- `yarn lint` — clean (includes `check-docs`: 74 files OK, every new paragraph and list item inside budget).
- `yarn workspace @serfab/cadre-core typecheck` — clean.
- `yarn workspace @serfab/cadre-core test` — 205 files, 2,788 passed, 1 skipped. No pre-existing failures surfaced.
