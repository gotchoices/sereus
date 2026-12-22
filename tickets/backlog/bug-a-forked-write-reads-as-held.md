description: If two of a user's machines change the same settings while they cannot reach each other, the app can later say those changes are safe on the other machine when the other machine actually kept its own version, so closing or losing the device loses them.
architecture: docs/cadre/action-progress.md#milestones
files: packages/cadre-core/src/action-progress-store.ts (`AwaitedBlock`), packages/cadre-core/src/action-progress.ts (`blocksHeld`), packages/cadre-core/src/block-holdings-protocol.ts (`BlockAtRev`, `decideHoldings`), packages/cadre-core/src/block-holdings-prober.ts (`missingFrom`, `committedBlocks`), packages/cadre-core/src/control-write-progress.ts (`blocksReached`, `commitHeld`), ../optimystic/packages/db-p2p/src/cluster/block-transfer-service.ts (`handlePush`, read-only from here), docs/cadre/action-progress.md, docs/cadre/control-convergence.md
repro: static
severity: wrong-result
likelihood: unusual
tradeoffs: It needs two machines to write the same settings table while apart, which already breaks later writes to that table and waits on Optimystic to heal (`forked-control-collection-sync-livelocks`), so a maintainer may prefer to fix the split itself rather than report it accurately.
----

# A write the other machine does not have is reported as held

## Background

The control database stores a party's settings as blocks. Each commit of a block gives it the next revision number, and records the id of the action (the transaction) that made it. When two machines each commit the same block while apart, both take it to the same revision number with different content. This is a fork, and nothing heals it today (`docs/cadre/control-convergence.md` → "Writes made while alone").

An action's `held` milestone promises that every block the action wrote is on at least one other machine of the cadre. An app reads it to say "safe to close".

## The defect

An awaited block is `{ scope, blockId, rev }`, with no action id, and everything that settles one compares revision numbers only. With machine A holding revision 5 of a block from action X, and machine B holding revision 5 from action Y, A's write is settled as held although B never took it. There are two ways this happens:

- **Optimystic's announcement.** A pushes the block to B. B already has revision 5, so `StorageRepo.saveReplicatedBlock` stores nothing, but `BlockTransferService.handlePush` still lists the block as accepted. A's record of missing copies is cleared, and A gets `onBlockDurabilityReached` for revision 5. The event's `actionId` is A's own, so A cannot tell. `ControlWriteProgress.blocksReached` then settles the block.
- **Asking the other machines.** `decideHoldings` answers from `getMetadata(blockId).latest.rev >= rev`.

Found by reading both repositories. To confirm it: start two authorized machines, separate them, write a row of the same control table on each, reconnect them, and read `control-writes` on each beside what the other's raw storage holds for the block.

## Expected

An action does not reach `held` on the strength of a block whose content at the awaited revision came from a different action. It stays at `local`. Whether the record should also name the fork as a reason is open.

## Known constraints

- **Fixing only one of the two paths changes little.** The announcement normally arrives first, when the machines reconnect.
- **The schema catalog always differs.** Each machine commits its own copy of the control schema's catalog alone at its first start (`docs/cadre/control-schema.md` → "Every machine migrates its own catalog"), so those blocks have equal revisions and different action ids on healthy machines. The prober's question about the whole control store covers them, and would never complete if it compared action ids without leaving the catalog out.
- **A machine that skipped the awaited revision** has a later one and no record of the awaited one (`IRawStorage.getRevision` is undefined). That is the ordinary result of a push and must still count as held. Optimystic's `BlockStorage.lineageOf` makes this distinction.
- `handlePush` accepting a block it did not store is Optimystic's to change. From this repository, the announcement can only be checked by asking the machine.
