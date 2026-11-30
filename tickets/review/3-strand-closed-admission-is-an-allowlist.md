description: An invitation-only workspace's machines now serve only the machines the workspace has a record of, instead of serving any stranger who learns the workspace's id and one machine's address. Machines that were thrown out are still refused as before.
prereq: strand-admission-proof-protocol
architecture: docs/strands/membership.md
files: packages/cadre-core/src/strand-revocation-enforcer.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/peer-join-backfill.ts, packages/cadre-core/src/strand-reactivity.ts, packages/cadre-core/src/types.ts, packages/cadre-core/src/index.ts, packages/cadre-core/src/strand-admission-protocol.ts, packages/cadre-core/test/strand-revocation-enforcer.spec.ts, packages/integration-tests/src/harness/node-fixtures.ts, packages/integration-tests/src/harness/topology.ts, docs/strands/membership.md, docs/strands/keys.md, docs/strands/lifecycle.md, docs/cadre/control-replication.md
difficulty: hard
----

# What landed

Closed-strand admission is now an allowlist. [gotchoices/sereus#69](https://github.com/gotchoices/sereus/issues/69) reported that a `Database` holding only a closed strand's id, one serving machine's address and the app's schema read every row and committed an insert. That no longer works: a closed strand's machine serves a peer only if it holds a `Strand.MemberPeer` binding for it under a live `Strand.Member` row, has just taken that peer's in-band admission proof, or has not yet managed to read its own membership rows.

Four verdicts moved from `isRevoked` to `isAdmitted`:

- **`authorizeStream`** — the fail-closed per-stream gate on the four `/optimystic/strand-<id>/{repo,cluster,sync,block-transfer}` protocols and the blob protocol. This is the one that closes both halves of the report, because every row read and every transaction commit travels one of them.
- **The cohort predicate** (`isNetworkMember`) — composed in a new module-level `strandNetworkMember` helper in `strand-instance-manager.ts`, which ANDs the admission verdict with the existing removed-own-machine exclusion and returns `undefined` when neither applies, so an open strand still gets no predicate at all. Previously this option was passed only when the offline queue was configured; it is now passed for every closed strand. Without it an unclaimed peer's requests would be refused while this node still chose to place the strand's blocks on it.
- **`PeerJoinBackfill`'s `authorizePeer`** — passed for closed strands only. Its module comment's argument for passing none ("anything that speaks the block-transfer protocol already receives cohort replicas") was true under a deny list and false under an allowlist; that bullet is rewritten.
- **A node-level switch**, `StrandRevocationEnforcementConfig.admitBoundPeersOnly`, default true. False answers "not revoked" from `isAdmitted` and changes nothing else — the snapshot is still derived, the admission exchange still runs and proofs still place, because a machine on the deny-list posture must still be able to tell a joiner it was admitted while that joiner is talking to an allowlisted machine in the same breath.

Three hooks deliberately stayed on `isRevoked`, each with the argument recorded at its site: `denyInboundEncryptedConnection` (refusing an unplaced peer's connection would refuse the proof that places it), `denyDialPeer` (an allowlist would refuse the seed machine a joiner was given) and `denyInboundRelayReservation` (a wrongly denied reservation is not self-healing, and what a stranger gets from one is forwarding capacity, not rows).

# How to test it

## The claim that matters

The report's own reproduction is the test: build a `Database` with nothing but a closed strand's id, one serving machine's strand address and the app's schema, and confirm that reads fail and an insert does not commit. That scenario is ticket `strand-stranger-is-refused-scenario`, which is next in `implement/` and is **not** covered here. What this ticket proves is one layer down.

**`yarn workspace @serfab/cadre-core test strand-revocation-enforcer`** — 48 tests. The ones that pin this change:

| Test | What it verifies |
|---|---|
| `serves a claimed peer and a peer that proved a claim, and refuses everyone else` | The gate's whole verdict: claimed → served, stranger → refused, revoked → refused, proof-holder → served. Replaces a test that asserted `total-stranger` was served. |
| `admits everyone before the first successful read (the launch window)` | A machine that has read nothing serves everyone — the window that cannot be removed, because the membership rows need a database that needs the strand's other machines. |
| `serves an unclaimed peer again under admitBoundPeersOnly: false, and still refuses a revoked one` | The escape hatch moves the verdict only; the removal cut stands. |

No test was added for the `isNetworkMember` or `authorizePeer` wiring — each is one predicate passed to one option — and none for "a proved grant admits" at the `authorizeStream` layer, because `isAdmitted` already pins that one behaviour (`admits a peer with no binding once it has proved a claim in-band`) and `authorizeStream` is now a direct delegation.

## Evidence the gate is actually live

Hand-verified rather than inferred: `admitBoundPeersOnly: false` was removed from `strand-membership-second-machine.integration.ts` and the scenario was re-run. It fails at bring-up with `StrandAwaitingFirstSyncError: … has not yet received the strand's data from another member (waited 30015 ms)` — the founder refusing the joiner's first sync. Restored, it passes. That is the clearest demonstration available that the flip has teeth, and it is worth repeating for any later change to the judge.

## What was run

- `yarn lint` (eslint + `check:docs`) — clean.
- `yarn workspace @serfab/cadre-core typecheck`, `yarn workspace @serfab/integration-tests typecheck` — clean.
- `yarn workspace @serfab/cadre-core test` — 201 files, 2746 passed, 1 skipped.
- Integration scenarios, individually, in the foreground: see **Integration coverage** below.

# The fixtures: five repaired, four of them with the opt-out

Twenty-four integration scenario files build a closed strand (`grep -cE "type: 'c'|Type: 'c'"` over `packages/integration-tests/src/scenarios`), plus two more through `harness/strand-restart-party.ts`. **Four** needed `admitBoundPeersOnly: false`. A **fifth**, `strand-party-removal-via-formation-e2e`, was repaired a different way — see the defect under **Integration coverage** — and keeps the real allowlist. The rest were already production-like and needed nothing.

The reason is one harness limitation: `joinStrandOn` seats a party identity key on `members[0]` only (`harness/strand-join.ts`), so every other machine attaches with no party key, writes no binding, and holds no key it could prove a claim with. The scenarios that go through the real bound-invitation formation handshake do not have this problem — every machine gets a `StrandPartyKey` row and a staged membership invitation, and the invitation proof carries it through its first sync.

| Fixture | Which machines have no claim, and why it cannot be fixed by binding them |
|---|---|
| `strand-membership-closed-strand-e2e.integration.ts` | Both nodes. It constructs the closed `StrandRow` by hand (its own SCOPE note says closed-formation delivery is out of scope) so the joiner has no party key and no redeemable invitation, and `membershipReconciliation: false` means even the FOUNDER writes no binding for itself — its admitted set is empty, so it would refuse every peer. |
| `strand-membership-second-machine.integration.ts` | Party B's two machines. Party B has no `Member` row until phase 1, and phase 1 IS `b[1]` reading the founder-issued `Invite` row — the allowlist refuses that read first. Party A's machines are properly bound (`a[0]` by its own reconciler, `a[1]` by `a[0]`'s sibling binding), so only the cross-party half is a shortcut. |
| `strand-removal-cuts-network.integration.ts` | Party B's machines, in all three tests. Same circularity: `admitSecondParty` has `b[0]` read the founder's `Invite` row and consume it against its own database before any binding for `b[0]` can exist. The file's existing FIXTURE HONESTY header already owned the unbound-machines fact; it now owns this half too. |
| `multi-party-workflows.integration.ts` (closed-strand test only) | Party B. Its formation runs through `createMockProvisioner`, whose token names no strand, so no membership invitation is staged and B has no path to a `Member` row in this fixture at all. |

Each is set on **every** machine of the fixture's closed strand rather than only the refusing half, so no half of a fixture judges by a different rule than the other. In `strand-removal-cuts-network` the one exception is test 2's removed node, which keeps the production refresh schedule (that is what the test asserts) and takes only the admission half.

**Reviewer's check:** the opt-out is a finding wherever a machine COULD have been bound. The argument above is that in all four the blocker is a cross-party `Member` row that only a write travelling through the refusing machines can create, or a founder with its reconciler disarmed. If you can seat a machine in any of them without disarming what the file is testing, the opt-out there should go.

The harness knob is `ControlNodeOpts.admitBoundPeersOnly` (forwarded verbatim; `node-fixtures.ts` now builds the `strandRevocationEnforcement` slice in one helper, because `revocationSuspended` writes the same config key and a second spread would have dropped the first) and `TopologyMachineSpec.admitBoundPeersOnly`.

**One thing the inventory got wrong, worth knowing:** `revocationSuspended: true` is NOT an admission escape hatch. It only sets `autoRefresh: false` and a long backstop; `start()` still performs one refresh, so a suspended machine is `ready` with whatever snapshot existed at publish time and judges normally.

# Integration coverage

Every scenario below was run individually in the foreground against a rebuilt `cadre-core` dist. **One real defect was found this way, in the fixtures rather than the product**, and it is the most useful thing in this handoff.

## The defect: a frozen snapshot freezes admission evidence, not just cut timing

`strand-party-removal-via-formation-e2e` — the most production-like closed-strand fixture in the suite, and the one that should have been safest — **failed**, with the joiner timing out after 360 s on `StrandAwaitingFirstSyncError`. Every machine in it ran `revocationSuspended: true`, which the harness documented as a way to control *when a machine cuts*. It is more than that now: one refresh builds the deny set AND reads the redeemable invitation keys an admission proof places against. A suspended host machine refreshes once at strand start, which is **before** the formation handshake issues the joiner's membership invitation — so neither host machine ever learned that invitation's key, the joiner's only provable claim (its party key has no `Member` row until the join it is trying to perform), and both refused its first sync for the whole test.

Fixed by giving the HOST machines the production refresh schedule and keeping suspension for the joining party's machines, where test 2's "probable, not confirmed" re-join report genuinely depends on `join[0]`'s own snapshot never learning it was removed. Both tests now pass in 78 s and 34 s. The cost, stated in the fixture: a cut the hosts make may be one their own change subscription drove rather than one the test drove, so the deliberate stale-view arm stays in `strand-removal-cuts-network`.

The product fact is documented at both ends — `StrandRevocationEnforcementConfig.autoRefresh` and `ControlNodeOpts.revocationSuspended` each now say that the switch freezes what the machine *knows*, not only when it cuts, and name the remedy.

## Passing

**Every one of the 26 closed-strand fixtures was run**, and all pass. Two long arms of one file are the only thing not observed; see **Deferred**.

The ones that carry weight for this change:

| Scenario | What it covers that matters here |
|---|---|
| `strand-party-removal-via-formation-e2e` (2) | Two real parties over formation, every binding written by the reconciler, no membership writer called by the test. The closest thing to production, and the file the defect above was found in. |
| `blind-relay-phone-to-phone-e2e` (3) | Relay-only, `listenAddrs: []` on both ends, so the admission proof must ride a `/p2p-circuit` — including one arm with 10 ms of link latency and one where each party reserves on a different relay. |
| `joiner-first-commit-over-slow-relay` (4 of 6) | A joiner's first commit over a relay on loopback, at 100 ms one-way, and on a 20 ms frame cap with a 70%-busy event loop; plus the restart arm, which rebuilds the enforcer and re-enters the launch window (638 s). |
| `machine-removal-rotates-party-key` (2), `party-key-rotation-across-parties` (1), `client-survives-party-key-replacement` (1) | The edge case the ticket flagged as having no proof available: a machine whose only binding was orphaned by its party's key replacement can present no proof either, because the only key it holds is the one being retired. Recovery through a sibling's binding is what these assert, and it still works. |
| `strand-formation-cross-party-seed` (2) | A real cross-party joiner with no fixture opt-out, syncing and redeeming through machines that now refuse unclaimed peers. The first evidence the proof path carries a joiner. |
| `webrtc-ice-failure-falls-back-to-relay` (2) | Relayed strand connections upgraded to WebRTC mid-life; the gate holds across the transport change. |
| `strand-offline-queue-survives-restart`, `strand-app-schema-change-while-partner-offline` (3) | The two-OS-process fixture, so a restart over on-disk stores. |
| `strand-chat-participants-converge` (3), `strand-moves-between-cadres` (1), `pending-join-survives-restart` (1), `strand-offline-waits-for-party-machine` (4), `strand-relay-only-restart-reconverges` (2), `strand-read-cost-over-relay` (2), `strand-workload-on-a-phone-link` (1), `harness-topology` (7), `strand-creation` (5) | Unchanged, run to confirm it. |
| `strand-membership-closed-strand-e2e` (9), `strand-removal-cuts-network` (3), `multi-party-workflows` (5), `strand-membership-second-machine` (1) | The four repaired with the opt-out. |

The opt-in measurement arms (`message-cost-accounting`, `relay-round-trip-measure`, `strand-reattach-first-sync-measure`, and the phone-shaped-link arms of `strand-workload-on-a-phone-link` and `strand-read-cost-over-relay`) skip without their environment variables, so they did not run here and do not run in an ordinary suite pass either.

# Documentation

`docs/strands/membership.md` is the anchor and three of its claims were false after this change.

- **"Binding the party's machines"** opened with "Nothing reads bindings to decide which peers to admit". That sentence is gone; the section now says a binding is what admits a machine, and that one left unbound is refused.
- **A new `## Who the strand's machines will talk to`**, placed after the binding section, with the three things that get a peer served (a binding, an admission proof and its two signing keys, the launch window) and the note that removal outranks all three.
- **`### What removal does to the network` moved** to be a subsection of it. The heading text is unchanged, so `#what-removal-does-to-the-network` still resolves for all four inbound links. The reason for the move is below.
- **The limits list.** The "Admission to the strand's network is a deny list" bullet is replaced by six: the launch window, a legitimate machine refused while its binding replicates, no commit-time check, a member proving a peer id that is not its own, the protocols outside the gate, and relay reservations still being revocation-only.
- **`docs/strands/keys.md`** — the read-secret bullet's last clause said a peer can read a closed strand unless it is recorded as removed. That was the report, stated as documentation. It now says what IS checked instead.
- **`docs/strands/lifecycle.md`** — "Isolation is separation, not admission control" said a closed strand "serves every other peer, including one it has no record of". Rewritten. The "protocols outside that prefix" sub-paragraph now also says that both of them sit outside the per-peer refusal, and that for the admission exchange this is the point.
- **`docs/cadre/node.md`** — checked and left alone. `strandRevocationEnforcement` appears once, as a config-table row labelled "Closed strands" linking to `membership.md` with default "Both on". That still reads correctly, and the document has 32 words of budget left.

**Why the removal subsection moved, since it was not asked for.** `membership.md` was at 5,764 of its 6,000-word budget (`yarn lint` enforces it) before this change. The new section plus six limits bullets did not fit. Rather than delete facts, the deny-set account was merged into the new admission section — they are two halves of one snapshot and the merge removed genuinely duplicated framing — and five unrelated paragraphs were rewritten shorter. The document is now at 5,987. **A reviewer should weigh whether that was the right call**: the alternative was splitting the document, which is tracked, and an arm for `membership.md` was appended to `debt-cadre-node-doc-at-its-word-budget` (same class, same ticket, per the filing rules) with the measurement and the suggested cut.

# Tripwires and settled questions

Parked at their sites, not filed:

- **Change notifications sit outside the per-stream gate** — a `NOTE:` in `strand-reactivity.ts`. Turning reactivity on lets a peer with no claim register for whole-table invalidations on a closed strand. Metadata only, and off unless an operator turns it on; if reactivity is ever shipped on a closed strand, gate the registration by the admission judge.
- **Relay reservations on a strand node have no budget** — the existing `NOTE:` on `relayServerInit` in `strand-instance-manager.ts`, extended to say the allowlist landed and reservations were deliberately left out of it, and that the fix if strand relays are abused is a budget of their own.

Two source comments that promised this work are settled:

- **The "an allowlist was considered and rejected" paragraph** in `strand-revocation-enforcer.ts`'s module doc now says what was actually rejected (a BARE allowlist, with no proof and no launch window) and what resolves the trap.
- **The `NOTE:` at `clearOwnMemberPeerBinding`** asked what a stale binding grants once the allowlist lands. Answer recorded at the site: `unpublishStrand` leaves the party's `Member` row in place, so a leftover binding stays joined to a live member and admits exactly the machines the strand's other members were already serving — no new authority. The remedy is still `leaveStrand` before `unpublishStrand`. The dangling `feat-strand-member-allowlist-admission` reference is gone (it was the only one left outside `tickets/`, along with two now-stale forward references to this ticket's own slug).

**The one interaction this ticket was asked to decide** (from `strand-admission-proof-protocol`'s review handoff): is stopping the admission presenter at the membership reconciler's done latch still right now that the verdict is real? **Kept, with the reasoning written at the `onDone` wiring.** On a strand wider than its cluster size the new binding's arrival at a far machine is not bounded, so that machine can refuse a bound peer whose last grant has lapsed. That refusal is the same documented limit as any not-yet-replicated binding, it is visible as a connection failure rather than silent, and the next launch or wake re-arms the presenter. The alternative — sweep until every peer answers `granted` — has no terminating condition on a strand whose peer set keeps changing. The revisit condition and the real fix (confirm the binding read back from a peer) are named at the site.

# Deferred

**Two arms of `joiner-first-commit-over-slow-relay`**, and nothing else. That file's tests carry 900 000 ms and 1 800 000 ms timeouts; four of its six arms were run (the longest took 638 s) and pass. The two left are `delivers the rows of a commit made alone once the joiner restarts over its kept storage, still on the slow link` and `tells the writer a commit made while the other member was stopped is held only here, then held once it returns`. Each is a variant of an arm that did run, so the risk is low, but neither has been observed since the flip and both are past the ~10 minute ceiling a foreground agent run can hold. **A reviewer or CI should run that file whole.**

The rest of the integration suite (the open-strand, control-network, relay and hosting scenarios) was not run end to end. The change is gated on `strandRow.Type === 'c'` at the one construction site, so an open strand arms no enforcer, gets no cohort predicate and passes no backfill gate — but that is an argument, not a measurement.

Nothing was written to `tickets/.pre-existing-error.md`: every failure that surfaced was caused by this change, and all of them are fixed above.

# Known gaps, stated plainly

- **The report's own reproduction is not asserted anywhere yet.** `strand-stranger-is-refused-scenario` is the ticket for it. Until it lands, the evidence that a stranger is refused is a unit test over an injected row set plus the hand-verified fixture failure described above — not a real stranger against a real strand.
- **Two arms of one slow-relay file are unobserved**, as above.
- **`admitBoundPeersOnly: false` is now reachable from the harness**, which makes it easy for a later fixture to reach for it instead of seating its machines properly. The option's comment says so; there is no mechanical guard.
- **`admitBoundPeersOnly: false` is not quite a return to the old code path.** Because the cohort predicate is now passed for every closed strand, a revoked peer is kept out of this node's cohorts even under the switch, where before a closed strand with no offline queue configured passed no predicate at all. Deliberate — the switch turns off the allowlist, not the removal cut — and recorded at the option's declaration. Worth a second opinion: the ticket's edge-case table said this switch should be "exactly today's behaviour on every hook".
- **The `isNetworkMember` change is the part with the least direct coverage.** Every closed strand now gets a cohort-membership predicate. The unit tests cover the verdict it reads, not the wiring; what exercises the wiring is the scenario set above, where a wrong answer would show as a cohort barrier failing — and did, once, before the formation fixture was fixed. A reviewer who wants one more guard could ask for a scenario asserting that an unclaimed peer is never chosen as a cohort member, which nothing asserts today.
- **A `refused` answer to an admission proof is not retried for up to 15 minutes.** The heal does not go through the presenter — it is the durable binding replicating to the refusing machine once the join lands via a machine that did admit the joiner. Argued and parked as a `NOTE:` at the sweep, alongside the existing one for `unavailable`. A joiner needs one admitting machine, and the machine that issued its invitation is the one it holds addresses for, so this has not been observed; it is the thing most likely to bite on a wide strand.
