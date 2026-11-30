description: After a machine is removed from a party, the party's own background housekeeping sometimes deletes the record that tells the other machines to stop talking to that machine, and the removed machine is then let back onto the network. Blocks the next release.
architecture: docs/strands/membership.md#what-removal-does-to-the-network
files: packages/cadre-core/src/strand-membership-reconciler.ts, schemas/strand.qsql, packages/cadre-core/src/strand-membership-writer.ts, packages/cadre-core/test/strand-membership-reconciler.spec.ts, packages/cadre-core/test/strand-membership-peer-registration.spec.ts, packages/integration-tests/src/scenarios/client-survives-party-key-replacement.integration.ts, docs/strands/membership.md
difficulty: hard
repro: verified
----

# A removed machine's deny record is deleted by its own party's departed key

When a machine is removed from a party, the party replaces its membership key in each closed strand it holds. The removed machine keeps holding the old key, so its `Strand.MemberPeer` binding is left under a key that is no longer a `Strand.Member` — an **orphaned binding**. That orphan is the whole deny record: `deriveAdmissionSets` in `strand-revocation-enforcer.ts` puts a peer in the revoked half only when it has an orphaned binding and no live-membered one, and the revoked half is what hangs up open connections and what the connection, dial and relay-reservation hooks refuse on. `docs/strands/membership.md` → "What removal does to the network" states the rule the code depends on: "The leftover bindings are the record … Removal therefore leaves them in place."

The membership reconciler deletes that orphan. Step 5 of its pass (`clearRemovedMachines`) clears the binding of every removed machine that is bound **under the key the pass is signing with**, and it signs with the key the loop was built with. On a pass that is still keyed to the party's OLD key after the key replacement has finished, the binding it clears is the orphan. Every machine's deny set then loses the removed machine, which becomes merely unclaimed: its streams are still refused, but nothing hangs up on it and nothing refuses its dial, so it reconnects and the connections stay. Nothing re-reads the membership rows afterwards — the snapshot refresh is driven by changes to those tables, and no further change comes — so the state stands until the enforcer's 5-minute backstop (`DEFAULT_REVOCATION_BACKSTOP_MS`).

## How the pass gets past the guard

Step 5 is gated on `rotationPending`, read once per pass from the control database (`PartyStrandPeerSource.pendingKey`). That gate protects the window before the swap and is correct there. After the swap the pending row is gone, and the reconciler's own module doc assumes what is left to clear is "a binding a lagging sibling wrote under the new key". That assumption holds only if the pass's key IS the party's current key, and a pass can run with the old one:

- `ensureMembership` (step 2) reads `isStrandMember(db, ownKey)` from the local strand database FIRST, and awaits the control `pendingKey` read only after it — deliberately, so a control read stays off a joiner's critical path (the NOTE there says why).
- The key replacement writes the old key's departure into the STRAND database (`leaveStrand`, step 5 of `strand-party-key-rotation.ts`) and swaps the control row afterwards (step 6). The two databases are separate, and a machine's local strand view can still show the old `Member` row while its control view already shows the swap done.
- So a pass can see "the old key is still a member" and "no rotation pending" in the same pass, pass step 2, and reach step 5 holding the old key.

The write itself is accepted because the self-delete branch of `MemberPeer.Authorized` in `schemas/strand.qsql` verifies only a remove-tagged signature by `old.MemberKey`. It carries no condition that `old.MemberKey` still has a `Member` row. The schema's own NOTE above the table states the intended rule — orphans stay "until a manager clears them (removeMemberPeer)" — and `strand-revocation-enforcer.ts`'s module doc states it as an invariant ("nothing here (or anywhere) tombstones or auto-cleans them at revocation"), but no constraint enforces it. The existing test for the manager branch (`strand-membership-peer-registration.spec.ts`) rests on the assumption that "the departed member would never sign this". A party key replacement is exactly the case where the departed key is still held — by the party's own machines, which are the ones running this loop.

## Evidence

`yarn workspace @serfab/integration-tests exec vitest run src/scenarios/client-survives-party-key-replacement.integration.ts`, run alone on one Windows box: 3 failures in 22 runs. Logs are in `tickets/.logs/removed-machine-not-cut-by-a-sibling-after-allowlist.run*.log` (they will age out of that directory).

