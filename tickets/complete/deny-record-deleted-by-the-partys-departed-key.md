description: A machine removed from a party could be let back onto a strand's network, because the party's own housekeeping sometimes deleted the record that tells the other machines to refuse it. Fixed and reviewed.
architecture: docs/strands/membership.md#what-removal-does-to-the-network
files: packages/cadre-core/src/strand-membership-reconciler.ts, packages/cadre-core/src/strand-party-peers.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/strand-membership-writer.ts, packages/cadre-core/src/strand-revocation-enforcer.ts, packages/cadre-core/src/strand-instance-manager.ts, schemas/strand.qsql, packages/quereus-plugin-sereus/src/strand-schema.ts, packages/cadre-core/test/strand-membership-reconciler.spec.ts, packages/cadre-core/test/strand-membership-peer-registration.spec.ts, packages/integration-tests/src/scenarios/client-survives-party-key-replacement.integration.ts, docs/strands/membership.md
difficulty: hard
----

# A removed machine's deny record is no longer deleted by its own party

Implemented in `ticket(implement): deny-record-deleted-by-the-partys-departed-key`; reviewed here.

## What the failure was

A closed strand records that a removed machine is denied by leaving its `MemberPeer` binding in place under a membership key that no longer holds a `Member` row. That orphaned binding is the only replicated statement of the denial — the `Revocation` tombstone keeps a stamp and nothing else — so every machine's revoked-peer gate derives its deny set from it.

The party's own membership loop deleted it. Step 5 of a pass clears the binding of a machine the cadre removed, and the pass read the two facts it needs at two different moments: "is the party moving to another key in this strand?" once at the head of the pass, "which machines are live and which are removed" later, in step 4. A machine removal writes the machine's tombstone and the pending-key row in ONE control transaction, but a removal that replicated between those two reads gave the pass "no rotation pending" together with a removed machine, and the pass then deleted the deny record. The machine's streams were still refused, but nothing hung up on it and nothing refused its dial, so it reconnected and stayed, and nothing re-derived the denial until the revocation enforcer's five-minute backstop.

## What shipped

- **The caller's gate, which is the fix.** `clearRemovedMachines` re-reads, immediately before it deletes anything, whether the party's control record still names the key this pass signs with as the one this strand's bindings go under — a new seam method `PartyStrandPeerSource.isCurrentBindingKey`, answered in `cadre-node.ts` by two control reads (`StrandPartyKey` names the key, and no `PendingStrandPartyKey` row stands). Both halves are re-read at the clear rather than taken from the pass's hoisted pending-key read, which is the whole point. The reads happen only on a pass that found a removed machine still bound, so an ordinary pass costs nothing more.
- **The schema.** The self-delete branch of `MemberPeer.Authorized` also requires a `committed.Member` row for `old.MemberKey`, in `schemas/strand.qsql` and the mirrored `STRAND_SCHEMA`. Clearing an orphan is the manager branch's business alone — the rule the schema's own note, the revocation enforcer's module doc and `docs/strands/membership.md` already stated with nothing enforcing it.
- **The writer.** `removeMemberPeer`'s self branch refuses an orphan with a message that names the rule, ahead of the bare `CHECK constraint failed: Authorized`. Skipped while a transaction is open, so clearing a binding and leaving in one transaction still works in either statement order.
- **Docs and a tripwire.** `docs/strands/membership.md` carries the corrected rule in "Binding the party's machines", "What removal does to the network" and "Removing members", and the `unpublishStrand` limit says the self-clear needs the party to still be a member. A `NOTE:` on `DEFAULT_REVOCATION_BACKSTOP_MS` records that the deny set is rebuilt only when the membership rows change, so a lost deny record would stand for up to that interval.

## Review findings

### Fixed in this pass

- **An unreadable gate settled the pass, and the loop latched done.** `passKeyBindsStrand` answered a failed control read as `false`, which `clearRemovedMachines` could not tell from "the party binds under another key" — and that answer counts as settled. So a transient control-read failure made the pass report "member row, own binding and every known sibling binding are in place" and latch done while a removed machine was still bound, possibly under the key that still ADMITS it (a removal that rotates no key, or a replica where the swap has not landed). Nothing re-arms the loop after that until the party's machines change again or the node restarts, so the cut this loop owes could be deferred indefinitely. The gate now returns a three-way verdict: `unreadable` clears nothing, like a refusal, but leaves the pass unsettled and moves the next one to the flat poll interval — the same rule the module already applies to a `read()` that fails. Verified against the pre-fix semantics: with the catch restored to its old answer the new test fails on `done` being `true`.
- **A comment whose justification attached to the wrong case.** The implement pass inserted its paragraph about `clearOwnMemberPeerBinding` being refused after `leaveStrand` directly before the pre-existing sentence "That is a smaller cost than it looks … the binding stays joined to the party's `Member` row", so the sentence read as the justification for that refusal — where there is no live member row and the opposite reasoning applies. Reordered so the cost argument stays with the cases it explains (quiesced, queue busy, quorum unreachable) and the refusal follows the recommended order it belongs to.
- **`removeMemberPeer`'s doc stated the schema rule as absolute.** "The MANAGER branch is the only way an orphan is ever cleared" is judged against the WRITER's own view, as every `committed.` lookup in that schema is: a replica that has not yet applied the member's departure still accepts the self delete and replicates it. That is exactly why the reconciler's control-record read is the fix and not belt-and-braces, and a reader who took the schema rule as global could delete the gate. The clause now says so and points at step 5.

