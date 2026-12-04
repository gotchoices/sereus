description: When joining a members-only shared workspace is refused because the inviting side is not ready, the refusal now says which step of the inviting side is incomplete instead of one indistinguishable "try again".
architecture: docs/strands/formation.md#formation-rejection-codes
files: packages/cadre-core/src/strand-formation-rejection.ts, packages/cadre-core/src/strand-formation-manager.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/index.ts, packages/cadre-core/src/types.ts, packages/cadre-client/src/sereus/invitations.ts, packages/cadre-core/test/strand-formation-membership-invite.spec.ts, packages/cadre-core/test/strand-formation-protocol.spec.ts, packages/integration-tests/src/scenarios/strand-party-removal-via-formation-e2e.integration.ts, docs/strands/formation.md, docs/api.md, docs/cadre/cadre-client.md, .release-notes.pending.md
----

**From [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75), endpoint E3.** A joiner redeeming a bound invitation into a closed strand used to be told `host-strand-unavailable` whatever stopped the responder from issuing its membership invitation — five situations under one code. Each situation now has its own rejection code, so a joining app can say what the inviting side is still waiting on.

## What landed

**Four new `FormationRejectionCode`s** in `strand-formation-rejection.ts`, all retryable in `FORMATION_REJECTION_RETRYABLE`: `host-strand-unknown` (no `Strand` row on the responder), `host-strand-not-running` (row held, runtime not live here), `host-party-key-missing` (row held, no `StrandPartyKey` to sign the issuance), `host-strand-invite-refused` (the `Strand.Invite` write was refused). `host-strand-unavailable` stays as the fallback — an issuance failure none of the four classifies, and a responder on an older build.

**A typed throw across the issuer seam.** `MembershipInviteUnavailableError` in `strand-formation-manager.ts` carries a `failure` of `'host-strand-not-running' | 'host-party-key-missing' | 'host-strand-invite-refused'` (`MembershipInviteFailure`, an `Extract<>` of the code union, so the values ARE the codes). `CadreNode.issueStrandMembershipInvite` throws it per branch, with a new catch around the `issueInvite` write for the one cause no pre-check can tell apart. `issueBoundMembershipInvite` maps `failure` straight to the code with that step's own reason text, keeps `PreSplitStrandIdentityError` ahead of the mapping, and leaves anything else on the existing fallback. `resolveStrand`'s `missing` arm now sends `host-strand-unknown`.

**Two deviations from the plan, both deliberate:**

- The discriminant is named `failure`, not `cause`. `FormationApprovalError.failure` is the same shape one file over, and taking the name `cause` would have shadowed `Error.cause`, which the `host-strand-invite-refused` arm uses to keep the strand's own refusal for the operator's log. Values are the plan's — the rejection codes themselves.
- `host-strand-unknown` keeps its existing reason text, `'Host strand not yet available on this responder'`. It is already that code's own distinct reason, and three existing assertions match it (`strand-formation-consent.spec.ts`, two canned doubles in `strand-formation-protocol.spec.ts`, and a regex in `strand-formation-e2e.integration.ts`). The code changed under it; the text did not.

**Two issuer failures name no step on purpose** and fall to the unnamed fallback: a `signal` abort before issuance (the joiner's own budget expiring, not a state of the inviting party) and a missing control database (a wiring fault no joiner can act on). Both were already plain `Error`s; the issuer's doc comment now says why.

**Beyond the plan's `files:` list** — four sites the plan did not name: `strand-formation-protocol.spec.ts`'s written-out `RETRYABLE` set (it iterates every key of the retryable table, so the new codes had to be listed or the test fails), `packages/cadre-client/src/sereus/invitations.ts` plus `docs/cadre/cadre-client.md` (both named `host-strand-unavailable` for what is now `host-strand-not-running`), and the `foundStrand` background-form doc comments in `cadre-node.ts` and `types.ts` (same rename). `types.ts` needed no type change — it references the code union.

## What to test, validate and read

- **The mapping, per cause.** `packages/cadre-core/test/strand-formation-membership-invite.spec.ts` → `hook names the incomplete step → the code for that step, token unspent`: an issuer throwing each of the three causes produces the matching code, a reason that is not the fallback's, and **no usage row** — the invariant the whole ordering exists to protect. The former `hook throws` test is now `hook throws something else (an embedder issuer)` and pins the fallback arm (`host-strand-unavailable` + `MEMBERSHIP_INVITE_UNAVAILABLE_REASON`, nothing disclosed).
- **An older peer on either side.** `host-strand-unavailable` is still in the enum and still retryable, so an old responder's answer is read exactly as before; a joiner on an older build reads the four new codes as `'unrecognized'` and retries (`isFormationRejectionCode`, covered by `strand-formation-protocol.spec.ts`). Both verified by inspection, as the plan specified.
- **The pre-split arm still comes first.** `hook throws PreSplitStrandIdentityError → non-retryable "must be recreated"` is unchanged and must stay ahead of the new mapping — a pre-split strand also has no live runtime it could be mistaken for.
- **The removal scenario now matches on the code.** `strand-party-removal-via-formation-e2e.integration.ts` retried while the error message contained `MEMBERSHIP_INVITE_UNAVAILABLE_REASON`; it now retries on a named set of codes (`HOST_CANNOT_ISSUE_CODES`: the three issuer causes plus the fallback). `host-strand-unknown` is deliberately excluded — a founder machine that does not hold its own strand's row is a defect the scenario should surface, not retry past. **Honest gap:** the file passes (2/2 in 148 s) but this run never hit the retry path — no refusal occurred, so the new predicate is verified by the typecheck and the unit mapping test, not by an observed retry. The same was true of the reason-text predicate it replaces.
- **No new scenario.** The mapping is a pure function of what the issuer throws; the network adds nothing to it (the plan's reasoning, unchanged).
- **A known limit, already recorded at the site, left as it was:** if a joined party ever hosts a formation into a strand it joined, issuance fails the schema's manager gate and every such redemption would refuse with the retryable-sounding `host-strand-invite-refused` forever. The `NOTE` paragraph in `issueStrandMembershipInvite` says so and says that flow needs manager delegation, not a retry. Only the code name in it changed.

## Validation run

- `yarn build` — pass.
- `yarn lint` (ESLint + `yarn check:docs`) — pass, 74 Markdown files OK.
- `yarn workspace @serfab/cadre-core test` — 204 files, 2771 passed, 1 skipped (pre-existing skip).
- `yarn workspace @serfab/cadre-core typecheck`, `yarn workspace @serfab/integration-tests typecheck` — pass.
- `yarn workspace @serfab/integration-tests exec vitest run strand-party-removal-via-formation` — 2/2 passed, 148 s.
- No pre-existing failures surfaced; `tickets/.pre-existing-error.md` not written.
