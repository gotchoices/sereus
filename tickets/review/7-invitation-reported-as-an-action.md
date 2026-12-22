description: The app now remembers, across restarts, whether an invitation is ready to hand out, and a machine is no longer called ready when it could read everything a guest needs but could not save the guest's acceptance. Check that the answer is right and that nothing is called ready too early.
prereq: strand-founding-reported-as-an-action
architecture: docs/cadre/action-progress.md
files: packages/cadre-core/src/invitation-progress.ts, packages/cadre-core/src/control-genesis.ts, packages/cadre-core/src/action-progress.ts, packages/cadre-core/src/action-progress-store.ts, packages/cadre-core/src/cadre-node.ts (`publishFormationInvite`, `publishFoundingStrand`, `seatFoundingRows`, `setInvitationBootstrap`, `newInvitationProgress`, `formationReadinessReads`, `newControlGenesisHoldings`), packages/cadre-core/src/formation-readiness-protocol.ts, packages/cadre-core/src/formation-hold.ts, packages/cadre-core/src/control-database.ts (`genesisCollectionIds`), packages/cadre-core/src/control-schema.ts (`CONTROL_TABLES_ADDED_SINCE_BASELINE`), packages/cadre-core/src/control-commit-durability.ts, packages/cadre-core/src/control-write-progress.ts, packages/quereus-plugin-sereus/src/empty-collections.ts (`declaredCollectionIds`), packages/cadre-client/src/sereus/invitations.ts, packages/cadre-client/src/model.ts, packages/cadre-client/src/stores.ts, packages/integration-tests/src/scenarios/invitation-followed-as-an-action.integration.ts, docs/cadre/action-progress.md, docs/strands/formation.md, docs/cadre/cadre-client.md, docs/api.md
----

# Invitations, reported as actions

Publishing an invitation now begins a stored action, `invitation:<tag>`. The node asks the machines the invitation names whether they could answer the guest, whether or not an app is listening, until one could, or the invitation is used up or expires. `docs/cadre/action-progress.md` → "Invitations" is the description.

## What was built

**The action** (`invitation-progress.ts`). It begins in `publishFormationInvite` and in `foundStrand` with a `formationInvite`, before the row is written, and is withdrawn if the write is refused. `publishFormationInvite` now returns the action's id. `invitationActionId(invitation)` gives the same id. Each round asks this machine first, only for "used up", then the others.

**One commit, several actions.** `ControlWriteOptions.actionId` became the list `actionIds`, through `ControlWriteProgress` and the commit listener, so the founding transaction counts toward both the founding and the invitation.

**The `control-database` gap** (`control-genesis.ts`). A machine reports it when its own storage lacks the header, first log block or root of any collection the party was founded with. The collection ids are worked out from the schema by `declaredCollectionIds`, next to `createEmptyCollections`. The gap comes after `invitation-record` and `spent`, before `strand-record`, and a redemption is held on it like the other gaps.

**Removed:** `whenInvitationAnswerable`, `awaitFormationReadiness`, `InvitationNotAnswerableError`. `readInvitationReadiness` stays.

**cadre-client.** `readiness(token)` reads the action. The per-token probe cache is gone.

## Decisions to check

- **`setInvitationBootstrap` is new and the ticket did not ask for it.** The published row does not carry the address list, and apps replace that list after minting (`withBootstrap`, `rebootstrap`), so the node could have asked the wrong machines. The node remembers the list `createOpenInvitation` minted. An app that hands out another one says so, and cadre-client does it for both of its calls. An invitation whose list was never told reads `no-other-machine`, so it is never ready by mistake. Dropping a machine from the list makes a finished action start again from `held`.
- **A commit that another machine already holds now takes its action to `held`**, where it used to stop at `local` (`ActionProgressTracker.committedHeld`). The handoff note in the ticket left this to whatever drives the action. It applies to `strand-founding` too, which still waits for its strand's blocks. An expectation in `control-commit-durability.spec.ts` changed with it.
- **The `control-database` check is not quite "every starting block".** It leaves out `PendingStrandPartyKey`, `StrandPeer` and `Extension`, which schema versions after the baseline added. A party founded before those versions has no starting collection for them and would never read as ready. A new test fails if a later version adds a table and does not list it.
- **A used-up invitation and an expired one both read `spent` in cadre-client.** The ticket's table maps only reason `spent`. An expired invitation would otherwise have read `waiting` for good, and `spent` already meant "expired or used up" there.
- **`missing` keeps only the seven readiness gaps.** `blocks-unheld` and `machine-unreachable` are left out, to keep the shape chat uses.
- **Every malformed reply now reads `unavailable`**, not only one with an unknown gap name.

