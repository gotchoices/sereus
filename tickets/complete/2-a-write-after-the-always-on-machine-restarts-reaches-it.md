description: The lost-message bug is now proved closed by a test: when a shared workspace's always-on machine restarts, the guest's next message reaches it. The reproduction from an open pull request was brought in and passes.
architecture: docs/network/strand-addressing.md
files:
  - packages/integration-tests/src/scenarios/write-after-always-on-restart.integration.ts (new; adopted from PR #78)
  - packages/integration-tests/src/harness/node-fixtures.ts (`ControlNodeOpts.strandListenPortStore`, `loopbackWsPort`)
  - docs/contributing/topology-coverage.md
  - tickets/backlog/feat-strand-redial-notices-a-peer-coming-back.md
----

# What landed

The mechanism landed in `a-strand-node-rebinds-the-listen-port-it-last-used`. This ticket is the end-to-end proof that the reported defect is closed, adopted from [PR #78](https://github.com/gotchoices/sereus/pull/78) as the ticket asked.

`write-after-always-on-restart.integration.ts` runs two arms over one topology — a dedicated relay, the inviting party's phone (stopped once the invitation is answerable), its always-on `server` machine restarted over kept storage and kept node-local stores, and another party's relay-only joiner. The joiner writes, the machine restarts, the joiner writes again, and each write must be reported held by another machine; with the phone off the restarted machine is the only one that can hold it. The first arm gives the machine a relay reservation, whose circuit address survives a restart however the direct port moves, and is the control that passed before the mechanism existed. The second puts it in public mode (`enableRelay: false`), which is the reported failure, and additionally asserts its strand node's direct listen port is unchanged across every restart.

The harness gained `ControlNodeOpts.strandListenPortStore`, forwarded as `strandListenPorts: { store }` beside its `strandNetworkStateStore` sibling, so a scenario can hand both incarnations of a restarted node one record of the ports it bound.

**Why the port assertion is there, and it is not the reason the ticket predicted.** The ticket expected the always-on machine to be unable to dial a relay-only joiner. It can: in public mode it has no relay *reservation* but it keeps the circuit-relay *transport*, and it reaches the joiner's circuit address whenever its kept strand network state still names it. The write landing is therefore not on its own evidence that the remembered port did anything — the implement stage observed one public-mode run where the connection carrying the write was `inbound` at the joiner, a route that would have delivered it whatever the port became, and almost certainly how the one run in twelve passed before the fix. The port assertion is the arm's only evidence for the mechanism itself; `FORGET_NETWORK=1` is the profile where nothing on the machine names the joiner and the joiner's own dial is the only route left. All of this is recorded in the arm's own comment.

# Review findings

## Checked

Read the implement diff (`ticket(implement): a-write-after-the-always-on-machine-restarts-reaches-it`) before the handoff summary, then diffed the adopted file against `origin/write-after-always-on-restart-scenario` to see exactly what the pull request wrote and what was changed on adoption.

**The arm is not vacuous — confirmed by mutation, not by argument.** The handoff declined to add a unit test for the harness's new forwarding line on the grounds that the scenario already proves it. Verified by deleting that one line and running the public arm: the restarted strand node took a fresh port (60904 then 60923) and the arm failed on the port assertion with the message that names the cause. Line restored, and the full default run re-confirmed green afterwards. The decision to add no test is right, and it is now a measured claim. One correction to the handoff's wording: `test/control-node-config.spec.ts` pins one sibling store, `bootstrapPeerStore`, not two — `strandNetworkStateStore` and `joinedStrandStore` are unpinned there as well.

**What the arm would accept as a pass.** The write path, the port assertion and the measurement were read for routes by which a passing run could prove nothing. One was found and fixed (below). The port assertion's own failure mode — tripping because the remembered port could not be rebound rather than because the mechanism is broken — is real but correct to fail on either way, and is now stated accurately at the site.

**The published explanation against the code.** The handoff reports that the ticket's timing reasoning was wrong: the redial loop dials immediately on `peer:disconnect`, and 21.5 s is the backoff after a round that reached nobody. Checked that no document carries the wrong version. `docs/network/strand-addressing.md` → "Redialed by cadre-core while no member is connected" already says "A disconnect triggers a new look at once" and describes the backoff as following a failed round. Nothing to correct in docs; the mistake was in ticket prose only.

**Docs.** `docs/contributing/topology-coverage.md` is the one place scenario files are listed, and `scripts/check-docs.mjs` enforces that index in both directions, so the new row is mandatory and is verified by `yarn lint`; its "not covered" cell matches what the arms actually leave out. The harness's options are documented nowhere by design, so the new option needed no doc. Nothing else the change touches describes the restart behaviour.

**Gates.** `yarn lint` (ESLint + `check:docs`, 75 files), `yarn build`, `yarn workspace @serfab/integration-tests typecheck`: clean. `yarn workspace @serfab/integration-tests test test/`: **4 files, 49 passed**. The scenario itself, after the changes below: default both arms green (13.2 s and 7.6 s of test time); `FORGET_NETWORK=1 DOWN_MS=5000` public arm green, with the joiner's connection `outbound` as that profile predicts; `LINK_MS=60 BUSY=0.5 DOWN_MS=5000 RESTART_ROUNDS=2` public arm green, port unchanged across both restarts, m2 held after 2,636 ms and m3 after 3,212 ms. The whole file runs in about 70 s wall clock including transform, so it is comfortably agent-runnable — the handoff's caution about the *full* integration suite still stands, and that suite was not run. No pre-existing failure surfaced, so `tickets/.pre-existing-error.md` was not written.

## Found and fixed in this pass

- **A write could be reported held by an event belonging to an earlier write.** The adopted scenario tracked held-ness in a single `heldAt` timestamp, reset before each write and set by any `strand:commit-durability` carrying `heldElsewhere` or any `strand:commit-held` for the strand. `StrandCommitRecord.reportHeld` forwards `strand:commit-held` unconditionally, including for a commit already reported held, and it fires when the under-replication drain settles a commit — which for a commit made before a restart can be when the restarted machine takes its copies, after the next round's reset. The next write would then be reported held without having gone anywhere, and its measured delay would be meaningless. Now keyed on the commit id, using this repo's existing idiom for exactly this (`joiner-first-commit-over-slow-relay.integration.ts`): the insert carries `returning StampId() as Tx` and the wait is for that id in a `Map`. Found by reading, not by a failing run — the stale event did not demonstrably fire in any run above, and the round-2 measurements after the fix (2,636 ms, 3,212 ms) match the handoff's (2,539 ms, 3,217 ms), so the defect was latent rather than observed. The fix costs nothing and makes every number the arm prints unambiguous.

- **The loopback-port parse was duplicated by this diff.** `strandDirectPort` re-implemented the loopback WebSocket address match that `node-fixtures.ts`'s `sameListenAddr` already owned — one regular expression in two files, where drift would make this scenario and every restart-over-the-same-address scenario disagree about what a loopback address is. Extracted as `loopbackWsPort(addrs)` in the harness and used by both. `sameListenAddr` also stopped treating port 0 as "not found" on the way past (`!port` became `port === undefined`), which is unreachable today but was wrong.

- **The in-round comment contradicted the arm's own comment.** It claimed that if the remembered port could not be rebound "there is then no route by which the write could reach anyone" — but the arm comment, correctly, says the machine can dial the joiner's circuit address when its kept network state names it, which is a route that does not depend on the port. Rewritten to say what the assertion is for and what tripping it means, and the two retellings of the pre-fix failure rate were cut down to the one at the arm.

## Decided, and recorded at the site

- **`FORGET_NETWORK=1` stays off by default.** It is the stricter proof, and the handoff left the call to the reviewer. A cadre-host node keeps its strand network state across a restart, so the default arm is the restart a deployment actually performs; and the round's port assertion is the evidence for the mechanism in either profile, so the stricter profile buys a second route-elimination argument rather than a different verdict. Recorded as an accepted-tradeoff `NOTE:` on the knob, with its revisit condition: if the port assertion is ever relaxed, this becomes the only arm that cannot pass by the machine dialing back.

- **The connection-direction log line earns its place.** It is the only thing in a passing run that distinguishes the joiner's own dial from the machine dialing back, which is the arm's one ambiguity, and it is how the `FORGET_NETWORK=1` run above was confirmed to be measuring what it claims. Kept as written.

## Weighed and left as they are

- **`nodes.push(alwaysOn)` inside the restart loop**, so the teardown stops every incarnation and a throw mid-round cannot leak the new node. Re-stopping an already-stopped node is a no-op, and two stale entries at `RESTART_ROUNDS=2` is not worth bookkeeping.

- **The teardown swallows a failed `stop()`.** The identical two lines are in `closed-join-through-inviters-always-on.integration.ts`, the sibling scenario this one is modelled on; changing one copy would make them disagree for no gain. Worth revisiting for both at once if a teardown failure ever makes a following scenario flaky.

- **A malformed knob gives `NaN` rather than being refused.** Every knob-driven scenario in this suite reads its environment the same way; this is not the place to change the convention.

- **No test was added, and none was cut.** The adopted scenario is itself the reproduction of the reported bug at the lowest layer that reproduces it, and the one piece of new wiring is proved non-vacuously by it, as the mutation above shows.

# Not covered, and why

- **Several strands on one machine** — outside this scenario's shape. Covered by construction in the mechanism, which keeps one record per strand id, and by nothing else.
- **A remembered port taken by something else while the node is down** — not run. It needs a second always-on machine in the topology, and with one present the write can be held by *that* machine, so the profile would measure something other than what the arm asserts. If someone builds it, the thing to read is whether the re-attempt fires and the arm then passes on a new port.
- **The mechanism's bounded re-attempt is unexercised end to end.** Across every public-mode restart observed here and in the implement stage, including every `DOWN_MS=0` fast restart, the port came back unchanged. Its rules are unit-tested in the prerequisite ticket.
- **Platform.** Every run was on Windows 10 over loopback. Whether a listening socket's port is immediately rebindable after its process exits is operating-system behaviour, so the fast-restart result is a Windows result. The same `DOWN_MS=0` run on Linux or macOS is the one check this ticket cannot make.
- **A hibernation wake** rather than a process restart — the wake rebuilds the runtime through the same build path, so the restart covers the code.
- **A joiner that is itself restarted** — it is relay-only and binds no direct listener, so it has nothing to remember; `joiner-first-commit-over-slow-relay`'s restart arms cover it.
- **The residual redial delay** — up to five minutes after a long outage before the other side's next round. Still `backlog/feat-strand-redial-notices-a-peer-coming-back`, which this change annotated: stable ports mean a returning machine is at the address the joiner already holds, so the wait is all that remains of the reported symptom.

# Still open for a human

[PR #78](https://github.com/gotchoices/sereus/pull/78) is still open and is ready to close once this commits: `gh pr close 78 --comment "Adopted in <commit>; see tickets/complete/2-a-write-after-the-always-on-machine-restarts-reaches-it.md"`. Closing someone else's pull request is outward-facing, so no agent has done it.
