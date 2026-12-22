description: When someone adds a machine to their network, by scanning it or by handing it a setup code, tell the app when that machine has actually received the network's settings, even if it applies the setup code hours later and the app restarted in between.
prereq: invitation-reported-as-an-action
architecture: docs/cadre/action-progress.md
files: packages/cadre-core/src/cadre-node.ts (`claimNode`, `catchUpClaimedNode`, `pushControlDatabaseToClaimedNode`, `addDrone`, `addPhoneWithRelay`, machine removal paths, `identifiedControlPeers`), packages/cadre-core/src/seed-bootstrap.ts (`addDrone`, `addPhoneWithRelay`), packages/cadre-core/src/peer-join-backfill.ts (`forceCatchUpPeer`, `scheduleConnectedPeers`, `PeerJoinBackfillResult`, the per-peer run outcome), packages/cadre-core/src/types.ts (`ClaimNodeResult`, `DroneInitResult`), packages/cadre-cli/src/server/admin-server.ts, packages/cadre-client/src/sereus/client.ts (`claimNode`, the add-machine flow), docs/cadre/membership.md, docs/cadre/action-progress.md
----

# Adding a machine, reported as an action

This merges `debt-a-machine-added-by-seed-is-never-known-to-hold-the-control-database`.

**The problem.** A newly added machine needs the control database's genesis blocks. Until this repository's catch-up push (`peer-join-backfill.ts`) runs, those blocks have one holder: the machine that founded the cadre. If that machine goes, the newcomer cannot write anything until it returns.
- **Claim:** `claimNode` waits for the push for up to 60 s and reports the result. After a timeout, nothing follows up.
- **Seed paths** (`addDrone`, `addPhoneWithRelay`): these return a setup code and finish. The newcomer applies it whenever it likes, so there is no moment to wait on.

## The action

`machine-added:<peerId>`, target `held`. For this kind, `held` means **the new machine holds the control database**. It begins in `claimNode`, `addDrone` and `addPhoneWithRelay` after the `CadrePeer` row is written. Pass the action id through `execWrite`'s `actionId` for that write, so `local` comes from its commit.

It reaches `held` on either signal:
- **The catch-up push finished cleanly.** A `'whole'` catch-up run to that peer ends with nothing outstanding: `rejected`, `uncommitted`, `unmaterialized`, `capped`, `oversized` and `denied` all empty or zero. Give `PeerJoinBackfill` a run-outcome listener, `onPeerCaughtUp(peerId, result)`, called for every run, scheduled or forced, so seed-path machines are covered when they connect on their own.
- **A holdings probe says so.** Ask the newcomer, through `block-holdings-probe`'s asker, for the genesis block set from `invitation-reported-as-an-action`'s `holdsControlGenesis` work. All held settles it. Do this at node start for unfinished `machine-added` actions, and when that peer identifies. This covers a push that ran while this device was stopped, done by another machine of the cadre.

**Gaps:**
- `never-connected`: the peer has not identified since the action began.
- `catch-up-incomplete` with `cause`: reuse `ClaimNodeResult.incomplete`'s values.
- `pursuing` is true while the peer is identified or a dial target is retained; false otherwise.

`ActionGap` gains `{ gap: 'never-connected'; peerId }` and `{ gap: 'catch-up-incomplete'; peerId; cause }`.

**Abandon** with reason `machine-removed` when the peer's `CadrePeer` row is removed by any path.

**Expire** with reason `seed-unused` 7 days after a seed-path action began if the peer never identified. This matches the retention window for terminal records, so the stored set does not grow with seeds nobody applied.

## Claim

`claimNode`'s own wait stays: a claim is an interactive flow, and its 60 s result is still useful. It feeds the action: a successful wait reaches `held`, and a timed-out wait leaves gaps from its `incomplete`. The action then keeps going through the two signals above.

`ClaimNodeResult` gains `actionId`. `DroneInitResult` gains `actionId`.

**cadre-client:** `client.claimNode` returns `CadreResult<{ actionId; holdsControlDatabase }>` instead of void, and its add-machine (seed) flow returns the `actionId`. An app then shows the machine's progress with `actionProgressStore`.

## Edge cases & interactions

