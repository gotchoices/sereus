description: A machine of a private shared workspace that came back from sleep would turn away the only other machine that could have brought it up to date, and the two then stayed stuck for five minutes. The machine that is turned away now keeps offering its proof of membership instead of giving up once its own join is finished.
architecture: docs/strands/admission.md#who-the-strands-machines-will-talk-to
files: packages/cadre-core/src/strand-admission-protocol.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/strand-revocation-enforcer.ts, packages/cadre-core/src/strand-membership-reconciler.ts, packages/cadre-core/test/strand-admission-protocol.spec.ts, packages/cadre-core/test/strand-revocation-enforcer.spec.ts, docs/strands/admission.md
----

Both restart arms of `joiner-first-commit-over-slow-relay.integration.ts` pass again. The implement stage's first task was to settle, from the evidence, which trigger had cleared the snapshot in the earlier probe run, because the ticket said that decided which fix was sufficient. **It settled against the ticket's own stated mechanism**, so the fix that landed is not the one the ticket put first. The reviewer's main job is to agree or disagree with that re-diagnosis; everything else follows from it.

## What the evidence actually showed

Read off the two logs the fix ticket left behind (`tickets/.logs/relay-joiner-regressions.slow-relay-restart-debug.log`, `…slow-relay-backstop-probe.log`):

- The probe run's clearing refresh at 2.8 s was **not** the shortened backstop and **not** a missing change event. It followed an admission proof placing 187 ms after the restarted joiner started — the joiner's launch sweep won a race against the call that stopped its presenter — and the snapshot that then read two admitted peers came after the grant had let blocks move.
- In the failing baseline, **no admission proof placed at all** after the restart, and the restarted joiner's presenter was stopped 70–120 ms after starting, before any offer landed.
- The table change subscription already hears a catch-up push landing blocks: in both the probe and the runs below, both machines refreshed within milliseconds of a push or commit landing. So the ticket's third arm — "refresh when a peer-join catch-up lands blocks" — was **not implemented**, because the event is already there. The enforcer's module doc now states that, so nobody re-derives it.
- The refusing machine **cannot** re-read its way out. `strandNetworkMember` is `isAdmitted`, so a refused peer is also left out of this node's own cohorts: every later read reaches the same holders and returns the same answer. This was then observed directly with the fix in place — the refusal-prompted refresh fires, succeeds, and returns the identical one-member snapshot. A presented proof is the only exit.

So the deadlock is not "the machine needed a second look". It is "the machine needed the other machine to speak first, and the other machine had stopped speaking".

## What changed

**`StrandAdmissionPresenter.stopSweeping()` (new), replacing `stop()` at the membership reconciler's done latch.** Done is read off this machine's own database, so it is evidence about this machine and nothing else. `stopSweeping` drops the fifteen-minute interval and keeps the `peer:identify` listener and the retry ladder, so a connection that is new or replaced still carries one offer. `stop()` is unchanged and still belongs to `releaseRuntime`.

**A bounded snapshot refresh after a refusal, at the enforcer.** `authorizeStream`'s refusal branch arms one refresh through the same single-flight watch, at most once per `REVOCATION_REFUSAL_REFRESH_MIN_MS` (10 s) for the whole enforcer.

Judgment calls in it, both worth the reviewer's attention:

- It is bounded by an interval of its own, **not** by the per-peer refusal latch the ticket named. That latch is five minutes wide, so on a two-machine strand it would allow the refused peer exactly one re-read and then shut the question for as long as the backstop does — the bug again.
- It is **the one path by which an unproven peer can make this machine read its database**, which `placeAdmissionProof` and the refusal report's party-machine lookup both deliberately refuse to do. Kept because the bound is global and the read is five scans of small tables; recorded as an accepted tradeoff at the constant and in the admission doc's limits. A reviewer who weighs that differently can cut this arm without touching the fix — see the gap below.

**Docs.** `docs/strands/admission.md` gains: when a machine stops offering and why it keeps offering over a new connection; when it re-reads its membership rows; two limits entries (a woken machine refuses what it cannot re-read; an unclaimed peer can prompt a bounded read). The grant-in-memory limit's "waits out its own repeat interval" is corrected — a machine past its join has no interval left.

## Known gaps — read these before reviewing the tests

