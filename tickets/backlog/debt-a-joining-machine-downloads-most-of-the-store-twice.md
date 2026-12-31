description: When a machine joins a shared space, it fetches the data it needs itself while a member's machine is sending it a full copy of everything. When the machines keep their data in files, most of it arrives twice.
architecture: docs/strands/first-sync.md#what-a-join-costs-as-the-strand-grows
files: packages/cadre-core/src/peer-join-backfill.ts (`runCatchUp`, what a push offers and what it skips), packages/cadre-core/src/strand-first-sync-gate.ts (`strandFirstSyncComplete`, the probe that fetches), docs/strands/first-sync.md ("Limits and accepted tradeoffs", the bullet on the push and the probe), packages/integration-tests/src/scenarios/strand-join-cost-by-size.integration.ts (the measurement)
difficulty: hard
tradeoffs: The join is correct either way and the machine has its data sooner because it does not wait, so a maintainer may accept a one-time double download per member; making the join wait for the push instead can stall it on a push that never arrives.
----
# A joining machine downloads most of the strand's store twice

A machine that stores a strand's blocks gets them by two routes when it joins. A member's machine **pushes** its whole store on contact (`peer-join-backfill.ts`). At the same time the joiner's **first-sync check** (`strand-first-sync-gate.ts`) reads one row of every table, and Optimystic fetches each block that read needs and the joiner does not yet hold. Neither route knows what the other has delivered: the push skips a block only when this machine pushed it before or the joiner signed its commit, and a block the joiner fetched by reading is neither.

`docs/strands/first-sync.md` already lists the race as a limit and says that neither remedy has been decided. What is new is its size.

## What was measured

`strand-join-cost-by-size`, 2026-12-24, one founder and one joiner on one machine over loopback. The scenario's header has every figure, the commits and the conditions. Bytes received by the joiner from the start of the join to the last reading, 10 to 30 s after its first write:

| Members | Stores | Total | Pushed | Fetched by its own reads | Runs |
|---|---|---|---|---|---|
| 100 | memory | 1.57 to 1.69 MB | 1.17 MB | 0.30 to 0.42 MB | 3 |
| 100 | files | 2.75 MB | 1.17 MB | 1.50 MB | 1 |
| 300 | memory | 4.20 MB | 3.05 MB | 1.08 MB | 1 |
| 300 | files | 7.50 MB | 3.68 MB | 3.70 MB | 1 |

- With files the push goes out more slowly, so the check gets to nearly every block first. Both machines used files, so the measurement does not say whether reading at the sender or saving at the receiver is the slow part.
- `JOIN_COST_BREAKDOWN=1` names the reader: `tableReadable < strandFirstSyncComplete < StrandFirstSyncGate.probeOnce` accounts for most of the blocks fetched before the strand was writable.
- **Eight further file runs at 100 members are left out.** In those the joiner sent its reads to the founder and did not use its own store, which is a separate fault upstream (`blocked/report-first-size-guess-sends-a-machines-reads-elsewhere`). They received 3.44 to 4.42 MB, so do not use them to judge a fix for this ticket. A run is affected when `B repo` lines appear under a storing arm.

A slow link was not measured. A phone's storage (LevelDB, IndexedDB) was not measured either.

## Expected behaviour

- A joining machine receives each block about once, whichever route brings it, on file storage as on memory storage.
- A joiner still becomes writable when the push is slow, refused or never arrives. The first-sync rule is unchanged: every `Strand` and `App` table has been read once before the machine may commit.

## Related

- `debt-first-sync-gate-leaves-index-trees-unfetched` concerns the same check and would make it fetch more. The two should be designed together.
- `block-holdings-probe` (complete) lets a machine ask the party's own machines which blocks they hold, over the control network. A joiner is usually another party, so it does not apply as it stands.
- Most of what is delivered twice is change history that Optimystic never summarizes (`blocked/report-untrimmed-change-log-makes-every-join-grow`). Fixing that makes both copies smaller and leaves this duplication in place.
