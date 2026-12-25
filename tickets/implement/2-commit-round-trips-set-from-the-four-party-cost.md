description: The waiting times for joining a shared space assume that saving one record takes twenty back-and-forth messages. Between two people it now takes about four, and between four people about eight. Settle the assumed figure from those results, and lower it only if they allow.
prereq: strand-concurrent-writers-measured
architecture: docs/network/deadlines.md
files: packages/cadre-core/src/link-budget.ts (`COMMIT_ROUND_TRIPS`, its comment, the table at the top of the file, `commitBudgetMs`), packages/cadre-core/src/strand-formation-deadlines.ts (the header's formulas and totals), packages/cadre-core/src/strand-formation-protocol.ts (two comments quoting 171 s), packages/integration-tests/src/scenarios/strand-concurrent-writers-measure.integration.ts (from the prereq; read its header), packages/integration-tests/src/scenarios/strand-formation-e2e.integration.ts (a comment quoting 171 s and 195.5 s), docs/network/deadlines.md, docs/strands/formation.md, research/scoped-coordination.md
difficulty: easy
----

# Set `COMMIT_ROUND_TRIPS` from the four-party cost

## Why

`COMMIT_ROUND_TRIPS` in `link-budget.ts` is 20: how many link round trips one Optimystic commit is given. `debt-strand-commit-cost-not-remeasured-since-optimystic-1-8` measured a strand of two parties again and recorded the result on the constant. It left the constant at 20, because the two figures its rule also needs did not exist: `strand-concurrent-writers-measured` had not run yet. That ticket produces them. This one applies the rule.

A figure that is too high makes failures slow to report. `formationDeadlines` contains the commit twice in the joiner's longest wait, so at the default link of 3,500 ms each round trip removed shortens that wait by 7 s.

## What the measurement found (added 2026-12-25 by `strand-concurrent-writers-measured`)

Read this before the rule below: two of its inputs are not what this ticket assumed. All figures are in the header of `strand-concurrent-writers-measure.integration.ts`.

- **The two-party figure on the constant is wrong by a factor of two.** `relay-round-trip-measure`'s `delayed` configuration has a 600 ms round trip, not 300, because the joiner reaches the relay through the founder's delayed proxy (`bug-relay-measurement-joiner-crosses-the-delayed-link`, with the evidence). 6.8 is therefore about 3.4. The new scenario's two-party `solo` measures 3.9 at a checked distance, so use that and correct the comment. Running the old scenario again would repeat the error.
- **Step 1 gives 10.** The slowest quiet four-party `solo` insert took 2,413 ms, 8.0 round trips; with 15% that is 9.3. It rests on one quiet run of 16 inserts. Seven more runs on a busy machine had medians of 7.7 to 8.0 and a slowest insert of 15.1. The estimate of 14 below assumed the doubled two-party figure.
- **Step 2, taken literally, gives 24, and does not mean what it was written for.** The 90th percentile of the two-party `burst` is 23.5, but each party saves four rows there, so it is the single worst insert of eight, one that was refused three times while the other party saved all its rows. With twelve rows each the same percentile is 3.9. The purpose stated in step 2 is to cover losing once. An insert saved at its second try took 2.6 to 3.4 s with two parties, at most 11.4 round trips, and 5.0 to 7.2 s with four, 16.8 to 23.9.

So the constant depends on what "losing once" covers. For two parties it is 12. For four, covering the slowest such insert takes 24.

**Recommended (changed in review, which first read 12): keep 20 and record the measurement.** The commits this constant bounds run in groups of up to four machines (a strand) and up to sixteen (a cadre's control database), so a group of four is an ordinary case. All runs together hold 28 four-party inserts saved at the second try. How many of them each choice contains:

| Constant | Commit budget (`C`L) | Settle grace ((2 + `C`)L, the one that must contain the commit that spends the invitation) |
| --- | --- | --- |
| 12 | 0 of 28 | 0 of 28 (the fastest took 16.8 round trips) |
| 20 | 20 of 28 | 27 of 28 |

Both choices contain every uncontended insert of the quiet runs. At 12, though, a responder with four machines that loses one race on a link as slow as it declared outlasts the grace, and the joiner is told that formation timed out over an invitation that was used. That is what "What must keep holding" forbids. What 20 costs is a joiner waiting 56 s longer at the default link when the responder hangs. Raising it to 24 would add 28 s to that wait for the one insert in 28 that the grace misses.

12 is right only if one control commit of a formation meeting another is judged too rare to budget for. Nobody has measured how often that happens. If you choose it, say so in the constant's comment and beside `provisionGraceMs`.

With 20 kept, the totals listed below stay as they are, and the work is the comment on the constant (both corrected figures, and why it is still 20) and the latency bullet in `research/scoped-coordination.md`, whose "6 to 7 link round trips, or about 2 s" repeats the doubled two-party figure.

## How to choose the constant

The two-party figure alone is not enough. A default strand's agreement group has four machines and a cadre's control group up to sixteen, and Optimystic's own bench counts 6 rounds in a group of four or eight where a group of two has 3. `commitBudgetMs` bounds a commit in both kinds of group. So:

1. Take the slowest **uncontended** insert in link round trips over all valid runs of both scenarios: the two-party figure recorded on the constant, and the four-party `solo` arm of `strand-concurrent-writers-measure`. Add 15% and round up. That is the margin 20 had over 17.2, the figure it was last checked against.
2. Do not go below the 90th percentile of the two-party `burst` arm, in round trips, rounded up. A formation commit can meet another machine's write, and the budget should hold for the ordinary case of losing once.
3. The constant is the larger of the two. If it comes out within 2 of 20, keep 20 and record the measurement.
4. If no valid **times** exist for the four-party arm, keep 20 and leave the comment as it is. Counts of streams do not justify lowering a deadline.

An estimate, not a measurement, is about 14: two parties took 6 to 7 round trips where Optimystic counts 3 rounds, so 6 rounds should take 12 to 13, plus the margin. Treat a result far from that as something to explain before using it.

Heavier contention stays outside the budget on purpose. State that in the comment with the measured four-writer figures, because it is the case a reader would otherwise assume is covered.

The two-party figure rests on fewer quiet runs than intended: two of twelve, where five were asked for, because other repositories kept the machine busy (the comment on the constant has both ranges). Check that the two-party `solo` arm of the new scenario agrees with it. If it does not, or if `@optimystic/*` has moved, run `relay-round-trip-measure` again (`RELAY_RRT_MEASURE=1 RELAY_RRT_CONFIG=delayed RELAY_RRT_RUNS=1`, about three minutes each, one at a time), with the total CPU load sampled before and after each run. This matters only if a two-party figure decides the constant.

## What must keep holding

- **`provisionGraceMs` must contain the commit that spends the invitation.** If it does not, the joiner is told that formation timed out over an invitation that was in fact used. That is why the rule does not follow the two-party figure down to 8.
- **The ordering of the ladder** at every link speed is pinned by `strand-formation-deadlines.spec.ts`. It must pass without its assertions being loosened. Neither spec repeats a number derived from 20.
- **The approval hook's flat 10 s** must stay shorter than the work budget. The work budget is that same 10 s plus `(4 + C)L`, so it holds for any constant `C`.
- **Slow storage.** The measurements use memory storage and a commit on a phone also waits for the disk. If `C` at `L` = 100 ms leaves less than about 1 s for a commit (`C` below 10), record that as a `NOTE:` at `commitBudgetMs`.
- **Both roles derive the ladder from their own build**, so a new joiner with a shorter wait can meet an older responder with longer deadlines. The project keeps no backwards compatibility yet; mention it in the handoff and do nothing else.

No new test. The existing specs pin the arithmetic.

## Every place that repeats a derived figure

With `C` the constant, `L` the declared round trip, and the figures as they read today at `C` = 20 and `L` = 3,500 ms:

| Quantity | Formula | Now | At `C` = 14 |
| --- | --- | --- | --- |
| Commit | `C`L | 70 s | 49 s |
| Provisioning work | 10 s + (4 + `C`)L | 94 s | 73 s |
| Settle grace | (2 + `C`)L | 77 s | 56 s |
| Work plus grace | 10 s + (6 + 2`C`)L | 171 s | 129 s |
| Joiner's wait | 10 s + (13 + 2`C`)L | 195.5 s | 153.5 s |
| Responder's whole path | 10 s + (14 + 2`C`)L | 199 s | 157 s |
| Whole session | 14 s + (19 + 2`C`)L | 220.5 s | 178.5 s |

They appear in:

- `link-budget.ts`: the table at the top, the comment on the constant, the comment on `commitBudgetMs`
- `strand-formation-deadlines.ts`: the header's formulas (`20L`, `24L`, `22L`, `53L`, `59L`, `54L`), the paragraph "What this costs" (195.5 s, 220.5 s, "a little over three minutes") and its `L` = 100 example
- `strand-formation-protocol.ts`: 171 s, in the comment on `DEFAULT_MAX_CONCURRENT_SESSIONS` and in the one on `provisionTimeoutMs`
- `strand-formation-e2e.integration.ts`: 171 s and 195.5 s in the comment on `RESPONDER_PROVISION_MS`
- `docs/network/deadlines.md`: the count table and the sentence below it, the budget table, the formation bullet (220,500 and 195,500 ms), and the provisioning row of the table of cadre-core deadlines (171,000 ms, 94,000 + 77,000)
- `docs/strands/formation.md`: the deadline table

## TODO

- Read the four-party `solo` and two-party `burst` figures from the header of `strand-concurrent-writers-measure`
- Set the constant by the rule, and replace the part of its comment that says the four-party figure is missing
- If it changed, update every place above, then search again for the old totals
- Add the four-party figure to the latency bullet in `research/scoped-coordination.md`
- Build cadre-core, then run its `link-budget` and `strand-formation-deadlines` specs, the integration `strand-formation-e2e` scenario and `yarn lint`
