description: A machine can now show an invitation-only workspace that it belongs there, by signing a short statement with a key the workspace already trusts and handing it over a direct connection. Nobody's access changed yet — this only lets a machine say who it is.
prereq: strand-admission-snapshot
architecture: docs/strands/membership.md
files: packages/cadre-core/src/strand-admission-protocol.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/strand-membership-reconciler.ts, packages/cadre-core/src/index.ts, packages/cadre-core/test/strand-admission-protocol.spec.ts, docs/strands/lifecycle.md
----

# What landed

A closed strand's node now serves an in-band admission exchange, and a machine that holds a key the strand can recognise offers its signed claim to every peer it meets. **No verdict anywhere changed**: nothing reads `isAdmitted`, and the only thing a placed grant moves is a value no gate consults until `strand-closed-admission-is-an-allowlist`.

Three pieces, all in the new `packages/cadre-core/src/strand-admission-protocol.ts`:

- **The wire.** `/sereus/strand-admit/1.0.0`, carrying the proof `strand-admission-proof.ts` mints unchanged, answered with one of `granted | refused | unavailable` and nothing else. Framing, caps and the read-to-EOF shape are `strand-addr-protocol.ts`'s, through the shared `control-stream.ts` primitives.
- **`StrandAdmissionService`**, the receiver, registered on the strand's own libp2p node and deliberately outside `authorizeInboundStream` — the proof has to be reachable by a machine no binding has placed yet. Its only dependency besides the node is a two-member `StrandAdmissionJudge` that `StrandRevocationEnforcer` satisfies structurally, so an unproven peer cannot make this machine read its database. Per request: the frame must shape-check as a proof, the proof must name the presenting peer and this strand, the snapshot must have been read at least once, and then the proof must place.
- **`StrandAdmissionPresenter`**, the prover, sweeping the configured bootstrap machines and every open connection at most once per peer, re-sweeping at half the grant TTL, and stopped by the membership reconciler's new `onDone` callback once this machine's durable binding is in place.

`StrandInstanceManager` wires both immediately after `createLibp2pNode` and before `buildStrandDatabase`, gated on the same thing the deny set is gated on (a closed strand with enforcement armed), and tears both down in `releaseRuntime`. The full design rationale, the bounds and their reasons, and the per-decision commentary live at the sites; `docs/strands/lifecycle.md` → "Network isolation" names the new protocol as one of the handlers outside the network-name prefix and says why that does not break the isolation that section claims.

See `ticket(implement): strand-admission-proof-protocol` for the implementation and its own account of the decisions taken inside the ticket's latitude.

# Review findings

The implement-stage diff was read before its handoff summary. Lint (`yarn lint`, eslint + `check:docs`) is clean, `yarn workspace @serfab/cadre-core typecheck` is clean, and `yarn workspace @serfab/cadre-core test` is 201 files / 2745 passed / 1 skipped. Two closed-strand integration scenarios were re-run independently of the implementer's subset: `strand-membership-closed-strand-e2e` (9 tests) and `strand-circuit-same-party-e2e` (the relay-only path), both passing. No pre-existing failure surfaced, so nothing was written to `tickets/.pre-existing-error.md`.

## What was checked

