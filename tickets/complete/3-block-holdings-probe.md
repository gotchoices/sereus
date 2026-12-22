description: A device can now ask its user's other machines which stored pieces they already hold, so "your settings are safe on another machine" comes true after a restart or a missed notice instead of waiting forever.
architecture: docs/cadre/action-progress.md
files: packages/cadre-core/src/block-holdings-protocol.ts, packages/cadre-core/src/block-holdings-prober.ts, packages/cadre-core/src/action-progress.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/control-protocol-guard.ts, packages/cadre-core/test/block-holdings-protocol.spec.ts, packages/cadre-core/test/block-holdings-prober.spec.ts, packages/cadre-core/test/block-holdings-restart.spec.ts, packages/integration-tests/src/scenarios/control-stream-authz.integration.ts, docs/cadre/action-progress.md
----

# Asking the cadre's other machines which blocks they hold

- **Protocol.** `/sereus/block-holdings/1.0.0` on the control network: one request of at most 512 blocks and one response, for cadre members only. The answering machine reads raw storage it already has open and nothing else.
- **Prober.** While any action waits for blocks, `BlockHoldingsProber` asks the party's own machines that store them: at node start, then after 5 s, doubling to 5 min, for each storage scope. The waits start over when one of the party's machines comes online.
- **A way back for `control-writes`.** When commits did not name their blocks, or the block limit was passed, the node asks about every block in its own control store. Once other machines hold all of those, the record returns to `held`.

The model, the limits and what an app sees are in `docs/cadre/action-progress.md` → "Checking with the other machines". Notes for the tickets that build on this are in `extension-writes-reported-as-actions`, `strand-founding-reported-as-an-action` and `machine-added-reported-as-an-action`.

## Review findings

### Checked

- **Round and timer logic in the prober:** overlapping rounds, a scope that empties or refills during a round, stopping during a round, and starting the waits over during a round. No defect found.
- **The count of unnamed blocks** is read before the control store is listed, so a commit made during the ask stays counted.
- **Who is asked:** this node is in neither list (`authorizedControlPeers` leaves it out, and `readPartyStrandPeers(...).live` holds only the party's other machines). Another party's machine is never asked.
- **Who may ask:** the `members` class in the guard, exercised by `control-stream-authz`.
- **Cleanup:** the prober stops before the services are taken down, and the responder unregisters before the control storage is released.
- **Optimystic's storage and push code,** for what a revision number proves. This is where the major finding came from.
- **The handoff's decisions to check:** all accepted as they are.
- **Docs:** `action-progress.md`, `control-replication.md` and `control-security.md` match the code after the changes below.

### Found and fixed here

- **`pursuing` could stay false after passing the block limit.** `loseTrack` no longer set it, so a `control-writes` record that went from `held` straight past the limit, while the control scope was already being asked about, read as not pursued until the next round. It also did not name `no-other-machine`. All three ways of starting to wait now share `awaitingHeld`. No test was added: the three paths now run the same code.
- **The doc called the answer "exact".** It is not for a forked block, so the claim is gone and the limit is listed.
- **The doc did not say why a `torn` block may be cleared** by the question about the whole store. Such a block was committed nowhere, so nothing more is lost with the device.

### Filed

- **`bug-a-forked-write-reads-as-held`** (backlog, found by reading, not reproduced). Two machines that take a block to the same revision with different content while apart each count the other as holding their write. The probe has this fault, and so does Optimystic's own announcement, which was used before this ticket and normally comes first. Fixing only the probe would change little, and comparing action ids there without leaving out the schema catalog would stop the whole-store question from ever completing, so both are one ticket.

### Tripwires

None new. The implementer's two `NOTE:` comments in `block-holdings-prober.ts` (`batches`, `askWholeStore`) are at the right sites.

### Tests

The four new tests were kept: each pins a rule with real branching or the restart case the ticket is about. None was added or cut.

### Known gaps left as they are

- No real-network test covers a strand scope. `strand-founding-reported-as-an-action` brings the first.
- The deleted-block rule is tested only with fakes.
- Two actions awaiting one block at different revisions are asked about at the higher one only, so the lower one can settle later than it could.

### Validation

- `yarn lint` with the docs check, and cadre-core's typecheck and build: clean. `dist` was rebuilt after the last source change.
- cadre-core, full suite in four shards after the last source change: 2,925 passed, 1 skipped, no failures.
- Integration, 6 of the 92 scenario files, 10 tests, no failures: `control-stream-authz`, `control-write-while-alone-convergence`, `control-delete-while-alone-convergence`, `control-offline-read-after-restart`, `control-members-restarted-together`, `write-after-always-on-restart`.
- Not rerun: the other packages' suites and the implementer's other 15 scenarios. The source change since they passed is one private method in the tracker and a comment.
