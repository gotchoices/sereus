description: The waiting times for joining a shared space allow twenty back-and-forth messages for saving one record. New measurements show that this is about right once two people save at the same moment, so the figure stays, and its explanation now rests on correct numbers.
architecture: docs/network/deadlines.md
files: packages/cadre-core/src/link-budget.ts (the comment on `COMMIT_ROUND_TRIPS`, two sentences in the module doc), research/scoped-coordination.md ("What gain to expect", "Where this is filed"), docs/contributing/gates.md (one sentence), tickets/backlog/bug-relay-measurement-joiner-crosses-the-delayed-link.md (one bullet)
difficulty: easy
----

# `COMMIT_ROUND_TRIPS` stays 20, now for a measured reason

## The decision

The constant did not change, so no deadline, total or behaviour changed. Every place that repeats a derived figure (171 s, 195.5 s, 220.5 s and the rest) is still right and was left alone.

This follows the recommendation in the implement ticket, not its original rule. That rule, taken literally, gives 24, because the 90th percentile of a two-party burst of eight inserts is simply its worst insert.

- An uncontended insert takes at most 3.9 link round trips with two parties and 8.0 with four, in the quiet runs.
- An insert refused once and saved at its second try takes 8.8 to 11.4 with two parties and 16.8 to 23.9 with four.
- Of the 28 four-party inserts saved at the second try, a budget of 20 contains 20, and the settle grace (22 round trips) contains 27. At 12 neither contains any. Both counts were recomputed here from `tickets/.logs/strand-concurrent-writers.n4*.log`.

The settle grace decides it: if it is too short for the commit that spends an invitation, the joiner is told that formation timed out over an invitation that was used.

## What was edited

- **The comment on `COMMIT_ROUND_TRIPS`**: the doubled two-party figure (6.8) and "four parties: not measured" are gone. It now has both sizes, why 20 and not 12 or 24, and what the budget does not cover. It points to the scenario's header for the full results.
- **`research/scoped-coordination.md`**: about 4 and 8 round trips, 1.1 s and 2.3 s, instead of "6 to 7, or about 2 s".
- **`docs/contributing/gates.md`**: says which measurement the commit count comes from.
- **The backlog bug on `relay-round-trip-measure`**: it pointed at the figure that has now been removed.

## Validation

- cadre-core builds; its `link-budget` and `strand-formation-deadlines` specs pass (10 tests).
- The integration scenario `strand-formation-e2e` passes (22 tests).
- `yarn lint` passes, document check included.
- No test was added: the ticket asked for none, and only comments and documents changed.

## Known gaps

- **Few quiet runs.** The four-party 8.0 rests on one quiet run of 16 inserts. The second-try figures use every run, most on a busy machine, so they are more likely too high than too low.
- **One insert in 28 outlasts the settle grace** (7,165 ms, 23.9 round trips). This is accepted: covering it needs 24, which adds 28 s to the wait of a joiner whose responder hangs.
- **How often a formation commit meets another machine's write is not measured.** If it proves very rare, 12 becomes defensible.
- **A commit in a group of more than four was not measured over a real network.** A control group has up to sixteen machines. The comment cites Optimystic's bench for a group of eight; that count was carried over from the earlier comment and not checked again.
- The measurements were not run again. `@optimystic/*` is still at `2d75fd2d`, the commit they were taken on.
