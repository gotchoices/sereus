description: Joining an invitation-only workspace is slow because the machine already there never manages to hand over the workspace in one go: its one attempt comes a moment too early and is refused, and nothing tries again until the join has already finished the slow way. Make the hand-over happen at the right moment, and give it enough time to finish.
architecture: docs/strands/formation.md#joining-no-writes-before-the-first-sync
files: packages/cadre-core/src/peer-join-backfill.ts (`scheduleConnectedPeers`, the chunking in the push loop, `peerUnreachable`, `DEFAULT_CONFIG`), packages/cadre-core/src/strand-admission-protocol.ts (`StrandAdmissionService.handle`, where a grant is placed), packages/cadre-core/src/strand-instance-manager.ts (the backfill wiring ~1503 and the admission service ~2125), packages/cadre-core/src/link-budget.ts (`PUSH_TRANSFER_ALLOWANCE_MS`, `circuitRequestBudgetMs`, `peerJoinPushBudget`), packages/cadre-core/test/peer-join-backfill.spec.ts, packages/integration-tests/src/scenarios/joiner-first-commit-over-slow-relay.integration.ts (the frame-capped arm, unchanged — it is the reproduction), docs/strands/formation.md, docs/network/deadlines.md
difficulty: hard
----

# The strand catch-up push is denied once, at the only moment it is tried, and never re-driven during the join

## What the measurement showed

Two traced runs of `joiner-first-commit-over-slow-relay`'s frame-capped arm (a 20 ms per-socket outbound frame cap in `serial` mode, so 50 frames per second per socket, with the event loop 70% busy process-wide), on an idle Windows machine, 2026-12-01, with `1-seat-decision-publishes-the-database-before-the-bindings` landed. Joiner writable after 322.4 s and 331.8 s — down from the 452.1 s the plan pass measured, which is that ticket's 72.2 s publish hold now gone.

The second run's timeline, from `sereus:cadre:peer-join-backfill`, `sereus:cadre:strand-admit`, `sereus:cadre:strand-admission-proof`, `sereus:cadre:strand-revocation`, `sereus:cadre:timing` and `sereus:cadre:strand-manager`:

| at | event |
| --- | --- |
| 19:39:14.7 | founder's whole-store catch-up to the joiner runs and is **denied** — `denied=true offered=0` |
| 19:39:27.9 | the joiner's admission proof **places as a grant** — it is now admissible |
| 19:40:17.1 | the joiner's `connectToStrand` finishes hydrating 19 tables — 47.6 s |
| 19:43:46.2 | the joiner's **first-sync probe finishes — 209.1 s** |
| 19:44:36.2 | writable, 331.8 s after `addStrand` |
| 19:44:53.7 | the catch-up finally runs: 63 blocks in one chunk, **response timeout after 13 000 ms** |
| 19:45:04.6 | its retry: 57 blocks (the joiner now holds 12), failed on teardown |

The push is denied 13.3 s *before* the joiner becomes admissible, and nothing re-drives it for **5 min 26 s** — until after the joiner is already writable and has pulled all 19 tables itself.

## Root cause: the strand has no re-drive for a changed admission verdict

`peer-join-backfill.ts` consults `authorizePeer` at push time, and the wiring comment in `strand-instance-manager.ts` states the intent: "a peer that proves its claim after connecting is pushed to on the next trigger rather than having to reconnect." On a closed strand there is no such trigger. The module's three triggers are `peer:identify` (needs a reconnect — the connection stays up, so it never fires again), a local commit (a delta run, not the whole store), and `scheduleConnectedPeers()` on a membership change. A grep shows `scheduleConnectedPeers()` has exactly one caller outside the module — `cadre-node.ts:3289`, the **control** network's refresh of its authorized peers. The strand side has none.

So the denial is terminal for the whole join window, by omission. The denial itself is correct and deliberate — it is not memoized and sets no backoff precisely so the peer is retried on a later trigger — but on a strand no later trigger arrives before the joiner's own seat, which is the end of the join.

A joiner's admission proof can only arrive *after* it connects: the connection is what carries the proof. So the identify-time push on a closed strand is denied every time, not occasionally. This is the ordinary path, not an edge case.

## Why that costs 209 s, and why delivering the blocks removes it

The probe is one `select 1 from <table> limit 1` per table, which opens the table's collection and walks to its first leaf. The plan pass left open whether holding the blocks locally makes that cheap, since Optimystic's `Collection.updateInternal` opens with `readLogEnds(this.transactor, …)` and a transactor read looks like a cohort consult. **Measured, and it does:** the arm's fifth test (`slowRestart: true`, which keeps the frame cap and the busy loop in force through the restart — `link.restore()` is skipped) rebuilds a machine over the store it kept, holding every block, on the same capped link:

| | fresh joiner | rebuilt over a kept store |
| --- | --- | --- |
| `connectToStrand` (19 tables) | 43 598 ms | 27 ms |
| first-sync probe | 202 462 ms | 73 ms |

