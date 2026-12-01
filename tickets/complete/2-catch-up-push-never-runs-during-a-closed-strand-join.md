description: Joining an invitation-only workspace used to be slow because the machine already there never managed to hand over the workspace in one go. The hand-over now happens at the right moment and in pieces small enough to finish, and joining is about three times faster.
architecture: docs/strands/formation.md#joining-no-writes-before-the-first-sync
files: packages/cadre-core/src/strand-admission-protocol.ts (`StrandAdmissionServiceOptions.onGranted`, `decide`, `notifyGranted`), packages/cadre-core/src/strand-instance-manager.ts (`startAdmissionExchange`), packages/cadre-core/src/peer-join-backfill.ts (`maxChunkBlocks`, `responseTimeoutMs`, `flush`), packages/cadre-core/src/link-budget.ts (`PUSH_TRANSFER_FLOOR_MS`, `PUSH_TRANSFER_MS_PER_KIB`, `pushTransferAllowanceMs`, `circuitRequestBudgetMs`, `peerJoinPushBudget`), packages/cadre-core/src/index.ts, packages/cadre-core/src/seed-bootstrap.ts, packages/cadre-core/test/link-budget.spec.ts, packages/cadre-core/test/peer-join-backfill.spec.ts, packages/cadre-core/test/strand-admission-protocol.spec.ts, docs/strands/formation.md, docs/cadre/control-replication.md, docs/network/deadlines.md
----

# Landed: a closed-strand joiner is writable in about 102 s against a 320 s baseline

## What shipped

**A placed admission grant re-drives the catch-up push.** `StrandAdmissionService` takes an optional `onGranted?: (peerId: string) => void`, called from `decide` once `placeAdmissionProof` returns a kind, and `StrandInstanceManager.startAdmissionExchange` wires it to `scheduleConnectedPeers()` on that strand's `PeerJoinBackfill` (looked up in the map at call time, so the two construction sites stay order-independent). This matters because a joiner's proof travels on the connection that caused the identify-time push, so the backfill's `authorizePeer` gate necessarily says no at the one moment the push was ever tried; nothing re-judged a connected peer until its own first write, which is the end of the join. A listener's throw is caught and logged rather than turning a `granted` reply into a reset stream. Nothing about admission itself changed, and the gate is not bypassed — it is only consulted again.

**A chunk that fits, and a deadline derived from it.** `maxChunkBlocks` default 64 to 16, so a store crosses as several pushes and a timeout costs one chunk rather than the store (`peerUnreachable()` abandons a run only when the FIRST chunk fails having delivered nothing). `PeerJoinBackfillConfig.responseTimeoutMs` became `(chunkBytes: number) => number`, evaluated per chunk in `flush`. The flat `PUSH_TRANSFER_ALLOWANCE_MS` (6 000 ms) is replaced by `PUSH_TRANSFER_FLOOR_MS` (30 000) plus `PUSH_TRANSFER_MS_PER_KIB` (40) through `pushTransferAllowanceMs(chunkBytes)`, and `circuitRequestBudgetMs`'s transfer allowance is now a required argument, so the half that is not a property of the link has to be stated by whoever knows the payload. Every push is logged with its block count, bytes, elapsed time and budget — that log is what the constants are measured from and how the next person re-measures them.

The measurement corrected the design it came from: a push's cost on a slow link is almost all a fixed per-push cost, not bytes (a 95 KB chunk and a 2 367-byte chunk cost the same, and the two slowest pushes carried five blocks each — the ones sharing the link with the joiner's own hydrate and probe). Hence floor-plus-rate rather than rate alone. The derivation, its table and its limits live in the two constants' own comments.

## Measured

Baseline, re-measured before any edit, against two validation runs of `joiner-first-commit-over-slow-relay`'s frame-capped arm (a 20 ms per-socket outbound frame cap in `serial` mode — 50 frames per second per socket — with the event loop 70% busy process-wide; one Windows machine, 2026-12-01), plus the review's own independent run of the same arm:

| phase | baseline | run 2 | run 3 | review run |
| --- | --- | --- | --- | --- |
| first push chunk starts | not until +330 s | +38.6 s | +38.3 s | not traced |
| `connectToStrand`, 19 tables | 43 515 ms | 18 281 ms | 18 324 ms | not traced |
| whole store delivered, 69 blocks | never, during the join | +103.4 s | +102.8 s | not traced |
| first-sync probe | 209 851 ms | 23 211 ms | 21 213 ms | not traced |
| **writable** | **320.1 s** | **104.5 s** | **101.3 s** | **103.8 s** |
| joiner's seat commits | 45.3 s | 25.3 s | 26.2 s | 45.0 s |

Target was about 180 s. A run at `maxChunkBlocks: 8` measured 159.7 s, which is why 16 is the default: the per-push cost is near-constant, so fewer chunks is strictly faster.

## Review findings

Read the implement diff (`ticket(implement): catch-up-push-never-runs-during-a-closed-strand-join`) before the handoff. Checked: the grant trigger's reachability and idempotence (grant churn absorbed by the 1 000 ms debounce; a denied run sets no backoff, so the grant-driven schedule is not dropped; the 30-minute grant TTL cannot lapse before a push at these timings); that the one production `placeAdmissionProof` caller is the one now wired; chunk accounting in `flush` (bytes read before the chunk is reset, and documented as the blocks' own encoded size); the config type change against stale call sites and config-file surfaces (`PeerJoinBackfillConfig` has no file-config surface, and `circuitRequestBudgetMs` has one caller left); every remaining reference to the retired constant and the old 64-block default; and the docs against the code for every file the change touched and the ones it should have.

**Fixed in this pass (minor):**

