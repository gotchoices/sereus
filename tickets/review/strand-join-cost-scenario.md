description: A repeatable measurement now exists of what it costs a new person to join a shared space that already has many members. It needs a review, together with the figures taken with it.
architecture: docs/cadre/node.md#a-node-that-holds-no-strand-blocks
files: packages/integration-tests/src/scenarios/strand-join-cost-by-size.integration.ts, packages/integration-tests/src/harness/ws-byte-counter.ts, packages/integration-tests/src/harness/cpu-load.ts, packages/integration-tests/src/harness/block-read-tally.ts, packages/integration-tests/src/harness/stream-counter.ts, packages/integration-tests/src/harness/ws-latency.ts, packages/integration-tests/src/harness/index.ts, packages/integration-tests/src/scenarios/message-cost-accounting.integration.ts, docs/contributing/gates.md, docs/contributing/topology-coverage.md
----
# Review: the scenario that measures a strand join by strand size

`strand-join-cost-by-size.integration.ts` is an opt-in scenario (`JOIN_COST_MEASURE=1`). For each member count, kind of joiner and kind of storage it builds a founder, fills a closed strand by ordinary writes, joins one new party through the real handshake, and reports time, bytes, streams, blocks and disk use at six checkpoints. Its header describes the topology, the switches, what each figure means and the limits.

It was built in the same run as `debt-cost-of-joining-a-large-strand-unmeasured`, which depends on it, because the runner had been started with that ticket selected and this one not yet written. The results belong to that ticket.

## What differs from the ticket

- **Bytes per protocol.** `countOutboundStreams` now also meters each stream it counts (`StreamTally.takeBytes()`), so a checkpoint shows pushes, block reads and commits separately.
- **`harness/block-read-tally.ts` and `JOIN_COST_BREAKDOWN=1`** (not in the ticket). They name what the joiner read, by collection and by the cadre-core code that asked, and what the founder's store consists of. The attribution in the results rests on this.
- **`JOIN_COST_RUNS`** repeats each arm.
- **`message-cost-accounting`** had its own copy of the function that finds the caller of a block read. It now uses the shared `readCaller()`.
- **`ws-latency.ts`** exports `wsDataByteLength` and `WsSendData`, which the byte counter reuses.

## How to try it

```
JOIN_COST_MEASURE=1 JOIN_COST_MEMBERS=10 JOIN_COST_LATER_S=2 yarn workspace @serfab/integration-tests exec vitest run strand-join-cost-by-size
```

Four arms, under a minute. Expect a storing joiner to end with the founder's block count, a client with none, and the last line of each arm to be `RESULT`. A 100-member arm took about 25 s in memory and 80 s on files, and a 300-member one 2 to 5 minutes, on a busy machine.

## What was checked

- All twelve arms passed at 10, 100 and 300 members. With the switch off the file is collected and its tests are skipped.
- The other default users of the changed stream counter (`strand-read-cost-over-relay`, `strand-workload-on-a-phone-link`) pass, with their opt-in arms skipped. `message-cost-accounting` with `MESSAGE_COST_CASE=strand` still prints caller names; its other cases were not run.
- `yarn lint` and the package's `typecheck` pass.

**No test was added.** The scenario checks its own instruments: an arm fails if nothing was received, a connection was not dialed by the joiner, a client stored a block, a storing joiner stored none, or the full read came back short.

## Known gaps

- The byte counter reads WebSocket payload on the dialing side only. Bytes outside any counted stream are printed as "not in any counted stream" and were 1 to 3% of a join in the runs looked at; they are connection setup, multiplexer framing and encryption overhead, by inference and not by measurement.
- `block-read-tally.ts` replaces `NetworkTransactor.prototype.get`, so it depends on an Optimystic internal. It is installed only under `JOIN_COST_BREAKDOWN=1`.
- The `BUSY` mark uses two samples of 1.5 s, before and after. A burst of other work in the middle of a join is not seen.
