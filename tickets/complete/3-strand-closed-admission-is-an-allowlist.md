description: An invitation-only workspace's machines now serve only the machines the workspace has a record of, instead of serving any stranger who learns the workspace's id and one machine's address. Machines that were thrown out are still refused as before.
architecture: docs/strands/membership.md
files: packages/cadre-core/src/strand-revocation-enforcer.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/peer-join-backfill.ts, packages/cadre-core/src/strand-reactivity.ts, packages/cadre-core/src/strand-admission-protocol.ts, packages/cadre-core/src/types.ts, packages/cadre-core/src/index.ts, packages/cadre-core/test/strand-revocation-enforcer.spec.ts, packages/integration-tests/src/harness/node-fixtures.ts, packages/integration-tests/src/harness/topology.ts, docs/strands/membership.md, docs/strands/keys.md, docs/strands/lifecycle.md, docs/strands/app-schema.md, docs/cadre/removing-machines.md
----

# What landed

Closed-strand admission is an allowlist. [gotchoices/sereus#69](https://github.com/gotchoices/sereus/issues/69) reported that a `Database` holding only a closed strand's id, one serving machine's address and the app's schema read every row and committed an insert. A closed strand's machine now serves a peer only if it holds a `Strand.MemberPeer` binding for it under a live `Strand.Member` row, has just taken that peer's in-band admission proof, or has not yet managed to read its own membership rows.

Implemented in `ticket(implement): strand-closed-admission-is-an-allowlist`. Four verdicts moved from `isRevoked` to `isAdmitted`:

- **`authorizeStream`** — the fail-closed per-stream gate on the four `/optimystic/strand-<id>/{repo,cluster,sync,block-transfer}` protocols and the blob protocol. This is the one that closes both halves of the report, because every row read and every transaction commit travels one of them.
- **The cohort predicate** (`isNetworkMember`), composed in a module-level `strandNetworkMember` helper that ANDs the admission verdict with the existing removed-own-machine exclusion and returns `undefined` when neither applies, so an open strand still gets no predicate. It is now passed for every closed strand, not only when the offline queue is configured.
- **`PeerJoinBackfill`'s `authorizePeer`**, for closed strands only — the one remaining path that would otherwise hand an unclaimed peer the strand's blocks.
- **A node-level switch**, `StrandRevocationEnforcementConfig.admitBoundPeersOnly`, default true, which moves the verdict only.

Three hooks deliberately stayed on `isRevoked`, each argued at its site: `denyInboundEncryptedConnection` (refusing an unplaced peer's connection would refuse the proof that places it), `denyDialPeer` (an allowlist would refuse the seed machine a joiner was given) and `denyInboundRelayReservation` (a wrongly denied reservation is not self-healing, and what a stranger gets from one is forwarding capacity, not rows).

Five integration fixtures were repaired: four took `admitBoundPeersOnly: false` because their machines deliberately hold no party identity key (`strand-membership-closed-strand-e2e`, `strand-membership-second-machine`, `strand-removal-cuts-network`, the closed-strand arm of `multi-party-workflows`), and `strand-party-removal-via-formation-e2e` was repaired without it — the implement pass found that freezing a machine's refresh schedule freezes the admission evidence it holds, not only when it cuts, so its host machines run the production schedule now and only the joining party's are suspended. That fact is documented at both ends, on `autoRefresh` and on the harness's `revocationSuspended`.

# Review findings

The implement diff was read before the handoff. Everything below was checked by reading the code and running it.

## Fixed in this pass (minor)

- **Three documents still carried the pre-allowlist claim.** The implement pass rewrote the prose it set out to rewrite and missed the limits bullets that say the opposite:
    - `docs/strands/lifecycle.md` → "Limits and accepted tradeoffs" said "No strand admits peers by membership … a closed strand's node refuses only the machines recorded for removed members … so a peer that knows the strand id and reaches a serving machine can read either kind". That is the bug report restated as documentation, in the same file whose "Isolation is separation" section the pass did fix. Now scoped to open strands, with the closed case pointing at the new section.
    - `docs/cadre/removing-machines.md` → "A modified client can return to a strand as a stranger. A strand's network admits a peer with no binding". Now says what actually gets such a machine back in: an admission proof signed with the party membership key it still holds, until the party's key replacement lands.
    - `docs/strands/app-schema.md` → "What enabling exposes" said a peer that was never a member "is denied by neither layer, exactly as for the database protocols". The database protocols now deny it, which is exactly what makes change notifications the one thing it can still open — the point of the tripwire the pass added in `strand-reactivity.ts`, which that document owns in prose. The same section's account of what the per-stream gate covers was corrected too (it names the blob protocol now).
- **Two source comments cited a ticket slug that resolves nowhere.** The pass left `strand-stranger-is-refused` in two fixture headers; the ticket is `strand-stranger-is-refused-scenario` (the scenario FILE will be `strand-stranger-is-refused.integration.ts`, which does not exist yet). Both now name the ticket. A third, in `strand-admission-protocol.spec.ts`, still cited this ticket as future work ("the flip to an allowlist … relies on this distinction"); rewritten to state the distinction instead. This is the class `debt-source-comments-contradict-the-code-or-cite-unresolvable-tickets` tracks, so no new instance was left behind for it.
- **One duplicate unit test cut.** `authorizeStream` is now a one-line delegation to `isAdmitted`, and the pass added "admits everyone before the first successful read (the launch window)" at the gate layer on top of the `isAdmitted` test that already pins exactly that ("admits everyone until a read lands, then only the claimed — and never un-readies"). The gate's describe block keeps the three tests that pay for themselves: the whole verdict through the gate, the synchronous contract, and the `admitBoundPeersOnly: false` branch. No test was added — every behaviour this ticket introduced is either pinned there or exercised by the scenarios below.
- **A stray double blank line** in `docs/strands/membership.md`, left where a sentence moved into the code example.

## Checked and found sound

- **The allowlist bites, verified rather than inferred.** `admitBoundPeersOnly: false` was removed from `strand-membership-second-machine` and the scenario re-run: it fails at bring-up with `StrandAwaitingFirstSyncError … waited 30009 ms` — the founder refusing the unbound joiner's first sync. Restored, it passes in 9 s. That is the handoff's own demonstration, reproduced independently on this tree.
- **The three hooks left on `isRevoked`** are each the right call, and the redial loop's own `isRevoked` (`strand-peer-redial.ts`) was correctly left alone for the same reason as `denyDialPeer`: an allowlist there would stop a joiner dialling the seed it was given.
- **`strandNetworkMember`'s self claim** was checked against `createNetworkMembershipGate` in `../optimystic/packages/db-p2p`, which returns `true` for the node's own peer id before consulting the predicate and refuses a throw or a non-boolean. The predicate is synchronous and total, as that contract requires.
- **`PeerJoinBackfill` fails closed and does not spin.** A `false` verdict marks the run `denied`, which is deliberately not a condition that re-arms the backoff timer (only a thrown push is), so a connected unclaimed peer costs one in-memory lookup per commit burst and no dial.
- **There is no launch-window hole on a client or a restarted server.** Becoming `ready` needs a successful read of the membership rows, and that read needs a coordinator, so a machine cannot start judging before it can read. A serving machine restarting over on-disk storage does become `ready` from local blocks with a possibly stale snapshot; the mutual admission proof each side presents at launch is what heals that, which is the carve-out the proof protocol exists for.
- **The opt-out is justified in all four fixtures.** The load-bearing claim was checked: `joinStrandOn` calls `ensureStrandPartyKey` on `members[0]` only (`harness/strand-join.ts`), so every other machine attaches with no party key, writes no binding and holds no key it could prove with. In each of the four, the blocker is a cross-party `Member` row that only a write travelling through the refusing machines can create, or a founder with its reconciler disarmed. `strand-membership-second-machine` could in principle keep the allowlist on party B's half, since A's machines are the ones that refuse; setting it uniformly so no half of a fixture judges by a different rule is the better fixture, and it was left as is.
- **The two questions this ticket was asked to settle are settled correctly.** The `onDone` latch (stop presenting once the reconciler finishes) and the `clearOwnMemberPeerBinding` answer (`unpublishStrand` keeps the party's `Member` row, so a leftover binding admits exactly the machines the other members already served) both hold, and each records its revisit condition at the site.

## Parked as tripwires, not filed

- **A grant-only peer leaves this node's cohorts when its grant lapses,** so block placement can move under a joiner whose durable binding has not arrived yet. `NOTE:` at `strandNetworkMember`. The same lapse at the per-stream gate was already argued at the presenter's `onDone` wiring, so this is its placement arm, parked at the site rather than restated.
- **`REJOIN_REPORT_BUDGET_MS` is load-sensitive.** `NOTE:` at the constant in `strand-party-removal-via-formation-e2e`, naming what to measure before raising it. See the failure below.
- The implement pass's own two tripwires were checked and left alone: change notifications sitting outside the per-stream gate (`strand-reactivity.ts`), and strand relay reservations having no budget (`relayServerInit` in `strand-instance-manager.ts`).

## Weighed and upheld, against the implement ticket's own words

The implement ticket's edge-case table said `admitBoundPeersOnly: false` should be "exactly today's behaviour on every hook". It is not, in one place: because the cohort predicate is now passed for every closed strand, a revoked peer is kept out of this node's cohorts even under the switch, where before a closed strand with no offline queue passed no predicate at all. Upheld — the switch turns off the allowlist, not the removal cut, and keeping a removed party's machine out of a cohort is what the cut means. The deviation is recorded at the option's declaration, which is where the next reader meets it.

## One test failure, observed once and not reproduced

`strand-party-removal-via-formation-e2e` test 2 ("re-forms after removal … reports that it is blocked") expired its 120 s wait for `strand:rejoin-blocked` on the first whole-file run of this pass, started immediately after the full 368 s unit suite and a build; test 1 of the same file took 109 s in that run against 77 s in every other. It then passed alone (31 s) and whole (33 s) on the same tree. The report's latency is the sum of ten membership reconcile passes that each attempt a strand write the remaining party refuses, so it is load-sensitive by construction — and this ticket moved that fixture's host machines to the production refresh schedule, so each host now re-sweeps and hangs up on every strand change, which is the first thing to measure if it recurs. Recorded in `tickets/.pre-existing-known.md` as a one-off with a confirm protocol, and as the `NOTE:` above. Nothing was skipped, loosened or disabled, and no budget was raised without a measurement.

## Filed as an arm on an existing ticket

The cohort predicate and the backfill push gate have no test of their own — the unit tests cover the verdict they read, not the wiring. Rather than a new ticket, an arm was appended to `implement/strand-stranger-is-refused-scenario`, whose closed arm already stands up a stranger: assert that the stranger's own raw block store stays empty, which is the negative form of a physical-store check that fixture family already has. Nothing else met the filing bar, and the site-claim grep over `backlog/`, `fix/`, `plan/`, `implement/` and `review/` found no open ticket on these sites.

## Not re-reviewed

`strand-admission-snapshot` and `strand-admission-proof-protocol`, which this builds on, were reviewed in their own passes; only their seams with this change were checked here.

# What was run

- `yarn lint` (eslint + `check:docs`) — clean, before and after the edits.
- `yarn workspace @serfab/cadre-core typecheck`, `yarn workspace @serfab/integration-tests typecheck` — clean.
- `yarn workspace @serfab/cadre-core test` — 201 files, 2745 passed, 1 skipped. Run twice, before and after the edits.
- Integration scenarios, individually, in the foreground against a rebuilt `cadre-core` dist: `strand-formation-cross-party-seed` (2), `strand-party-removal-via-formation-e2e` (2, twice whole plus once isolated — see above), `strand-removal-cuts-network` (3), `strand-membership-second-machine` (1, plus the deliberate-failure probe), `machine-removal-rotates-party-key` (2), `strand-membership-closed-strand-e2e` (9), `multi-party-workflows` (5). All pass.
- Not re-run here: the rest of the 26 closed-strand fixtures, which the implement pass ran individually, and the two long arms of `joiner-first-commit-over-slow-relay` (900 000 ms and 1 800 000 ms timeouts, past what a foreground agent run can hold). **A reviewer or CI should run that file whole.** Four of its six arms were run in the implement pass and pass; each deferred arm is a variant of one that did.

# What is still open

- **The report's own reproduction is not asserted on real nodes yet.** `strand-stranger-is-refused-scenario` is the next ticket, and now carries the cohort-placement arm as well.
- **Two arms of `joiner-first-commit-over-slow-relay`** are unobserved since the flip.
- **`admitBoundPeersOnly: false` is reachable from the harness,** which makes it easy for a later fixture to reach for it instead of seating its machines. The option's comment says so; there is no mechanical guard.
- **`docs/strands/membership.md` is at 5,987 of its 6,000-word budget.** The split is tracked as a second arm of `debt-cadre-node-doc-at-its-word-budget`, with the measurement and the suggested cut (the two adjacent admission and removal sections, about 900 words). Fitting this ticket's material also cost two edits that were not its subject — five unrelated paragraphs shortened, and one sentence folded into a code fence, where the gate counts no words. No fact was dropped; the next editor meets the same wall.
- **`### What removal does to the network` now sits before `## Removing members`,** as a subsection of the new admission section. Deliberate — the two are halves of one snapshot, and merging them bought the words — and the heading text is unchanged, so every inbound link and source citation still resolves. It does mean the network effects of removal are described before removal is introduced, which the split above is what properly fixes.
