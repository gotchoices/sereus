description: A machine that has just connected to a small shared space sometimes makes a wild first guess at how many machines there are. It remembers that guess, later decides something must be wrong, and stops reading the copy of the data it holds itself. The fault is in a separate project, and somebody needs to report it there.
architecture: docs/strands/first-sync.md#limits-and-accepted-tradeoffs
files:
  - ../optimystic/packages/db-p2p/src/libp2p-key-network.ts (`updateNetworkObservations`, which records the mark; `shouldAllowSelfCoordination`, which compares against it; `selfReadVerdict`, the read that is refused; `persistState`, which saves the mark)
  - ../optimystic/docs/transactions.md (the guard's rules, "Track high water mark")
  - packages/cadre-core/src/strand-network-state.ts (stores the saved mark for a strand)
  - packages/integration-tests/src/scenarios/strand-join-cost-by-size.integration.ts (where it was seen)
  - docs/strands/first-sync.md
difficulty: easy
----
# Human action: report to Optimystic that its first estimate of the network's size is trusted for good

**Blocked category: a dependency outside this repository.** What unblocks it: somebody files the text below in `../optimystic/tickets/`, which `tickets/rules/sibling-repos.md` does not let an agent do from here. After that this ticket waits for an Optimystic release with the fix, and closes when `strand-join-cost-by-size` shows no `B repo` lines under a storing arm. No open ticket on Optimystic's board mentions the guard's shrinkage check or its size estimate (searched 2026-12-24).

## In plain terms

A machine that stores a shared space's data should read from its own copy. Before it does, Optimystic checks that the machine has not been cut off from the others: if the network now looks less than half as large as the largest size ever seen, the machine's own copy is not trusted and the read goes to another machine.

The largest size ever seen can be wrong from the start. On connecting, the machine estimates the size from how two machine ids happen to lie on a ring, and with two machines that says very little. Optimystic reports its own confidence in the estimate as 0.06 to 0.13 out of 1, and records the number all the same. For networks of two we saw numbers from 2 to 144 recorded.

## What it costs Sereus

- **Reads that should be free cross the network.** In 12 of 17 joins with file storage, at 10 and 100 members, the joining machine sent nearly all its reads to the founder while the founder was pushing it the same blocks. At 100 members it received 3.44 to 4.42 MB, against 2.75 MB in the one run where it read its own store. At 10 members it received 1.65 to 1.87 MB, against 0.80 to 0.86 MB.
- **The founder does the same, more often than the joiner when stores are in memory.** In eight two-machine runs with in-memory stores made during review, the founder recorded the mark every time (2, 2, 3, 3, 3, 4, 17, 18) and declined to read its own store in five.
- **It lasts.** The mark only ever rises. It is also saved with the node's network state, and a restarted machine applies the saved mark: one restarted with a mark of 40 declined its own reads at once. It stops mattering only when the estimate comes back to at least half of the mark. The longest we watched was 30 s, and the reads were still going to the founder when the last one was made.
- **It does not stop a write made alone.** The same check refuses a write outright where it only redirects a read, so review tried it with throwaway two-machine runs: one machine stops, the other writes. All eight founders above committed alone within 15 s. So did five restarted joiners given a mark of 2, 3, 6, 6 and 40, each on its second try, so the size of the mark made no difference. The refusal does appear in the log, but only for a retry: a write first picks its machine through `findCluster`, which does not ask the guard. If Optimystic ever puts the guard on that path, a wrong mark would block offline writes.

## Text to file in Optimystic

> **The self-coordination guard compares against a high-water mark set by a near-zero-confidence estimate**
>
> `Libp2pKeyPeerNetwork.updateNetworkObservations` raises `networkHighWaterMark` to `fret.getNetworkSizeEstimate().size_estimate` whatever its `confidence`. On the first connection in a two-node network that estimate is drawn from one gap on the ring. Logged marks for two nodes: 2, 3, 4, 5, 6, 9, 17, 18, 19, 60 and 144 with `confidence=0.0625`, and 2 and 15 with `confidence=0.131`. A confidence threshold at 0.1 would therefore still accept a mark of 15.
>
> `shouldAllowSelfCoordination` then finds `suspicious-shrinkage` (for example `current=1 hwm=3`, `current=2 hwm=5`, `current=15 hwm=60`), so `selfReadVerdict` declines and `findCoordinator` answers from the cache or the cohort with the other node. A storing node with a healthy connection to the only other node reads everything remotely. In one join of 10 s after the first write, 327 reads were declined and 1 was answered locally.
>
> The mark never falls, `persistState` saves it, and a restarted node applies it.
>
> Writes are not blocked today: `coordinatorCover` picks from `findCluster` and does not ask the guard. `findCoordinator` with write intent, which a retry uses, does throw `SELF_COORDINATION_BLOCKED` for a node whose only peer is offline.
>
> **To reproduce:** `DEBUG='optimystic:db-p2p:libp2p-key-network*'` on two storing nodes (the node that was dialed records it with memory storage, either node with file storage); look for `network-hwm-updated mark=… confidence=0.0625` followed by `self-read-declined reason=suspicious-shrinkage`. It depends on the peer ids, so expect it in some runs and not others.
>
> **Expected:** a mark that a later estimate is judged against rests on evidence of that size, such as an estimate above some confidence, or peers actually seen. A node connected to every other machine of its network reads its own replica.

## What happens if we do nothing

Joins stay correct and cost more than they need to, by an amount that depends on chance. Any measurement of a small network has two populations of runs, and averaging them hides both. Filing is free to undo.

## Alternatives rejected

- **Raising the guard's threshold from Sereus.** cadre-core passes no guard settings today, and a threshold loose enough to ignore a mark of 60 would switch off the check that keeps a cut-off machine from acting alone.
- **Clearing the saved mark in `strand-network-state.ts`.** It would help after a restart only, and the wrong mark is set again on the next connection.