- **The integration arms pass but did not exercise the failing path in the runs recorded here.** Whether the restarted joiner's reconciler latches done immediately depends on whether its own `MemberPeer` binding commit landed before the founder hibernated, and in both runs below it had not — so its presenter was never quieted before it presented, and those arms would have passed unchanged. The arms are therefore evidence that nothing regressed and that the mechanism is the proof, **not** proof that the fix works. What proves that is the new presenter unit test, which fails against the old behaviour (verified by temporarily routing `stopSweeping` to `stop`: `expected 1 to be 2`).
- **The refusal-prompted refresh does not fix the reproduction**, and the undelayed run's log shows it returning the same stale snapshot. It is kept as the shorter path to noticing a stale view wherever the rows *are* reachable, and as the retry `debt-admission-snapshot-latches-ready-on-an-empty-membership-read`'s guard will need. If the reviewer thinks that is not worth the database-read surface, removing it leaves the fix intact.
- **A node can now emit `strand:admission-stalled` after its join is finished**, because the ladder outlives `stopSweeping`. Within the documented contract (`docs/api.md` says nothing that ties the event to a join), but it is a new time for an app to see it.
- **`yarn check` from `C:\` was not run.** Its `test` script runs every workspace's suite including the full integration set plus the published-package smoke, which is far past what is agent-runnable. Lint (with `check:docs`), the whole-repo build, the whole-repo typecheck, cadre-core's suite and three integration scenarios were run instead; the gate itself is deferred to a human or CI. The other half of the pair, `a-strand-seed-dial-leaves-out-the-webrtc-address`, is in `complete/`, so nothing is waiting on it.

## Tests added

- `strand-admission-protocol.spec.ts` → "stops the interval sweep and still presents over a connection that replaces one". The reproduction, at the lowest layer that has it: after `stopSweeping`, no sweep timer is armed, and an identify on a replacement connection still produces an offer. Fails against the old `stop()` behaviour.
- `strand-revocation-enforcer.spec.ts` → "a refusal prompts one more read, and further refusals inside the minimum interval do not". Pins the bound: the first refusal triggers the watch, the same peer retrying and a second peer refused for the first time inside the interval do not.

Nothing was added for the wiring (`onDone` → `stopSweeping`), for the constant's value, or for the landed-blocks change event, which is Optimystic's and already exercised by the scenarios.

## What to re-run, and what it should say

- `yarn workspace @serfab/cadre-core test` — 206 files, 2799 passed, 1 skipped.
- `yarn lint`, `yarn build`, `yarn typecheck` from the repo root — all clean.
- `cd packages/integration-tests && yarn vitest run src/scenarios/joiner-first-commit-over-slow-relay.integration.ts -t "kept storage$"` — passes; the run recorded logged *joiner's rows readable on the founder 6.1 s after the restart began* (the step previously timed out at 180 s). `-t "still on the slow link$"` is the other arm: 45.3 s. Each arm is 2.5–4 minutes, so run them separately.
- `yarn vitest run src/scenarios/webrtc-ice-failure-falls-back-to-relay.integration.ts` — 2 passed.
- Worth watching for in a `DEBUG=sereus:cadre:strand-revocation*,sereus:cadre:strand-admit*` run of the restart arms: `admission presenter stopped sweeping` where `admission presenter stopped` used to be, `a refusal may mean this snapshot is behind — refreshing again in 0ms` at most once per ten seconds, and `admission proof placed as member` shortly after the founder's first refusal. Logs from the runs above are in `tickets/.logs/1-woken-closed-strand.*.log`.

## Review findings

- **Accepted tradeoff recorded at `REVOCATION_REFUSAL_REFRESH_MIN_MS`**: an unproven peer can prompt a database read, bounded to one per interval for the whole enforcer. Revisit condition stated — a strand whose membership tables stop being small. Also in `docs/strands/admission.md` → "Limits and accepted tradeoffs".
- **Tripwire parked in the presenter's existing cost NOTE**: the retry ladder now outlives `stopSweeping`, so a peer that keeps refusing a bound machine is presented to about once a minute for as long as the strand runs, on every strand rather than only one whose reconciler never arms. The NOTE's existing revisit action — cap each ladder by rung count rather than lengthening the sweep — is unchanged.
- **Mechanism note added at `strandNetworkMember`**: excluding a refused peer from this node's own cohorts is what makes a stale refusal self-sustaining. Deliberate, and the reason no re-read can be the fix.
- **An arm appended to `debt-strand-admission-snapshot-survives-a-restart`** that bounds its reach: remembering the last derived set would *not* have fixed this case, because no machine ever derived a set holding the joiner before the wake.
- **The arm in `debt-admission-snapshot-latches-ready-on-an-empty-membership-read` was rewritten** to drop the claim that this ticket's refusal refresh is its recovery path, and to state what the retry actually is (`doRefresh`'s existing failure path).
- **The declined tradeoff at the old `onDone` wiring is now un-declined** and the comment says so. Its stated revisit condition was "a strand wider than its cluster size refusing a bound peer", which a two-machine strand never met — the condition was too narrow, not the decision wrong.
