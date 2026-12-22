description: When someone adds a machine to their network, the app can now tell when that machine has actually received the network's settings, even if that happens hours later and the app was restarted in between.
prereq: invitation-reported-as-an-action
architecture: docs/cadre/action-progress.md
files: packages/cadre-core/src/machine-added-progress.ts, packages/cadre-core/src/cadre-node.ts (`addDrone`, `addPhoneWithRelay`, `claimNode`, `addingMachine`, `machineAdded`, `settleAddedMachines`, `newMachineAddedProgress`, `refreshAuthorizedControlPeers`, `updateControlSiblingReachability`, `pushControlDatabaseToClaimedNode`), packages/cadre-core/src/peer-join-backfill.ts (`catchUpShortfall`, `onWholeRun`, `refusedEarlier`, `failed`), packages/cadre-core/src/action-progress.ts (`giveUpAt`, `isOverdue`, `isHeldByItsBlocks`), packages/cadre-core/src/action-progress-store.ts, packages/cadre-core/src/control-write-progress.ts, packages/cadre-core/src/control-genesis.ts (`blockIds`), packages/cadre-core/src/control-database.ts (`mutateCadrePeer`, `insertCadrePeer`), packages/cadre-core/src/seed-bootstrap.ts, packages/cadre-core/src/types.ts, packages/cadre-core/test/machine-added-progress.spec.ts, packages/cadre-cli/src/server/admin-server.ts, packages/cadre-cli/src/commands/enroll-add.ts, packages/cadre-client/src/model.ts, packages/cadre-client/src/sereus/client.ts, packages/cadre-client/src/sereus/invitations.ts, packages/integration-tests/src/scenarios/machine-added-followed-as-an-action.integration.ts, docs/cadre/action-progress.md, docs/cadre/membership.md, docs/cadre/cadre-client.md, docs/api.md
----

# Adding a machine, reported as an action

`claimNode`, `addDrone` and `addPhoneWithRelay` begin a stored action, `machine-added:<peer id>`, and return its id as `actionId`. It is `held` when the new machine itself holds the control database. `docs/cadre/action-progress.md` → "Adding a machine" is the description. This also covers the merged ticket `debt-a-machine-added-by-seed-is-never-known-to-hold-the-control-database`.

## What was built

- **`MachineAddedProgress`** (`machine-added-progress.ts`) follows each added machine, in the shape of the strand-founding and invitation followers. It settles an action on a push of the whole store that left nothing out, or on the new machine saying that it holds every genesis block.
- **`PeerJoinBackfill` reports every whole-store run** through a new dependency, `onWholeRun`. `catchUpShortfall(run)` turns a result into the reason it fell short. The claim and the action share it.
- **Gaps** `never-connected` and `catch-up-incomplete` (with `cause`), and `pursuing` as the ticket specifies.
- **Endings**: `abandoned` / `machine-removed`, read from the row being gone and its tombstone, and `expired` / `seed-unused` after 7 days. Adding a machine again starts any ended record over.
- **API**: `actionId` on `ClaimNodeResult`, `DroneInitResult` and the cadre-cli `/admin/add-drone` response. cadre-client's `claimNode` returns `{ holdsControlDatabase, actionId }`, and `connectNode` returns `actionId`.

## Where it differs from the ticket

- **The action begins just before the `CadrePeer` write**, not after it, because `local` has to come from that write's own commit. A refused write withdraws it. `foundStrand` does the same.
- **The listener is called `onWholeRun`, not `onPeerCaughtUp`**, because it also fires for runs that failed.
- **The ticket's test for a clean run was not enough.** A run that threw, or a stopped backfill, returned all zeros and so read as clean. Results now carry `failed`. They also carry `refusedEarlier`, so a block refused in an earlier run is no longer counted as held. That removes a blind spot the claim had documented in a `NOTE`.
- **A run that skipped `uncommitted` or `unmaterialized` blocks** does not settle the action by itself. The node asks the machine instead. The claim still treats such a run as complete, as before.
- **`never-reconnected`, one of `ClaimNodeResult.incomplete`'s values, is not a `cause`.** It is shown as `never-connected`.
- **The new machine is also asked after a push that fell short and at each membership refresh**, not only at start and on identify. Otherwise `pursuing` would be true with nothing happening.
- **An unused seed does not expire if the machine has signed its own row**, since that shows it applied the seed even though it never connected here.

## Tests added

| Test | Verifies |
|---|---|
| `machine-added-progress.spec.ts`, first test | The row's commit gives only `local`; `held` needs the machine itself to hold every starting block |
| same file, second test | An unused seed expires 7 days after it was last issued, and not when the row is signed or the machine was claimed |
| same file, third test | An ended record starts over when the machine is added again; a push that ends after a removal is ignored |
| `machine-added-followed-as-an-action.integration.ts` | B applies its setup code with the owner running; C applies its own with the owner stopped and is caught up by B; the owner restarts with its own push switched off and learns by asking C |

Three assertions on `catchUpShortfall` were added to existing tests in `peer-join-backfill.spec.ts`. Other specs changed only for the new fields.

## Validation

- `yarn lint` and `yarn typecheck` (all packages) pass.
- Full suites pass: cadre-core (233 files, 2,945 tests passed, 1 skipped), cadre-cli, cadre-client, cadre-provider, reference-app-rn.
- Ten integration files pass: the new scenario, `node-claim-by-phone`, `invitation-answerable-right-after-claim`, `enrollment-e2e`, `seed-bootstrap`, `deliver-seed-cross-network`, `machine-removal`, `strand-founding-held`, `invitation-followed-as-an-action`, `provider-container-claimed-by-phone`.
- **Not run:** the rest of the integration suite, the cadre-host, cadre-notifier, cadre-rn, reference-app-web and reference-app-ns tests (they typecheck), and anything on a device.

## Known gaps, for the reviewer

- **The scenario does not wait 30 s before B applies its code.** It asserts `never-connected` first instead.
- **In its first part the scenario cannot say which signal settled the action.** The push and the question to B finish within milliseconds of each other. The second part isolates the question. Nothing end to end isolates the push.
- **No end-to-end test covers a removal, an expiry, or a claim whose wait times out and whose action then finishes.** The first two are in the unit spec, against stand-ins for the network.
- **`addPhoneWithRelay` keeps no address to dial**, so its action is not `pursuing` until the phone connects. The ticket expected it to be. The record is accurate, because this node does nothing until then.
- **An add that is refused drops the ended record of an earlier add** of the same machine, for example when the owner declines the approval. It is listed in the doc's limits.
- **`held` can come too early in two cases**, both in the doc's limits: the adding machine is not caught up itself, or a machine was emptied and added again under the same peer id while this node kept running. The second comes from the push memo (`PeerMemo`'s existing `NOTE`).
- **A setup code made in the first moments after founding names no machine to dial**, because the owner has not written its own address row yet. This is existing behaviour. The scenario waits for the row.

## Tripwire

- The genesis question is one request of about 100 blocks, against a limit of 512. A `NOTE` at `MachineAddedProgress.askMachine` says to ask in batches if the control schema outgrows that.
