description: A machine removed from a party could be let back onto a strand's network, because the party's own housekeeping sometimes deleted the record that tells the other machines to refuse it. Fixed; needs a review pass.
architecture: docs/strands/membership.md#what-removal-does-to-the-network
files: packages/cadre-core/src/strand-membership-reconciler.ts, packages/cadre-core/src/strand-party-peers.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/strand-membership-writer.ts, packages/cadre-core/src/strand-revocation-enforcer.ts, packages/cadre-core/src/strand-instance-manager.ts, schemas/strand.qsql, packages/quereus-plugin-sereus/src/strand-schema.ts, packages/cadre-core/test/strand-membership-reconciler.spec.ts, packages/cadre-core/test/strand-membership-peer-registration.spec.ts, packages/integration-tests/src/scenarios/client-survives-party-key-replacement.integration.ts, docs/strands/membership.md
difficulty: hard
----

# Review: a removed machine's deny record is no longer deleted by its own party

## The ticket's diagnosis was half right — read this first

The implement ticket named two arms. One of them does not fix the observed failure, and the reason matters for reviewing the code that shipped instead.

**What the ticket proposed for the caller** was "a fresh local read of the pass key's member row taken immediately before the clear". That cannot work, and the reason is structural rather than a matter of timing: a pass only reaches step 5 of the membership loop when step 2's read of the party key's `Strand.Member` row came back true. A pass that holds the retired key gets that far *because* its local strand replica still shows the retired key seated, so a fresh read of the same table returns the same true. The logs from the original diagnosis say this directly — the clearing machine's enforcer read, taken seconds earlier, showed the old key as the strand's only member while every other machine had already converged.

**The actual cause** is an ordering problem inside one pass, found by instrumenting the gate and reproducing the failure (`tickets/.logs/deny-record-deleted-by-the-partys-departed-key.diag5.log`, the line `DIAG partyKeyIsCurrent …: asked=XEdjYr current=XEdjYr pending=yuHC-6`):

- A pass reads "is the party moving to another key in this strand?" **once, at its head**.
- It reads "which of the party's machines are live and which are removed" **later**, in step 4.
- A machine removal writes the machine's tombstone and the pending-key row in one control transaction. But the pass reads those two facts at two different moments, so a removal that replicates between them gives the pass "no rotation pending" *and* a removed machine in the same pass. It then clears that machine's binding — which, after the replacement, is the strand's deny record for it.

So the removed machine stops being denied: its streams are still refused, but nothing hangs up on it and nothing refuses its dial, so it reconnects and stays. Nothing re-reads the membership rows afterwards, so that state stands until the revocation enforcer's five-minute backstop.

The ticket's other arm — the schema condition — was implemented as written and does close a real hole, but it is not what fixes this failure. See "What each arm actually buys" below.

## What shipped

**The caller (this is the fix).** `clearRemovedMachines` now asks one question immediately before it deletes anything: does the party's control record still name the key this pass signs with as the one this strand's bindings are written under? That is a new seam method, `PartyStrandPeerSource.isCurrentBindingKey`, answered in `cadre-node.ts` by two control reads — `StrandPartyKey` must name the key, and no `PendingStrandPartyKey` row may stand for the strand. Both halves are re-read at the clear, never taken from the pass's hoisted pending-key read, which is the whole point. A failed read answers "no", and the step clears nothing. The hoisted `rotationPending` argument is gone from `clearRemovedMachines` and from `reconcileSiblings`, since the fresh read subsumes it; `latchDone` still uses the hoisted state as before.

The two control reads happen only on a pass that found a removed machine still bound, so the ordinary pass costs nothing more.

**The schema.** The self-delete branch of `MemberPeer.Authorized` now also requires a `committed.Member` row for `old.MemberKey`, in both `schemas/strand.qsql` and the mirrored `STRAND_SCHEMA`. Clearing an orphaned binding is therefore the manager branch's business alone, which is the rule the schema's own NOTE, the revocation enforcer's module doc and `docs/strands/membership.md` all already stated without anything enforcing it.

**The writer.** `removeMemberPeer`'s self branch refuses an orphaned binding with a message that names the rule, ahead of the bare `CHECK constraint failed: Authorized` the schema answers with. The guard is skipped while a transaction is open (`db.getAutocommit()`), because the live `Member` table may already show that caller's own `leaveStrand` and the schema deliberately allows a clear and a departure in one transaction either way round.

**Docs.** `docs/strands/membership.md` → "Binding the party's machines" said a removed machine's binding under the current key is cleared "unless the party is replacing its key in this strand"; the rule is that only a binding under the key the control record names is cleared, and an orphan is never cleared automatically. "What removal does to the network" and "Removing members" now carry the matching claims, and the `unpublishStrand` limit says the self-clear needs the party to still be a member.

**Tripwire.** Recorded as a `NOTE:` on `DEFAULT_REVOCATION_BACKSTOP_MS` in `strand-revocation-enforcer.ts`: the deny set is rebuilt only when the membership rows change, so losing a deny record parks a removed machine as admitted for up to that interval, and nothing re-derives it in the meantime. Conditional, not a defect — no path loses it now.

## What each arm actually buys

Worth being precise, because the two look redundant and are not.