## Tests added or changed

- `invitation-progress.spec.ts` (new), one test for each: the waits grow and start over when a named machine comes online; the action finishes while its row's blocks are still awaited, without settling another action's; it ends as used up or expired, also at load; at most eight are asked about at once; only a machine still named can finish it.
- `control-genesis.spec.ts` (new): the ids worked out from the schema are exactly the collections that founding stores, and the check fails while any one block is missing.
- `control-schema-versions.spec.ts`: the list of tables added since the baseline is complete.
- `formation-readiness-protocol.spec.ts`: where the new gap sits in the walk, and that an unknown gap name reads as no answer. The tests of the removed wait are gone.
- `formation-hold.spec.ts`: an existing test now uses the new gap as its second one.
- cadre-client `client.spec.ts`: one case per row of the readiness table; the store follows the action and does not repeat an equal value; `rebootstrap` tells the node its list.
- `invitation-followed-as-an-action.integration.ts` (new): the ticket's scenario. An invitation reaches `answerable`, the inviter restarts, and the record equals the one before. A second one, published with the always-on machine stopped, is unfinished after a restart and finishes when that machine returns.
- `closed-join-through-inviters-always-on` and `write-after-always-on-restart` wait on the action. The harness party in `test-party.ts` is founded with `ensureOwnerKey`; with a bare owner row it had no starting collections, and every redemption waited out its hold.

## Validation run

- `yarn build`, `yarn lint`, `yarn typecheck`, `yarn check:svelte`, `yarn check:dep-ranges`: clean.
- Full suites, all passing: cadre-core (2,940), cadre-client, quereus-plugin-sereus, cadre-cli, cadre-host, cadre-provider, cadre-notifier, cadre-rn and the three reference apps. After cadre-core's full run only comments and one dropped `export` changed there; it was rebuilt and three of its specs were run again.
- Integration, all passing: the new scenario and 24 other files that form strands, redeem invitations, remove machines or use the harness party.

**Not run:** the rest of `integration-tests`, including the slow-relay joins and the measurements; the browser end-to-end suite; anything on a device.

## Known gaps

- **No test drives a real machine into the `control-database` gap.** The check is tested on real storage with a block taken away, and the walk and the hold with stand-in reads. Nothing shows a newly added machine reporting the gap over the network.
- **A party founded on 1.17.0 may never read as ready.** That release recorded a schema version and created no starting collections. A `NOTE:` at `genesisCollectionIds` says so.
- **`declaredCollectionIds` repeats Optimystic's rule for which unique constraints get their own tree**, because that function is not exported. `control-genesis.spec.ts` fails if they part.
- **A cadre of more than 16 machines** could have a member that never holds a tree's root once it has moved. `NOTE:` in `control-genesis.ts`.
- **A node with no storage configured** answers `unavailable`, where it used to answer from its reads.
- **The invitation's token is now in the node-local action records**, for as long as a record is kept. It is already in the clear in the replicated row, and no log line carries it.
- **An invitation published by another of the person's machines has no action on this one**, so its readiness reads `waiting` with nothing missing.

## Worth a close look

- `ActionProgressTracker.nameMachines`, and the rules in `gapsOf` and `withRules` for `no-other-machine`: the shown gaps come from both the block count and the answers.
- `CadreNode` starts following invitations right after `control:connected`. Until the app wires the owner key, a node with no stored owner trusts no other machine, so an unfinished invitation shows `no-other-machine` for that moment and cadre-client reads `no-cadron`.
