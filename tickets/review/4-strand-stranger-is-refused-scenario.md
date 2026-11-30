description: A test now proves on real network nodes that someone who only knows an invitation-only workspace's name and one machine's address cannot read it or write to it, while an open workspace still welcomes the same newcomer.
architecture: docs/strands/membership.md
files: packages/integration-tests/src/scenarios/strand-stranger-is-refused.integration.ts, packages/integration-tests/src/harness/strand-machine.ts, docs/contributing/topology-coverage.md
----

# What landed

`packages/integration-tests/src/scenarios/strand-stranger-is-refused.integration.ts`, two tests, and the harness pieces they needed. It is the on-real-nodes reproduction of [gotchoices/sereus#69](https://github.com/gotchoices/sereus/issues/69), whose fix landed in `strand-closed-admission-is-an-allowlist` with only unit-level assertions behind it.

**The topology, shared by both tests.** One serving machine of a founding party (`host`), and one serving machine of an entirely separate party (`stranger`) that has no standing on the strand: no party membership key, no `Strand.MemberPeer` binding anywhere, no invitation, and not the strand-wide read secret. It is handed the strand id, the host's strand multiaddr and the app's signed schema — nothing else. Four libp2p nodes per test (two control, two strand).

**Closed arm** (24.5 s): the stranger connects, and then reads neither the founder's `Strand.Member` row nor either `App.Data` row the host wrote, commits nothing the host can see, holds not one of the blocks the host authored while it was connected, and is in no cohort of the host's.

**Open arm** (3.6 s): the same stranger against a strand whose only difference is `Type: 'o'` — it syncs, reads the host's row, commits one the host reads back, and the host does count it as a cohort candidate.

**No membership row in this fixture is written by the test.** The founder bootstrap seats `Header`/`Member`/`Manager`, the bring-up membership reconciler writes the host's own binding, and the file calls no membership writer and takes no `admitBoundPeersOnly: false`. That is the main thing it has over `strand-removal-cuts-network`, whose FIXTURE HONESTY section explains why that file cannot do the same.

**Harness additions** (`harness/strand-machine.ts`, all additive):

- `StrandStranger` / `attachStranger` / `strangerDatabase` — a node attached to a strand it holds nothing but the id of. Not a `StrandMachine`, because a stranger's database may never be published and on a closed strand that absence is the refusal; hence an accessor rather than a field.
- `admissionJudgeReady(node, strandId, label)` — whether a closed strand's machine has actually read its membership rows once. `refreshRevocationEnforcement` never rejects, so without this a failed read would leave the machine in the launch window (where it admits everyone) and the whole arm silently vacuous. Throws when no judge is armed, including if `revocationEnforcers` is ever renamed — the one internals read in that module that must not degrade to `false`.
- One field added to the module-private `StrandManagerInternals` and a line on its existing rename `NOTE:`.

`docs/contributing/topology-coverage.md` gained the scenario's row under "Closed-strand membership and removal".

# Testing and validation

## The probe that matters — run it before trusting a pass

A refusal scenario can pass because the mechanism works or because the fixture never reached it, and the two look identical. So the closed arm was run once with `admitBoundPeersOnly: false` on the host (the deny-list-only posture the flip replaced). It **fails there in 4 ms**:

> `stranger read the founder's Strand.Member row and App.Data 'host-before' and App.Data 'host-after-dial' of the closed strand after 4 ms`

That is the bug report's own script, reproduced on this fixture, and then refused by the allowlist alone. The probe is one line (`admitBoundPeersOnly: false` on the `host` machine spec in `bootHostAndStranger`) and the file header says so. **Re-run it** rather than taking the pass on trust.

## What each test verifies, and what each assertion is worth

| Claim | Asserted as | Note for the reviewer |
|---|---|---|
| The stranger cannot read the workspace | 10 s poll of its own database for the founder's `Member` row and both `App.Data` rows | A read that throws counts as "saw nothing", logged not asserted — the gate tells a refused peer nothing on purpose |
| Its write reaches nothing | `expectNeverConverges` on the **host's** table, 10 s | See the honesty note below: on this fixture the stranger never gets a write surface at all |
| It was never handed the strand's blocks | Of the host's blocks authored after a baseline taken before the stranger launched, none is in the stranger's own raw store | Covers `PeerJoinBackfill`'s `authorizePeer`, which had no test |
| It is never chosen to hold blocks | The host's cohort does not name it | Covers `strandNetworkMember`'s `isNetworkMember`, which had no test |
| …and that claim is not vacuous | The **open** arm asserts the host's cohort *does* name the same node | Without this pair, "not in the cohort" could mean "never a candidate" |
| The connection itself survives | The host still holds a connection to the stranger | Deliberate: `denyInboundEncryptedConnection` stays on the deny set so an unplaced peer can still reach the admission proof |
| Open strands were not quietly closed | The open arm end to end | It is also the closed arm's paired positive control — a one-machine host commits alone, so the closed arm's own write proves only that the host can write to itself |

## Measurements from the run (recorded at each site)

- Host: 42 committed blocks, **2** of them authored while the stranger was connected. The anti-vacuity floor is 1.
- Stranger's own strand block store: **6** block ids, all its own schema catalog, **none** of the host's 2. This is why the compared set is narrowed to blocks authored after a baseline taken a moment before the stranger launched.
- Closed arm 24.5 s (20 s of that is the two negative budgets), open arm 3.6 s, file 74 s wall clock including vitest transform/import.

## Honest gaps — please weigh these

1. **The insert arm is weaker than it reads.** The refusal lands earlier than the report's script got to: the stranger's first-sync probe reads are refused, a failed read counts as "not yet" (`docs/strands/formation.md` → "Joining: no writes before the first sync"), and its database is **never published**. So the logged outcome is `no-database` and the insert finds no write surface to run through — the `expectNeverConverges` on the host's table is currently satisfied by a write that was never attempted. The ticket anticipated both shapes ("the stranger's connect or first read fails, **and** its insert does not commit"), and the host-side assertion is what carries the claim if the other shape ever becomes the one that happens. It is documented in the file header under "WHERE THE REFUSAL ACTUALLY LANDS", not papered over. **If a reviewer wants the insert arm non-vacuous**, the only honest way I found is a second stranger built as a client (`strandCohortMember: false`), which is never first-sync gated and so always has a database — but the ticket explicitly said not to add a second stranger, and a client's empty block store would make the block-store claim vacuous instead. I did not do it; the call is worth a second opinion.
2. **The stranger's own strand row says `Type: 'o'`.** Argued in the header (it holds no membership key, so no other row is honest, and it leaves the host as the only judge). It also has a load-bearing consequence I relied on: because the stranger gates nothing, a block that reaches it must be one the host *offered*, which is what makes the block-store claim attributable to the host's `authorizePeer` rather than to the stranger refusing delivery. Check that reasoning.
3. **`revocationEnforcers` is reached by field name through a cast.** Same pattern as the two internals reads already in that module, with the difference that this one throws instead of answering `false`. If a reviewer prefers a typed test-only probe on `StrandInstanceManager`, this is the second caller that would justify one.
4. **Not covered**, and recorded in both the file header and the coverage table: relayed connections (needs the relay-only two-party fixture — the same gap `strand-removal-cuts-network` states); a second serving machine, so nothing covers a stranger that dials a machine whose membership snapshot is stale; a stranger that holds the strand-wide read secret.

## Tripwires

None parked. Nothing here is conditional — the one soft spot is gap 1, which is a real (if bounded) weakness in an assertion rather than a "fine now, becomes work if X".

## Tests added

One file, two tests, both paying for themselves:

- **`reads nothing of a closed strand, commits nothing to it and is handed none of its blocks`** — the reproduction of the reported defect, at the only layer that reproduces it (real nodes; the row-level and verdict-level forms are already pinned in `cadre-core`'s unit suite). It is also the only test anywhere of `strandNetworkMember`'s `isNetworkMember` wiring and `PeerJoinBackfill`'s `authorizePeer` on a closed strand.
- **`is admitted by an open strand on the same topology, and reads and writes it`** — pins the open-strand half of the specification ("An open strand has no member rows, so none of this starts", `docs/strands/membership.md` → "Who the strand's machines will talk to") and doubles as the closed arm's positive control and cohort anti-vacuity pair. Not deletable without weakening the closed arm.

No unit test was added: every verdict the closed arm depends on is already pinned in `packages/cadre-core/test/strand-revocation-enforcer.spec.ts`, and what this ticket adds is the *wiring*, which only a real network observes.

# What was run

- `yarn lint` (eslint + `check:docs`) — clean.
- `yarn workspace @serfab/integration-tests typecheck` — clean.
- `strand-stranger-is-refused` — 2 tests, pass. Run three times (twice during development, once final), plus the deliberate-failure probe above, which fails as expected.
- `strand-removal-cuts-network` — 3 tests, pass (130 s). Run as the regression check on the shared harness module, since it is the file most entangled with `strand-machine.ts`.
- **Not run**: the rest of the suite. `cadre-core` was not touched at all, and the change to `strand-machine.ts` is purely additive (new exports, one field on a module-private interface, header prose), so nothing existing changed behaviour — but a reviewer who wants belt and braces should run the other four scenarios that import that module (`strand-party-removal-via-formation-e2e`, `machine-removal-rotates-party-key`, `party-key-rotation-across-parties`, `client-survives-party-key-replacement`).

# What is still open

- The two long arms of `joiner-first-commit-over-slow-relay` remain unobserved since the allowlist flip (carried over from `strand-closed-admission-is-an-allowlist`; past what a foreground agent run can hold). Unrelated to this ticket's diff, but still true.
