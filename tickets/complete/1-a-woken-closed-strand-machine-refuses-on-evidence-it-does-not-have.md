description: A machine of a private shared workspace that came back from sleep would turn away the only other machine that could have brought it up to date, and the two then stayed stuck for five minutes. The machine that is turned away now keeps offering its proof of membership instead of giving up once its own join is finished.
architecture: docs/strands/admission.md#who-the-strands-machines-will-talk-to
files: packages/cadre-core/src/strand-admission-protocol.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/strand-revocation-enforcer.ts, packages/cadre-core/src/strand-membership-reconciler.ts, packages/cadre-core/test/strand-admission-protocol.spec.ts, packages/cadre-core/test/strand-revocation-enforcer.spec.ts, docs/strands/admission.md
----

Both restart arms of `joiner-first-commit-over-slow-relay.integration.ts` pass. Landed in `ticket(implement): a-woken-closed-strand-machine-refuses-on-evidence-it-does-not-have`, reviewed with comment-only corrections on top.

## What the deadlock was, and what fixed it

A two-machine closed strand: the founder hibernates, the joiner commits alone, the founder wakes. The founder's enforcer takes its one membership read 90 ms after waking, sees its own member key and binding and not the joiner's `MemberPeer` binding, latches `ready` on that, and refuses the joiner on every database protocol. The refusal is what stops the catch-up push that carries the rows the founder is missing, so nothing re-opens the question before the five-minute backstop.

The founder cannot read its way out, and that is the central fact the implement stage established against the fix ticket's own stated mechanism. `strandNetworkMember` composes `isAdmitted`, so a refused peer is also left out of this node's cohorts: every later read reaches the same holders and returns the same answer. Observed directly — the refusal-prompted refresh the fix added fires, succeeds, and returns the identical one-member snapshot. A presented proof is the only exit.

So the fix is on the refused machine's side. `StrandAdmissionPresenter.stopSweeping()` replaces `stop()` at the membership reconciler's done latch: done is read off this machine's own database, so it is evidence about this machine and nothing else. `stopSweeping` drops the fifteen-minute interval and keeps the `peer:identify` listener and the retry ladder, so a connection that is new or replaced still carries one offer. `stop()` is unchanged and still belongs to `releaseRuntime`. A bounded snapshot refresh after a refusal was added at the enforcer as the second arm — one per `REVOCATION_REFUSAL_REFRESH_MIN_MS` (10 s) for the whole enforcer, on the existing single-flight watch.

The fix ticket's third arm — refresh when a peer-join catch-up lands blocks — was **not** implemented, because `table-change-watch.ts` already raises that change through the Optimystic plugin's storage bridge. The enforcer's module doc records that so nobody re-derives it.

## Review findings

**Read first, then the handoff.** The implement diff was read whole before its summary, and the two probe logs it cites were re-read independently.

### Confirmed, no change needed

- **The re-diagnosis holds.** The handoff's central claim — that the deadlock needs the refused machine to speak, not the refusing machine to look again — is supported by the logs it cites and by the code: `strandNetworkMember` composes `isAdmitted`, so the exclusion is real and the re-read cannot reach past it.
- **The proof places against the stale snapshot**, which is the part that makes the presenter arm sufficient rather than merely necessary. Checked in `tickets/.logs/1-woken-closed-strand.restart-undelayed.log`: at 01:58:03.874 and .884 both machines log `admission proof placed as member`, so the founder's stale snapshot held the joiner's party `Member` key even though it lacked the `MemberPeer` binding. Had the member key been missing too, the offer would have been refused as well and the fix would not have worked. Worth knowing: the staleness this closes is a missing binding, not a missing member.
- **The new presenter test is a genuine reproduction**, re-verified rather than taken on trust: routing `stopSweeping` to `stop` makes it fail with `expected 1 to be 2` at the identify-prompted dial, and nothing else in the suite changes.
- **The refusal refresh is armed on a `revoked` verdict too**, which reads at first like an oversight and is not. A peer can be in the deny set transiently from a partial arrival — its `MemberPeer` row landed and the `Member` row has not — so a re-read is exactly what separates that from a removal. Left as-is, with the reason now at the constant (it was unstated).
- **Resource cleanup, error handling, type safety, single-flight behaviour.** `stopSweeping` is idempotent and a no-op after `stop`; `armNextSweep` returns early so a sweep in flight arms nothing behind it; `refreshAfterRefusal` only stamps a time and arms a timer, so the fail-closed stream gate does no database read and cannot deadlock; the enforcer is rebuilt per strand instance, so `refusalRefreshedAt` does not survive a hibernate/wake and cannot swallow the first refusal after a wake.

