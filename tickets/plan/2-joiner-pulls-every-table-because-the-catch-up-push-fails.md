description: Joining an invitation-only workspace over a slow phone connection spends over four minutes fetching the workspace's tables one at a time. The machine already there is supposed to send them all in one go, and on this connection that send keeps failing. Find out why and fix it.
architecture: docs/strands/formation.md#joining-no-writes-before-the-first-sync
files: packages/cadre-core/src/peer-join-backfill.ts (the push, its chunking and its two derived deadlines), packages/cadre-core/src/link-budget.ts (`peerJoinPushBudget`), packages/cadre-core/src/strand-first-sync-gate.ts (the probe that pulls when the push has not landed), packages/cadre-core/src/strand-instance-manager.ts (`buildStrandDatabase`'s first probe), packages/integration-tests/src/scenarios/joiner-first-commit-over-slow-relay.integration.ts (the frame-capped arm)
difficulty: hard
----

# A joiner's first sync pulls every table one read at a time because the founder's catch-up push never lands

## The target, and where this ticket sits

The plan pass that measured the join (`closed-strand-join-writable-in-three-minutes-on-a-slow-link`, now split and gone) broke it into three parts; this is the largest and it carries the end-to-end goal. A closed-strand joiner on the phone-shaped link must reach writable in about 180 s, over several runs, on an idle machine, with `joiner-is-seated-before-its-database-is-published`'s guarantee and `#69`'s admission rules unchanged. The other two parts:

- `implement/1-seat-decision-publishes-the-database-before-the-bindings` — 72.2 s of the measured 452.1 s. Independent of this ticket; different files. When this ticket's own work is planned, check whether it has landed and re-measure the baseline either way.
- `backlog/debt-joiner-database-build-retries-on-a-blind-timer` — 26.0 s. Held back deliberately: the two fixes above should reach the target without it, and it is the reserve if they do not.

## What was measured

One run of `joiner-first-commit-over-slow-relay`'s frame-capped arm (a 20 ms per-frame cap with the event loop 70% busy, process-wide) on an idle Windows machine, 2026-12-01: `addStrand` to writable 452.1 s, the ninth run of a series whose first eight gave 331-469 s. Phases, from the `sereus:cadre:timing`, `sereus:cadre:strand-first-sync`, `sereus:cadre:strand-membership-reconciler` and `sereus:cadre:strand-manager` channels:

| phase | duration |
| --- | --- |
| seed resolve, then a first database build that failed with no strand peer reachable | 21.0 s |
| the `UNREACHABLE_JOIN_RETRY_MS` wait before the build is retried | 5.0 s |
| the retried build: `connectToStrand`, hydrating the founder's catalog of 19 tables | 47.2 s |
| **the first-sync probe** | **261.1 s** |
| the redemption commit (`Member` and `ConsumedInvite`) | 45.6 s |
| the rest of that same pass, before the publish hold was released | 72.2 s |

The 261.1 s is **one call** of the gate's probe, not a series: `buildStrandDatabase` runs the caller's first probe, that probe read the `Strand.Header` row and then every other `Strand` and `App` table one after another, every read succeeded, and the gate therefore never armed. Nineteen tables, about 13.7 s each. Each read refreshes that table's tree against the cohort, which is one consult over the relayed circuit.

## Why that is the fallback path and not the intended one

`peer-join-backfill.ts` exists so that a machine which joined after blocks were committed physically ends up holding them: on a new peer's identify it pushes every committed block in the local store that the peer does not hold. Its own module doc states the relationship this ticket is about — "The joining machine's first-sync gate waits for this push rather than fetching the same blocks one read at a time."

In the measured run that push did not land. The founder printed, once:

> peer-join block catch-up to peer `12D3KooWGhzi…` has failed 3 times in a row (dial budget 21500ms, response budget 13000ms). That peer may not be holding blocks committed…

That is the transport-failure warning (`PEER_JOIN_BACKFILL_WARN_AFTER_FAILURES`), not the `authorizePeer` denial path, which is tracked separately and sets no backoff. So the founder tried to hand the joiner the whole strand three times, the transport threw each time, and the joiner fetched the same blocks one read at a time instead.

That is the root cause: one mechanism, in this repository, whose failure explains 58% of the join.

## What the next stage has to settle

**Why the push fails on this link.** Four candidates, none eliminated. Decide from a traced run, not from this list.

- **The per-push response deadline.** 13 000 ms as shipped, derived by `peerJoinPushBudget` as two round trips at the declared link plus a transfer allowance for the chunk's own bytes. A chunk is up to 64 blocks or 1 MiB (`maxChunkBlocks`, `maxChunkBytes`). The harness arm is a per-socket frame-RATE cap, not a round-trip delay, and the declared link does not model it, so an allowance derived from the declaration may be unrelated to what a chunk costs here. The whole run moved 2.4 MB over 20 301 frames, so a 1 MiB chunk is a large fraction of everything that crossed the link.
- **The per-push dial deadline.** 21 500 ms as shipped. The module doc already records that this path "does NOT work at every speed", and names where libp2p's own limits abandon a connection before any deadline here is consulted.
- **The circuit dropping under the push.** The scenario header records the drop cycle on this link: an outbound frame waits 10 to 22 s in its socket queue, a liveness ping outlasts its 30 s deadline, and the monitor aborts the connection; the member redial reconnects after a 21.5 s backoff. A push that spans such an abort fails however generous its own deadlines are. The deadline question itself is `blocked/decide-link-deadlines-from-measured-response-time` and is not this ticket's to settle — but whether it is what breaks the push is.
- **The gate's probe competing with the push for the link.** The probe's 19 serialized consults run over the same relayed circuit the push needs, for the whole 261 s. `strand-first-sync-gate.ts` already carries a `NOTE:` about its probes saturating the relay connection. If this is the mechanism, the fix has two halves: hold or bound the first probe while a push is in flight, as well as making the push land.

**How to trace it.** Re-run the arm with `DEBUG='sereus:cadre:peer-join-backfill,sereus:cadre:strand-peer-redial,sereus:cadre:timing,sereus:cadre:strand-first-sync,sereus:cadre:strand-manager'` and read, for each push attempt: when it was scheduled, which deadline expired, how many blocks and bytes its chunk held, and whether a redial or abort fell inside it. One arm is about nine minutes, so this is agent-runnable one run at a time, in the foreground with no redirection.

**A measurement blocked once already, and how to tell.** An attempt at that traced run on 2026-12-01 failed before any test executed with `Failed to resolve entry for package "@quereus/quereus"`: `../quereus/packages/quereus/dist` held only `src`, because that sibling was being rebuilt at that moment. Sibling repositories are read-only from here (`tickets/rules/sibling-repos.md`) — do not build it. Check `../quereus/packages/quereus/dist` and `../optimystic/packages/*/dist` hold their entry points before starting a measurement, and if one is mid-build, wait rather than work around it.

**If the push cannot be made to land on this link.** The fallback lever is to stop paying one serialized consult per table. The reads are serialized because Quereus runs one statement at a time per `Database`, so the concurrency has to happen below Quereus. What was established while planning, so the next stage does not re-derive it:

- `@optimystic/db-core`'s `Collection` has a public `update()` that refreshes the tree against the cohort and takes a per-collection latch, so different collections do not block each other. It is the same refresh the plugin's live read performs. It commits nothing, so repeating it is safe.
- The Optimystic plugin's transaction bridge exposes `getCollectionRegistry(): Map<CollectionId, Collection<unknown>>`, already typed in this repository as `CollectionRegistrySource` (`quereus-plugin-sereus/src/empty-collections.ts`) and already reachable in `compose-strand.ts` as `pluginResult.txnBridge`. The registry holds every collection a table opened — its main tree, its index trees and its unique-enforcement trees.
- **The open question on that route**: the bridge registers a collection "as each table initializes", which is the vtab's own lazy initialization. On a joiner with no catalog, schema apply initializes every table; the measured run HYDRATED a catalog of 19 tables instead, and whether that also initializes and registers every table is unknown. If it does not, the opens have to be driven first, and opening a table through Quereus is the serialized read this route exists to avoid. `CollectionFactory.createOrGetCollection` takes `ParsedOptimysticOptions`, which is the vtab's to build, so driving the opens from outside the plugin is not free. Settle this by inspection and one traced run before planning the route.
- Keep the probe's existing ordering if this route is taken: the `Strand.Header` row is read first and alone, and only a held Header means a peer answered. A bulk refresh issued before that would let a joiner with no peer at all establish "held" by ruling collections absent, which is the fork the gate exists to prevent.
- Expect to need a concurrency bound. The probe phase moved about 10 245 frames in 261 s, roughly 39 frames per second across four sockets against a 50-frames-per-second-per-socket cap, so the link was idle most of that time and the phase is round-trip bound rather than frame-rate bound. That is what makes concurrency promising. It is also why nineteen refreshes at once could push a consult past Optimystic's cohort read deadline; a bounded degree with a measured default is the safe shape.

## Candidates already closed — do not re-open without new facts

- **Committing `Member` and `MemberPeer` in one transaction.** Declined by an accepted tradeoff at `strand-membership-reconciler.ts`'s `attempt`, whose revisit condition is Optimystic offering an all-or-nothing multi-collection commit. Checked against the linked Optimystic 1.31.0: it does not. Its `docs/correctness.md` Theorem 3 states the guarantee as atomicity of intent with eventual, reported visibility, and cross-collection all-or-nothing is an opt-in future mode on its own backlog (`feat-cross-collection-atomic-commit`). The condition has not tripped.
- **Overlapping the redemption with the tail of the first sync.** Closed by the `NOTE:` on `StrandInstanceManager.loopDatabase`: Quereus runs one statement at a time per `Database`, so a probe read and a membership commit cannot proceed together and there is nothing to overlap. It would only reopen if the probe's fetches moved below Quereus — and if they do, the probe becomes one concurrent round and there is nothing left to overlap with.
- **Publishing the database at the seat with the binding allowed to follow.** Taken up by `implement/1-seat-decision-publishes-the-database-before-the-bindings`.

## Neighbours that touch the same files

Neither is the same claim, and both should be read before planning:

- `backlog/debt-first-sync-gate-leaves-index-trees-unfetched` — the gate establishes nothing about a table's index and unique-enforcement trees. A route that refreshes every registered collection would cover them, so say so in that ticket rather than discovering it twice.
- `backlog/debt-late-join-catch-up-seam-is-never-forced` — a test cannot force the window between the catch-up's enumeration and its completion. Same module, different concern.

## Acceptance for the implement ticket this produces

- The frame-capped arm reaches writable in about 180 s or less over several runs on an idle machine, with the phase table recorded as the one above is.
- `joiner-is-seated-before-its-database-is-published`'s guarantee holds: the app's first write cannot race the redemption.
- `#69`'s admission rules are unchanged.
- The gate's invariant is unchanged: a machine that has never held this strand's `Strand.Header` row, and has not established that it holds every `Strand` and `App` table, still must not commit.
- Any hard limit and any shortfall goes in the owning document's "Limits and accepted tradeoffs" section — `docs/strands/formation.md` for the gate and the joiner's wait, `docs/network/deadlines.md` for a budget that changed. `docs/strands/membership.md` is at its 6,000-word budget, so an edit there replaces words rather than adding them.

## TODO

- Confirm the sibling `dist` directories are built, then run the traced arm once and decide which of the four candidates breaks the push.
- Settle the fallback route's open question (whether a catalog hydrate registers every table's collections) by inspection, so the plan can commit to one route.
- Emit one implement ticket per coherent change, sized to a single agent run, chained with `prereq:` if the push fix and the probe change are both needed.
- Park anything adjacent that this pass does not need in `backlog/`.