- **`docs/strands/formation.md` carried two figures no run produced.** The new limits bullet said a joiner was "writable in about 120 seconds, against about 75" for a machine already holding every block; the measurements are 101-104 s, and the comparison machine's figure is not a writable time at all. Project rules also keep run measurements out of docs. The bullet now states the race and its two possible fixes without figures, which also pays back words on a document at its size budget.
- **That bullet cited a ticket which does not own the finding.** `debt-joiner-database-build-retries-on-a-blind-timer` is about the blind five-second retry of the database build, not about ordering the push against the probe. Nothing open owns that ordering and it is an undecided design question rather than queued work, so the bullet now carries the limit and both options with no slug.
- **"274 KB" was a socket-wide byte counter reported as a chunk size,** in `link-budget.ts` and in the new link-budget test's comment. The whole 69-block store encodes to 124 939 bytes in one chunk — inside yamux's initial 256 KiB stream window, which is also what rules out a window stall as the old timeout's cause. Both sites now say that.
- **Four ticket citations carried the sequence prefix** (`complete/2-catch-up-…`). A sequence number is not part of a ticket's identity, and the citation check planned in `debt-source-comments-contradict-the-code-or-cite-unresolvable-tickets` matches board names with prefixes stripped, so a prefixed citation is exactly the form that would fail it. Stripped in `link-budget.ts`, `peer-join-backfill.ts` (two) and `link-budget.spec.ts`.
- **The `onGranted` call-site comment restated its own option's doc** over nine lines, one broken mid-phrase. Cut to the two things only the call site knows — that this is the control network's "the verdict changed" path, and why the backfill is looked up at call time — pointing at `StrandAdmissionServiceOptions.onGranted` for the rest.
- **`tickets/.pre-existing-known.md`'s 2026-12-01 one-off asked for a re-measurement once this landed.** Folded in: the staged-invitation-to-writable gap is about 22 s against about 34 s in the same day's baseline, far under that entry's 200 s threshold. The entry now points at no open ticket.
- **A backlog arm filed against this change was wrong about it.** `debt-late-join-catch-up-seam-is-never-forced` was told the lower chunk default widens the window its test cannot force. It does not: 16 is still above that scenario's roughly 9-block store, so the push is one chunk exactly as before. Corrected in place, including that a test-only `maxChunkBlocks` now has to be below 9 to split the push at all.

**Test changes.** One added, in `strand-admission-protocol.spec.ts`: `decide` tells `onGranted` which peer a placed proof admitted, tells it nothing on a refusal, and still answers `granted` when the listener throws. That last is the contract the option's own doc promises and the only place a regression would silently turn a grant into a reset stream; it is pure logic over the real enforcer with no doubles, and mutation-checked — removing the `notifyGranted` call fails it. The implementer's two test edits were reviewed and kept: the link-budget case replaces one of the same shape and pins the two halves' independence rather than restating the formula, and the backfill push-options case had to change because the deadline is now a function of the pushed bytes. Nothing was cut, and nothing else was added — the grant trigger end to end is wiring between two modules this repository owns, and the scenario arm exercises it.

**Tripwires parked (conditional, deliberately not tickets):**

- A peer that dies AFTER one chunk has landed is not abandoned, so its run can spend up to one dial-plus-response deadline per remaining chunk before the backoff takes over — four of those on today's store, where the 64-block default had one left. Bounded to that peer's own run and invisible to a join. `NOTE:` at `maxChunkBlocks`, beside the existing note about store growth.
- The push beginning before the probe but not finishing before it; the floor being sized from contention measured on one machine; `PUSH_TRANSFER_MS_PER_KIB` being fitted below 100 KB; `maxChunkBlocks: 16` being tuned from one 69-block store. All four were already parked by the implementer at their sites (`link-budget.ts`'s two constants, the `maxChunkBlocks` note, and `docs/strands/formation.md`'s limits section) and were re-read here as accurate.

**No tickets filed, and nothing routed to `blocked/`.** Every finding was either fixable in this pass or genuinely conditional, so none reached the filing bar. The handoff's own known gaps were checked rather than taken on trust: the probe/push race, the contention regression and the unmeasured byte rate are all real, all recorded at their sites, and none is a defect in what landed.

**Two handoff claims the review's own run did not reproduce,** recorded so the next reader does not treat them as settled:

- **The seat commit's improvement is not reliable.** The handoff reports 45.3 s falling to 25.3/26.2 s; the review's run of the same arm on the same tree measured 45.0 s, with writable still at 103.8 s. The seat phase is a race the arm's own comment describes, so read the writable figure, not the seat figure, as this ticket's result.
- The push-to-probe ordering is still absent by design, so a joiner's probe pays cluster consults for tables whose blocks are in flight. That is the formation doc's limit, not a regression.

**Out of the original scope but correct:** `docs/cadre/control-replication.md`'s replacement of "Strand networks apply no gate" — false since the allowlist work — belongs in the paragraph that owns the mechanism, and reads right now.

## What was run

- `yarn workspace @serfab/cadre-core test` — 202 files, 2 758 passed, 1 skipped (the implementer's count plus the one test added here).
- `yarn lint` (ESLint plus `check-docs`) — clean, twice.
- `joiner-first-commit-over-slow-relay`, the frame-capped arm, alone — passed, joiner writable after 103.8 s.
- `strand-membership-closed-strand-e2e.integration.ts` — 9 passed, including the physical whole-store catch-up case.
- **Not run:** the rest of the integration suite, which is past the ten-minute-per-command limit, and the arms the implement pass measured individually (loopback, 100 ms, both restart arms, the stopped-member arm) — all green there, and this pass changed no runtime behaviour. No `.pre-existing-error.md` was written; nothing failed.
