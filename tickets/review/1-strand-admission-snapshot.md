description: A machine serving an invitation-only workspace can now work out whether a given machine has a recorded claim on it, and can check a signature offered as proof of one. Nobody's access changed yet — this is the evidence, not the door.
architecture: docs/strands/membership.md
files: packages/cadre-core/src/strand-admission-proof.ts, packages/cadre-core/src/strand-revocation-enforcer.ts, packages/cadre-core/src/strand-membership-writer.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/index.ts, packages/cadre-core/test/strand-admission-proof.spec.ts, packages/cadre-core/test/strand-revocation-enforcer.spec.ts
difficulty: medium
----

# Review: the strand's admission judge got its facts

A closed strand's machines kept an in-memory snapshot of the membership rows and used it only to refuse the machines of a removed party. The snapshot now also records **who has a claim** and **which invitations can still be redeemed**, and there is a pure verifier for a signature offered as proof of a claim, plus a short-lived in-memory store of proofs that were placed.

**Nothing in the repo reads any of it.** `isAdmitted`, `placeAdmissionProof`, `ready`, the grant store and the proof verifier are wired to no gate, no cohort predicate and no backfill. That is the ticket's point: `strand-admission-proof-protocol` adds the exchange, `strand-closed-admission-is-an-allowlist` flips the verdicts. So the review question for the behaviour is "is the deny-list posture byte-for-byte what it was", and for the new code "is it the right shape for the two tickets that consume it".

## What landed

**The snapshot's second half** (`strand-revocation-enforcer.ts`). `StrandRevocationRows` gained `redeemableInviteKeys`, filled from `listOutstandingInvites` — reused rather than rescanning the three invitation tables by hand, so the not-consumed/not-cancelled/not-expired rule stays in one place with its canonical datetime handling. `deriveRevokedPeerIds` became the exported `deriveAdmissionSets`, returning the disjoint `admitted` and `revoked` sets; the disjointness is stated as an invariant in its doc comment because the allowlist flip relies on never having to break a tie. Scan order is unchanged and still bindings-first, with the invitation reads placed strictly after both membership scans so that skew window is undisturbed.

**The readiness flag.** `ready` is false until the first successful `readRows` and never goes back — a later failed read keeps the snapshot it had, and therefore keeps the flag, because that snapshot is still the best local evidence. `isAdmitted` reads it as the launch-window carve-out.

**The admission verdict.** `isAdmitted(peerId)`: revoked → false; admitted → true; a live grant → true; not ready → true; otherwise false.

**Proofs and grants**, in a new `packages/cadre-core/src/strand-admission-proof.ts`: the versioned domain tag, the proof shape, `signAdmissionProof`, the pure `verifyAdmissionProof`, and `StrandAdmissionGrants` (TTL 30 min, 8 per proving key, 64 total, soonest-expiry eviction, lazy prune, injectable `now`) modelled on `DelegateAdmissionStore`. The enforcer holds one grant store, clears it in `stop()`, and exposes `placeAdmissionProof(proof, strandId)` — the key sets stay private.

**`verifyStrandApproval`** beside `signStrandApproval` in `strand-membership-writer.ts`: the variadic-digest verify counterpart that did not exist (`verifyStrandPayload` only takes a single payload string).

**The watch** (`strand-instance-manager.ts`) now covers five tables — `Strand.Member`, `Strand.MemberPeer`, `Strand.Invite`, `Strand.ConsumedInvite`, `Strand.CancelledInvite` — so the machine that issued an invitation can place the joiner's proof seconds later instead of waiting out the 5-minute backstop.

**Module docs**: the enforcer's opening section now describes both halves and says plainly that no gate reads the admitted set yet; the refresh-schedule section names the five tables; the scan NOTE says five scans; the "an allowlist was rejected" bullet now also names what resolves the mutual-denial trap and which ticket changes the verdict (the full rewrite of that bullet is ticket 3's).

## Calls made that the ticket did not spell out

Each of these is a judgement, not an oversight — they are the first things to argue with.

- **A new file rather than growth in the enforcer.** The proof types, verifier and grant store went in `strand-admission-proof.ts`. The enforcer was already ~760 lines and this is a separable, pure concern; it also matches the test file the ticket named (`strand-admission-proof.spec.ts`). The enforcer imports from it, never the reverse.
- **`signAdmissionProof` was added** though the ticket listed only the verifier. One function owns the signed field order, so ticket 2's presenter cannot drift from the verifier. It returns the whole `StrandAdmissionProof`, which is what a presenter wants to put on the wire.
- **`placeAdmissionProof` takes `strandId` as a parameter**, not from the deps. The strand id is the value the signature is checked *against*: the caller asserts "this proof must be for my strand" and the enforcer verifies over that assertion. The alternative was reading the enforcer's `label`, which is documented as a log tag and should not become load-bearing, or adding a second dep carrying the same string as `label` and inviting the two to diverge.
- **`StrandRevocationJudge` widened to `'isRevoked' | 'isAdmitted'`, and `createRevocationConnectionGater` narrowed to `Pick<StrandRevocationJudge, 'isRevoked'>`.** The gater genuinely needs only the deny verdict, and narrowing it keeps the existing judge-stub tests (`{ isRevoked: () => { throw … } }`) valid.
- **The per-key grant cap is charged when a key takes over a peer id another key granted.** Without that, a key could exceed its own cap of 8 by re-proving peer ids its neighbours had placed — the store's size never changes, so a size-only check would not notice. Pinned by a test.
- **`grantCount` getter** on the enforcer, for diagnostics and the one test that checks a grant was recorded before `isAdmitted` still refused a revoked peer.

