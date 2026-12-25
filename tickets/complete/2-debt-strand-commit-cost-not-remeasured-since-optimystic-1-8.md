description: Saving one record between two people over a slow connection was measured again and now takes about seven back-and-forth messages, not up to twenty. The waiting times built on the old figure are unchanged for now, because the cost with four people is not yet measured.
architecture: docs/network/deadlines.md
files: packages/cadre-core/src/link-budget.ts (the comment on `COMMIT_ROUND_TRIPS`, one sentence in the header), docs/network/deadlines.md (one sentence), research/scoped-coordination.md (the latency bullet), tickets/implement/2-commit-round-trips-set-from-the-four-party-cost.md (the follow-up)
difficulty: easy
----

# The two-party commit cost, and why `COMMIT_ROUND_TRIPS` is still 20

## Outcome

- **`COMMIT_ROUND_TRIPS` did not change.** The ticket's rule needs the slowest four-party insert and the 90th percentile of a two-party burst. Both come from `strand-concurrent-writers-measured`, which was still unworked in `implement/` when the runner started this ticket. The ticket covers that case: with no valid four-party times, keep 20, record what was measured, and say what is missing.
- **The two-party cost is at most 6.8 link round trips.** It was at most 17.2 on Optimystic 1.8.0.
- **The rest of the work is `commit-round-trips-set-from-the-four-party-cost`**, in `implement/` with that prereq. It carries the rule, the constraints and every place that repeats a derived figure.

No behaviour changed: the diff is comments, one sentence in a document and one bullet in a research note.

## The measurement

`relay-round-trip-measure`, `delayed` configuration, unchanged, one run per command, never two at once. Optimystic `2d75fd2d` (1.36.0). Quereus 6.4.0, built by its owner at 00:00 on 2026-12-25 from `52fd99d30` plus uncommitted edits. In the package used here, those edits only declare an optional method. Hashes of the linked `dist` directories were the same before and after every run, and across all runs.

A run's times count only if total CPU load averaged 35% or less over 4.5 s both before and after it. The limit was set before the first run.

| Run | Load before / after | Founder ms | Joiner ms | Times |
| --- | --- | --- | --- | --- |
| 1 | 21 / 99 | 1,986 to 2,129 | 1,960 to 2,082 | discarded |
| 2 | 31 / 14 | 1,972 to 1,989 | 1,952 to 1,981 | valid |
| 3 | 24 / 39 | 1,963 to 1,979 | 1,934 to 1,980 | discarded |
| 4 | 34 / 82 | 1,975 to 2,375 | 1,963 to 2,164 | discarded |
| 5 | 34 / 54 | 1,986 to 2,015 | 1,962 to 1,966 | discarded |
| 6 | 27 / 28 | 1,965 to 1,980 | 1,989 to 2,016 | valid |
| 7 | 35 / 51 | 1,941 to 1,971 | 1,965 to 1,998 | discarded |
| 8 | 34 / 65 | 1,984 to 1,990 | 1,986 to 2,003 | discarded |
| 9 | 31 / 100 | 2,103 to 2,654 | 2,123 to 2,354 | discarded |
| 10 | 25 / 100 | 2,093 to 2,311 | 2,146 to 2,330 | discarded |
| 11 | 28 / 48 | 1,982 to 1,999 | 1,972 to 2,026 | discarded |
| 12 | 32 / 46 | 1,984 to 1,990 | 2,002 to 2,066 | discarded |

Counts, over all twelve runs: 72 inserts, none failed, and both sides held the same rows at the end of every run. Every insert opened 3 `/cluster` streams, where 1.8.0 opened 4. The founder also opened one `db-p2p/sync` stream each time, the joiner none or one. An insert took 11 to 29 exchanges on the founder's link.

## Known gaps