Same link, same 19 tables. So a joiner that physically holds the blocks before it probes pays essentially nothing for the probe or the hydrate — about 246 s of the measured 331.8 s. That is what the push exists to deliver, and it is why this is one fix and not a probe rewrite.

## The second defect, at the same module: the push does not fit its deadline

When the push finally ran it offered the whole store as **one chunk of 63 blocks** and failed with `response timeout … after 13000ms`. `maxChunkBlocks` is 64 and `maxChunkBytes` is 1 MiB, and the store is 69 blocks totalling about 274 KB (measured from the `ws-latency` byte counter: 978 279 → 1 256 122 bytes across the attempt), so roughly 4.4 KB a block — `maxChunkBlocks` binds and `maxChunkBytes` never does.

13 000 ms is `circuitRequestBudgetMs`: two round trips at the declared 3 500 ms link, plus a flat `PUSH_TRANSFER_ALLOWANCE_MS` of 6 000 ms. That allowance is not derived from the chunk at all, and both the constant's own comment and `docs/network/deadlines.md` already say so and prescribe this fix: "6 000 ms is not a measurement of any throughput … Nobody has measured how long 1 MiB takes to cross a relayed mobile link. If pushes ever time out with the transfer only part done, measure that and raise THIS, not the declared round trip."

This arm is load-bearing and not merely a tuning nicety, for two reasons. `peerUnreachable()` abandons the entire run when the **first** chunk fails with nothing yet delivered — so at 63 blocks in one chunk, one timeout discards the whole store and the joiner gets nothing. And once arm A lands, the push runs *during* the hydrate rather than on an idle link, so it has less headroom than the run that already failed, not more.

What the measurement does **not** establish is where the 13 000 ms goes. The chunk's bytes are not obviously the cost: those 274 KB crossed in about 248 frames, of which only ~6 were larger than 1 KiB, so roughly 5 s of frame time at the cap. Candidates not separated here are receiver-side persistence of 63 blocks on a 70%-busy event loop, and a yamux window stall (274 KB is just over the 256 KiB default initial stream window, so the sender may wait on a window update). Separating them is the first implementation step, not a design question: lower the chunk, watch per-chunk timings, and derive the allowance from what a chunk actually costs.

## The design, settled

**Arm A — a placed admission grant re-drives the push.** Give `StrandAdmissionService` an optional `onGranted?: (peerId: string) => void`, called in `handle` after `placeAdmissionProof` returns a kind (the `'granted'` path at `strand-admission-protocol.ts:306`). Wire it in `strand-instance-manager.ts` where the admission service is built (~2125) to look the strand's backfill up in the manager's own `backfills` map **at call time** and `void` its `scheduleConnectedPeers()`. Looking it up at call time rather than capturing the instance keeps the two construction sites (the backfill ~1503, the service ~2125) order-independent, so there is no initialization question to settle.

Re-use `scheduleConnectedPeers()` rather than adding a public per-peer entry point: it is already the "the verdict changed, re-offer to everyone connected" path that the control network uses, `schedulePeer` is private on purpose, and the backfill's own rules then apply unchanged — the debounce absorbs grant churn, a caught-up peer is a no-op, and a grant arriving inside a failed run's retry wait is dropped, which is deliberate and must stay.

Do **not** re-arm a denied run on a timer instead. The module doc rejects that explicitly: a genuinely unauthorized peer would then be re-dialled every `maxRetryBackoffMs` for the life of the node and reported as a link-budget failure when nothing about the link is wrong.

**Arm B — a chunk small enough to land, and a deadline derived from it.** Two changes, both in service of the push completing:

- Lower the default `maxChunkBlocks` so the store crosses as several chunks. Partial progress then survives a timeout (`peerUnreachable()` only abandons when the first chunk fails having delivered nothing), and the retry resumes from what the peer has not accepted.
- Derive the push's `responseTimeoutMs` from the chunk's **actual** bytes instead of the flat constant. `circuitRequestBudgetMs` already takes `transferAllowanceMs` as a parameter, so the seam exists; the push computes the allowance per chunk from a measured throughput figure for the declared link. `peerJoinPushBudget` currently fixes one deadline for every chunk, so it needs to either return a function of chunk bytes or move the per-chunk part to the call site in `flush`.

Measure the throughput figure during implementation from the traced arm — lower the chunk until pushes land, read the per-chunk times from `sereus:cadre:peer-join-backfill`, and set the constant from that with headroom. State the measurement and its shape (this arm, this machine, `serial` mode) where the constant lives, as the other link-budget constants do.

## Edge cases & interactions

How each is covered, since naming one is not the same as needing a test:

