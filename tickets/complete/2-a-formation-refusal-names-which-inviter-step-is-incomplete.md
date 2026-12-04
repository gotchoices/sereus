description: When joining a members-only shared workspace is refused because the inviting side is not ready, the refusal now says which step of the inviting side is incomplete instead of one indistinguishable "try again".
architecture: docs/strands/formation.md#formation-rejection-codes
files: packages/cadre-core/src/strand-formation-rejection.ts, packages/cadre-core/src/strand-formation-manager.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/index.ts, packages/cadre-core/src/types.ts, packages/cadre-client/src/sereus/invitations.ts, packages/cadre-core/test/strand-formation-membership-invite.spec.ts, packages/cadre-core/test/strand-formation-consent.spec.ts, packages/cadre-core/test/strand-formation-protocol.spec.ts, packages/integration-tests/src/scenarios/strand-party-removal-via-formation-e2e.integration.ts, docs/strands/formation.md, docs/api.md, docs/cadre/cadre-client.md, .release-notes.pending.md
----

**From [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75), endpoint E3.** A joiner redeeming a bound invitation into a closed strand used to be told `host-strand-unavailable` whatever stopped the responder from issuing its membership invitation. Each situation now has its own rejection code, so a joining app can say what the inviting side is still waiting on.

## What landed

Implemented in `ticket(implement): a-formation-refusal-names-which-inviter-step-is-incomplete`, reviewed here.

**Four new `FormationRejectionCode`s** in `strand-formation-rejection.ts`, all retryable in `FORMATION_REJECTION_RETRYABLE`: `host-strand-unknown` (no `Strand` row on the responder), `host-strand-not-running` (row held, runtime not live here), `host-party-key-missing` (row held, no `StrandPartyKey` to sign the issuance), `host-strand-invite-refused` (the `Strand.Invite` write was refused). `host-strand-unavailable` stays as the fallback — an issuance failure none of the four classifies, and a responder on an older build.

**A typed throw across the issuer seam.** `MembershipInviteUnavailableError` in `strand-formation-manager.ts` carries a `failure` of `'host-strand-not-running' | 'host-party-key-missing' | 'host-strand-invite-refused'` (`MembershipInviteFailure`, an `Extract<>` of the code union, so the values ARE the codes). `CadreNode.issueStrandMembershipInvite` throws it per branch, with a catch around the `issueInvite` write for the one cause no pre-check can tell apart. `issueBoundMembershipInvite` maps `failure` to the code with that step's own reason text, keeps `PreSplitStrandIdentityError` ahead of the mapping, and leaves anything else on the existing fallback. `resolveStrand`'s `missing` arm sends `host-strand-unknown`.

