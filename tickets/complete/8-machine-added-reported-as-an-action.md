description: When someone adds a machine to their network, the app can now tell when that machine has actually received the network's settings, even if that happens hours later and the app was restarted in between.
prereq: invitation-reported-as-an-action
architecture: docs/cadre/action-progress.md
files: packages/cadre-core/src/machine-added-progress.ts, packages/cadre-core/src/cadre-node.ts (`addDrone`, `addPhoneWithRelay`, `claimNode`, `addingMachine`, `machineAdded`, `settleAddedMachines`, `newMachineAddedProgress`, `refreshAuthorizedControlPeers`, `updateControlSiblingReachability`, `pushControlDatabaseToClaimedNode`), packages/cadre-core/src/peer-join-backfill.ts (`catchUpShortfall`, `onWholeRun`, `refusedEarlier`, `failed`), packages/cadre-core/src/action-progress.ts (`giveUpAt`, `isOverdue`, `isHeldByItsBlocks`), packages/cadre-core/src/action-progress-store.ts, packages/cadre-core/src/control-write-progress.ts, packages/cadre-core/src/block-holdings-prober.ts (`listCommittedBlocks`, `withoutDeleted`, `batches`), packages/cadre-core/src/control-database.ts (`mutateCadrePeer`, `insertCadrePeer`), packages/cadre-core/src/seed-bootstrap.ts, packages/cadre-core/src/types.ts, packages/cadre-core/test/machine-added-progress.spec.ts, packages/cadre-cli/src/server/admin-server.ts, packages/cadre-cli/src/commands/enroll-add.ts, packages/cadre-client/src/model.ts, packages/cadre-client/src/sereus/client.ts, packages/cadre-client/src/sereus/invitations.ts, packages/integration-tests/src/scenarios/machine-added-followed-as-an-action.integration.ts, docs/cadre/action-progress.md, docs/cadre/membership.md, docs/cadre/cadre-client.md, docs/api.md
----

# Adding a machine, reported as an action

`claimNode`, `addDrone` and `addPhoneWithRelay` begin a stored action, `machine-added:<peer id>`, and return its id as `actionId`. It is `held` when the new machine itself holds the control database. `docs/cadre/action-progress.md` → "Adding a machine" is the description. This also covers the merged ticket `debt-a-machine-added-by-seed-is-never-known-to-hold-the-control-database`.

## What was built

- **`MachineAddedProgress`** (`machine-added-progress.ts`) follows each added machine, in the shape of the strand-founding and invitation followers. It settles an action on a push of the whole store that left nothing out, or on the new machine saying that it holds every block of the control database that this machine has.
- **`PeerJoinBackfill` reports every whole-store run** through a new dependency, `onWholeRun`. `catchUpShortfall(run)` turns a result into the reason it fell short. The claim and the action share it.
- **Gaps** `never-connected` and `catch-up-incomplete` (with `cause`), and `pursuing` as the ticket specifies.
- **Endings**: `abandoned` / `machine-removed`, read from the row being gone and its tombstone, and `expired` / `seed-unused` after 7 days. Adding a machine again starts any ended record over.
- **API**: `actionId` on `ClaimNodeResult`, `DroneInitResult` and the cadre-cli `/admin/add-drone` response. cadre-client's `claimNode` returns `{ holdsControlDatabase, actionId }`, and `connectNode` returns `actionId`.

## Where it differs from the ticket

- **The action begins just before the `CadrePeer` write**, not after it, because `local` has to come from that write's own commit. A refused write withdraws it. `foundStrand` does the same.
- **The listener is called `onWholeRun`, not `onPeerCaughtUp`**, because it also fires for runs that failed.
- **The ticket's test for a clean run was not enough.** A run that threw, or a stopped backfill, returned all zeros and so read as clean. Results now carry `failed`. They also carry `refusedEarlier`, so a block refused in an earlier run is no longer counted as held. That removes a blind spot the claim had documented in a `NOTE`.
- **A run that skipped `uncommitted` or `unmaterialized` blocks** does not settle the action by itself. The node asks the machine instead. `claimNode`'s own result still treats such a run as complete, as before.
- **`never-reconnected`, one of `ClaimNodeResult.incomplete`'s values, is not a `cause`.** It is shown as `never-connected`.
- **The new machine is also asked after a push that fell short and at each membership refresh**, not only at start and on identify. Otherwise `pursuing` would be true with nothing happening.
- **An unused seed does not expire if the machine has signed its own row**, since that shows it applied the seed even though it never connected here.

## Tests added

| Test | Verifies |
|---|---|
| `machine-added-progress.spec.ts`, first test | The row's commit gives only `local`; `held` needs the machine itself to hold every block |
| same file, second test | An unused seed expires 7 days after it was last issued, and not when the row is signed or the machine was claimed |
| same file, third test | An ended record starts over when the machine is added again; a push that ends after a removal is ignored |
| `machine-added-followed-as-an-action.integration.ts` | B applies its setup code with the owner running; C applies its own with the owner stopped and is caught up by B; the owner restarts with its own push switched off and learns by asking C |

