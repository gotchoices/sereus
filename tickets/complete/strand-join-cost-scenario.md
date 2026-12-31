description: A repeatable measurement now exists of what it costs a new person to join a shared space that already has many members, and it has been reviewed.
architecture: docs/cadre/node.md#a-node-that-holds-no-strand-blocks
files: packages/integration-tests/src/scenarios/strand-join-cost-by-size.integration.ts, packages/integration-tests/src/harness/ws-byte-counter.ts, packages/integration-tests/src/harness/cpu-load.ts, packages/integration-tests/src/harness/block-read-tally.ts, packages/integration-tests/src/harness/stream-counter.ts, packages/integration-tests/src/harness/ws-latency.ts, packages/integration-tests/src/scenarios/message-cost-accounting.integration.ts, docs/contributing/gates.md, docs/contributing/topology-coverage.md
----
# The scenario that measures a strand join by strand size

`strand-join-cost-by-size.integration.ts` is an opt-in scenario (`JOIN_COST_MEASURE=1`). For each member count, kind of joiner and kind of storage it builds a founder, fills a closed strand by ordinary writes, joins one new party through the real handshake, and reports time, bytes, streams, blocks and disk use at six checkpoints. Its header describes the topology, the switches, what each figure means, the limits and the results.

The code landed in `ticket(implement): debt-cost-of-joining-a-large-strand-unmeasured`, the ticket that asked for the figures. That ticket's own review covered the figures and the `docs/strands/first-sync.md` text drawn from them. This one covered the instruments.

```
JOIN_COST_MEASURE=1 JOIN_COST_MEMBERS=10 JOIN_COST_LATER_S=2 yarn workspace @serfab/integration-tests exec vitest run strand-join-cost-by-size
```

Four arms, one to two minutes depending on how busy the machine is.

## Review findings

**Checked.** The scenario and all harness changes were read in full, with the docs they touch. The 10-member arms were run with `JOIN_COST_BREAKDOWN=1`: all four before the edits below, the two memory arms again after them. `strand-read-cost-over-relay` and `strand-workload-on-a-phone-link` (the default users of the shared stream counter) pass, with their opt-in arms skipped. The opt-in scenarios are collected and skipped with their switches off. `yarn lint` and the package's `typecheck` pass. The 100- and 300-member arms and `message-cost-accounting` were not run again.

**Fixed here (minor).**

- The progress line of the last wait printed the time before the wait it had just finished ("0 of 30 s" after 30 s). It now prints the time waited.
- Protocol names printed as `db-p2p/sync` and `db-p2p/block-transfer`, while the header and a comment call them `sync` and `block-transfer`. The code now prints what the header says.
- `tallyBlockReads` names the reading node through a private Optimystic field. Had that field been renamed, the breakdown would have reported zero reads without any error. `take()` now throws when a read could not be assigned to a node.
- `WsByteCount.sockets` had no reader and was removed.
- The stream counter's header and `docs/contributing/gates.md` did not say that it now counts bytes, and `gates.md` did not mention the new byte counter.

**Figures compared with the header's table.** The client arms gave the same bytes as the table (0.55 MB at writable, 0.80 at first write, 0.85 later). The storing memory arms fell inside its ranges up to the first write. The one storing file run received 0.79 MB by its first write, above the table's 0.66-0.73, on a busy machine; its other two figures fit. The table was left as the record of its own runs.

**Correction to the handoff.** Bytes outside any counted stream were given as 1 to 3% of a join. For a client in a 10-member strand they are 4 to 5%. In the windows with only block reads they come to about 320 bytes per stream opened, which supports the handoff's inference that they are protocol negotiation and framing.

**Major findings: none**, so no ticket was filed. No instrument was found to report a wrong count.

**Tripwires: none added.** The handoff's known gaps (dialing side only, the replaced Optimystic method, load sampled only before and after) are stated in the headers of the files concerned.

**Tests: none added or cut.** The scenario is a measurement and checks its own instruments: an arm fails if nothing was received, the founder opened a connection to the joiner, a client stored a block, a storing joiner stored none, or the full read came back short.

**Still open.** Times are missing for every arm but one, as the scenario's header says, because the machine was busy. This review took no times either.