- **The receiver's decision order**, against the ticket's edge-case table: the peer-id binding, the strand-id check, the `ready` gate and the placement. All four present and in that order. The "open strand constructs neither half" case was verified by following the gate: the handler and presenter are built only when `revocationEnforcer` exists, and that is built only for `strandRow.Type === 'c'` with `revocationEnforcement.enabled !== false`, so `enabled: false` stays a complete opt-out.
- **Error handling on the receiver.** The over-cap reply sits outside the handler's `try`, which looked like an escaping rejection until `replyAndClose` was read: it contains both its write and its close and never throws. Correct as written.
- **The keypair the presenter proves with.** `admissionProvingKeys` pairs `invite.inviteKey` with `invite.invitePrivateKey`; confirmed at `strand-membership-writer.ts`, where `inviteKey = getPublicKey(invitePrivateKey)`, and against `Ed25519KeyPair`'s contract (a 32-byte seed, which `invitePrivateKey` is). `strandMemberKeyPair` can throw on a malformed key, and every call path to it runs inside `mintProofs`' containment.
- **The presenter's concurrency.** `presentedTo` is claimed synchronously for every target before any dial awaits; sweeps, identify events and the next sweep's arming all run on one serialized tail, so passes cannot stack or interleave. `stop()` is idempotent and is checked again between a peer's per-key attempts.
- **Teardown.** `releaseRuntime` is the only path that drops either half, and both maps are populated before anything in `startAdmissionExchange` can fail, so a build failure's rollback reaches them. A failed `node.handle` leaves the service holding no node reference, so its `shutdown` has nothing to unhandle.
- **Resource cleanup.** No new timer or listener outlives `stop()`; grants are cleared by the enforcer's own `stop()`, which was already there.
- **Documentation.** Every file the change touches was read, plus `docs/strands/membership.md`, which the change did not touch. Its "Admission to the strand's network is a deny list" limit is still true — nothing consults the grants yet — so leaving it is correct, not drift. The new `lifecycle.md` sub-paragraph is accurate and inside the per-item word budget.

## What was found, and what was done

**Fixed in this pass:**

- **A false claim at a decision site.** The presenter's `start()` justified deciding inertness once, at launch, by asserting that "a strand that stages an invitation later always carries the party key too (`armsMembershipReconciler`)". That predicate guarantees no such thing, and the counter-case is live: `CadreNode.stageMembershipInvitesFromPendingJoins` stages a joined strand's invitation as soon as the pending-join row replicates, on a machine whose `StrandPartyKey` row may not have arrived — and `cadre-node.ts` threads `partyMemberPrivateKey: undefined` for exactly that machine. Such a machine stays inert and presents nothing until its next launch or wake. That outcome is what the ticket's own edge-case table specifies (the machine is bound by a sibling instead), so the behaviour was left alone and the wrong reason replaced with the true one, plus a `NOTE:` naming the gap and its fix.
- **Two tests asserting one behaviour.** `refuses a tampered signature` and `refuses a key the snapshot cannot place` both exercised the same single branch of `decide` (`kind ? 'granted' : 'refused'`), and both cases are already separated one layer down in `strand-admission-proof.spec.ts` (`refuses a tampered signature, and a tampered peer id with it`; `refuses a key in neither set`). The pair was collapsed into one test that says what this layer actually owns: whatever the verifier declines becomes a status rather than a throw.
- **The presenter's unverified contract.** The implementer named the per-sweep dedupe and the clearing of it as the piece whose breakage is silent, and left it to inspection. One test was added for it, over an injected scheduler and a real receiver, with a bootstrap address that overlaps `getConnections` so the dedupe is genuinely under assertion rather than incidentally satisfied by `connectedTargets`' own `Map`. Both halves were mutation-checked: deleting `presentedTo.clear()` fails it, and deleting the `presentedTo.has` arm of `claim()` fails it. The test also retires `presentedCount`, which was until now an accessor documented as a test surface with no test using it. No other presenter test was added — the re-sweep timer, the identify listener and the inert path are each one condition, and the first two are now covered incidentally by this test's second sweep.

**Parked as tripwires (not tickets — each is fine now and only becomes work if a condition trips):**

- **Stopping the presenter at the reconciler's done latch assumes replication has outrun the grant TTL.** "Done" is read off this machine's own database; on a strand with more machines than its cluster size, the time a machine outside a block's cluster takes to receive the new binding is not bounded (`docs/strands/membership.md` → limits, ticket `debt-replication-proof-above-cohort-size`). Once `strand-closed-admission-is-an-allowlist` makes the verdict real, a far machine could refuse a bound peer whose binding has not reached it and whose last grant has lapsed. The ticket decided to prefer stopping over a database read that asks whether the presenter is still needed, and this stays a cost rather than a fault until the gate is live — so a `NOTE:` at the `onDone` wiring in `strand-instance-manager.ts`, naming the condition and the fix (keep sweeping until every peer answers `granted`, rather than lengthening the TTL).
- **A provable key acquired after launch is not presented until the next launch or wake** — the `NOTE:` described above, at `StrandAdmissionPresenter.start()`.