- **A revoked peer must never be pushed to.** `isAdmitted` puts revoked first in its ladder and a grant cannot be placed for a revoked peer, and the new trigger does not bypass `authorizePeer` — it only causes it to be consulted again. `#69`'s admission rules are therefore unchanged. Verified by inspection plus the existing spec at `peer-join-backfill.spec.ts:794` ("pushes nothing to a peer the authorizePeer gate refuses, and does not memoize it"), which must keep passing untouched.
- **A grant for a peer not connected to this strand's node.** `scheduleConnectedPeers()` enumerates the node's own connections, so such a grant schedules nothing. Correct, and no worse than today. By inspection.
- **Grant churn, and a grant inside a retry backoff.** A peer re-presenting its proof places a grant again; the 1 000 ms debounce and the one-run-per-peer rule absorb it, and `schedulePeer` deliberately drops churn inside a retry wait. Pinned already by the spec's "re-arms a failed catch-up on a backoff, and drops connection churn inside that wait".
- **An open strand and the control network.** An open strand runs no enforcer, so no grant is ever placed and the new trigger is inert; the control network keeps its existing re-drive and must not gain a second one. By inspection.
- **The gate's invariant must not move.** The probe still reads `Strand.Header` first and alone, and only a held Header means a peer answered. The push makes that read succeed because a peer has genuinely handed the machine the Header — which is the gate's intent, not a bypass. Do not reorder or batch the probe's reads in this ticket.
- **A push that half-lands, then the circuit drops.** The joiner holds a subset; its probe settles the tables it holds and fails the rest, so the gate stays closed and re-probes. This is the existing behaviour and the smaller chunks make it more likely, not less safe. By inspection.
- **The push now contends with `connectToStrand`'s hydrate** over the same relayed circuit, where before it ran on an idle link after writable. This is the one real regression risk: judge the change on total time to writable, not on the probe phase alone.
- **Index and unique-enforcement trees.** The push offers the whole local store, so those blocks travel with the rest — see the note added to `backlog/debt-first-sync-gate-leaves-index-trees-unfetched`.

## Tests

No new integration test. The reproduction already exists and is unchanged: `joiner-first-commit-over-slow-relay`'s frame-capped arm, whose `first-sync probe` and `connectToStrand` timings are the signal. Arm A's trigger is wiring between two modules this repository owns, so a unit test for it would have to mock one of them; the scenario arm proves it end to end and the existing spec already pins the denial semantics the fix must not change.

One unit test does pay for itself: if arm B makes the response deadline a function of chunk bytes, pin that derivation in `link-budget.ts`'s spec — a pure function, no doubles, and it is the formula a future reader will otherwise have to re-derive. One test, not one per chunk size.

## TODO

- Re-measure the frame-capped arm once as the baseline on the machine doing the work, since the figures above are from one machine on 2026-12-01; confirm `../quereus/packages/quereus/dist/src/index.js` and `../optimystic/packages/*/dist` hold their entry points first, and wait rather than build a sibling if one is mid-build (`tickets/rules/sibling-repos.md`).
- Arm A: add `onGranted` to `StrandAdmissionService`, call it on the granted path, and wire it in `strand-instance-manager.ts` through a call-time lookup in the `backfills` map.
- Arm A: confirm from a traced run that the push is now scheduled within a second or two of the grant placing, and that it runs before the probe starts.
- Arm B: lower `maxChunkBlocks`, read the per-chunk timings from the traced run, and derive the transfer allowance from measured chunk cost; replace the flat `PUSH_TRANSFER_ALLOWANCE_MS` use in `peerJoinPushBudget` with the per-chunk derivation.
- Arm B: record what the 13 000 ms was actually spent on, once chunks are small enough to time individually — bytes, receiver-side persistence, or a window stall. Put it in the constant's comment; it is the fact the next person needs.
- Run the frame-capped arm several times and record the phase table in the same shape as the one above. Target is about 180 s or less to writable.
- Run `yarn workspace @serfab/cadre-core test` and `yarn lint`.
- Docs: `docs/network/deadlines.md` — update the push row in the deadline table and replace the "The block transfer allowance is not a measurement" limit at line 254 with what was measured. `docs/strands/formation.md` is at 5,925 of its 6,000-word budget, so an edit there must replace words rather than add them: the "What the node does" section should say that the catch-up push is what keeps the probe cheap, and any residual shortfall goes in its "Limits and accepted tradeoffs".
- If the target is missed after both arms land, the reserves are `backlog/debt-joiner-database-build-retries-on-a-blind-timer` (26.0 s, held back deliberately) and the bounded-concurrency probe route the plan pass scoped. Do not start either inside this ticket; say in the review handoff what the measurement showed.

## The concurrency route, and why it is not this ticket

The plan pass scoped a fallback: stop paying one serialized consult per table by refreshing every registered collection concurrently below Quereus, through the Optimystic plugin's `getCollectionRegistry()` and `Collection.update()`. The measurement above closes it for now — a joiner that holds its blocks probes 19 tables in 73 ms, so there is no serialized-consult cost left to parallelize once the push lands. Its open question (whether a catalog hydrate initializes and registers every table's collections, or whether the opens must be driven first) is therefore not settled here and does not need to be. If the push route ever has to be abandoned, that question is the first thing to answer, and the plan pass's notes on it are in this ticket's predecessor in git history.