### Fixed in this pass (all comment and doc text; no executable line changed)

- **An accepted-tradeoff NOTE justified itself with the arithmetic backwards.** `REVOCATION_REFUSAL_REFRESH_MIN_MS` claimed its cost was "well under what the wide-strand follow-up already spends"; one read per 10 s is three times as often as `REVOCATION_WIDE_STRAND_REFRESH_MS`'s 30 s and thirty times the five-minute backstop. The NOTE now states it as the most frequent refresh trigger there is and rests the decision on the read being five scans of small tables and the bound not growing with the peers dialling — which is the argument that actually holds.
- **Two claims that the wide-strand tradeoff is now closed were overstated.** `strandNetworkMember`'s NOTE said a lapsing grant is "bounded by the peer's own presenter re-offering over the next connection … a renewal rather than a cut", and the `onDone` comment said the declined tradeoff "is no longer declined". After `stopSweeping` an offer is prompted only by a connection that is new or replaced, and a granted peer holds no ladder — so a grant that expires under a connection which has stayed up is **not** renewed. Both comments now say what is actually closed (a new or replaced connection carries an offer; the far machine re-reads when it refuses, which on a wide strand can reach the binding) and what is not, and the revisit condition is restored and pointed at `debt-replication-proof-above-cohort-size`. The limit itself is pre-existing and unchanged by this work.
- **`sweepNow`'s doc still explained `stop` as the thing the reconciler calls at done**, which is what this change stopped being true. It now names `stop` as teardown and says explicitly that `sweepNow` is not a no-op after `stopSweeping`.
- **`clearLadder`'s doc still said "the sweep refreshes it from here"**, which after `stopSweeping` there is no sweep to do.
- **The presenter's cost NOTE said the per-strand cost is "gone once the join finishes"**, which is now only true of the timer and the per-sweep streams — the listener stays for the life of the runtime, which is the point of the fix.
- **One docs limit entry added** under "A grant is held in memory only": a grant that expires under a connection that stays up prompts no offer, so reconnecting is what recovers it. The two code comments above are the mechanism; this is the limit a reader of the doc needs.

### Tripwires parked (not tickets)

- **The sweep was also the only pruner of the presenter's two per-peer maps.** It clears `ladders` and `presentedOver` at the top of every pass and re-arms only currently reachable peers, so after `stopSweeping` a ladder for a peer that has gone away for good retries it by bare peer id — unreachably — once a minute for the life of the runtime, and the claim map keeps an entry per peer ever presented to. Both are small (one failed dial a minute, a two-string entry) and bounded by peers this strand has actually connected to. Recorded as a second NOTE on the presenter class, with the same revisit action the existing cost NOTE already names: cap each ladder by rung count, which deletes the claim entry with it.
- **The implement stage's own tripwire stands**: the retry ladder now outlives `stopSweeping`, so a peer that keeps refusing a bound machine is presented to about once a minute on every strand rather than only one whose reconciler never arms. Already in the presenter's existing cost NOTE.
- **`strand:admission-stalled` can now fire after a join is finished**, because the ladder outlives `stopSweeping`. Within the documented contract — `docs/api.md` ties the event to no particular phase — but it is a new time for an app to see it. Noted here rather than at a site, since nothing in the code reads differently for it.

