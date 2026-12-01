description: Joining an invitation-only workspace used to be slow because the machine already there never managed to hand over the workspace in one go. The hand-over now happens at the right moment and in pieces small enough to finish, and joining is about three times faster.
architecture: docs/strands/formation.md#joining-no-writes-before-the-first-sync
files: packages/cadre-core/src/strand-admission-protocol.ts (`StrandAdmissionServiceOptions.onGranted`, `decide`, `notifyGranted`), packages/cadre-core/src/strand-instance-manager.ts (`startAdmissionExchange` ~2125, the backfill's `authorizePeer` comment ~1514), packages/cadre-core/src/peer-join-backfill.ts (`maxChunkBlocks`, `responseTimeoutMs`, `flush`, module comment), packages/cadre-core/src/link-budget.ts (`PUSH_TRANSFER_FLOOR_MS`, `PUSH_TRANSFER_MS_PER_KIB`, `pushTransferAllowanceMs`, `circuitRequestBudgetMs`, `peerJoinPushBudget`), packages/cadre-core/src/index.ts, packages/cadre-core/src/seed-bootstrap.ts, packages/cadre-core/test/link-budget.spec.ts, packages/cadre-core/test/peer-join-backfill.spec.ts, docs/strands/formation.md, docs/cadre/control-replication.md, docs/network/deadlines.md
difficulty: hard
----

# Both arms landed; a joiner is writable in about 102 s against a 320 s baseline

## What the change is

**Arm A — a placed admission grant re-drives the catch-up push.** `StrandAdmissionService` gained an optional `onGranted?: (peerId: string) => void`, called from `decide` on the `'granted'` path once `placeAdmissionProof` returns a kind. `StrandInstanceManager.startAdmissionExchange` wires it to `void this.backfills.get(strandId)?.scheduleConnectedPeers()` — looked up in the map at call time, so the backfill's construction site (~1505) and the admission service's (~2125) stay order-independent. A listener's throw is caught and logged rather than turning a `granted` reply into a reset stream, because the grant is already recorded by then.

Nothing else changed about admission or about the backfill's own rules. The new trigger does not bypass `authorizePeer`; it only makes it be consulted again.

**Arm B — a chunk that fits, and a deadline derived from it.** `maxChunkBlocks` default 64 to 16, so a store crosses as several pushes and a timeout costs one chunk instead of everything (`peerUnreachable()` abandons a run only when the FIRST chunk fails having delivered nothing). `PeerJoinBackfillConfig.responseTimeoutMs` changed from `number` to `(chunkBytes: number) => number`, evaluated per chunk in `flush`. `PUSH_TRANSFER_ALLOWANCE_MS` (flat 6 000 ms) is replaced by `PUSH_TRANSFER_FLOOR_MS` (30 000) plus `PUSH_TRANSFER_MS_PER_KIB` (40), through `pushTransferAllowanceMs(chunkBytes)`. `circuitRequestBudgetMs`'s `transferAllowanceMs` parameter is now required rather than defaulted, so the half that is not a property of the link has to be stated by whoever knows the payload.

`flush` now logs every push with its block count, its bytes, its elapsed time and its budget. That log is what the constants above are measured from and is how the next person re-measures them.

## What the measurement showed, and the correction it forced

The ticket's design said to derive the deadline from the chunk's bytes. **The bytes are not the cost.** From the instrumented runs (the frame-capped arm: 20 ms per-socket outbound frame cap in `serial` mode, 50 frames per second per socket, event loop 70% busy process-wide; one Windows machine, 2026-12-01):

| chunk cap | bytes | blocks | elapsed |
| --- | --- | --- | --- |
| 8 | 95 201 | 8 | 9 842 ms |
| 8 | 2 367 | 8 | 7 140 ms |
| 8 | 3 879 | 5 | 10 047 ms |
| 16 | 98 304 | 16 | 10 027 ms |
| 16 | 4 892 | 16 | 8 251 ms |
| 16 | 3 879 | 5 | 18 651 ms |

A 95 KB chunk and a 2 367-byte chunk cost the same, and the two slowest rows are the *five*-block chunks. So the answer to the ticket's open question — where the 13 000 ms went — is: **not bytes, and not receiver-side persistence either.** It is a fixed per-push cost of stream work on a socket capped at 50 frames a second, and how long that takes depends on what else is on the link. The two 5-block outliers are the pushes that ran while the joining machine was also hydrating its tables and running its first-sync probe over the same relayed circuit. A yamux window stall is ruled out as the explanation: the 274 KB figure in the ticket was the whole socket's byte counter, and the push payload for the entire 69-block store is 124 939 bytes, under the 256 KiB initial stream window.

So the derivation is floor-plus-rate, not rate alone: 30 000 ms carries the measured fixed cost (18 651 ms worst, with headroom for a busier machine) and 40 ms per KiB the weak bytes term (16 to 20 ms per KiB measured, at the edge of the chunks' own spread). Both constants carry that measurement and its shape in their comments, as the others in `link-budget.ts` do.

## Phase table, final code

Three runs of the frame-capped arm on the same machine. Baseline first, re-measured here before any edit:

| phase | baseline | run 2 | run 3 |
| --- | --- | --- | --- |
| identify-time push, denied | +25.2 s | +25.4 s | +25.2 s |
| admission proof placed as a grant | +37.5 s | +37.6 s | +37.3 s |
| first push chunk starts | not until +330 s | +38.6 s | +38.3 s |
| `connectToStrand`, 19 tables | 43 515 ms | 18 281 ms | 18 324 ms |
| whole store delivered, 69 blocks | never, during the join | +103.4 s | +102.8 s |
| first-sync probe | 209 851 ms | 23 211 ms | 21 213 ms |
| **writable** | **320.1 s** | **104.5 s** | **101.3 s** |
| joiner's seat commits | 45.3 s | 25.3 s | 26.2 s |

Target was about 180 s. A run at `maxChunkBlocks: 8` instead of 16 measured 159.7 s, which is why 16 is the default: the per-push cost is near-constant, so fewer chunks is strictly faster, and 16 still gives this store five of them.

**The reserves named in the ticket were not needed and were not started.** `backlog/debt-joiner-database-build-retries-on-a-blind-timer` and the bounded-concurrency probe route are untouched.

## Known gaps — read these before reviewing

- **The push does not finish before the probe starts, only begin before it.** The ticket's TODO asked for both. The push starts about 1.0 s after the grant (confirmed: grant at 20:38:00.637, the first chunk's 9 664 ms ending at 20:38:11.328), but `connectToStrand` finishes at +18.3 s with two of five chunks landed, and the probe then races the remaining three. That is why the probe is 21 to 23 s rather than the 73 ms a machine holding every block pays. Recorded as a limit in `docs/strands/formation.md` under "Limits and accepted tradeoffs", pointing at the existing backlog ticket. **No ordering was added** — doing so would make the gate wait on a push that may never land, which is a design question this ticket did not settle.
- **The contention the ticket flagged as the one real regression risk is real and visible.** The push now runs during the hydrate, and the two slowest pushes in the whole measurement are the ones that did. Judged on total time to writable, as the ticket asked: 320 s to 102 s. But the 30 000 ms floor is sized from that contention, and on a machine busier than this one it is the number that would need raising.
- **`PUSH_TRANSFER_MS_PER_KIB` is fitted to two data points, both under 100 KB.** Nothing near the 1 MiB `maxChunkBytes` has been measured, and `maxChunkBlocks` binds long before the byte budget on today's stores. Said plainly in the constant's own NOTE.
- **`maxChunkBlocks: 16` is tuned from one machine and one 69-block store.** A `NOTE:` tripwire at the field records that the push count is linear in store size and the loop is strictly sequential, so a store of a few thousand blocks would take minutes; the fix then is concurrent chunks, not a bigger chunk.
- **The warn after three consecutive failures can no longer print one response budget**, because there is no longer one. It now prints `responseTimeoutMs(0)` and says the chunk's bytes are added on top. Judge whether that reads well to an operator.
- **`docs/cadre/control-replication.md` carried a statement that was already false before this ticket** — "Strand networks apply no gate" — contradicted by the closed-strand `authorizePeer` the allowlist work added. Fixed here because it is the owning doc for the mechanism and the new trigger belongs in the same paragraph, but it is a change this ticket did not ask for.
- **`docs/strands/formation.md` is at 5 935 words of its 6 000 budget**, up 10 from 5 925. Two bullets were tightened to pay for two added ones. Anything further there has to replace words.

## Use cases to exercise

- **A closed-strand joiner over a slow relay — the reproduction.** `yarn workspace @serfab/integration-tests exec vitest run src/scenarios/joiner-first-commit-over-slow-relay.integration.ts -t 'on a 20 ms frame cap with a 70%-busy event loop'`. Watch `sereus:cadre:peer-join-backfill` for the `denied=true` run, then the `granting` line from `sereus:cadre:strand-revocation`, then the five `delivered` lines about a second later. The signal is `first-sync probe` and `connectToStrand` from `sereus:cadre:timing`.
- **A revoked peer is still never pushed to.** `peer-join-backfill.spec.ts:794` ("pushes nothing to a peer the authorizePeer gate refuses, and does not memoize it") passes untouched, and a grant cannot be placed for a revoked peer — `isAdmitted` puts revoked first in its ladder.
- **An open strand and the control network gained no second re-drive.** An open strand runs no enforcer, so `startAdmissionExchange` is never reached and the trigger is inert. The control network keeps `cadre-node.ts:3289` as its only `scheduleConnectedPeers()` caller.
- **A grant arriving inside a failed run's retry wait is still dropped,** and grant churn is still absorbed by the 1 000 ms debounce: `schedulePeer` is unchanged, and its spec ("re-arms a failed catch-up on a backoff, and drops connection churn inside that wait") passes.
- **A push that half-lands.** More likely now by design: the joiner holds a prefix, its probe settles the tables it holds and fails the rest, and the gate stays closed and re-probes. Not separately exercised.

## What was run

- `yarn workspace @serfab/cadre-core test` — 202 files, 2 757 passed, 1 skipped.
- `yarn lint` (ESLint plus `check-docs`) — clean.
- `joiner-first-commit-over-slow-relay.integration.ts` — all six arms, each alone: loopback 5.8 s to writable, 100 ms 8.1 s, frame-capped 101.3 and 104.5 s, restart 104.9 s, slow restart 103.9 s, the stopped-member arm green. The slow-restart arm took 195 s against the 459 to 587 s recorded for it on 2026-11-30.
- `strand-membership-closed-strand-e2e.integration.ts` — 9 passed, including the whole-store catch-up coverage test.
- `strand-membership-second-machine.integration.ts` — 1 passed.
- **Not run:** the rest of the integration suite (61 files), which is well past the ten-minute-per-command limit. No `.pre-existing-error.md` was written; nothing failed.

Logs kept in `tickets/.logs/`: `...baseline.log`, `...validate2.log`, `...validate3.log` under this ticket's slug.

## Test added

One, in `link-budget.spec.ts`, replacing the case that pinned the flat allowance: "budgets a catch-up push from the chunk's own bytes, and scales only its latency half with the link". It pins the formula a future reader would otherwise re-derive from three constants — that the transfer half grows with the chunk and not the link, that the latency half does the opposite, that a part-KiB chunk rounds up, and that `circuitRequestBudgetMs` with a zero allowance is the bare latency. Pure functions, no doubles.

Nothing else. Arm A's trigger is wiring between two modules this repository owns, so a unit test for it would have to mock one of them; the scenario arm proves it end to end. The existing push-options case in `peer-join-backfill.spec.ts` was updated rather than added to, since `responseTimeoutMs` is now a function of the pushed bytes and `toEqual` on a closure would compare references.

## Re-measurement the known-failures file asked for

The 2026-12-01 `one-off` entry in `tickets/.pre-existing-known.md` — the frame-capped arm's 1 046.7 s redemption commit — names this ticket and says to re-measure after it lands. Measured: the gap from `strand-manager`'s "holds a staged membership invitation" to writable is about 22 s in run 3, against about 34 s in the baseline on the same machine today. Both are far under that entry's 200 s regression threshold and nowhere near 1 046 s. The entry's hypothesis is consistent with what landed: the push used to arrive during the redemption and now runs well before the seat. A human may want to fold this into that record.
