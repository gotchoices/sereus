description: A party's always-on machine never notices when someone writes to a shared database it holds, so it never wakes the party's sleeping phone even when push credentials are configured; have the machine detect those writes itself and act on them.
architecture: docs/strands/hibernation.md#server-fan-out
files: packages/cadre-core/src/push-fanout.ts, packages/cadre-core/src/cadre-node.ts (`notifyStrandActivity`, `recordStrandActivity`, the strand instance lifecycle), packages/cadre-core/src/strand-instance-manager.ts (`StrandInstance.lastActivity`), packages/cadre-core/src/strand-first-sync-gate.ts (uses the node's storage-wide change feed), packages/cadre-core/src/peer-join-backfill.ts (`subscribeStorageChanges`), packages/cadre-core/src/strand-database.ts (`watchTables`), ../optimystic/packages/quereus-plugin-optimystic/src/optimystic-adapter/collection-factory.ts (`setExternalCommitsListener`, read-only reference), docs/strands/hibernation.md, packages/cadre-cli/README.md, packages/cadre-host/README.md, packages/cadre-provider/README.md
----
# An always-on machine detects strand activity itself

Promoted from `backlog/later` on 2026-12-08 as part of the control database extensions work. A notifier package, a later step, will be the second consumer of the same signal.

## The gap

Today the push fan-out (`PushFanoutService`) runs only when something calls `CadreNode.notifyStrandActivity` or `recordStrandActivity`. Nothing in cadre-cli, cadre-host or cadre-provider calls either. All three accept FCM and APNs credentials and build the fan-out, and no wake is ever sent. A phone hibernated on request has no periodic check-in, so it stays down for a strand until the user opens the app. The package READMEs and docs/strands/hibernation.md ("Limits and accepted tradeoffs") state this and cite this ticket.

The ticket was parked because Optimystic exposed no "commit arrived" hook. That premise no longer holds:

- cadre-core already subscribes to a node's **storage-wide change feed**, which fires for every block that lands in this node's store whatever brought it (`subscribeStorageChanges` in `peer-join-backfill.ts`, the first-sync gate, `StrandWatcher`).
- Optimystic's Quereus plugin reports a **commit a tree adopted from another writer** (`CollectionFactory.setExternalCommitsListener`, called with the collection id and revision).
- `Database.watch` and `StrandDatabase.watchTables` fire on a commit this machine's storage applies (docs/cadre/control-convergence.md → "Table change subscriptions"; docs/strands/app-schema.md → "Change notifications").

An always-on machine stores the blocks of every strand its party takes part in, so it should be able to see activity locally without any upstream change. Confirm which source fits before designing on it, including for a **storage replica**: a strand the node runs with no app attached, which has no `App` schema.

## What is wanted

- **A detected activity signal.** When a commit by **another machine** lands in a strand this node stores, the node raises one internal event naming the strand. Commits this node made itself do not count.
- **Origin when it is cheap to know.** Say whether the commit came from one of this party's own machines or from another party. A transaction's stamp carries the originating strand peer id, and the party's own strand peer ids are in `CadreControl.StrandPeer`. The fan-out should not wake a phone for that phone's own write, and the later notifier sends only for another party's write.
- **The fan-out uses it.** It becomes a second trigger source for `PushFanoutService.notify` with its policy unchanged: participation gate, debounce, per-(peer, strand) cooldown, direct dial first and platform push as fallback. The explicit `notifyStrandActivity` call stays, and debounce merges a strand triggered both ways.
- **Others can subscribe.** Expose the signal so a later consumer can use it: the extension host in `always-on-nodes-load-extensions` and the background check-in (`feat-background-check-in-asks-own-cadre-what-changed`). A typed event on `CadreNode` is enough.
- **No speculative triggers.** It fires only on a real arrival of new data, never on a connection, a block catch-up re-push of revisions the node already had, or a read repair that changed nothing.
- **Hibernation interplay.** Decide whether a detected arrival on a strand this node has hibernated wakes it locally (the always-on programs run with the timers off today), and whether it counts as `recordStrandActivity` for the idle timer.

## Edge cases & interactions

- A multi-collection commit lands as several block events. One commit must give one signal per strand, or the debounce must absorb the burst.
- A block catch-up push to a machine that was offline: decide whether arriving old commits count as activity. Probably yes once, coalesced, because the phone did miss them.
- A strand whose instance is hibernated: its database is closed. Does the storage feed still fire? Is the feed per node or per strand node?
- Restart: the fan-out's state is in memory (debounce, cooldown). Make sure a restart does not fire for every block the store loads.
- A client node that stores no strand blocks (`roles.strandCohortMember: false`) cannot see arrivals this way. Say so.
- An open strand with heavy traffic: the cost of the per-block path, and the debounce keeping wakes bounded.

## Done means

- A cadre-cli node with push credentials sends a wake when another party writes to a shared strand, with no embedder code. Prove it with an integration scenario that observes the wake, over the control network at least, since platform push cannot run in tests.
- The limits in docs/strands/hibernation.md and the three package READMEs that cite this ticket are rewritten to match.
