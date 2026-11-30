description: A test now proves on real network nodes that someone who only knows an invitation-only workspace's name and one machine's address cannot read it or write to it, while an open workspace still welcomes the same newcomer.
architecture: docs/strands/membership.md
files:
  - packages/integration-tests/src/scenarios/strand-stranger-is-refused.integration.ts (two tests; one anti-vacuity assertion and one accepted-tradeoff `NOTE:` added in review)
  - packages/integration-tests/src/harness/strand-machine.ts (`StrandStranger`, `attachStranger`, `strangerDatabase`, `admissionJudgeReady`)
  - docs/contributing/topology-coverage.md ("Closed-strand membership and removal")
----

# What landed

`strand-stranger-is-refused.integration.ts` — two tests on real `CadreNode`s, real strand databases and real replication — plus the harness pieces they needed. It is the on-real-nodes reproduction of [gotchoices/sereus#69](https://github.com/gotchoices/sereus/issues/69), whose fix landed in `strand-closed-admission-is-an-allowlist` with only unit-level assertions behind it.

**The topology, shared by both tests.** One serving machine of a founding party (`host`), and one serving machine of an entirely separate party (`stranger`) with no standing on the strand: no party membership key, no `Strand.MemberPeer` binding anywhere, no invitation, and not the strand-wide read secret. It is handed the strand id, the host's strand multiaddr and the app's signed schema — nothing else. Four libp2p nodes per test.

**Closed arm** (24.5 s): the stranger connects, and then reads neither the founder's `Strand.Member` row nor either `App.Data` row the host wrote, commits nothing the host can see, holds not one of the blocks the host authored while it was connected, and is in no cohort of the host's.

**Open arm** (3.6–4.5 s): the same stranger against a strand whose only difference is `Type: 'o'` — it syncs, reads the host's row, commits one the host reads back, and the host does count it as a cohort candidate. It is the closed arm's paired positive control as well as the open-strand half of the specification.

**No membership row in this fixture is written by the test.** The founder bootstrap seats `Header`/`Member`/`Manager`, the bring-up membership reconciler writes the host's own binding, and the file calls no membership writer and takes no `admitBoundPeersOnly: false`.

**Harness additions** (`harness/strand-machine.ts`, all additive): `StrandStranger` / `attachStranger` / `strangerDatabase` for a node attached to a strand it holds nothing but the id of, and `admissionJudgeReady(node, strandId, label)` for whether a closed strand's machine has read its membership rows once — without which a failed read would leave the machine in the launch window, where it admits everyone, and the whole arm would be silently vacuous.

`docs/contributing/topology-coverage.md` gained the scenario's row under "Closed-strand membership and removal".

# Review findings

## Checked

Read the implement diff (`ticket(implement): strand-stranger-is-refused-scenario`) before the handoff summary.

**The fixture reaches the mechanism — re-verified, not taken on trust.** The implement stage's deliberate-failure probe was re-run: `admitBoundPeersOnly: false` on the host machine spec in `bootHostAndStranger`, closed arm only. It fails in 4.2 s with `stranger read the founder's Strand.Member row and App.Data 'host-before' and App.Data 'host-after-dial' of the closed strand after 3 ms`. That is the bug report's own script, reproduced on this fixture and then refused by the allowlist alone. The probe patch was reverted (working tree verified clean before the review's own edits).

**The attribution argument for the stranger's `Type: 'o'` row holds.** The handoff asked for a second opinion on it. Checked against `strand-instance-manager.ts` → `buildStrandRuntime`: an open strand row builds no `StrandRevocationEnforcer`, and with no enforcer there is no `createRevocationConnectionGater`, no `authorizeInboundStream`, no `authorizePeer` on the peer-join backfill and no cohort-membership predicate at all. So the stranger gates nothing, and a block absent from its store is one the host declined to hand over rather than one the stranger refused to take. The claim is attributable to the host, as the file header says.

**The negatives are attributable to the two mechanisms the file names.** If `strandNetworkMember`'s predicate wrongly admitted the stranger, the host's cohort read would name it and the closed arm fails; if `PeerJoinBackfill`'s `authorizePeer` did, the host would push and — the stranger gating nothing — the blocks would land in its own store and the closed arm fails. Both negatives are also paired: the cohort one against the open arm's converse on the same fixture, the block one against the measured floor of host blocks authored after a baseline taken before the stranger launched (42 committed, 2 authored in the window, 6 in the stranger's own store, none of them the host's).

**Every doc citation in the new comments resolves.** `docs/strands/membership.md` → "Who the strand's machines will talk to" and `docs/strands/formation.md` → "Joining: no writes before the first sync" are headings; "Writable does not mean connected" is a bolded list item under "What the gate does not cover" — greppable by title either way, which is what the citation convention is for. The coverage-table row is accurate about what the scenario does and does not reach, and `yarn check:docs` passes it.

**Resource cleanup and fixture isolation.** Both arms stop their topology in `finally`. The two raw-storage captures are per node, so `forStrand`'s scope-collapse guard is meaningful rather than decorative. The stranger's `retryUnreachableJoin` timer is `unref`'d and cleared by `releaseRuntime` on teardown, so a refused stranger leaves nothing running.

**Size and hygiene.** 479 lines, mid-pack among the 40-odd scenario files (the largest is 1,841). The header is long but is all fixture honesty and attribution — the things the code cannot say — and matches the house pattern `strand-removal-cuts-network` set.

**Tests.** No test was cut and none was added beyond the one assertion below. Both tests pay for themselves: the closed arm is the reproduction of the reported defect at the only layer that reproduces it, and the open arm pins the open-strand half of the specification while serving as the closed arm's positive control and cohort anti-vacuity pair. No unit test was added: every verdict the closed arm depends on is already pinned in `packages/cadre-core/test/strand-revocation-enforcer.spec.ts`, and what this ticket adds is the wiring, which only a real network observes.

## Found and fixed in this pass

**A stranger whose own strand errors out mid-window would have made every negative claim hold for the wrong reason.** A launch that cannot build a database because nothing answers for the strand's blocks retries as `'awaiting-peer'` indefinitely — which is the state the closed arm observed, status `'syncing'` for the whole budget. But a build that *throws* instead takes `strand-instance-manager.ts` → `retryUnreachableJoin`'s other branch: it releases the runtime and marks the strand `'error'`, which drops the libp2p node and the live store. That branch is reachable from exactly the state a refused stranger sits in, and nothing in the arm would have noticed: an errored stranger reads nothing, holds no blocks, is in no cohort and attempts no insert, so all four claims would have passed while the host's refusal went untested. The closed arm now asserts, after the read budget, that the stranger's own strand never reached `'error'`, naming `instance.error` in the message. Deliberately not a claim that it stayed `'syncing'` — a stranger that gets as far as a fork of its own is a different, still-refused shape, and the file header is explicit about tolerating it.

## Tripwires and accepted tradeoffs

**The insert arm's budget cannot fail on the outcome this fixture actually reaches** — the one weakness the handoff flagged and asked for a second opinion on. The refusal lands earlier than the bug report's script got to: the stranger's first-sync probe reads are refused, a failed read counts as "not yet", its database is never published, and so `strangerInsert` returns `no-database` without attempting anything. The `expectNeverConverges` on the host's table then polls 10 s for a row nobody ever wrote.

Recorded as an accepted-tradeoff `NOTE:` at the site rather than changed, and the handoff's proposed alternative — a second stranger built as a client, which is never first-sync gated and so always has a database — should **not** be taken. The probe run above is the new evidence: with the allowlist off, the stranger *does* get a published database and *does* read everything, and the read assertion fires at 3 ms. So the insert arm can only ever fail in a world where reads are refused but the first-sync gate publishes a database anyway. Keeping the assertion unconditional is what makes it re-arm by itself the day that posture changes; making it run only on the other branches is how it would be silently lost. A client stranger would buy a non-vacuous insert arm at the cost of a vacuous block-store arm (a client stores no blocks by design), which is a worse trade on the claim this file exists for.

**`revocationEnforcers` read by field name through a cast** (the handoff's third gap). No action: the site already carries a `NOTE:` naming the risk and the remedy — "if that ever bites, have the manager expose a test-only probe and type it" — and that revisit condition has not tripped. `admissionJudgeReady` is also the one such read that throws rather than degrading to `false`, which is the right posture for a claim about what a machine refuses, and the implement stage extended the existing `NOTE:` to say so.

**No ticket filed.** Nothing found rises to the filing bar: the one real defect was a vacuity hole in a test assertion, fixable in place in a line, and the remaining concerns are a documented tradeoff and a decision already recorded at its site.

## Considered and declined

`hostConnectionsToStranger` in the scenario duplicates the harness's `strandConnectionsTo`, which takes a `StrandMachine` on both ends. Widening the harness parameters to a structural endpoint type would delete three lines and touch a module six scenarios import; the local helper carries a comment saying exactly why it exists, so the duplication is legible rather than accidental. Left alone.

# What was run

- `yarn lint` (ESLint + `check:docs`) — clean, before and after the review's edits.
- `yarn workspace @serfab/integration-tests typecheck` — clean.
- `strand-stranger-is-refused` — 2 tests, pass (closed arm 24.5 s, open arm 4.5 s, 79 s file wall clock including vitest transform and import). Run once as handed off and once with the new assertion.
- The deliberate-failure probe — fails as documented, in 4.2 s.
- **Not run**, with reason: the other five scenarios that import `harness/strand-machine.ts`. The implement diff changes no existing line of executable code in that module — the only edits outside the new exports are header prose, one added type-only import and one field on a module-private interface that nothing else reads — so a run of those files would exercise nothing this ticket touched. `strand-removal-cuts-network` (the file most entangled with that module) was already run green at implement.

# What is still open

Recorded in the file header and the coverage table, not as tickets: relayed connections (needs the relay-only two-party fixture — the same gap `strand-removal-cuts-network` states); a second serving machine, so nothing covers a stranger that dials a machine whose membership snapshot is stale; a stranger that holds the strand-wide read secret.

The two long arms of `joiner-first-commit-over-slow-relay` remain unobserved since the allowlist flip (carried over from `strand-closed-admission-is-an-allowlist`; past what a foreground agent run can hold). Unrelated to this ticket's diff, but still true.
