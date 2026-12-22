description: An app can be told that another of the user's machines can welcome an invited guest by itself, when that machine is still missing part of the network's settings and could fail once the user's phone is switched off.
architecture: docs/cadre/action-progress.md#invitations
files: packages/cadre-core/src/control-genesis.ts (`ControlGenesisHoldings`), packages/cadre-core/src/cadre-node.ts (`formationReadinessReads`, `newInvitationProgress`), packages/cadre-core/src/invitation-progress.ts, packages/cadre-core/src/machine-added-progress.ts (`holdsAllOfOurs`), packages/cadre-core/src/formation-readiness-protocol.ts, docs/strands/formation.md
repro: static
severity: edge-case
likelihood: unusual
tradeoffs: It needs the push that fills a new machine to break off part-way and the phone to go away before the retry, which normally follows within seconds, so a maintainer may judge the window too small to spend another question per invitation on.
----

# A machine that lacks later control blocks reports that it could answer a guest

## Background

A founding device writes the control database while it is the party's only machine, so it is the only holder of every block it writes then. A new machine receives them by one push of the whole store, sent in several parts (`peer-join-backfill.ts`).

An invitation reads `answerable` once another machine says it could answer the guest without the founding device. One of the things that machine checks is that its own storage holds the control database's starting blocks: each collection's header, first log block and tree root (`ControlGenesisHoldings.holdsAll`).

## The defect

The check covers the starting blocks only. A block added later, such as a further log block or a tree leaf after a split, had a single holder too if the founding device wrote it while alone. If the push breaks off after the starting blocks and before one of those, the machine passes the check. It can still read the missing block through the founding device, so nothing else in its answer shows the gap. With the founding device gone, a write that needs the block fails.

The machine cannot find this out from its own storage, because it has nothing to compare with. The founding device can: it can ask the machine about every block it has, as `MachineAddedProgress.holdsAllOfOurs` does for an added machine.

## Expected

An invitation does not read `answerable` on the word of a machine that lacks a block of the control database which only the asking device holds.

## Evidence

Found by reading, during the review of `machine-added-reported-as-an-action`, whose own question had the same gap and now asks about every block. What would confirm it: a founding device with enough settings written alone for a second log block in one table, a push that delivers all but that block, then the readiness question.