Two issuer failures name no step on purpose and fall to the unnamed fallback: a `signal` abort before issuance (the joiner's own budget expiring, not a state of the inviting party) and a missing control database (a wiring fault no joiner can act on).

Two deliberate deviations from the plan, both recorded in the implement handoff: the discriminant is named `failure` rather than `cause` (matching `FormationApprovalError.failure` one file over, and avoiding shadowing `Error.cause`, which the `host-strand-invite-refused` arm uses to keep the strand's own refusal), and `host-strand-unknown` kept its existing reason text, which was already that code's own distinct wording.

## Review findings

Read the implement diff in full before the handoff summary, then read every file it touched plus the sites it renamed. Nothing met the ticket-filing bar: no finding named a class-level invariant, and nothing was a latent defect — the four categories below are what the pass turned up, all resolved in place.

**Fixed inline — a contract the implementer left unverified.** `host-strand-unknown` is the one new code nothing pinned. The unit mapping test covers the three issuer causes, but the `missing` arm is reached through the real manager only in `strand-formation-consent.spec.ts` case (g), which asserted the reason text and not the code — and the reason text did not change in this ticket, so that test passed without ever seeing the new code. Added `expect(result.code).toBe('host-strand-unknown')` there and named the code in the spec's header list. One assertion on a test that already exercises the arm, not a new test.

**Fixed inline — two stale canned doubles.** `strand-formation-protocol.spec.ts` lines 250 and 438 returned `code: 'host-strand-unavailable'` with `reason: 'Host strand not yet available on this responder'`, a pair the runtime no longer produces: that reason now belongs to `host-strand-unknown`, and line 250's own comment says the double stands for an unconverged host strand. The listener does not interpret the code, so neither test's behaviour changes; the pair is now the one the runtime sends.

**Fixed inline — the integration retry set was typed as plain strings.** `HOST_CANNOT_ISSUE_CODES` in `strand-party-removal-via-formation-e2e.integration.ts` was `new Set([...])` widened to `ReadonlySet<string>`, so a typo in any of the four codes would have compiled and silently never retried — the failure mode the scenario's whole retry budget exists to absorb. Now `new Set<FormationRejectionCode>([...])`, which checks each member against the union while leaving `.has()` callable with `FormationRejectedError.code` (which can also be `'unrecognized'`).

**Fixed inline — an accepted tradeoff in the wrong doc section.** The implement diff added a paragraph to `docs/strands/formation.md` → "What a refusal and an approval disclose" arguing that the `host-strand-*` codes reveal part of the inviting party's state "and that is accepted". That is an accepted tradeoff, which `AGENTS.md` places in the owning doc's "Limits and accepted tradeoffs" section. Moved there as a bullet carrying what was declined, why, and that the decision is permanent rather than condition-gated.

**Tripwire parked at the site, no ticket.** The new catch around `issueInvite` labels every failure of that write `host-strand-invite-refused`, including a failure that is really the runtime going away between the live-database check and the write — which would name the wrong step, the exact thing this ticket exists to get right. Conditional, not a defect: the redemption records activity on the host strand, so a hibernation mid-issuance is not expected, and both candidate codes are retryable so the joiner acts the same either way. Recorded as a `NOTE:` at the catch in `cadre-node.ts`, saying what would classify it correctly if an operator's log ever shows this code over closed-database causes.

**Closed the handoff's honest gap by reading the chain, not by running it.** The handoff flagged that the scenario's new code predicate was verified only by the typecheck and the unit test, because its 2/2 run never hit a refusal. Traced every link the rejection crosses: `dialFormationByMachine` rethrows `refusal` unwrapped, and `StrandFormationManager.formStrand`, `StrandSolicitationService.formStrand` and `CadreNode.formStrand` each await it with no catch, so a `FormationRejectedError` reaches the scenario's `catch` as itself. The predicate is also strictly wider than the reason-text match it replaces, which could only ever have caught `host-strand-unavailable`, so the scenario cannot now propagate a refusal it used to retry.

**Backward compatibility confirmed, by inspection as the plan specified.** `isFormationRejectionCode` tests own keys of `FORMATION_REJECTION_RETRYABLE`, so it is the table and not a hand-kept list: a joiner on an older build reads the four new codes as `'unrecognized'`, which `FormationRejectedError` already treats as retryable. `host-strand-unavailable` is still in the enum and still retryable, so an old responder's answer reads exactly as before.

**No external consumer needed updating.** Grepped every package outside `cadre-core` for `FormationRejectionCode`, `FORMATION_REJECTION_RETRYABLE` and a sample code string: nothing maps codes to user-facing text, so no switch went non-exhaustive and no message table is missing four entries. The only out-of-package hits were the two comment renames the implementer already made.

**Checked and found nothing to do:** the three-cause mapping test is the right test at the right layer (a contract with real branching, driving the manager through its own seam rather than mocking it) and was kept as written; the error class's placement in `strand-formation-manager.ts` rather than `strand-formation-rejection.ts` is consistent with that file already owning the reason strings and the issuer-seam contract, and the doc comment says so; the `host-party-key-missing` check staying ahead of the wake is the cheaper read first and is documented; `MEMBERSHIP_INVITE_FAILURE_REASONS` is correctly unexported, since the codes and not the reason strings are what an app branches on; the docs' rejection-code table lists the four in the enum's own order; no doc mentions the `issueMembershipInvite` hook, so the new "throw `MembershipInviteUnavailableError` to name the step" contract belongs only in the source comment that carries it; and the duplication between the scenario's `HOST_CANNOT_ISSUE_CODES` and `MembershipInviteFailure` is not worth removing, because no runtime list of the failures exists and the set deliberately differs from one (it excludes `host-strand-unknown`, with the reason stated at the site).

**No major findings, so no tickets filed.** Not a courtesy: the change is one mapping from a typed throw to a code, the four new codes are additive and retryable like the one they split, and the ordering invariant the whole path protects — refuse before the usage row, so the formation token stays unspent — is unchanged and asserted on every arm.

**Source hygiene.** No new comment narrates a statement; the ones added state a why (why two failures name no step, why the catch cannot be a pre-check, why the wake timeout is not reported as a timeout). `cadre-node.ts` is 12,660 lines and pre-existing size debt that this diff adds ~30 lines to; not this ticket's finding and not filed here.

## Validation run

Re-ran everything after the review's edits, and `yarn build` so `dist` matches `src` for the next ticket's integration run.

- `yarn build` — pass.
- `yarn lint` (ESLint + `yarn check:docs`) — pass, 74 Markdown files OK.
- `yarn workspace @serfab/cadre-core test` — 204 files, 2771 passed, 1 skipped (pre-existing skip).
- `yarn workspace @serfab/cadre-core typecheck`, `yarn workspace @serfab/integration-tests typecheck` — pass.
- `packages/integration-tests` scenario not re-run: the implement stage ran `strand-party-removal-via-formation` at 2/2 in 148 s, and this pass changed only that file's type annotation for the code set, which the typecheck covers.
- No pre-existing failures surfaced; `tickets/.pre-existing-error.md` not written.