### Checked and sound, no change

- **The two arms do different work, as the ticket claims.** The schema condition cannot stop this failure: at the moment of the clear, the clearing machine's own replica still shows the retired key seated, so `committed.Member` answers yes there. What it does close is a departed key clearing any orphan with one live member willing to file the tombstone, which `Revocation.Authorized` permits (it accepts any committed member as the retiree).
- **The new `exists (select 1 from committed.Member …)` is not in the unreliable-point-lookup class.** It has the same shape as `MemberExists` and the manager branch, on `Member.Key`, a single-column primary key; the documented seek-miss risk is about composite-PK equality (`debt-composite-pk-point-lookup-unreliable-untracked`), which this is not.
- **Step 4 deliberately ungated.** A sibling binding written under the retired key in the same window is harmless: the deny set names a peer bound under a dead key and under NO live key, and the rotation binds every live machine under the new one; `MemberExists` refuses the write once the departure is locally visible.
- **Blast radius of the schema change.** Only two production callers use the self branch — step 5 and `StrandInstanceManager.clearOwnMemberPeerBinding` — and the seam has one implementer (`CadreNode`). The writer's local `isStrandMember` guard cannot disagree with the schema's `committed.Member`, because it runs only in autocommit, where the live and committed views are the same.
- **The one-transaction invariant is still correctly documented.** `ControlDatabase.removeMachine`'s comment and `docs/cadre/removing-machines.md` say the shared transaction is what keeps the tombstone from arriving without the pending row, and that a reader seeing that state would clear the binding. Still true after the fix: the fresh gate on such a replica reads "this key, nothing pending" and clears. The temporal hole is closed; the atomicity one is still the transaction's job.
- **The removed machine's own loop** keeps its pending row forever and stops on self-revocation, so neither gate it holds lets it clear its own deny record.

### Declined, with reasons

- **Two control reads where one would be safer** (the implement ticket asked for a judgement). Left as is. Merging the machine lists and the key state into one answer needs a consistent snapshot across two control tables, which the control database does not offer outside a transaction, and the out-of-order case it would protect against is the same one the single removal transaction already rules out. The `NOTE:` at the site names the remedy if a replica is ever seen applying a transaction's rows out of order — the right disposition for a conditional concern.
- **The gate's refusal log line still does not say which half refused.** Three scenario runs show the refusals are the pending half, pre-swap; the module doc explains both states; adding the distinction costs the boolean seam. The unreadable case is now its own message, which was the half that actually mattered for diagnosis.

### Not filed as tickets

- **`docs/strands/membership.md` is two words under the 6,000-word gate** (measured 5,998; `docs/cadre/node.md` measures 5,728). `debt-cadre-node-doc-at-its-word-budget` already owns this, with a membership.md arm, so this instance was appended there as evidence: a second ticket forced into compressing about 50 words of unrelated prose to make room for one correction. No new ticket.
- **No new tripwires.** The two the implement pass left (the enforcer backstop, the two reads) cover what is conditional here; nothing else found was "fine now, work later".
- **No major findings.** Nothing reached the filing bar, because the one real defect found was small enough to fix in this pass and nothing else named a class-level invariant that is not already ticketed.
- **No pre-existing test failures.** Every suite run here was green, so nothing was written to `tickets/.pre-existing-known.md` or `.pre-existing-error.md`.

### Tests

No test was cut. The three the implement pass added each pin something the code would otherwise be free to change: the gate's three states against real rows (not a mock's answer), the schema's refusal of a genuine remove-tagged signature over an orphan with the founder filing the tombstone, and the `committed.Member` reading in the statement order where the live table disagrees.

One added, for the defect above: `strand-membership-reconciler.spec.ts` → "does not latch done when whether this pass's key still binds the strand could not be read". It asserts both halves of the new verdict — nothing deleted, and `done` still false.

## Validation

- `yarn lint` clean (includes `scripts/check-docs.mjs`: 71 files OK).
- `@serfab/cadre-core`: 2749 passed, 1 skipped, 201 files. `@serfab/quereus-plugin-sereus`: 148 passed, 1 todo (includes the schema drift guard).
- `client-survives-party-key-replacement`: three further green runs with the review's change in place, on top of the implement pass's six. The gate refused 5, 7 and 4 times across them and `cleared the binding of removed machine` never appeared, so the race occurred in every run and was refused every time. The unreadable path never fired in the scenario, as expected — it is a read-failure path, not a race path.
- Still a probabilistic result against a failure that reproduced about one run in three on this box. The refusal counts are the stronger evidence than the green runs.
