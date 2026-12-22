description: A device can now ask its user's other machines which stored pieces they already hold, so "your settings are safe on another machine" comes true after a restart or a missed notice instead of waiting forever.
architecture: docs/cadre/action-progress.md
files: packages/cadre-core/src/block-holdings-protocol.ts (new: codec, `decideHoldings`, `BlockHoldingsService`, `askBlockHoldings`), packages/cadre-core/src/block-holdings-prober.ts (new: `BlockHoldingsProber`), packages/cadre-core/src/action-progress.ts (`awaitUntraced`, `untracedBlocks`, `untracedHeld`, `machinesAsked`, `settleBlocks`, `loseTrack`), packages/cadre-core/src/cadre-node.ts (`newBlockHoldingsProber`, `openBlockStorage`, `machinesStoring`, `updateControlSiblingReachability`, start and cleanup), packages/cadre-core/src/strand-instance-manager.ts (`openBlockStorage`), packages/cadre-core/src/control-protocol-guard.ts, packages/cadre-core/test/block-holdings-protocol.spec.ts (new), packages/cadre-core/test/block-holdings-prober.spec.ts (new), packages/cadre-core/test/block-holdings-restart.spec.ts (new), packages/cadre-core/test/control-write-progress.spec.ts, packages/integration-tests/src/scenarios/control-stream-authz.integration.ts, docs/cadre/action-progress.md, docs/cadre/control-replication.md, docs/cadre/control-security.md
----

# Asking the cadre's other machines which blocks they hold

## What it does

- **Protocol.** `/sereus/block-holdings/1.0.0` on the control network: one request, one response, at most 512 blocks, 32 streams at once. Only cadre members may ask; the check is the `members` class in `control-protocol-guard.ts`, as for formation-ready, so the handler makes none itself. The responder reads raw storage it already has open and nothing else.
- **Prober.** While any action waits for blocks, the node asks at start, then after 5 s, doubling to 5 min, per storage scope. The waits start over when one of the party's machines comes online. A round never overlaps another of the same scope.
- **A way back for `control-writes`.** When no named block of the control database is awaited but some were never named (`blocks-unnamed`, `too-many-blocks`), the node asks about every block in its own control store. Once all are held, the count is cleared and the record returns to `held`. The count is read before the store is listed, so a commit made during the ask stays counted.

To try it: `DEBUG=sereus:cadre:block-holdings*`, then `node.actionProgress('control-writes')` or `node.whenActionReaches('control-writes', 'held', { budgetMs })` after a restart.

## Decisions to check

- **A strand whose storage is closed on the responder is answered `unavailable`.** `resolveStrandStorage` would create a store for a strand the machine does not run, and could open one a second time beside a launch. A hibernated strand's storage stays open, so that case is answered.
- **Unconnected machines are not dialed for the control scope.** The reconcile passes already dial them. They are listed as `machine-unreachable` when nobody else could be asked. For a strand, all the party's own machines that store it are asked, connected or not.
- **`machine-unreachable` is shown only when no machine could be reached**, as the ticket says, and never from the round at node start, when connections are still being made.
- **A block whose latest local revision is its deletion counts as held** once some machine has replied. Neither push carries deletions, so it could otherwise be awaited forever. This is not in the ticket.
- **`pursuing` is now true for an action with unnamed blocks**, because the node does ask about them. This changed one expectation in `control-write-progress.spec.ts`, from false to true.
- **`awaitUntraced` is documented as control-database only**, because the whole-store ask covers only that store.

## Checked by reading

- Another party's machine is never asked: the control scope uses the authorized members, and a strand scope uses `readPartyStrandPeers(...).live`, which lists the party's own machines without this one.
- The prober starts no fetch, push, launch or wake.

## Tests

- `block-holdings-protocol.spec.ts` (one test): `decideHoldings` for an equal, higher and lower revision, a block with no committed revision, and an absent block.
- `block-holdings-prober.spec.ts` (two tests, fake timers, real tracker, fake machines):
  - `control-writes` returns to `held` after an unnamed commit once the whole store is held; a deleted block does not prevent it; a commit made during the ask stays counted; the asking stops afterwards.
  - Machines are named unreachable only while none can be reached, and one coming online starts the waits over.
- `block-holdings-restart.spec.ts` (one test, two real nodes): a write made while B is off reaches B by push. A then restarts with the record as it stood before that, plus one unnamed commit, and settles both by asking. With the prober's `start` stubbed out, an earlier form of this test, without the unnamed commit, failed as it should.
- `control-stream-authz.integration.ts`: the new protocol is in the list a non-member is refused on.

The restart spec had a race of its own, now fixed. B dialed the restarted A, and could be handed its old connection to A while that was still closing; the two then never met. The restarted machine now dials. It passed 9 of 9 runs since; before the fix it failed in 3 of 8.

## Known gaps

- **No real-network test covers a strand scope.** Only the fake-machine prober spec does. `strand-founding-reported-as-an-action` brings the first scenario.
- **The deleted-block rule is tested only with fakes.**
- **A node with no storage configured** cannot be asked and cannot do the whole-store ask, yet its action still reads `pursuing: true`. In the doc's limits.
- **A machine running a build without this protocol** reads as `machine-unreachable`, though it may be connected. In the doc's limits.
- **A strand that none of the party's other machines runs** reads `blocks-unheld` with `pursuing: true`, although nobody is asked. In the doc's limits.
- **Two actions awaiting one block at different revisions** are asked about at the higher one only, so the lower one can settle later than it could.

Tripwires, as `NOTE:` comments in `block-holdings-prober.ts`: 32 requests to each machine per round at the 16,384-block limit (`batches`), and reading the whole control store's metadata each round while unnamed blocks remain (`askWholeStore`).

Notes for later work are appended to `extension-writes-reported-as-actions`, `strand-founding-reported-as-an-action` and `machine-added-reported-as-an-action`.

## Validation

- `yarn lint` (with the docs check) and `yarn typecheck`: clean. cadre-core's `dist` was rebuilt after the last source change.
- cadre-core, full suite in four shards: 2,925 passed, 1 skipped. That was before the last edits to two of the new specs, which were rerun on their own.
- Full suites of cadre-cli, cadre-client, cadre-host, cadre-notifier, cadre-provider, cadre-rn and the three reference apps: no failures. quereus-plugin-sereus was not run; nothing in it changed.
- Integration, 21 of the 92 scenario files, 48 tests, no failures: `control-stream-authz`, `control-offline-read-after-restart`, `control-delete-while-alone-convergence`, `control-write-while-alone-convergence`, `control-bring-up-quiet-period`, `control-members-restarted-together`, `control-db-two-node-convergence`, `control-cohort-three-node-isolation`, `control-cohort-auto-convergence`, `control-write-degraded-cohort-member`, `machine-removal`, `relay-only-control-addr`, `strand-late-cadre-join`, `strand-always-on-replica-survives-phone-loss`, `strand-activity-wakes-hibernating-member`, `push-wake-e2e`, `write-after-always-on-restart`, `strand-offline-queue-survives-restart`, `strand-removal-cuts-network`, `strand-moves-between-cadres`, `multi-party-workflows`. `message-cost-accounting` is opt-in and skipped itself, so the extra control-network traffic was not measured.