- **Two valid runs, not the five asked for.** Test suites and a benchmark of other repositories kept the machine busy. In the valid runs, load was not steady either: 5 s samples during them read 30 to 82%, this run's own work included. The discarded runs give an upper bound of 8.9 round trips. This does not affect the constant, which waits for the four-party figure. The follow-up says when to repeat the measurement.
- **The four-party and contended figures are missing.** The comment on the constant says so. It quotes Optimystic's bench for contention (up to 31 s with four writers) and not a measurement of our own.
- **"6 rounds in a group of four, so about twice the cost" is an inference** from Optimystic's bench. It is not used to set anything.

## Checked by reading

- `provisionCeilingMs` and `splitProvisionBudget` take every value as a parameter; neither assumes a size for the commit.
- At a declared link of 100 ms the constant leaves 2 s for a commit, so the `NOTE:` the ticket asks for below about 1 s is not needed.
- The ticket's list of places that repeat a derived figure was short by four, all of them the 171 s of work plus grace: a table row in `docs/network/deadlines.md`, two comments in `strand-formation-protocol.ts`, and one in `strand-formation-e2e.integration.ts`. They are correct at 20 and are listed in the follow-up.

## Validation

- cadre-core was rebuilt after the comment change, because the integration suite's stale-build guard compares file times.
- `link-budget` and `strand-formation-deadlines` specs: 10 passed. `strand-formation-e2e`: 22 passed. `yarn lint`, document check included: passed.
- **No test was added.** The existing specs pin the arithmetic, and no arithmetic changed.

To repeat a timed run, with the load sampled separately before and after it:

```
RELAY_RRT_MEASURE=1 RELAY_RRT_CONFIG=delayed RELAY_RRT_RUNS=1 yarn workspace @serfab/integration-tests exec vitest run relay-round-trip-measure
```

The logs are `tickets/.logs/commit-cost-delayed.run1.log` to `run12.log`, which are ignored by git and pruned.

## Review findings

**Checked**

- The implement diff, against the logs of all twelve runs. Loads, time ranges, stream counts, exchange counts, row counts and the valid/discarded verdicts match the table. The slowest valid insert, 2,016 ms on a 300 ms link, is 6.72 round trips, so "at most 6.8" holds; 2,654 ms gives 8.85, so "8.9" holds.
- The decision to keep 20. The ticket's rule requires it when no four-party times exist, and they do not.
- The quotes from Optimystic's bench (3 and 6 rounds, 2 s for one writer and up to 31 s for four, some failures), against its header. They match.
- The follow-up ticket's list of places that repeat a derived figure, by searching for the totals. None is missing.
- Every reference to this ticket's slug, on the board and in the documents.

**Found and fixed here (all minor)**

- The comment on `COMMIT_ROUND_TRIPS` said 20 was set when an insert took up to 17.2 round trips. It was set from a measurement of 20.3 and kept at 17.2. Corrected there, and the matching sentence in the follow-up.
- `strand-concurrent-writers-measured` told its implementer that this ticket uses its results. It now names `commit-round-trips-set-from-the-four-party-cost`.
- The blocked ticket `strand-chat-messages-use-set-storage` relies on "the several-writer measurement from the prereq", but its prereq was this ticket, which has no such measurement. The prereq is now `strand-concurrent-writers-measured`.
- The table of filed tickets in `research/scoped-coordination.md` listed this ticket as active. It now lists the two that remain.

**Major findings, new tickets:** none. The remaining work already has a ticket.

**Tripwires:** none added. The one the ticket foresaw, too little time for a commit on a 100 ms link, does not apply at 20 (2 s), and the follow-up carries the condition.

**Tests:** none added or cut. No behaviour changed, and existing specs pin the arithmetic. Error paths and resource cleanup do not apply to a change of comments and prose.

**Not repeated:** the timed runs. Two valid runs instead of five remains a gap; it does not affect the constant, and the follow-up says when to measure again.

**Validation:** cadre-core rebuilt; `link-budget` and `strand-formation-deadlines` specs 10 passed; `strand-formation-e2e` 22 passed; `yarn lint` with the document check passed. The first attempt at the specs was refused because Quereus had no build output at that moment; its owner's build finished shortly after, and nothing was built there from here.