## Tests added

In `packages/cadre-core/test/strand-revocation-enforcer.spec.ts`:

- *sorts every peer class into admitted, revoked, or neither — and never into both* — `deriveAdmissionSets` over the four classes: live-bound, orphan-only, bound under both a live and a dead key (admitted and not revoked), and unbound (neither).
- *admits everyone until a read lands, then only the claimed — and never un-readies* — `isAdmitted`'s launch-window branch, the post-read verdicts, and that a later failed read keeps both the snapshot and `ready`.
- *admits a peer with no binding once it has proved a claim in-band* — the grant branch of the ladder, through `placeAdmissionProof`.
- *refuses a REVOKED peer that holds a grant — positive evidence against wins* — the ladder's ordering, which is the security-relevant rung: a captured live member key must not buy a removed machine back in.

New `packages/cadre-core/test/strand-admission-proof.spec.ts` — `verifyAdmissionProof` returns `'member'` for a live member key, `'invite'` for a redeemable invitation key, and false for a key in neither set, a proof minted for another strand, a tampered signature, a tampered peer id (it is inside the signed digest), and a malformed base64url signature or key (refuses rather than throwing, because this is untrusted wire input). Then the grant store: admits only what was granted; expires at the TTL and prunes; re-proving one peer id refreshes rather than accumulates; the per-key cap; the total cap; the take-over case above; `clear()`.

No test was added for the `redeemableInviteKeys` plumbing or the watch's table list — wiring the type checker and the two tickets downstream already cover. See the gaps below for where that judgement is arguable.

## Known gaps and things to weigh

- **No real-strand assertion that `redeemableInviteKeys` is actually populated.** `listOutstandingInvites` has its own tests and the field mapping is type-checked, but nothing exercises `readStrandRevocationRows` against a closed strand that holds a live invitation. One assertion in the spec's existing real-DB section (issue an invitation, refresh, check the key is there; cancel it, refresh, check it is gone) would close it cheaply, and the reviewer may judge that the one piece of this ticket worth a test it did not get.
- **The invitation read is not time-injectable.** `readStrandRevocationRows` calls `listOutstandingInvites(db)` with the default `Date.now()`, so expiry cannot be pinned through that entry point even though `listOutstandingInvites` accepts `nowMs`. Deliberate — the production caller has no clock to pass and threading one through would be test-only API — but it is why the expiry rule is tested where it lives rather than here.
- **Refresh cost rose from two whole-table scans to five**, plus one scalar `datetime()` eval, on each change to any of five tables rather than two. Parked as the extended `NOTE:` on `readStrandRevocationRows` (the fix, if these tables ever grow, is a reliable filtered read, not a bigger scan). At strand scale — a handful of members, bindings and invitations — this is not worth acting on now.
- **The launch window is real and unclosed.** Every launch and every hibernation resume rebuilds the enforcer with no evidence, and `isAdmitted` admits during it. `debt-strand-admission-snapshot-survives-a-restart` is the backlog ticket for the restart half; ticket 3 is where the window becomes visible.
- **Dead code by design.** Everything new is unreferenced outside its own tests until tickets 2 and 3. A dead-code sweep (`dead-code-cleanup-and-knip-gate`) run against this commit would flag it.

## How to check it

- `yarn workspace @serfab/cadre-core typecheck` — clean.
- `yarn workspace @serfab/cadre-core test` — 2735 passed, 1 skipped, and **one unrelated failure**: `strand-formation-protocol.spec.ts > carves the settle grace OUT of provisionTimeoutMs rather than adding it on top` missed its 700 ms wall-clock ceiling by 8 ms under full-suite parallel load. The same file passes 45/45 in isolation immediately afterwards on the same tree, and the diff touches nothing the formation listener reads. Written up in `tickets/.pre-existing-error.md` for the triage pass; not skipped, not loosened.
- `yarn lint` — clean.
- Integration suite not run: this ticket changes no verdict, so the honest check there is ticket 3's, where fixtures actually start being refused. The one behavioural change a scenario could notice is the wider table subscription — more refreshes per invitation write on a closed strand — which the enforcer's single-flight refresh chain already bounds.

## Review focus

1. **Is the deny-list posture genuinely unchanged?** The one place to look hard is `doRefresh`: it now assigns four fields instead of one and sets `ready`. A failed read must still keep every one of them, including the proof keys.
2. **The disjointness invariant** in `deriveAdmissionSets` — ticket 3's gate flip is built on it, so if it can be broken (two bindings, a key that is both live and absent, an empty peer id) that is worth finding now rather than then.
3. **The grant store's caps**, against `DelegateAdmissionStore` side by side: the eviction is the same shape, but the key is peer id rather than (announcer, strand), which is what made the take-over case above a live concern.
4. **Whether `placeAdmissionProof`'s contract is stated clearly enough** for ticket 2 not to get it wrong: the caller, not the verifier, must check that the proof's peer id is the peer on the other end of the stream. That check is the whole reason a captured proof is useless, and the doc comment says so in two places — is it loud enough.
