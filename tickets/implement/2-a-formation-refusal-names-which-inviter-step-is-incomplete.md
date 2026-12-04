description: When joining a members-only shared workspace is refused because the inviting side is not ready, five different reasons all arrive as one indistinguishable "try again", so the joining app cannot tell the user what it is waiting for. Each reason should arrive as its own named outcome.
prereq: first-sync-rule-gets-its-own-document
architecture: docs/strands/formation.md#formation-rejection-codes
files: packages/cadre-core/src/strand-formation-rejection.ts, packages/cadre-core/src/strand-formation-manager.ts (`issueBoundMembershipInvite`, `resolveStrand`'s `missing` arm, `MEMBERSHIP_INVITE_UNAVAILABLE_REASON`), packages/cadre-core/src/cadre-node.ts (`issueStrandMembershipInvite`), packages/cadre-core/src/types.ts, packages/cadre-core/src/index.ts, packages/cadre-core/test/strand-formation-membership-invite.spec.ts, packages/integration-tests/src/scenarios/strand-party-removal-via-formation-e2e.integration.ts, docs/strands/formation.md, docs/api.md, .release-notes.pending.md
difficulty: medium
----

**From [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75), endpoint E3.** The reporter read the join path on master at `2e17d993` and named three causes; reading the code for this plan found five.

# `host-strand-unavailable` merges five causes into one answer

A joiner redeeming a bound invitation into a closed strand is told `host-strand-unavailable` when the machine that answered cannot issue it a membership invitation. Two sites produce that code and between them they merge five situations:

- the responder holds no `Strand` row for the host strand (`resolveStrand` answers `missing`),
- the host strand's runtime is not live on the responder — never launched, mid-start, or hibernating and not woken inside the provisioning budget,
- the responder holds no `StrandPartyKey` row for the strand, so nothing can sign the issuance,
- the `Strand.Invite` write into the host strand was refused,
- anything else the issuer throws.

`issueBoundMembershipInvite` turns every one of them into the same retryable rejection with one reason string, logging the real cause at debug level only. The issuer's own doc already separates them — "a missing runtime is transient, a missing identity is not" — and the separation is thrown away one call later. A joiner, and the app behind it, cannot tell "the always-on machine is still starting that strand, wait seconds" from "that machine has not received the strand's key yet".

This is the inviter's readiness chain seen from the joining side, and naming the step is the whole point: claimed, party key replicated, `Strand` row replicated, launched, database built, invitation row replicated.

## What to build

### Codes, one per cause

Add to `FormationRejectionCode`:

| Code | Sent when |
| --- | --- |
| `host-strand-unknown` | The responder holds no `Strand` row for the host strand — it has not replicated here yet |
| `host-strand-not-running` | The row is held and the strand's runtime is not live on this responder |
| `host-party-key-missing` | The row is held and this machine holds no membership key for the strand |
| `host-strand-invite-refused` | The `Strand.Invite` write into the host strand was refused |

`host-strand-unavailable` stays, for an issuance failure none of the four classifies and for a peer running an older build. Every one of the five is retryable, and `FORMATION_REJECTION_RETRYABLE` says so.

**Retryability is deliberately not split per cause**, against the reporter's suggestion. Each of the four resolves without the joiner doing anything differently: three by control replication reaching the responder, one by the host strand launching or its cohort settling. A non-retryable code would abandon a join that was about to work, which is the failure the "an unknown code is retried" rule already exists to avoid. The value delivered here is the name, not a shorter retry. Record that as the tradeoff.

### A typed throw from the issuer

`CadreNode.issueStrandMembershipInvite` is the only thing that knows which cause it hit, and it signals today with plain `Error`s whose text the manager does not read. Give it a `MembershipInviteUnavailableError` carrying a `cause` of `'host-strand-not-running' | 'host-party-key-missing' | 'host-strand-invite-refused'`, declared in `strand-formation-manager.ts` beside the seam's contract so the manager and the issuer share one definition. `issueBoundMembershipInvite` maps the error's cause to the matching code, keeps `PreSplitStrandIdentityError` on its existing non-retryable path, and falls back to `host-strand-unavailable` for anything else — including an embedder's own issuer, which knows nothing of the new class.

The `Strand.Invite` write is the one cause the issuer has to distinguish by catching around the write itself rather than by a pre-check; the other two are already explicit branches.

`resolveStrand`'s `missing` arm sends `host-strand-unknown`.

### A reason string per code

Each code gets its own human-readable reason, naming the step and what resolves it. Keep `MEMBERSHIP_INVITE_UNAVAILABLE_REASON` as the fallback's reason, exported as it is now — two call sites outside the module match on it.

### What a refusal discloses

These codes tell a token holder which part of the inviting party's own state is incomplete, which is more than the old single code did. Acceptable, and say why in the documentation: they are reached only after consent, the token and the disclosure have all passed, they name no member, no key and no data, and a holder of the invitation already learns the party's machines and addresses from the bootstrap list before any check runs. The rule that a refusal carries a code and a reason and nothing else is unchanged.

## Edge cases & interactions

- **A responder on an older build.** It sends `host-strand-unavailable`; the joiner retries exactly as before. Verified by inspection — the code stays in the enum and in the retryable table.
- **A joiner on an older build.** It reads any of the four new codes as `'unrecognized'` and retries, which is the designed behaviour for a version gap and is already covered by `isFormationRejectionCode`. Verified by inspection.
- **An embedder's own `issueMembershipInvite`.** It throws whatever it likes and must still get a clean retryable refusal with the token unspent. The fallback arm is what guarantees that; a mapping that assumed the new error class would turn an embedder's throw into an unhandled failure. Verified by the existing unit test for an unwired and a throwing hook.
- **A hibernating host strand whose wake outran the budget.** It arrives as `host-strand-not-running`, not as a timeout: the wake is attempted, the runtime is still not live, and the cause is the same from the joiner's point of view. Verified by inspection against `wakeHostStrandForFormation`.
- **The token stays unspent in all five cases.** This is the invariant the whole ordering exists to protect — the refusal happens before the consent row is written. Nothing here moves that boundary, and a change that did would be the one serious regression available. Verified by the existing membership-invite spec, which asserts no usage row is written.
- **The removal scenario matches on the reason text.** `strand-party-removal-via-formation-e2e.integration.ts` retries while the error message contains `MEMBERSHIP_INVITE_UNAVAILABLE_REASON`. Its case is the refused `Strand.Invite` write, so it now gets `host-strand-invite-refused` and would loop until its budget expired. Change it to match on the rejection's `code`, which is what the code exists for, and say so in the handoff — this is the one place the behaviour change is visible to an existing test.
- **The pre-split case.** `host-strand-must-be-recreated` is the only non-retryable member of this family and must stay ahead of the new mapping, since a pre-split strand also has no live runtime it could be mistaken for. Verified by the existing spec arm.

One unit test added to `packages/cadre-core/test/strand-formation-membership-invite.spec.ts`: an issuer throwing each of the three causes produces the matching code with no usage row. The fourth code (`host-strand-unknown`) is a one-line change on a branch the formation-manager specs already drive. No scenario: the mapping is a pure function of what the issuer throws, and the network adds nothing to it.

## TODO

- Add the four codes to `FormationRejectionCode` and `FORMATION_REJECTION_RETRYABLE`, each with a doc line, and a reason string per code.
- Add `MembershipInviteUnavailableError` with its cause union to `strand-formation-manager.ts` and export it.
- Throw it with the right cause from each branch of `CadreNode.issueStrandMembershipInvite`, including a catch around the `Strand.Invite` write.
- Map the cause to a code in `issueBoundMembershipInvite`, keeping the pre-split arm first and an unclassified throw on the existing fallback.
- Send `host-strand-unknown` from `resolveStrand`'s `missing` arm.
- Extend the membership-invite spec with the three causes.
- Change the removal scenario's retry predicate to match the rejection code rather than the reason text.
- Update `docs/strands/formation.md`'s rejection-code table and the paragraph on what a refusal discloses, and `docs/api.md` where the codes are named; record the new codes in `.release-notes.pending.md`.
- Run the build, `yarn lint` and the cadre-core test suite.
