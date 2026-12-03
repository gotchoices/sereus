description: A private shared workspace created on release 1.25 stops accepting any change once all of its machines are upgraded to 2.0 — each machine trusts only itself. Three likely explanations have been tested and ruled out; what remains is to find out whether the machines are missing the records that say they belong to each other.
architecture: docs/strands/membership.md#who-the-strands-machines-will-talk-to
files: packages/cadre-core/src/strand-revocation-enforcer.ts (`deriveAdmissionSets`, `readStrandRevocationRows`), packages/cadre-core/src/strand-admission-protocol.ts, packages/cadre-core/src/strand-membership-reconciler.ts (`reconcileSiblings`), packages/cadre-core/src/strand-party-peers.ts, docs/strands/membership.md
repro: none
----

**From [gotchoices/sereus#73](https://github.com/gotchoices/sereus/issues/73)** (Sereus Health, on 2.0.0). This replaces the first `fix/` pass on the same report, which eliminated three of the candidate causes without reaching the answer. Everything below is what that pass established; the open question is at the end.

## What the reporter sees

A closed strand founded on 1.25.0: a phone founder plus two cadre-cli nodes of the same party, all reported as bound (`Strand.MemberPeer` rows written on 1.25). All three machines are upgraded to 2.0.0 with their stores kept, and restarted. From then on every commit, on every machine, fails:

```
✗ Strand error (145a7672-…): Failed to get super-majority: 1/3 approvals (needed 3, 0 rejections)
```

Each machine approves only itself, for 6+ minutes and across an app restart; the app cannot open its database. A cadre founded fresh on 2.0 with two fresh 2.0 nodes works normally.

## What the numbers mean

Worth stating because it narrows the search a lot. The message is Optimystic's `PromiseShortfallError`. `peerCount` is 3, so all three machines were visible to each other as cohort candidates — they were connected. `needed` is 3 because the super-majority threshold is 0.75 and `ceil(0.75 × 3) = 3`: a three-machine strand tolerates no silent member at all. `rejections` is 0, so nobody voted no — the two siblings did not answer. A stream the other side's gate refuses counts as "did not answer", so mutual refusal and mutual unreachability produce the identical message. That is the diagnosis gap `implement/closed-strand-refusal-leaves-no-trace` exists to close.

## Ruled out, with how

Each of these was tested against the real code, not reasoned about. None is the cause; do not spend the budget there again.

**The 1.25-shaped `Member` and `MemberPeer` rows are fine.** 2.0's admission derivation accepts them unchanged. Checked by seating a founder on a closed strand, migrating the strand's catalog back to the 1.25 shape, writing three `MemberPeer` bindings through `registerMemberPeer` under that shape, then applying this build's schema over it: all three rows stay readable, `readStrandRevocationRows` returns them, and `deriveAdmissionSets` gives 3 admitted and 0 revoked. Recipe: a spec in `packages/cadre-core/test/` over `openStrand('c')` from `strand-spec-helpers.ts`, with `extractDeclareSchemaBody` from `test-harness/qsql-body.ts` reading `schemas/strand.qsql`.

**The strand's own schema does change between the releases, and the change is harmless.** 1.25 and 2.0 differ in exactly one functional way: 2.0 added `and exists (select 1 from committed.Member M where M.Key = old.MemberKey)` to `Strand.MemberPeer`'s `Authorized` check. `diff schema Strand` against a 1.25 catalog reports two steps — drop the constraint, add it back — so a 1.25-founded strand really does have a catalog migration to commit at every connect until it lands. It applies cleanly in both directions, needs no destructive option, and preserves the table's rows. Three machines relaunching together over kept stores all commit it and all go on reading and committing; checked with three real libp2p peers on file storage through `connectToStrand`, following the pattern of `packages/quereus-plugin-sereus/test/e2e/networked.e2e.spec.ts`. The pessimistic NOTE at step 6 of `composeStrand` ("a member alone fails its connect until a peer is reachable") did not bite: a lone machine commits the migration through the solo path.

**An app-schema upgrade taken by every machine at once is also fine.** Same three-peer setup, relaunched together on a higher `schemaVersion` with an added column: all three reopen and all three commit on the new column.

## What is left

With the rows accepted and the schema migration harmless, there is only one way `isAdmitted` can refuse a sibling: the machine's snapshot is ready and does not hold a binding for that sibling. For a party of three machines every binding is under the same key — the party's — so if the rows are present, all three are admitted on all three machines. There is no partial outcome. So either the reporter's strand does not actually hold the sibling bindings, or something other than `isAdmitted` is refusing.

Two things make the first reading likely:

- The admission proof is what is meant to cover a machine with no binding the peer can see. In 2.0.0 a proof that was not accepted was never offered again, and a proof offered during the launch window — before the responder has read its own membership rows — is answered "come back later" rather than accepted. All three machines restart together, so all three meet inside that window. The retry ladder that fixes this landed after 2.0.0 (`complete/closed-strand-admission-proof-retried-on-a-short-ladder`), so the working tree may already close this report.
- Sibling binding has existed since well before 1.25.0 (it landed 2026-11-03), so a 1.25 strand should hold the rows — but the reporter's statement that it does has not been checked against the rows themselves.

## How to settle it, cheapest first

**Ask for the rows.** Two reads a reporter can run on any one machine answer the whole question: `select MemberKey, PeerId from Strand.MemberPeer` and `select Key from Strand.Member`. If the bindings name all three machines' strand peer ids under the single live member key, admission is not the refuser and the remaining work is to find what is. If they do not, the cause is named and the fix is about how a strand with missing bindings recovers. The reporter offered to help; this is a far better use of that offer than a repro.

**Then check whether the working tree already fixes it.** The proof retry ladder is in `master`. A build from `master` on their three machines, with `sereus:cadre:strand-admit*` and `sereus:cadre:strand-revocation*` turned on, is a one-shot answer.

**Only then build the repro.** Three machines of one party on file stores, a closed strand founded under published 1.25.0 packages, stopped, and all three restarted on the working tree. This is the expensive path — the 1.25 founding has to be driven through 1.25's own API, not this build's harness — and it is worth paying only once the two cheap steps above have not settled it. If it is built, the thing to read is each machine's snapshot: does the enforcer reach `ready`, and are the siblings in its admitted set.

## Decide the fix by what is found

Project policy is "no backwards compat yet" (`AGENTS.md`). If the cause is a 1.25-era record 2.0 rightly does not trust, the fix is documentation: the release notes and `docs/strands/membership.md` → "Limits and accepted tradeoffs" say an in-place upgrade of a 1.25 closed strand is not supported and the path is export and restore into a strand founded on 2.0. If the cause would also bite a strand founded on 2.0 — and a strand whose sibling bindings are missing for any reason is exactly that — it is a bug and must be fixed, because a strand that cannot write also cannot write the bindings that would heal it. Say which in the handoff.

One observation to keep separate: on a three-machine strand the super-majority is unanimous, so such a strand has no tolerance for one quiet machine. If that turns out to matter here, file it rather than folding it in.

## TODO

- Read the "Ruled out" section before planning any work; it is there to stop the budget going a second time into the same three places.
- Get the reporter's `Strand.MemberPeer` and `Strand.Member` rows through the issue, or reproduce the missing-binding state locally some cheaper way.
- Confirm whether a `master` build with the proof retry ladder resolves the report.
- Name the one code site, or the one unsettled decision, that must change, and route accordingly: `implement/` for a fix, `blocked/` only if the answer needs a human decision this repo cannot settle.
- Whatever the outcome, answer the reporter's question in the issue: is an in-place upgrade of a 1.25 closed strand supported, or is export and restore the path.
