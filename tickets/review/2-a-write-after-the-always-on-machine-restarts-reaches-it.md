description: The lost-message bug is now proved closed by a test: when a shared workspace's always-on machine restarts, the guest's next message reaches it. The reproduction from an open pull request was brought in and now passes.
architecture: docs/network/strand-addressing.md
files: packages/integration-tests/src/scenarios/write-after-always-on-restart.integration.ts (new; adopted from PR #78), packages/integration-tests/src/harness/node-fixtures.ts (`ControlNodeOpts.strandListenPortStore`), docs/contributing/topology-coverage.md, tickets/backlog/feat-strand-redial-notices-a-peer-coming-back.md
----

The mechanism landed in `a-strand-node-rebinds-the-listen-port-it-last-used` (now in `complete/`). This is the end-to-end proof that the reported defect is closed, adopted from [PR #78](https://github.com/gotchoices/sereus/pull/78) as the ticket asked.

# What landed

**`packages/integration-tests/src/scenarios/write-after-always-on-restart.integration.ts`** (new), taken from `origin/write-after-always-on-restart-scenario` and nothing else from that branch. Its topology, restart-over-kept-storage, held-elsewhere measurement and knobs (`RESTART_ROUNDS`, `HELD_MS`, `DOWN_MS`, `LINK_MS`, `BUSY`, `FORGET_NETWORK=1`) are as the pull request wrote them. Four changes:

- A `MemoryStrandListenPortStore` in the `kept` object and in `alwaysOnConfig`, so a new `CadreNode` over those objects is a restart in this respect too. A comment at the site says why the memory store rather than the file one `cadre-cli` opens.
- `it.fails` → `it` for the public-mode arm, with its comment rewritten to what the arm now asserts (see "The finding that changes how this arm reads" below — the rewrite says more than the ticket anticipated, because the measurements contradicted part of the ticket's reasoning).
- The public-mode arm asserts the strand node's direct port is unchanged across every restart, and logs it. Not asserted in the relay arm, deliberately: that arm is the control, it passes on the circuit address, and tying it to the direct port would stop it being an independent one.
- One log line per round naming the joiner's open strand connections **with their direction**. This is diagnosis the arm needs rather than decoration — it is what distinguishes a real pass from a pass by another route, and it cost three runs to establish, which the next reader should not have to repeat.

**`packages/integration-tests/src/harness/node-fixtures.ts`**: `ControlNodeOpts.strandListenPortStore`, forwarded as `strandListenPorts: { store }`, following `strandNetworkStateStore` at both of its sites (the type import, the option declaration, the config build).

**`docs/contributing/topology-coverage.md`**: a row in "Relay and reachability" — the section whose subject is reachability — naming both arms and what is not covered.

**`tickets/backlog/feat-strand-redial-notices-a-peer-coming-back.md`**: one line in its "Why" section recording that stable ports landed and that the redial wait is the whole of what remains of the reported symptom.

# The finding that changes how this arm reads

**The write landing is not by itself evidence that the fix works, and the reason is not the one the ticket named.** The ticket expected the always-on machine to be unable to dial a relay-only joiner. It can: in public mode it has no relay *reservation*, but it keeps the circuit-relay *transport*, and it reaches the joiner's circuit address whenever its kept strand network state still names it. On one of the nine public-mode runs the connection that carried the write was `inbound` at the joiner — the machine dialed out, a route that would have delivered the write whatever the port became. That is almost certainly how the one run in twelve passed before the fix.

So the **port assertion is this arm's only evidence for the mechanism**, which is what the ticket predicted the need for even though it predicted the wrong reason. `FORGET_NETWORK=1` is the profile where nothing on the machine names the joiner; there the connection was `outbound` at the joiner every time, and the joiner's own dial is the only route left. All of this is recorded in the arm's comment at the site.

**The ticket's timing reasoning was also wrong, in a way that does not weaken the arm.** It said the joiner's "first round after a disconnect is about 21.5 s". Measured: `StrandPeerRedialLoop` dials immediately on `peer:disconnect`; 21.5 s is the backoff *after a round that reached nobody*. With `DOWN_MS=5000` that immediate round fires during the outage, fails, and schedules the next for 21.5 s — confirmed in the `sereus:cadre:strand-redial` log. The write is nonetheless held 1.2–3.2 s after the commit, so delivery is carried by a dial the write path itself makes, not by a redial round and not by the peer-join catch-up push the ticket credited. The arm asserts the outcome, which is correct either way; what was wrong was only the published explanation, and it is now right in the file.

# Measured results

Every run on Windows 10, loopback, in the foreground. **No arm failed and no flake was seen: 9 public-mode runs, 9 passes; 4 relay-arm runs, 4 passes.**

| Profile | Result | Port across restart | `m2`… held after |
|---|---|---|---|
| default, both arms (×4) | pass | unchanged every time | relay 33–1830 ms; public 1206–1386 ms |
| `LINK_MS=60 BUSY=0.5 DOWN_MS=5000 RESTART_ROUNDS=2`, public | pass | unchanged on both restarts | 2539 ms, then 3217 ms |
| `FORGET_NETWORK=1 DOWN_MS=5000`, public (×3, one with `DEBUG`) | pass | unchanged every time | 1516–1549 ms |

**Across all 10 observed public-mode restarts the strand node came back on the port it last bound — including every `DOWN_MS=0` restart**, which is the fast-restart case the ticket called the most likely way the mechanism quietly fails to apply. The mechanism's bounded re-attempt therefore never fired, so it is unexercised end to end (its rules are unit-tested in the prerequisite).

# Use cases to test and validate

- **Both arms at default** — `yarn workspace @serfab/integration-tests test src/scenarios/write-after-always-on-restart.integration.ts`. The public arm must log `strand node direct port N → N` and hold the write.
- **`FORGET_NETWORK=1`** — the profile that actually proves the joiner finds the machine. Check the logged connection direction is `outbound`. Worth considering whether this should be the public arm's default; I left the knob as the pull request had it rather than change the shape of the adopted scenario, and that call is a reviewer's.
- **The stress profile** — `LINK_MS=60 BUSY=0.5 DOWN_MS=5000 RESTART_ROUNDS=2`.
- **A port already taken on restart** — not run. It needs a second always-on machine in the topology, and with one present the write can be held by *that* machine, so the profile measures something different from the arm. If a reviewer builds it, the thing to read is whether the re-attempt log fires and the arm then passes on a new port.
- **Platform.** Every run here was on Windows. Whether a listening socket's port is immediately rebindable after its process exits is operating-system behaviour, so the fast-restart result above is a Windows result. The same `DOWN_MS=0` run on Linux or macOS is the one check this ticket cannot make.

# Not covered, and why

- **Several strands on one machine** — out of this scenario's shape, as the ticket said. Covered by construction in the mechanism (one record per strand id) and by nothing else.
- **A hibernation wake** rather than a process restart — the wake rebuilds the runtime through the same build path, so the restart covers the code. No arm added.
- **A joiner that is itself restarted** — it is relay-only and binds no direct listener, so it has nothing to remember; the existing `joiner-first-commit-over-slow-relay` restart arms cover it.
- **A wake while the joiner is mid-redial** — the port is the same either way, so a dial in flight either lands or its next round does. No knob reproduces it deterministically.
- **The residual redial delay** — up to five minutes after a long outage before the other side's next round. Still `backlog/feat-strand-redial-notices-a-peer-coming-back`, now annotated.

# Tests

The adopted scenario is the test, at the lowest layer that reproduces the reported bug. **Nothing else was added.** In particular no unit spec pins the harness's new `strandListenPortStore` forwarding, even though `test/control-node-config.spec.ts` has that shape for two sibling stores: drop the forwarding line and the always-on machine gets an in-memory store that dies with it, the port moves, and the scenario's own port assertion fails — so the wiring is already proved non-vacuously by a test that exists.

# Gates

`yarn lint` (ESLint + `check:docs`, 75 files), `yarn build`, `yarn workspace @serfab/integration-tests typecheck`: clean. `yarn workspace @serfab/integration-tests test test/` (the suite's own unit specs, which include `control-node-config.spec.ts` and the stale-build targets): **4 files, 49 passed**. No pre-existing failure surfaced, so `tickets/.pre-existing-error.md` was not written. The full integration suite was not run — its wall clock puts it outside what a ticket can run (see the runner's 10-minute idle rule); the harness change is purely additive and no other scenario passes the new option.

# Still open

**PR #78 is still OPEN and is ready to close** once this commits. I did not close it: the scenario has not landed on `master` yet at the time of writing, and closing a pull request is outward-facing. `gh pr close 78 --comment "Adopted in <commit>; see tickets/complete/…"` once the commit exists.

# TODO

- Run the profiles above, in particular `FORGET_NETWORK=1`, and decide whether it should be the public arm's default.
- Check the adopted scenario for anything the pull request left that this repo would not write today — it was taken as-is apart from the four changes listed.
- Weigh whether the connection-direction log line earns its place, or whether the port assertion alone is enough.