- **The caller's gate** is what stops this failure. Nothing in the schema can: at the moment of the clear, the clearing machine's own view says the key is seated and current, so every local check it could make says "go ahead".
- **The schema condition** closes a different hole. The self branch used to verify only the signature, and the accompanying `Strand.Revocation` tombstone accepts *any* committed member as the retiree (its own NOTE says so). So a departed key's delete only ever needed one live member willing to file the tombstone for it — a raw-SQL writer, or a future caller, could clear any orphan. The new test's second arm exercises exactly that shape. Through `removeMemberPeer` the two keys are the same, so `Revocation.Authorized` already refused that path; the condition is what makes the rule the schema's rather than an accident of which key the writer happens to sign with.

## Tests

| Test | What it verifies |
|---|---|
| `strand-membership-reconciler.spec.ts` → "clears a removed machine only while the control record still names this pass's key" | Three arms of the new gate: a pass whose head-of-pass pending read said "no rotation" while the fresh read says the party binds under no key this pass holds clears nothing; a superseded loop (the swap landed, the record names another key) clears nothing; and with the record naming this key, the stale binding is cleared and its stamp retired. Without the gate the first arm deletes the row. |
| `strand-membership-peer-registration.spec.ts` → "the SELF branch cannot clear a binding whose member row is gone" | The writer's message guard, then the same delete attempted as raw SQL with a genuine remove-tagged signature and the founder filing the tombstone — the shape that got past `Revocation.Authorized` before — and finally that the manager branch still clears the orphan. |
| `strand-membership-peer-registration.spec.ts` → "a member still clears its own binding in the SAME transaction as its departure, after the delete" | The `committed.Member` reading, in the statement order where the live table disagrees. Pins the rule the membership doc now states, and is what would break if the new condition were ever changed to read the live table. |
| `client-survives-party-key-replacement.integration.ts` → `expectDenyRecordIntact` | A3's binding under the old key is still on A1 and A2 at the end of the run, after every cut has been observed — the deny record's survival pinned end to end rather than only at the instant `removeMachine` resolves. |

The NOTE in `expectRowsOnNewKey` no longer lists two candidate causes; it names this ticket and says what the new assertion means that it does not.

## Validation

- `client-survives-party-key-replacement` **six consecutive green runs** after the fix. Before it, two failures in the first five runs (and the ticket measured about 1 in 7). In each green run the new gate fired 4 to 9 times and `cleared the binding of removed machine` never appeared, so the race did occur every run and was refused every time. A green run alone proves nothing here; the gate's firing count is the real evidence. `tickets/.logs/deny-record-deleted-by-the-partys-departed-key.fixed{1,6}.log`.
- The other removal scenarios, all green: `strand-removal-cuts-network`, `machine-removal`, `machine-removal-rotates-party-key`, `strand-party-removal-via-formation-e2e`.
- `@serfab/cadre-core`: 2748 passed, 1 skipped, 201 files. `@serfab/quereus-plugin-sereus`: 148 passed (includes the schema drift guard). `yarn lint` clean.

## Known gaps, for the review pass

- **Still a probabilistic result.** Six runs against a failure that showed up about one run in three on this box is good evidence, not proof. The gate-firing counts are the stronger claim; a reviewer who wants more should count firings rather than add runs.
- **Two reads where one would be safer.** `read()` (which produces the `removed` list) and `isCurrentBindingKey()` are separate control reads of rows written in ONE transaction. A replica that applied that transaction's rows out of order could still show a tombstone without its pending row. Nothing has been seen to do that, and the remedy is named in a `NOTE:` at the site: answer the machine lists and the key state from one read. Worth a reviewer's judgement on whether to do that now.
- **The gate's log line no longer says which half refused** — "rotation pending" and "the party moved on" read the same. The seam returns a boolean on purpose; the module doc explains the two states. If diagnosis of a future failure needs the distinction, that is where to add it.
- **`clearOwnMemberPeerBinding` now fails for a party that called `leaveStrand` first**, which is the order `docs/strands/membership.md` recommends for a strand the party manages. That is intended — with the member row gone, the binding is the deny record — and it is a logged best-effort failure, not a throw. Documented on the method and in the doc's limits; no test, since the path is log-only.
- **Step 4 still re-registers sibling bindings under a retired key** in the same window. Harmless (a sibling bound under both keys stays admitted, and `MemberExists` refuses the write once the departure is locally visible) and stated in a `NOTE:` beside the gate. Not gated, deliberately.
- **`docs/strands/membership.md` is at its word cap.** It counted 5,998 words against the gate's 6,000 limit before this change, so making room for the correction meant compressing about 50 words of unrelated prose in the same document — claim-preserving rewording in "Sealing a strand", "What removal still does not do", the `StrandPeer` role limit and the `unpublishStrand` limit. A reviewer should sanity-check those four spots, and know that the next fact added to this document needs the split the gate asks for, not more compression.
- **The removed machine's own loop is not gated by this change**, only by the pending row it keeps forever and by its own self-revocation stop. Looked at while diagnosing (a removed machine sees itself in `peers.removed`, so it could in principle clear its own deny record); both existing gates hold, so nothing was added. Mentioned so the next reader does not have to rediscover it.