Three assertions on `catchUpShortfall` were added to existing tests in `peer-join-backfill.spec.ts`. Other specs changed only for the new fields.

## Validation

- `yarn lint` and `yarn typecheck` (all packages) pass.
- Full suites pass: cadre-core (233 files, 2,945 tests passed, 1 skipped), cadre-cli, cadre-client, cadre-provider, reference-app-rn.
- Ten integration files pass: the new scenario, `node-claim-by-phone`, `invitation-answerable-right-after-claim`, `enrollment-e2e`, `seed-bootstrap`, `deliver-seed-cross-network`, `machine-removal`, `strand-founding-held`, `invitation-followed-as-an-action`, `provider-container-claimed-by-phone`.
- **Not run:** the rest of the integration suite, the cadre-host, cadre-notifier, cadre-rn, reference-app-web and reference-app-ns tests (they typecheck), and anything on a device.

## Known gaps

- **The scenario does not wait 30 s before B applies its code.** It asserts `never-connected` first instead.
- **In its first part the scenario cannot say which signal settled the action.** The push and the question to B finish within milliseconds of each other. The second part isolates the question. Nothing end to end isolates the push.
- **No end-to-end test covers a removal, an expiry, or a claim whose wait times out and whose action then finishes.** The first two are in the unit spec, against stand-ins for the network.
- **`addPhoneWithRelay` keeps no address to dial**, so its action is not `pursuing` until the phone connects. The ticket expected it to be. The record is accurate, because this node does nothing until then.
- **An add that is refused drops the ended record of an earlier add** of the same machine, for example when the owner declines the approval. It is listed in the doc's limits.
- **`held` can come too early in two cases**, both in the doc's limits: the adding machine is not caught up itself, or a machine was emptied and added again under the same peer id while this node kept running. The second comes from the push memo (`PeerMemo`'s existing `NOTE`).
- **A setup code made in the first moments after founding names no machine to dial**, because the owner has not written its own address row yet. This is existing behaviour. The scenario waits for the row.

## Review findings

**Checked:** the implement diff before the handoff text; both signals that settle the action; begin, withdraw, re-add, removal and expiry against the tracker's rules; node start and stop order; the push results and everything that reads them; cadre-cli and cadre-client; the tests; every doc the change touched, and `control-replication.md`, which it relies on.

**Fixed in this pass:**

- **`held` could be reported while the new machine still lacked settings.** The new machine was asked only about the blocks the control database was founded with, on the reasoning that every later block had several holders. That is wrong for a founding device that wrote more while it was alone. A push that broke off after the founding blocks would then have finished the action, even one that had just reported refused blocks. The node now asks about every block it has, at its current revision, in batches, and leaves deleted blocks out. This reuses the prober's helpers (`listCommittedBlocks`, `withoutDeleted`, `batches`), so `ControlGenesisHoldings.blockIds` is gone.
- **A claim bypassed the rule for skipped blocks.** `claimNode` passed its own result to the action, so a push that skipped `uncommitted` or `unmaterialized` blocks finished the action anyway. With the push switched off, it also showed a machine that had never connected as `catch-up-incomplete`. The call was redundant, because every push already reports to the action, and is removed.
- **A restart could show the wrong cause.** Whether this node pushes was judged by the push component existing, which is built late in the start. A record looked at before that was saved as `no-catch-up`, and kept it until the next push. It is now judged by configuration, and an old `no-catch-up` is not carried into a run that does push.
- **A false statement in `control-genesis.ts`**, that every later block is committed to several machines, is corrected.
- **Docs:** "What settles it" and one limit in `docs/cadre/action-progress.md` follow the first fix.

**Tests:** none added. The first unit test now has the machine lack a block written after founding, which is the defect above. The third drives the action through `pushed`, the real entry point. The restart fix and the claim fix have no test of their own.

**Filed:** `backlog/bug-a-machine-short-of-later-control-blocks-reads-as-able-to-answer`. The invitation check from an earlier ticket has the same gap as the first finding. It needs a different fix, because there the machine judges its own storage. Found by reading, not reproduced.

**Noticed and left:** if another owner device removes a machine and this one adds it again during the same membership read, the new action can end as `machine-removed`. It takes both within one read, and adding the machine again starts it over. A removal made on this device is not affected if its membership refresh finishes first, which I read as the normal order and did not test.

**Tripwire:** each question reads the metadata of the whole control store. A `NOTE` at `MachineAddedProgress.askMachine` says to ask at growing intervals if that is ever slow on a phone. It replaces the implementer's note about the 512-block limit, which batching settles.

**Empty categories:** no findings on resource cleanup (the follower holds no timer or listener, and stop drops it), type safety, or the cadre-cli and cadre-client changes.

**Validation after the fixes:** `yarn lint` and `yarn typecheck` pass. Full suites pass: cadre-core (233 files, 2,945 passed, 1 skipped), cadre-cli (314 passed, 1 skipped), cadre-client (115 passed). The ten integration files listed above pass, and so does `machine-removal-rotates-party-key`. Not run: the rest of the integration suite, the other packages' tests (they typecheck), and anything on a device.
