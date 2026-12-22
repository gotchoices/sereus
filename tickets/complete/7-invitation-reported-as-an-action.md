description: The app now remembers, across restarts, whether an invitation is ready to hand out, and a machine is no longer called ready when it could read everything a guest needs but could not save the guest's acceptance.
prereq: strand-founding-reported-as-an-action
architecture: docs/cadre/action-progress.md
files: packages/cadre-core/src/invitation-progress.ts, packages/cadre-core/src/control-genesis.ts, packages/cadre-core/src/action-progress.ts, packages/cadre-core/src/action-progress-store.ts, packages/cadre-core/src/cadre-node.ts (`publishFormationInvite`, `publishFoundingStrand`, `seatFoundingRows`, `setInvitationBootstrap`, `newInvitationProgress`, `formationReadinessReads`, `newControlGenesisHoldings`), packages/cadre-core/src/formation-readiness-protocol.ts, packages/cadre-core/src/formation-hold.ts, packages/cadre-core/src/control-database.ts (`genesisCollectionIds`), packages/cadre-core/src/control-schema.ts (`CONTROL_TABLES_ADDED_SINCE_BASELINE`), packages/cadre-core/src/control-commit-durability.ts, packages/cadre-core/src/control-write-progress.ts, packages/quereus-plugin-sereus/src/empty-collections.ts (`declaredCollectionIds`), packages/cadre-client/src/sereus/invitations.ts, packages/cadre-client/src/model.ts, packages/cadre-client/src/stores.ts, packages/integration-tests/src/scenarios/invitation-followed-as-an-action.integration.ts, docs/cadre/action-progress.md, docs/strands/formation.md, docs/cadre/cadre-client.md, docs/api.md
----

# Invitations, reported as actions

Publishing an invitation begins a stored action, `invitation:<tag>`. The node asks the machines the invitation names whether they could answer the guest, whether or not an app is listening, until one could, or the invitation is used up or expires. `docs/cadre/action-progress.md` → "Invitations" is the description.

- **The action** (`invitation-progress.ts`) begins in `publishFormationInvite`, which returns its id, and in `foundStrand` with a `formationInvite`. `invitationActionId(invitation)` gives the same id. It replaces `whenInvitationAnswerable`, `awaitFormationReadiness` and `InvitationNotAnswerableError`.
- **`setInvitationBootstrap`** tells the node which address list an invitation is handed out with, when that is not the one it minted. cadre-client calls it for the lists it makes.
- **One commit can count toward several actions** (`ControlWriteOptions.actionIds`), and a commit another machine already holds takes its action to `held`.
- **The `control-database` gap** (`control-genesis.ts`): a machine reports it while its own storage lacks a starting block of the control database. A redemption is held on it like the other gaps.
- **cadre-client:** `readiness(token)` reads the action. The per-token probe cache is gone.

## Known limits

- No test drives a real machine into the `control-database` gap over the network. The check is tested on real storage with a block taken away, and the walk and the hold with stand-in reads.
- An invitation published by another of the person's machines has no action here, so it reads `waiting` with nothing missing.
- An invitation past its time is noticed at the next round, which can be up to 5 minutes later.
- At most 256 ended actions are kept, invitations included. One dropped that way reads `waiting`.

## Review findings

**Fixed in this pass**

- **An invitation naming a machine that was just claimed read `no-cadron`.** That tells the person no other machine can ever answer and to make a new invitation. The tracker added `no-other-machine` to every action waiting for blocks while the cadre counted no other machine, which is so until a claimed machine's first record arrives, and at each start until the owner key is wired. The machine was in fact being asked. For an invitation the gap now follows from its own list alone (`ActionProgressTracker.withMachineGap`, `setHasOtherMachine`). This also removes the start-up flicker the handoff listed under "Worth a close look".
- **A ready invitation turned back to `waiting` after 7 days.** Its record was dropped with other ended actions, although cadre-client promises that `ready` is never taken back and invitations can last much longer. A finished invitation is now kept until it expires, still within the 256 cap (`dropExpired`).
- One test for each in `invitation-progress.spec.ts`, and both rules are in `docs/cadre/action-progress.md`.

**Checked, nothing to change**

- **The decisions the handoff listed.** `setInvitationBootstrap` is needed because the published row has no address list, and forgetting it fails on the safe side. `committedHeld` cannot finish a founding early, because the strand's blocks still count as due. Expired reading as `spent` matches what cadre-client meant by it.
- **Called ready too early.** Only another machine's `answerable` finishes the action, this machine's own answer is excluded, and an answer from a list replaced during the round is thrown away.
- **Races.** A refused second publish of a token leaves the first one's action alone, because `withdraw` only forgets an action that has committed nothing. If the list is changed while the row is still being written, the action can be withdrawn for a moment; `published` begins it again. A stop during a round stores nothing.
- **The starting-block check.** Optimystic keeps the latest revision of a block materialized, and nothing in its log code that this uses moves a collection's first log block. `uniqueEnforcementTreeName` is in Optimystic 1.35.0, the lowest version declared here.
- **The token** is stored in the local record only, and the log lines read name the tag.
- **Removed names** are gone from sources and docs. They remain only in a built Android bundle.
- **Tests.** None cut: each covers one rule with branches in it.

**Tickets filed:** none. Both defects had one small fix each, made here.

**Tripwires:** none added. The implementation's own `NOTE:` comments cover the known ones: cadres over 16 machines (`control-genesis.ts`), parties founded on 1.17.0 (`genesisCollectionIds`), the repeated unique-tree rule (`empty-collections.ts`), and an invitation whose list was never told (`InvitationProgress.begin`).

**Validation, after the fixes**

- cadre-core: the whole suite in two halves, 232 files, 2,942 passed and 1 skipped. cadre-client: 115 passed.
- Integration: `invitation-followed-as-an-action` and `write-after-always-on-restart`, 3 passed.
- Clean: cadre-core build and typecheck, ESLint on cadre-core and on cadre-client's sources, and `check:docs`.
- Not run again here: the other packages' suites and the other integration scenarios, which the implementation pass ran before these two fixes. The slow-relay joins, the browser end-to-end suite and devices have not been run in either pass.
