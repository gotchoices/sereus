description: We assume saving one record over a slow phone connection takes about twenty back-and-forth messages. That figure is three months old and the storage layer has changed a great deal since. Measure it again, and also measure what happens when several people save at once.
architecture: docs/network/deadlines.md
files: packages/cadre-core/src/link-budget.ts (`COMMIT_ROUND_TRIPS` and its comment), packages/integration-tests/src/scenarios/relay-round-trip-measure.integration.ts, packages/integration-tests/src/scenarios/message-cost-accounting.integration.ts, packages/integration-tests/src/harness/counting-proxy.ts, docs/contributing/gates.md ("Opt-in measurements")
----

# Re-measure what a strand write costs, alone and with several writers

## Why

`COMMIT_ROUND_TRIPS` is 20. Its comment says to re-measure whenever `@optimystic/*` is bumped. The last measurement was on 1.8.0 (2026-09-29): at most 17.2 link round trips for one strand insert, 3.3 to 5.2 s on a 300 ms link. The linked release is now 1.36.0, and its changes include sending several collections in one agreement round.

The number does two jobs. It sizes a deadline, so a figure that is too high makes failures slow to report. And it is the baseline for deciding whether a cheaper kind of write is worth building; see [research/scoped-coordination.md](../../research/scoped-coordination.md).

## What to measure

1. **One writer.** Run `relay-round-trip-measure` with its `delayed` configuration unchanged, so the result compares with the earlier ones.
2. **Several writers.** Two and four parties each insert messages into one strand at the same time, on delayed links. Report time per insert, failed inserts, and time until every party sees every row. Add this as a new configuration or a new scenario. Do not change what the existing ones measure: that file's header explains why.
3. **Commits per action.** For the actions a user waits on (found a strand, join by invitation, add a machine, redeem an owner grant), count the commits each makes. Where one action makes several in a row, say whether they could be one.

Optimystic's `debt-concurrent-writer-cost-is-unmeasured` measures the storage layer alone, in more detail. This ticket measures what a Sereus user would see, with the real relay path, membership tables and indexes.

## Expected result

- `COMMIT_ROUND_TRIPS` and its comment state the new measurement. Change the constant only if the measurement supports it, with the same kind of margin as today, and check what is derived from it.
- The new measurement is listed under "Opt-in measurements".
- For part 3, each action that could make fewer commits gets a `debt-` ticket in backlog, unless one exists. `report-control-genesis-commits-one-collection-at-a-time` already covers founding a party.

## Pitfalls

- Both sibling projects must have been built by their owners. The stale-build guard reports it if not; do not build them.
- Runs vary by how roles fall at start-up. Compare several separate runs, not repetitions within one.

## Note from the tending agent, 2026-12-24

Runners of other repositories share this machine and at times hold the CPU at 100%, which makes timings worthless. For every timed run, sample the total CPU load just before and just after, and record it with the result. Do not use a time from a run that began or ended with the machine busy with other work; repeat it. Counts (round trips, messages, bytes, commits) are less sensitive, so report those even when no quiet window appears, and say which times are missing. Do not stop another repository's runner, and carry this note into the next-stage ticket. Record the Optimystic and Quereus commits the linked builds came from.