### Checked and found nothing

- **Tests.** Neither new test was cut and none was added. The presenter test is the reproduction at the lowest layer that has it (verified above); the enforcer test pins the named bound — one interval for the whole enforcer, not one per peer — on a real branch. Both use the file's existing injected-seam conventions, not mocks of modules this repo owns. Nothing was added for the `onDone` → `stopSweeping` wiring, the constant's value, or the landed-blocks change event, all of which would be glue or already-exercised behaviour.
- **DRY, SPP, modularity.** `stopSweeping` is one small method beside `stop` with no duplicated teardown; `refreshAfterRefusal` is its own named method rather than three lines inside the gate. Nothing to extract.
- **Comments narrating statements.** None found in the new code; the additions all state a why, a constraint or a consequence. The corrections above are the opposite problem — comments that stated a *wrong* why.
- **Docs currency.** Every file the change touches was read, plus `docs/strands/membership.md` (for the limit it cross-references) and `docs/contributing/topology-coverage.md` (unchanged: this ticket added no scenario). `docs/api.md` needed nothing — it ties `strand:admission-stalled` to no phase. The doc now reflects the new behaviour.
- **File size.** Measured `wc -l`: `strand-admission-protocol.ts` 1,579, `strand-revocation-enforcer.ts` 1,324, `strand-instance-manager.ts` 3,673. The manager is well past comfortable and `debt-cadre-node-single-file-size` already tracks it with eight prior measurements, but this change added about eleven net lines, all comment, so no arm was appended — an entry for comment-only growth would be noise in that ticket's evidence trail rather than evidence.
- **Accepted tradeoffs at the sites touched.** The one in scope — the `onDone` wiring's — was the implement stage's to un-decline, and the correction above re-states it narrowed rather than removed. No other site carried a `NOTE:` whose revisit condition this work tripped.

## Gaps carried forward, unchanged

- **The integration arms are evidence that nothing regressed, not proof the fix works.** Whether the restarted joiner's reconciler latches done before it manages an offer depends on timing the arms do not control. In the recorded run the restarted node did log `stopped sweeping` 86 ms after launch and was granted 700 ms later, which is consistent with the fix path, but the launch sweep's own presentation cannot be ruled out as the deliverer from the log alone. The presenter unit test is what proves the mechanism.
- **The refusal-prompted refresh does not fix this reproduction**, and the undelayed run's log shows it returning the same stale snapshot. It is kept as the shorter path to noticing a stale view wherever the rows *are* reachable — which includes the wide-strand case — and `debt-admission-snapshot-latches-ready-on-an-empty-membership-read` will need it.
- **`yarn check` from `C:\` was not run** in either stage. Its `test` script runs every workspace's suite including the full integration set plus the published-package smoke, far past what is agent-runnable; the gate is deferred to a human or CI. The other half of the regression pair, `a-strand-seed-dial-leaves-out-the-webrtc-address`, has completed, so nothing is waiting on it.

## Validation run in the review stage

- `yarn lint` (with `check:docs`, 75 Markdown files), `yarn build`, `yarn typecheck` from the repo root — all clean, after the review's edits.
- `yarn workspace @serfab/cadre-core test` — 206 files, 2799 passed, 1 skipped.
- `joiner-first-commit-over-slow-relay.integration.ts -t "kept storage$"` — passed in 143 s; logged *joiner's rows readable on the founder 6.0 s after the restart began*, against the 180 s timeout this arm used to hit.
- `joiner-first-commit-over-slow-relay.integration.ts -t "still on the slow link$"` — passed in 201 s.
- `webrtc-ice-failure-falls-back-to-relay.integration.ts` — 2 passed.
- The reproduction check: with `stopSweeping` temporarily routed to `stop`, the new presenter test fails at the identify-prompted dial. Reverted, and the working tree re-verified as comment-only against the implement commit.
