description: Prove the fix for the lost-message bug: when a shared workspace's always-on machine restarts, the guest's next message must reach it instead of being saved only on the guest. The reproduction already exists in an open pull request and needs to be brought in and turned into a passing test.
prereq: a-strand-node-rebinds-the-listen-port-it-last-used
architecture: docs/network/strand-addressing.md
files: packages/integration-tests/src/scenarios/write-after-always-on-restart.integration.ts (new; adopted from PR #78), packages/integration-tests/src/harness/node-fixtures.ts (`controlNodeConfig`, `sameListenAddr`, `captureRawStorage`), docs/contributing/topology-coverage.md, tickets/backlog/feat-strand-redial-notices-a-peer-coming-back.md
difficulty: medium
----

**From [PR #78](https://github.com/gotchoices/sereus/pull/78) and plan ticket `a-restarted-strand-node-is-reachable-where-its-peers-look`.** The mechanism lands in `a-strand-node-rebinds-the-listen-port-it-last-used`; this is the proof that the reported defect is closed.

## What is being proved

The reported failure: a closed strand whose only other live member is the inviter's always-on machine, in public mode — direct addresses, no relay reservation, as a cadre-host node runs. After that machine restarts, a relay-only joiner's next write commits at once with no other holder, and nothing forwards it later. The returning inviter gets every earlier message but not that one.

PR #78 reproduces this in process. Its public-mode arm is marked `it.fails` and failed in about eleven runs of twelve; against a real cadre-host 2.1.0 node on a VPS it lost the write in four of eight runs, still missing after five minutes. Its relay arm passes, because a circuit address does not change across a restart.

Once the always-on machine rebinds the port it last bound, the joiner's redial round reaches it — the first round after a disconnect is about 21.5 s at the default declared link, well inside the scenario's 120 s allowance — and the joiner's own peer-join block catch-up pushes the write it made alone as soon as the connection opens. So the public-mode arm becomes a passing case with no further change, and that single assertion covers both halves the plan ticket named: the restarted machine is found again, and the commit nobody else held reaches the cohort.

## What to do

Bring the scenario in from the pull-request branch `write-after-always-on-restart-scenario` rather than rewriting it: it already carries the topology, the restart over kept storage and node-local stores, the held-elsewhere measurement, and the knobs the plan ticket asked to cover (`RESTART_ROUNDS`, `HELD_MS`, `DOWN_MS`, `LINK_MS`, `BUSY`, `FORGET_NETWORK=1`). Three changes to it:

- Give the always-on machine a listen-port store in the `kept` object beside its storage, bootstrap peers, enrolled machines and strand network state, so a new `CadreNode` over those objects is a restart in this respect too. A `MemoryStrandListenPortStore` kept across the restart is the right fixture here, matching how `kept` already holds the network state; the durable file path is `cadre-cli`'s own wiring and is not what this scenario is testing.
- Turn `it.fails` into `it` for the public-mode arm, and replace its comment — which describes the 2.1.0 failure — with what the arm now asserts and why it used to fail.
- Log the strand node's listen addresses before and after each restart, as the scenario already does, and assert in the public-mode arm that the direct port is unchanged. Without that assertion the arm can pass for the wrong reason: the write would also land if something else reconnected the two, which is exactly how the one passing run in twelve passed before the fix.

`controlNodeConfig` in `packages/integration-tests/src/harness/node-fixtures.ts` needs the optional store input, following `strandNetworkStateStore` at the same two sites. The harness default `listenAddrs` is `/ip4/127.0.0.1/tcp/0/ws` and `sameListenAddr` returns the same shape, so the always-on machine's first start and its restart key the remembered port by the same zeroed entry — check that still holds if either is touched.

## Edge cases & interactions

The plan ticket named five profiles; each is a knob on this one scenario rather than a separate test, and the review runs them:

- **A port already taken on restart** — run the public-mode arm with a second always-on machine, or confirm from the log that the retry arm fired and the arm still passes on the new port. The write must land either way; what changes is only that it lands on the next round rather than the first.
- **A fast restart.** `DOWN_MS` defaults to 0, so the default run already restarts with no gap. If the log shows the strand node coming back on a *new* port there, the operating system had not released the listening socket, and the fix needs the bounded re-attempt named in the prerequisite ticket. This is the most likely way the mechanism quietly fails to apply.
- **A wake while the joiner is mid-redial** — the port is the same either way, so a dial in flight either lands or its next round does. Covered by inspection; no knob reproduces it deterministically.
- **A joiner that is itself restarted** — the joiner is relay-only and binds no direct listener, so it has nothing to remember. Covered by the existing `joiner-first-commit-over-slow-relay` restart arms; do not add it here.
- **Several strands on one machine** — out of this scenario's shape. Note it in the handoff rather than widening the scenario.
- **The hibernation wake path** as well as a process restart — the wake rebuilds the runtime through the same build path as a restart, so the scenario's restart covers the code. Say so in the handoff rather than adding a hibernation arm.

What this scenario does **not** close: how long the other side waits before its next redial round, which is up to five minutes after a long outage. That stays `backlog/feat-strand-redial-notices-a-peer-coming-back`. Add one line to that backlog ticket recording that stable ports landed and that the residual delay is what remains of this symptom, so the next reader does not re-derive it.

## Tests

The adopted scenario is the test: it is the reproduction of the reported bug, at the lowest layer that reproduces it. Nothing else is added — the mechanism's own rules are unit-tested in the prerequisite ticket.

## TODO

- Fetch `origin/write-after-always-on-restart-scenario` and take `packages/integration-tests/src/scenarios/write-after-always-on-restart.integration.ts` from it. Take nothing else from that branch: its other files are an unrelated origin-guard change and ticket moves that have already landed.
- Add the optional listen-port store input to `controlNodeConfig` in `packages/integration-tests/src/harness/node-fixtures.ts`.
- Put the store in the scenario's `kept` object and in `alwaysOnConfig`.
- Assert the restarted strand node's direct port is unchanged in the public-mode arm; turn `it.fails` into `it` and rewrite its comment.
- Run the scenario in the foreground, both arms, and record the measured times. Then run the public-mode arm with `LINK_MS=60`, `BUSY=0.5`, `DOWN_MS=5000` and `RESTART_ROUNDS=2`, and report each result honestly, including any arm that is flaky.
- Add the scenario to the table in `docs/contributing/topology-coverage.md`, which is the one place scenario files are listed.
- Add the residual-delay line to `tickets/backlog/feat-strand-redial-notices-a-peer-coming-back.md`.
- Close PR #78 (or say in the handoff that it is ready to close) once the scenario has landed here, so the branch does not sit as a second copy.