- **The newcomer applies the seed while the adder is stopped, and another cadre machine's push catches it up.** The adder learns from the holdings probe at its next start. That is the reason for that signal.
- **A run that ends with only `alreadyHeld` blocks** (the newcomer had everything). Clean, so `held`.
- **The same peer added twice** (seed re-issued). The id is deterministic, so it is one action. Re-begin refreshes the expiry clock. Verify that `begin` on a terminal `expired` record starts it again rather than returning the stale record. This differs from the default idempotence and applies to this kind only.
- **`addPhoneWithRelay` peers reachable only through a relay.** Identification may take long. The action remains `pursuing` while the dial target is retained. Accurate.
- **The cadre-cli admin server adds a drone.** It returns the seed as today. Expose `actionId` in its response if the route returns JSON; check `admin-server.ts`.
- **Removal racing a run in flight.** The abandon wins. A later `onPeerCaughtUp` for a terminal action is ignored.
- **A catch-up run can overrun the claim's 60 s budget** (`backlog/bug-claim-wait-runs-past-its-budget`). That is the claim's problem, not this action's. The action only listens to run outcomes, so do not add a deadline to the push path here.

## Tests

One integration scenario:
- `addDrone` on A while A stays up;
- B applies the seed 30 s later and the action reaches `held` through the push;
- then A restarts before B connects for a second added machine C, whose seed C applies while A is down and the push comes from a third machine;
- A's action for C reaches `held` through the holdings probe after A restarts.

Add it to the topology coverage map. No unit test for the listener.

## Docs

`docs/cadre/membership.md` → "### Adding a machine by seed" and "### Reconnecting after the restart": replace the "nothing follows up" description with a link to `docs/cadre/action-progress.md` → "## Adding a machine", which this ticket writes.

## TODO

- Begin the action at the three entry points, with attribution of the `CadrePeer` write.
- The `onPeerCaughtUp` listener in `PeerJoinBackfill`; the probe signal at start and on identify.
- Gaps, `pursuing`, abandon on removal, expiry of unused seeds, re-begin of expired records.
- `actionId` on `ClaimNodeResult` and `DroneInitResult`; the admin-server response.
- Integration scenario plus the coverage-map entry; docs; lint, build, tests.

## Note from `action-progress-model-and-store`

`begin` returns an ended record as it is, and `abandon` ignores one that has ended. So a machine that reached `held`, was removed, and is added again within the 7 days a record is kept would read `finished` and `held` at once, although it may hold nothing now. The restart this ticket asks for on an `expired` record has to cover a `finished` and an `abandoned` one as well, or removing a machine has to drop its record.

## Note from `control-commit-durability-and-attribution`

- `mutateCadrePeer`, which writes the `CadrePeer` row, takes no `actionId`. It wraps `lockedWithRetry`, whose fourth argument is `{ actionId }`; pass it through from `mutateCadrePeer` and from the insert that calls it.
- Counting the `CadrePeer` commit toward `machine-added` also makes the action wait for that row's blocks, and an ordinary action with target `held` finishes when the last of them is held by any machine. For this kind `held` means that the new machine holds the whole control database, so take only `local` from the commit, or keep the action from finishing on its blocks.

## Note from `block-holdings-probe`

- `BlockHoldingsProber` counts a block as held when any own machine has it, so it cannot say what the new machine holds. Ask that machine directly with `askBlockHoldings(controlNode, peerId, { scope, blocks }, timeoutMs)` from `packages/cadre-core/src/block-holdings-protocol.ts`, at most `MAX_BLOCKS_PER_HOLDINGS_REQUEST` (512) blocks a call. `CadreNode.newBlockHoldingsProber` shows the timeout to use.
- `unavailable` and `unreachable` say nothing about the blocks. The new machine also refuses the question, which reads as `unreachable`, until it knows this device as a member.


## Note from `strand-founding-reported-as-an-action`

- `ActionProgressTracker` can now `untrack` and `withdraw` an action, and `begin` takes `blocksDue` for one that names its blocks later.

## Note from `invitation-reported-as-an-action`

- `ControlWriteOptions.actionId` is now a list, `actionIds`, as is every parameter that carried it.
- A write that another machine already holds when it commits now takes its action to `held` (`ActionProgressTracker.committedHeld`), where it used to stop at `local`. For `machine-added` that would finish the action on the `CadrePeer` row alone, so take only `local` from that commit.
- `ControlDatabase.genesisCollectionIds()` gives the ids of the collections every party was founded with. Each is also the id of the collection's header block, and the header names two more, the first log block (`headId`) and the tree's root (`rootId`). `ControlGenesisHoldings` (`control-genesis.ts`) reads them from local storage. To ask the new machine, read the three ids of each collection from this machine's own store and pass them to `askBlockHoldings`.
