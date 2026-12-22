description: Let a device ask its user's other machines which of a list of stored pieces they hold, so the library can still tell whether something reached them after a restart or when the usual "it arrived" notice never comes.
prereq: control-commit-durability-and-attribution
architecture: docs/cadre/action-progress.md
files: packages/cadre-core/src/block-holdings-protocol.ts (new), packages/cadre-core/src/formation-readiness-protocol.ts (the protocol pattern to copy: request/response codec, concurrency cap, membership gate, never-throwing asker), packages/cadre-core/src/peer-join-backfill.ts (`readOffer`: `storage.getMetadata(blockId)?.latest`), packages/cadre-core/src/strand-instance-manager.ts (`resolveStrandStorage`), packages/cadre-core/src/strand-party-peers.ts (`PartyStrandPeer`), packages/cadre-core/src/action-progress.ts, packages/cadre-core/src/cadre-node.ts (`controlBackfillStorage`, `identifiedControlPeers`, protocol registration), docs/cadre/action-progress.md
----

# Asking the cadre's other machines which blocks they hold

Push signals do not cover every case:
- **A restart.** Optimystic's commit follower is in memory.
- **An unfollowed commit.** `followed: false` covers holders unknown, torn, a ledger on another node, or no blocks named.
- **A block-durability event emitted before cadre-core subscribed.**

In each of these an awaited block would otherwise stay awaited forever. This ticket adds a pull: ask the party's own machines which of the awaited `{ blockId, rev }` they hold in local storage. Holding a block is a local fact on the answering machine, so the answer is exact. This is also what makes `held` mean "held by my cadre" for a strand.

## Protocol

`/sereus/block-holdings/1.0.0` on the control network. It follows the formation-ready protocol: one request and one response on a stream, a length-prefixed JSON codec, and a cap of 32 concurrent streams.

- **Request:** `{ scope: string; blocks: { blockId: string; rev: number }[] }`, at most 512 blocks.
- **Response:** `{ status: 'answered' | 'unavailable'; held: string[] }`. `held` lists the block ids whose local `getMetadata(blockId)?.latest` rev is at or above the requested rev. `unavailable` covers over-cap, unreadable, or scope storage not open.
- **Gate:** the asker must be a member of this cadre, using the same check as the formation-ready receiver. A strand scope is answered only if this machine has the strand's storage open or openable through `resolveStrandStorage`. It must not launch, wake or fetch anything. **The responder only reads raw local storage, never through the node**: a read through the node can fetch the block from the cohort and make the answer true by asking. The integration harness's `block-store-probe.ts` warns about exactly this.
- **Asker:** `askBlockHoldings(peerId, request)` never throws and maps any failure to `unreachable`.

## Who is asked, and when

The tracker's `onAwaitedBlocks` feeds a `BlockHoldingsProber` owned by `CadreNode`.

- **Whom:**
  - For the control scope, the identified control peers.
  - For a strand scope, the party's own machines for that strand (`PartyStrandPeer`), excluding this one.
  - A block counts as held when any asked machine reports it. Call `tracker.blocksHeld`.
- **When:**
  - Once at node start for every stored awaited block, after the control network is up.
  - Then on a ladder per scope: 5 s, doubling, capped at 5 min, while blocks are awaited.
  - The ladder resets to the first step when an own machine identifies, since that machine may be the holder.
  - A push settlement removes blocks from the next ask. An empty set stops the ladder.
- **Gaps** while probing:
  - `blocks-unheld` with the count, `pursuing: true`.
  - No other machine at all: `no-other-machine`, `pursuing: false`.
  - All asked machines unreachable: add `machine-unreachable` per peer.
- **Batching:** requests are split at 512 blocks. At most one probe round per scope runs at a time.

Pushing the missing blocks is not this ticket's job. The under-replication drain and the catch-up push do that. The probe only observes, so it must not trigger fetches or pushes.

## Edge cases & interactions

- **A machine answers for a rev older than asked.** Not held. Rev comparison is `>=`. Pin this in the decision test.
- **The scope's storage is closed on the responder** (a hibernated strand). The responder opens raw storage read-only if `resolveStrandStorage` can do so without launching; otherwise `unavailable`, which counts as no information, not as "not held". Decide which by reading `resolveStrandStorage`, and say which in the handoff.
- **The asker removed from the cadre between asks.** The gate refuses and the asker records `unreachable`. When the peer itself is removed, the feeding tickets abandon `machine-added` actions; the prober just stops listing it.
- **Many awaited blocks after a long offline stretch** (up to the tracker's 16,384 cap). That is 32 requests per round per scope, under the stream cap. Acceptable; add a `NOTE:` tripwire at the batching site.
- **A foreign party's machine in a strand cohort.** Never asked, because only own machines count toward `held`. Verify by inspection of the peer selection.
- **A probe racing a push settlement.** `blocksHeld` is idempotent.

## Tests

A pure decision function `decideHoldings(meta, request)` with a spec: rev equal, rev higher, rev lower, block absent. One integration-level check in the existing two-node cadre-core harness: a block written on A while B is offline. After B returns and receives it by the drain, a restarted A (follower empty) settles the block through the probe. No codec tests beyond what the decision spec touches.

## Docs

Add "## Checking with the other machines" to `docs/cadre/action-progress.md`, covering the protocol's purpose, gate and ladder, and that it only reads. Put the constants in source comments, not the doc.

## TODO

- Codec, responder, asker, registration on the control node.
- `BlockHoldingsProber`: startup pass, per-scope ladder, reset on identify, gaps.
- Decision spec; restart integration check; docs; lint, build, tests.

## Note from `control-commit-durability-and-attribution`

- The tracker names `no-other-machine` by itself, on every action that waits for blocks, and clears it when the cadre gains a second machine: `CadreNode.refreshAuthorizedControlPeers` calls `ActionProgressTracker.setHasOtherMachine`. The prober does not need to name it for the control scope. A strand that none of the party's other machines runs is not covered by that.
- Blocks a commit's report did not name are counted in `StoredAction.untracedBlocks` (`awaitUntraced`, reason `blocks-unnamed`). The probe has no block id to ask about, so it cannot clear them. Only `reach(id, 'held')` does.
- **Found in review: nothing ever calls `reach('control-writes', 'held')`, so one such commit leaves that record at `local` for good, restarts included.** Passing the block limit (`too-many-blocks`) does the same. An unnamed commit is not only theoretical: Optimystic reports a collection with no answer when a commit's reply was lost and a later refresh found it saved, which a weak link can cause. An app would then tell its user "not safe to close" for ever, although the other machines have everything. This ticket should give `control-writes` a way back, for example by asking about every block of the control store when `untracedBlocks` is above zero and no awaited block is left, and calling `reach` when they are all held. If that is not affordable, say so in the doc's limits and in the handoff.
- A commit whose blocks got different answers within one collection (`followed: false`, `otherCohorts` present) awaits all of them, including any already held that Optimystic will never announce. The probe settles those with no special case, but add it to the list of unfollowed commits above.
- Pushes seen while testing: a node with no storage configured does not run cadre-core's catch-up push, and Optimystic's own drain sends 64 blocks a pass. On a freshly founded cadre (110 blocks owed) that left some blocks for a later pass, about 30 s on. Give the test node storage, as `control-commit-durability.spec.ts` does.
