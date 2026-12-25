description: We assume saving one record over a slow phone connection takes about twenty back-and-forth messages. A first look suggests it is now nearer seven for two people. Measure it properly, and lower the figure the waiting times are built on by as much as the measurements allow.
prereq: strand-concurrent-writers-measured
architecture: docs/network/deadlines.md
files: packages/cadre-core/src/link-budget.ts (`COMMIT_ROUND_TRIPS`, its comment, the table at the top of the file, `commitBudgetMs`), packages/cadre-core/src/strand-formation-deadlines.ts (the header's formulas and totals), packages/cadre-core/test/link-budget.spec.ts, packages/cadre-core/test/strand-formation-deadlines.spec.ts, packages/integration-tests/src/scenarios/relay-round-trip-measure.integration.ts (run it, do not change it), packages/integration-tests/src/scenarios/strand-formation-e2e.integration.ts (a comment quoting 195.5 s), docs/network/deadlines.md, docs/strands/formation.md, research/scoped-coordination.md
difficulty: medium
----

# Re-measure what one strand write costs, and set `COMMIT_ROUND_TRIPS` from it

## Why

`COMMIT_ROUND_TRIPS` is 20: how many link round trips one Optimystic commit is given. It was last measured on Optimystic 1.8.0, at most 17.2 for one strand insert. The linked release is 1.36.0. A figure that is too high makes failures slow to report, and it is the baseline for deciding whether a cheaper kind of write is worth building ([research/scoped-coordination.md](../../research/scoped-coordination.md)).

## What is known already

The plan stage ran `RELAY_RRT_MEASURE=1 RELAY_RRT_CONFIG=delayed` once, on 2026-12-24, with Optimystic linked at `2d75fd2d` and Quereus 6.4.0. All six inserts succeeded: the founder 1,906 to 1,952 ms and the joiner 1,927 to 1,981 ms on a 300 ms link, so at most 6.6 round trips. Each insert opened 3 `/cluster` streams where 1.8.0 opened 4. **These times are provisional.** Five samples of machine load just before the run read 25, 34, 36, 71 and 87%, and none was taken after it. Do not record them as the measurement.

## What to measure

Run the `delayed` configuration, unchanged, in at least five separate runs (`RELAY_RRT_RUNS=1`, separate commands: how roles fall at start-up is fixed for a run). One run is about 100 s, and a minute more to load.

Runners of other repositories share this machine and at times hold the CPU at 100%, which makes timings worthless. For every timed run, sample the total CPU load just before and just after, and record it with the result. Do not use a time from a run that began or ended with the machine busy with other work; repeat it. Counts (round trips, messages, bytes, commits) are less sensitive, so report those even when no quiet window appears, and say which times are missing. Do not stop another repository's runner. Record the Optimystic and Quereus commits the linked builds came from. Do not run timed runs side by side.

The scenario does not sample load itself, and its header asks that what it measures not change, so sample from outside: a few lines of Node using `os.cpus()`, as `harness/cpu-load.ts` does, before and after each command.

If the stale-build guard refuses a sibling's build, stop and record it; do not build the sibling.

## How to choose the constant

The two-party figure alone is not enough. A default strand's agreement group has four machines and a cadre's control group up to sixteen, and Optimystic's own bench counts twice as many rounds in a group of four or eight (6) as in a group of two (3). `commitBudgetMs` bounds a commit in both kinds of group. So:

1. Take the slowest **uncontended** insert in round trips over all valid runs of both scenarios: `delayed` here, and the `solo` arm with four parties from `strand-concurrent-writers-measured`. Add 15% and round up. That is the margin today's 20 has over 17.2.
2. Do not go below the 90th percentile of the two-party `burst` arm, in round trips, rounded up. A formation commit can meet another machine's write, and the budget should hold for the ordinary case of losing once.
3. The constant is the larger of the two. If it comes out within 2 of the present 20, keep 20 and record the measurement.
4. If no valid **times** could be had for the four-party arm, keep 20, record what was measured, and say in the comment what is missing. Counts of streams do not justify lowering a deadline.

My estimate is about 14, and it is not measured: two parties took about 6.6 round trips where Optimystic counts 3 rounds, a group of four has 6 rounds, so about 12 to 13 plus the margin. Treat a result far from that as something to explain before using it.

Heavier contention stays outside the budget, on purpose. State that in the comment with the measured four-writer figures, because it is the case a reader would otherwise assume is covered.

## What depends on it

`commitBudgetMs` has one user, `formationDeadlines`: the commit is a term in `provisionWorkMs` (once) and `provisionGraceMs` (once), so `initiatorAwaitResponseMs` and `sessionMs` contain it twice. At the default link of 3,500 ms, each round trip removed shortens the joiner's longest wait by 7 s.

The risk in lowering it is specific. `provisionGraceMs` must contain the commit that spends the invitation. If it does not, the joiner is told that formation timed out over an invitation that was in fact used. That is why the rule above does not follow the two-party figure down to 8.

Both roles derive the ladder from their own build, so a new joiner with a shorter wait can meet an older responder with longer deadlines. The project keeps no backwards compatibility yet, so this needs a line in the handoff and nothing else.

## Edge cases & interactions

- **Ordering of the ladder** at every link speed: pinned by `strand-formation-deadlines.spec.ts`. It must pass without its assertions being loosened. Where a spec repeats a number derived from 20, derive it from the constant.
- **The default approval timeout is flat (10 s).** With a smaller commit term, check that the work budget still outlasts it on a fast link (the header's example is `L` = 100). The spec's ordering test covers this; read the numbers too.
- **Configured session timeouts**: `provisionCeilingMs` and `splitProvisionBudget` clamp against these derived values. Check by reading that nothing assumed the old size.
- **Slow storage.** The measurement uses memory storage, and a commit on a phone also waits for the disk. The budget is link time only; the comment should say so. At the default link the remaining slack is large; at a declared 100 ms it is not. If the constant at `L` = 100 leaves less than about 1 s for a commit, record that as a `NOTE:` at `commitBudgetMs`.
- **An insert that failed during `delayed`** is part of the result. Report it; do not repeat the run to hide it.
- **Other numbers in `link-budget.ts`** (relay dial, negotiation) are not re-measured here. Leave them.

No new test. The existing specs pin the arithmetic.

## TODO

- Run `delayed` five times or more with load samples around each
- Read the four-party `solo` and two-party `burst` figures from the header of `strand-concurrent-writers-measure`
- Rewrite the comment on `COMMIT_ROUND_TRIPS`: replace the two old measurements with this one (date, commits, load, ranges for founder and joiner, the four-party figure, why the constant is what it is). Keep the instruction to measure again when `@optimystic/*` is bumped, and name both scenarios
- Set the constant by the rule above
- If it changed, update every place that repeats a derived figure: the table and the prose in `link-budget.ts` (`20`, `70 000 ms`), the header of `strand-formation-deadlines.ts` (`20L`, `24L`, `22L`, `53L`, `59L`, `54L`, `195.5 s`, `220.5 s`, and the `L = 100` example), `docs/network/deadlines.md` (the count table, the budget table and the formation bullet), `docs/strands/formation.md` (the deadline table), and the comment in `strand-formation-e2e.integration.ts`. Search again for the old totals afterwards
- Correct the latency bullet in `research/scoped-coordination.md` ("Sereus last recorded up to 17 to 20 link round trips")
- Run cadre-core's `link-budget` and `strand-formation-deadlines` specs, the integration `strand-formation-e2e` scenario, and `yarn lint`. They do not depend on each other, so start them in one command, but not while a timed run is going