The correlation is exact. In the four runs with `DEBUG=sereus:cadre:strand-membership-reconciler` that passed, the reconciler never logged `cleared the binding of removed machine`. In the one that failed, it did, and the row-level reads straddle it: a temporary log of each enforcer's own read showed every remaining machine deriving the removed machine as revoked and hanging up on it, and then, about 1.2 s later, every machine reading the same bindings with the removed machine's orphan — and only that orphan — gone, deriving 0 revoked, and never refreshing again. The other old-key bindings (the remaining machines', which are also bound under the new key) stayed in place throughout, which is what identifies the deleter as step 5's `peers.removed` filter rather than anything that drops old-key rows wholesale.

Which machine's loop ran the clearing pass was not isolated, and does not change the fix: the deleted row replicates to all of them.

The gate that times out varies with when the deletion lands — `awaitCut(A1, A3)` and `awaitCut(A4, A3)` here, `awaitCut(A2, A3)` in the 1.26.0 release-prep run — because the deletion reaches every machine and whichever cut is being awaited at that moment is the one that never comes.

The scenario's claim is correct and is the system's documented promise, so the code is wrong, not the test. Its own NOTE in `expectRowsOnNewKey` already named this as one of two candidates; this ticket confirms it and the other candidate (a networked scan answering from an older view) was not observed — no single machine's successive reads went backwards in any run.

The harness sets the reconciler's poll to 2 s against a 30 s production default, which makes the window likelier here than in production, but it does not create it: `CadreNode` re-arms every strand's loop when the party's machines change, and a removal is such a change, so production arms a pass at exactly the moment the window is open.

Not a regression introduced by the four `#69` allowlist tickets, despite the ticket this came from: `clearRemovedMachines` and the derivation of the revoked half both predate them. What `#69` changed is the symptom. Before it, a removed machine whose orphan was deleted was unclaimed and therefore served, so the scenario would have failed the same way; after it, the machine is refused at the per-stream gate while keeping its connections, which is why the failure reads as "connected but converging on nothing". The allowlist work also widened each refresh from two table scans to five and the watch from two tables to five, which shifts the timings this race rides on.

## The fix

Two arms, one root cause, landing together.

**The invariant, at the schema.** The self-delete branch of `MemberPeer.Authorized` must additionally require a live `Member` row for `old.MemberKey`, so clearing an orphaned binding is possible only through the manager branch — which is the rule the schema NOTE, the enforcer module doc and the membership doc all already state. That makes the class unreachable for every caller, present and future, rather than fixing this one caller; the writer's own check exists for the error message, and the schema is what a raw-SQL writer meets. Points to settle while implementing:

- A member leaving and clearing its own bindings in ONE transaction must keep working. The branch reads `committed.*` (the comment at `Member.Authorized` explains the convention), so the member row is still committed-visible inside that transaction. Confirm it, because `clearOwnMemberPeerBinding` and the documented "resignation and departure in one transaction" composition depend on it.
- The same clear in a LATER transaction, after the member row is gone, is now refused. That is the intended change in behaviour and belongs in the membership doc.
- Every existing self-clear test uses a key that is a live member, so none should need changing; a new one pins the refusal.

**The caller.** `clearRemovedMachines` must not clear while the key it signs with is no longer seated. The cheap and sufficient form is a fresh local read of the pass key's member row taken immediately before the clear, rather than step 2's hoisted read, and skipping the step when it comes back false. Without this arm the schema refusal would be hit on every pass of a superseded loop and logged as a failed write, so the arm is about behaviour, not tidiness.

While deciding the shape, note that the same stale window also lets step 4 re-register sibling bindings under the departed key. Those are harmless — a sibling bound under both keys stays admitted — and `registerMemberPeer`'s `MemberExists` refuses them once the departure is locally visible. Worth a sentence wherever the fix is explained; not worth separate work.

## Tripwire to record

The deny set is rebuilt only when the membership tables change, and the backstop is 5 minutes, so any future loss of the deny record parks a removed machine as admitted for that long. The fix removes the only path that loses it, so this is conditional, not a defect: record it as a `NOTE:` at the enforcer's backstop constant or at `clearRemovedMachines`, saying that the deny record is load-bearing and that losing it is not re-derived until the backstop.

## TODO

- Add the live-`Member` condition to the self-delete branch of `MemberPeer.Authorized` in `schemas/strand.qsql`, and give `removeMemberPeer`'s self branch the matching clear error message. Check the schema-text comparison in `test-harness/` and the `schemas/` artifacts for anything that has to move with it.
- Confirm that a leave composed with a self-clear in one transaction still commits, and state the new rule for a separate later transaction in `docs/strands/membership.md`.
- Make `clearRemovedMachines` skip while the pass's key has no live member row, reading that fresh rather than reusing step 2's read.
- Correct `docs/strands/membership.md` → "Binding the party's machines" (the bullet that says a removed machine's binding under the current key is cleared "unless the party is replacing its key in this strand"): the rule is that only a binding under the party's current, still-seated key is cleared, and an orphaned binding is never cleared automatically. Keep "What removal does to the network" consistent with it.
- Unit test, at the layer the bug lives on: a reconciler pass whose key has no live member row, with no rotation pending and a removed machine bound under that key, clears nothing.
- Unit test for the named invariant: the self branch of `removeMemberPeer` refuses to delete a binding whose member key has no live `Member` row, and the manager branch still clears it.
- Strengthen the existing scenario rather than adding one: at step 5 of `client-survives-party-key-replacement.integration.ts`, assert the removed machine's binding under the old key is still present once it is cut, so the deny record's survival is pinned end to end. Update the NOTE in `expectRowsOnNewKey` to name this ticket's slug instead of listing the two candidates.
- Record the tripwire above as a `NOTE:`.
- Validate: `client-survives-party-key-replacement` five times alone (the failure rate measured here was about 1 in 7, so a single green run proves nothing), then the other removal scenarios — `strand-removal-cuts-network`, `strand-party-removal-via-formation-e2e`, `machine-removal-rotates-party-key`, `machine-removal` — which all passed together before this change, plus the `@serfab/cadre-core` unit suite and `yarn lint`.
