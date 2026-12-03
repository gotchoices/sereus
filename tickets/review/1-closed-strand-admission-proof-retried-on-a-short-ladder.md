description: A machine joining a private shared workspace used to wait fifteen minutes to be let in, because its "I was invited" message was only re-sent on a quarter-hour timer. It now re-sends after a second and keeps trying on a growing delay, and sends the message that can actually be accepted first.
architecture: docs/strands/membership.md#who-the-strands-machines-will-talk-to
files: packages/cadre-core/src/strand-admission-protocol.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/index.ts, packages/cadre-core/src/strand-member-registry.ts, packages/cadre-core/test/strand-admission-protocol.spec.ts, docs/strands/membership.md, tickets/backlog/debt-cadre-node-doc-at-its-word-budget.md
----

**From [gotchoices/sereus#72](https://github.com/gotchoices/sereus/issues/72).** Implements the diagnosis in `fix/closed-strand-admission-proof-not-retried-before-the-join-gives-up`: `StrandAdmissionPresenter` had one cadence — a sweep every `STRAND_ADMISSION_PRESENT_INTERVAL_MS` (15 minutes, half the grant TTL) — so a peer that answered `refused`, `unavailable`, or whose attempt read as `unreachable`, was not presented to again until that timer fired, long after the first-sync gate's 360 s default had given up.

## What changed

**A per-peer retry ladder in `StrandAdmissionPresenter`.** Every non-granted outcome arms a retry for that peer, doubling from `STRAND_ADMISSION_RETRY_INTERVAL_MS` (1 s) and capped at `STRAND_ADMISSION_MAX_RETRY_INTERVAL_MS` (60 s). Both are exported from `index.ts` beside the sweep interval. Ladder state lives in a `Map<string, AdmitLadder>` carrying the armed delay, the pending timer, the dial target to retry through, and the id of the connection the last attempt ran over.

Four things move a ladder, all in `strand-admission-protocol.ts`:

- `presentToTarget` is the single place an outcome becomes ladder state: `granted` clears that peer's ladder, anything else arms its next rung.
- `sweep` calls `clearLadders()` where it already cleared `presentedTo`, so its pass supersedes pending rungs rather than racing them; its own non-granted outcomes then arm fresh bottom rungs.
- `presentToPeer` now takes the whole `IdentifyResult` (it took only the `PeerId`) and calls `restartLadderOnReconnect`: a ladder recording a different connection id is restarted at the bottom rung and the identify counts as handled; the same connection id is an identify-push and leaves the rung alone. Only then does the pre-existing `presentedTo` guard run.
- `stop()` calls `clearLadders()` alongside the sweep timer it already cleared.

A rung's retry calls `presentToTarget` **directly**, never `presentTo` — `presentTo` filters on `claim()`, and a peer mid-ladder is already in the sweep's `presentedTo` set, so a retry routed through it would be dropped silently. It still goes through `enqueue`, so the existing serialization holds and two passes cannot overlap.

**The proof order.** `admissionProvingKeys` in `strand-instance-manager.ts` now pushes the staged formation invitation first and the party membership key second. The rationale moved with it, in all three places that stated the old one: that function's own comment, `StrandAdmissionPresenterDeps.provingKeys`, and `presentToTarget`'s doc comment.

**The two `sweep` NOTEs this pays off are gone.** They are replaced by one NOTE on the class stating the ladder's steady-state cost — a peer that keeps refusing is presented to about once a minute for as long as the presenter runs, and the presenter stops only when the membership reconciler latches done, so a strand whose reconciler is never armed keeps paying it — and its revisit condition: stop each ladder after a rung count rather than lengthening the sweep. The deliberate divergence from `PeerJoinBackfill` (which keeps its backoff across reconnects) is argued at `restartLadderOnReconnect`, where the reset is made.

## What to exercise

- **The reproduction.** A joiner whose only reachable machine answers `unavailable` — its `StrandRevocationEnforcer` has not read membership rows yet — is admitted about a second after that machine becomes able to judge, not fifteen minutes later. The all-in-one-process shape from issue #72 is this case: the inviter's always-on machine had deferred its database build, and `UNREACHABLE_JOIN_RETRY_MS` makes it able to judge within about 5 s.
- **The reporter's shape.** A first attempt that reads as `unreachable` (a relayed link spending its whole request budget) is retried at 1 s, 2 s, 4 s and so on, rather than waiting out the sweep.
- **Per-peer independence.** One peer refusing must not slow another's rungs. The map is keyed by peer id and the `Promise.all` in `presentTo` is unchanged.
- **The reconnect reset.** Dropping and re-establishing a connection to a peer mid-ladder should put it back on a 1 s rung; an identify-push on the connection already presented over should not.
- **Sweep supersession.** A sweep arriving while rungs are pending should leave exactly one timer per non-granted peer afterwards, at the bottom rung — not a doubled rung landing on top of the sweep's. `retryLadder` compares ladder object identity, not presence, for exactly this.
- **Teardown.** `stop()` must leave no armed timer.
- **A seated party with a stale staged invitation** now pays one extra refused attempt before its membership key is tried, bounded by one request budget. That window is between a join landing and the invitation being dropped; worth a reviewer's eye on whether any launch path leaves an invitation staged longer than that.

## Tests

One test added, in `packages/cadre-core/test/strand-admission-protocol.spec.ts`, under `StrandAdmissionPresenter — the retry ladder`: "presents again a second after a peer that could not judge yet, and stops once it grants". It verifies the reproduction and the grant path together — the launch pass settles with a 1 s rung armed *ahead of* the sweep (pre-ladder there was only the sweep), the receiver's enforcer is then refreshed, the rung is fired, the grant places and `isAdmitted` turns true, and the peer's ladder is gone with only the sweep left armed.

`fakeScheduler` grew a `delays()` accessor reporting each pending timer's delay — it recorded only callbacks before, and the delay is what separates a ladder rung from the sweep. The existing per-sweep dedupe test is unchanged and still passes.

Nothing else was tested, deliberately: the doubling and the cap are one `Math.min`, and the proof reorder is two lines in a list with nothing branching on it.

**No integration scenario was added**, per the ticket. The end-to-end topology is tracked by `debt-join-through-a-sibling-machine-unscenarioed` and listed in `docs/contributing/topology-coverage.md` under "Joining through a sibling of the inviter"; that entry already covers this and needed no edit.

## Known gaps and judgement calls, for the reviewer

- **The ladder never gives up** while the presenter runs. Deliberate — the cap has to keep covering the first-sync window — and it is the cost the new class NOTE bounds. A reviewer who disagrees should argue it against that NOTE's stated revisit condition rather than re-derive it.
- **The recorded connection id is looked up after the attempt, not carried out of it.** `currentConnectionId` takes the first open connection to the peer, which for a peer holding several is not necessarily the one the attempt ran over — so an identify-push on one of its others reads as a reconnect and costs that peer one bottom-rung retry. Parked as a `NOTE:` tripwire at `currentConnectionId`, with the fix named (thread the id out through `presentAdmissionProof`'s return).
- **A retry whose `mintProofs()` comes back empty stalls that ladder** until the next sweep instead of re-arming. It is logged. A machine whose keys went away has nothing to present, so re-arming would only spin, and the sweep is the recovery if a key reappears — but confirm that reading is right.
- **`armNextSweep` does not clear `this.timer` before arming.** Pre-existing, and safe because a sweep arms its successor exactly once per settled pass. Not touched.
- **The doc change cost three edits this ticket did not ask for, and this is the part most worth a reviewer's judgement.** `docs/strands/membership.md` measured 5,999 of the gate's 6,000-word limit before any change, so 40 words of new text had to be paid for in full. What was traded: the `### The EnrollmentService adapters` section was deleted and its one fact (no runtime path uses those two classes; the membership loop performs joins) moved into the `StrandMemberVerifier` class comment in `strand-member-registry.ts`, which is where the project's own rule puts per-module behaviour; the "Limits and accepted tradeoffs" entry on the launch window was rewritten to state the limit rather than restate the mechanism the section above owns; and one sentence under "Binding the party's machines" was shortened to lean on the bullet above it instead of repeating it. No fact was dropped and `yarn check:docs` passes. The instance was appended as an arm to `debt-cadre-node-doc-at-its-word-budget`, which already tracks both documents and already records three earlier rounds of the same tax — the document is back at 5,999 words, so the next fact added there has nothing left to trade.

## Validation run

- `yarn workspace @serfab/cadre-core test` — 202 files, 2,759 passed, 1 skipped (the suite's pre-existing skip).
- `yarn lint` (ESLint, then `yarn check:docs`) — clean; 71 Markdown files OK.
- `tsc --noEmit` on `@serfab/cadre-core` — clean.

No pre-existing failures surfaced, so no `tickets/.pre-existing-error.md` was written.
