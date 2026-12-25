description: When an owner adds a machine with a seed while it has no connection, the owner's first connection makes it re-sign the new machine's membership row, and the new machine then rewrites the same row with its own address record a moment later; when that connection is to the new machine itself, the first rewrite is wasted.
architecture: docs/cadre/membership.md#adding-a-machine-by-seed
files: packages/cadre-core/src/cadre-node.ts (`runDrainControlReplication` step 4 `drainPendingPeerWrites` ~5011, `reconstructAuthoredMembership` ~4960, `handleControlConnectionChange` ~5072, `addDrone` ~9639), packages/cadre-core/src/seed-bootstrap.ts (`addDrone` ~1442, `authorizePeer` ~423, `reauthorizePeer`)
tradeoffs: The re-sign is what spreads a membership write the owner made with no connection, so skipping it for the new machine relies on that machine publishing its own record soon, and the saving is one row commit per seeded join, which is rare compared with invitation joins.
----
# A seeded machine's row is re-signed right before it publishes its own

## What happens (traced from code during `plan/new-machine-self-record-written-once`; not measured)

1. Owner A adds machine B with `addDrone` (or `addPhoneWithRelay`). `SeedBootstrapService.authorizePeer` inserts B's `CadrePeer` row with a null `Sig`. A phone owner usually has no control connection then, so the insert commits only on A and `noteControlWrite` queues it for re-sending.
2. The seed reaches B, usually out of band (QR code, paste, provider), so A gets no acknowledgement it could read a record from.
3. A's first connection of any kind, whether a relay, a bootstrap node or B, starts the write-while-alone drain (`handleControlConnectionChange` → `drainPendingControlReplication`). Step 4 (`drainPendingPeerWrites`) re-signs B's row (`reauthorizePeer`, an owner re-vouch that bumps `UpdatedAt`) because its `Sig` is still null. That is one commit to the row's cohort.
4. When B holds the row (after the peer-join block push), its first connected reconcile pass publishes its signed record, a second commit to the same row.

When the connection in step 3 is to B, step 3's commit reaches only A and B, and step 4 follows within one reconcile pass. When the connection is to another member, step 3 is the only way that member learns B's row before B connects, and it is needed.

## Measured

2026-12-25, `message-cost-accounting` cases `cadre` and `grant` (sereus `bc989c5e`, Optimystic linked at `2d75fd2d`), 13 runs in all (six when it was first counted, seven when that was reviewed), with A's first connection being to B. `addDrone` makes one commit before it returns, by A alone. In 12 of the 13 runs three more are saved in the background once the two are connected, each needing both machines: A re-sends its own `CadrePeer` row (`updateSelfPeerRecord`; when B connects before A has saved that row at all, this is its first insert), then re-signs B's (`reauthorizeCadrePeer`, step 3 above), then B publishes its record (step 4).

Step 3 often costs more than its own commit, because it and B's publish write the same table at about the same time. In 8 of the 13 runs B's publish was refused, and B wrote it again in a new transaction. In one, A's re-sign was the refused one; it was not repeated, so that run saved two background commits and shows that B's record arrives without it. In the other four the two did not collide. Without the re-sign there would be two background commits rather than three, and nothing for B's publish to collide with except A's re-send of its own row.

## Arm: the owner's two re-sends are separate commits

A's re-send of its own row and its re-sign of B's are written by one machine to one table of one database, one straight after the other in `runDrainControlReplication`, and nothing from another machine is needed in between. Where step 3 stays, because the connection is to some other member, the two could be one transaction: one commit instead of two. This is read from the code, not tried. The two go through different writers today, and a refusal of one row would then also hold up the other.

## What would change

Skip the step-3 re-sign for a queued row whose machine is the peer whose connection started the drain, and leave the row queued until that machine's own publish lands (its `Sig` becomes set, the re-touch's `'rebroadcast'` mode then reports the row self-published, and the drain clears the entry on that report). The re-sign still runs on a later growth edge if the machine never publishes.

## Questions the planner must settle

- Whether the drain's growth edge can be attributed to one peer at all: it fires when `CadreNode.hasReachableControlSibling` turns true (a connected peer has identified as serving this party's control database and the membership check accepts it), so relays, bootstrap nodes and a claimed node's placeholder do not count (the last confirmed in the node-claim scenario by `claimant-redials-a-restarting-claimed-node`); see `backlog/control-rereplication-broadcast-confirmation`.
- Whether leaving the entry queued is safe while the drain only fires on the 0 → ≥1 edge (an entry left behind is not looked at again until a full disconnect and reconnect).
- The claim path (`claimNode` → `vouchPeer`) has the same shape: the claim's vouch is written with a null `Sig` and usually while the owner is alone, so the owner's first connection to the restarted node re-signs the row just before that node publishes its own. `claimant-redials-a-restarting-claimed-node` left this as it is (carrying the node's record in the claim acknowledgement was declined; see the `NOTE:` at `claimNode`'s `vouchPeer` call). Settle the claim path here with the seed path.

## Arm: `addPhoneWithRelay` never queues its row

Found by reading the code during the documentation rewrite; not run. Step 1 above holds for `addDrone` and `authorizePeer` only. Both call `noteControlWrite(peerId, 'authorize')` after the insert, which queues the row for re-sending when it committed with no sibling reachable. `CadreNode.addPhoneWithRelay` returns `seedBootstrapService.addPhoneWithRelay(phonePeerId)` and makes no such call; it is the one owner vouch on `CadreNode` that does not.

A row it writes while the owner is alone is therefore re-sent only by `reconstructAuthoredMembership`, which runs once per process, on the first time the cohort grows. A phone added this way after that first growth, while the owner is alone again, has its row re-sent by nothing on the owner's side; the other machines learn it when the new phone publishes its own record. `addPhoneWithRelay` is documented for the case where both phones are behind NAT (`docs/cadre/membership.md` → "Adding a machine by seed") and has no caller in this repository outside tests, so the effect is unobserved.

Whichever rule this ticket settles for a seeded machine's queued row should apply to the three add calls alike, starting with `addPhoneWithRelay` queuing its row as the other two do.
