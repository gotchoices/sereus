description: Before handing out an invitation and closing the app, the inviting app asks each of its machines "could you let a guest in right now?". One thing a guest actually needs is missing from that question, so a machine can answer yes and then turn the guest away for good. Add that check, and write down the two things the question genuinely cannot answer in advance.
prereq: formation-refusal-records-and-names-its-cause
architecture: docs/strands/formation.md#whether-a-named-machine-can-answer-yet
files: packages/cadre-core/src/formation-readiness-protocol.ts (`decideFormationReadiness`, `FormationReadinessReads`, `FORMATION_READINESS_GAPS`), packages/cadre-core/src/types.ts (`FormationReadinessGap`), packages/cadre-core/src/cadre-node.ts (`formationReadinessReads`), packages/cadre-core/src/control-database.ts (`queryValidationKeys`, `queryValidationKeyStampId`), packages/cadre-core/src/control-formation-recorder.ts (`obtainApproval`'s enrolment pre-check), packages/cadre-core/src/formation-hold.ts (the same reads drive the record-arrival hold), docs/strands/formation.md
repro: static
difficulty: medium
----

# Formation readiness checks the approval key, and says what it cannot check

From [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75), the third expectation of the fix ticket `formation-conflict-refusal-hides-its-cause`: readiness and a redemption must not disagree for a reason readiness could have tested.

## The walk, and what a redemption needs beyond it

`decideFormationReadiness` is a dry run of the pre-checks a redemption makes, in the redemption's own order, writing nothing and waking nothing. It takes four local reads: the invitation's row and recorded uses, the host strand it binds, whether this party's membership key for a closed host strand is here, and how this machine's runtime for that strand stands. Each step stops the walk, and a machine that cannot answer names one of five gaps.

Walking a real redemption against that list leaves three things the walk does not cover.

**The outside approval hook's answer.** An invitation carrying a `ValidationUrl` is redeemed only once an outside service signs off on it. Readiness cannot ask: the hook signs over a nonce the *joiner* mints for one redemption, so a dry-run call would either spend an approval nobody consented to or send a nonce no joiner agreed to.

**The two writes.** Issuing the joiner's membership invitation writes a row into the host strand's database, and recording consent writes a row into the control database. Whether a write will commit is not a readable precondition — the control database replicates to the whole party and commits unanimously, so a machine whose cohort is not yet answering fails the write with every local read still looking fine. A probe that writes is excluded by the protocol's own design.

**The enrolled approval key — and this one readiness *can* test.** The schema's `FormationUsage.Authorized` constraint accepts an approval only when the signing key matches a stored `CadreControl.ValidationKey` row, and `ControlFormationUsageRecorder.obtainApproval` pre-checks exactly that with `queryValidationKeyStampId`. A machine that holds a `ValidationUrl` invitation's row but has not yet replicated any `ValidationKey` row therefore refuses every redemption of it — and refuses it with `approval-invalid`, which `FORMATION_REJECTION_RETRYABLE` calls **final**. Readiness says that machine is answerable. So an inviting app can be told it is safe to close, and the guest is then turned away permanently by a machine waiting on a row that was about to arrive.

That is the shape the readiness walk exists for: a record that has not replicated here yet. It belongs in the walk as a gap, not as a refusal.

## Expected behaviour

A sixth gap, reported from the step a redemption would fail on — after the host strand resolves and alongside the membership-key and runtime gaps, since like them it is about whether the issuance can be signed here. Named for the thing that is missing, in the vocabulary the other five use: the four existing gaps name a record (`invitation-record`, `strand-record`) or a capability (`membership-key`, `strand-runtime`, `strand-database`), so `approval-key` fits that set.

It is reported only when the invitation actually demands an approval — `FormationInvite.ValidationUrl` is set, which the walk already holds from `readToken` — so the great majority of invitations are unaffected and nothing new is read for them. The test is "is any `ValidationKey` row here", not "is the key the hook will sign with here": nothing knows which key a hook will use until it answers. Check whether `queryValidationKeys` drops rows whose stamp is retired in `Revocation`, as the owner-key reads do; a revoked key must not count as enrolled.

The same four reads drive the responder's record-arrival hold (`CadreNode.formationReadinessReads` feeds both `decideFormationReadiness` and `FormationHold`), so adding the gap also makes a redemption that is merely early wait for the key to replicate instead of refusing finally. That is the point, and it is the reason the gap has to go into the shared walk rather than into the probe alone.

The two things readiness genuinely cannot test must be written down where a reader meets them: at `decideFormationReadiness`, which documents the walk and today says nothing about what sits outside it, and as a limit in `docs/strands/formation.md`. The existing "Limits and accepted tradeoffs" section already carries neighbours of this shape (a replaced responder's readiness can differ; a machine that can never run the host strand holds every redemption), so it is the right home. State it as what it is: readiness reports what is *readable* here, and a redemption additionally needs an outside answer and two commits, neither of which a read can predict.

## Scope

Not in scope: changing how `approval-invalid` is classified, changing the approval hook's contract, or anything about whether a control write will commit. The first is a correct code for an approval that really is wrong; the last is the limit this ticket documents rather than fixes.

## Tests

- One case in the readiness walk's own spec: a `ValidationUrl` invitation on a machine with no enrolled `ValidationKey` reports the new gap, and the same invitation reports answerable once a key is enrolled. One behaviour, the branch that has logic in it.
- Nothing for the gap name's presence in `FORMATION_READINESS_GAPS` or the exported type; the wire-filter's existing round-trip assertion and the type cover those.
- No new integration scenario. The path needs a `ValidationUrl` invitation, which no shipped scenario mints, and the unit walk is where the decision lives.

## TODO

- Add the gap to `FormationReadinessGap` in `types.ts`, to `FORMATION_READINESS_GAPS`, and to the gap table in `docs/strands/formation.md`.
- Add the "is any approval key enrolled here" read to `FormationReadinessReads`, and supply it from `CadreNode.formationReadinessReads`; confirm it excludes keys whose stamp is retired.
- Report the gap in `decideFormationReadiness`, only for an invitation whose `ValidationUrl` is set, in the redemption's own order.
- Document at `decideFormationReadiness` what the walk cannot test — the hook's answer and the two commits — and add the matching limit to `docs/strands/formation.md`.
- Add the one readiness-walk test case.
- Run `yarn workspace @serfab/cadre-core test`, then `yarn lint`.