The two tripwires the implementer parked (the presenter's per-strand listener and timer cost; a peer that answered `unavailable` not being retried before the next sweep) were re-read at their sites and are correctly stated. Left as they are.

**Considered and not acted on:**

- **`readFrame` is now identical in three modules** (`strand-admission-protocol.ts`, `strand-addr-protocol.ts`, `strand-wake-protocol.ts`), differing only in a size constant and a log label. Not extracted, and not a finding: `control-stream.ts`'s module doc records the reason as a deliberate design constraint — it imports nothing from the protocol modules so the import graph stays acyclic, and `decodeLengthPrefixedFrame` lives in `seed-bootstrap.ts`, which imports `control-stream`. Collapsing the three would mean moving the frame decoder, which is outside this ticket.
- **File size.** 685 lines, 316 of them non-comment (`strand-addr-protocol.ts`: 612 / 261, measured with `grep -vcE '^\s*(\*|/\*|//|$)'`). In line with the module it is modeled on, and the presenter is the client call's only caller, so no split.
- **The receiver's cost under a flood of invalid proofs.** Each refusal costs one Ed25519 verification, and the 32-stream cap is on the node rather than per peer. Not pursued: the libp2p connection handshake a peer must complete first dominates a single verify by orders of magnitude, so there is no measured claim to make here and the memory-and-timers bound the constant's comment states is the right one.
- **A dial target that names this machine's own peer id**, if a strand's configured bootstrap addresses ever include its own. Costs one rejected dial per sweep and nothing else; no site to guard that is worth the branch.

**Cross-ticket:** one arm appended to `strand-closed-admission-is-an-allowlist` (open in `implement/`), whose documentation list enumerates the protocols outside the per-stream gate but omitted the admission exchange itself — the one the reader will most want named there. The implement handoff flagged it; it is now in that ticket's own body rather than only here.

## Nothing found in these categories

- **No correctness defect in the receiver, the client call or the teardown.** Every path in the ticket's edge-case table was followed in the code, and the two that looked wrong on a first read (the un-caught over-cap reply, the throwing key decode) are each contained one level down.
- **No major finding, so no ticket was filed.** The two things worth recording are conditional on a gate that does not exist yet and on a replication bound already documented as a limit; neither reaches the filing bar, and both are now readable at the code site where a future reader meets them.
- **No accepted-tradeoff `NOTE:` at any finding's site had its revisit condition tripped**, so nothing previously declined was re-opened.
- **No documentation drift.** `docs/strands/membership.md` is deliberately unchanged, for the reason given above; `docs/contributing/topology-coverage.md` needs nothing because no scenario file was added or removed.

# Handoff to `strand-closed-admission-is-an-allowlist`

Unchanged from the implement handoff, which remains accurate: `StrandRevocationEnforcer` is already the judge the handler holds; `'unavailable'` while `ready` is false is the branch that ticket's launch window relies on; `admitBoundPeersOnly: false` must not disarm this exchange, since the switch is about the verdict and not the evidence, and the construction gate to keep is `revocationEnforcement.enabled !== false`. Two additions from the review:

- The `NOTE:` at `onDone` is the one interaction that ticket should decide rather than inherit: when the gate becomes real, is stopping the presenter at the done latch still right for a strand wider than its cluster size?
- That ticket's documentation list now names `/sereus/strand-admit/1.0.0` among the protocols outside the per-stream gate, which is the half of the story `docs/strands/lifecycle.md`'s isolation sub-paragraph does not tell.
