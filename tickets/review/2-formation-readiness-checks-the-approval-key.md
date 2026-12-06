description: The readiness check an inviting app runs before closing now also asks each machine whether it holds an approval key, so a machine cannot say yes and then turn the guest away permanently; the two things that check genuinely cannot predict are written down.
architecture: docs/strands/formation.md#whether-a-named-machine-can-answer-yet
files: packages/cadre-core/src/formation-readiness-protocol.ts, packages/cadre-core/src/types.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/formation-hold.ts, packages/cadre-core/test/formation-readiness-protocol.spec.ts, packages/cadre-core/test/formation-hold-helpers.ts, packages/cadre-client/examples/react-native/InvitationPanel.tsx, docs/strands/formation.md, docs/api.md
----

# Review: formation readiness checks the approval key

A sixth readiness gap, `approval-key`, plus the limit that says what the readiness walk cannot test at all. Implemented from `tickets/implement/2-formation-readiness-checks-the-approval-key.md` (now deleted), which came from [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75).

## What changed

**The gap.** `FormationReadinessGap` gains `approval-key` (`types.ts`), it is in `FORMATION_READINESS_GAPS` so the wire filter keeps it, and `decideFormationReadiness` reports it when the invitation carries a `ValidationUrl` and no `ValidationKey` row has replicated to this machine. `FormationReadinessReads` gains `holdsApprovalKey()`, supplied by `CadreNode.formationReadinessReads` from `ControlDatabase.queryValidationKeys()`.

**Where in the walk.** After the host strand resolves (so `strand-record` still stops the walk first) and before the membership-key and runtime gaps. It stops the walk, like every earlier step.

**Consequence in the hold.** `CadreNode.formationReadinessReads` feeds both the probe and `FormationHold`, so a redemption that is merely early for the approval key now waits for it instead of being refused `approval-invalid`, which `FORMATION_REJECTION_RETRYABLE` calls final. That was the point of putting the gap in the shared walk.

**Documented limits.** A "What the walk cannot test" section at `decideFormationReadiness` (the approval hook's own answer, and the two writes), and a matching bullet in `docs/strands/formation.md` under "Limits and accepted tradeoffs". Gap tables updated in `docs/strands/formation.md` and `docs/api.md`; the held-code counts in the hold section, the rejection-code section and `formation-hold.ts` now say six and name the unenrolled-key case of `approval-invalid`.

## Two judgement calls the reviewer should weigh

**I did not follow the implement ticket's stated placement, and the deviation is deliberate.** That ticket said to report the gap "alongside the membership-key and runtime gaps, since like them it is about whether the issuance can be signed here" — which would have confined it to a closed bound host strand. Reading the real redemption, the approval is obtained in `ControlFormationUsageRecorder.authorize`, which runs on **both** write paths (bound via `authorizeUsage`, unbound via `recordUsage`) and **before** `issueBoundMembershipInvite`. So the hole the ticket closes is equally open for a `ValidationUrl` invitation that is unbound, or bound to an OPEN strand: both obtain an approval, both would refuse `approval-invalid` finally. Confining the gap to closed bound strands would have fixed one third of the defect. I followed the ticket's governing requirement instead — "reported from the step a redemption would fail on", "in the redemption's own order" — so the check sits between `strand-record` and the unbound / open-strand early returns, and the walk no longer answers `answerable` for an unbound `ValidationUrl` invitation on a machine with no key.

**The read is RAW, and the ticket asked me to confirm the opposite.** The ticket said to confirm the read "excludes keys whose stamp is retired in `Revocation`; a revoked key must not count as enrolled". What I found: `queryValidationKeys` does not filter `Revocation`, and neither does the redemption it mirrors — `queryValidationKeyStampId` is raw by design (its own comment says so), and the schema's `FormationUsage.Authorized` CHECK selects `ValidationKey` with no `Revocation` exclusion (`schemas/control.qsql`). Removing a key deletes its row and writes the tombstone, so a retired stamp with a live row exists only in the convergence race `ControlDatabase.queryRevokedStamps` describes — and in that race a redemption accepts the key. Filtering here would therefore report a gap for a redemption that succeeds: readiness would tell an app it cannot close, and the hold would wait for a row that is already here. That is the exact disagreement the shared walk exists to prevent, so I left the read raw and wrote the reasoning at `holdsApprovalKey`. If the reviewer disagrees, the change is one line plus that comment — but it should be argued against the redemption's own read, not against the membership reads.

## Tests

- `formation-readiness-protocol.spec.ts`, "reports the approval-key gap only until an approval key is enrolled here": a `ValidationUrl` invitation with no enrolled key reports `['approval-key']` **and nothing else** even with the membership key and the runtime also absent (so it pins the stop-the-walk ordering, not just the gap name), and the same invitation reports `answerable` once a key is enrolled. This is the one branch with logic in it.
- Nothing added for the gap name in `FORMATION_READINESS_GAPS` or the exported union: the existing wire-filter round-trip assertion and the type cover those. Nothing added for the `CadreNode` wiring.
- No integration scenario: no shipped scenario mints a `ValidationUrl` invitation.

## Known gaps, honestly

- **The hold's handling of the new gap is not directly tested.** `formation-hold-helpers.ts` stubs an invitation with `validationUrl: null`, so the walk never asks `holdsApprovalKey` there; the stub returns `true` with a comment saying why. Nothing in `FormationHold` branches on which gap it is except `boundFor`, which special-cases `invitation-record` alone, so there is no approval-specific path to cover — but the end-to-end claim "the key replicates in and the held redemption is then answered" rests on the hold's generic wake path, proven in that spec over other gaps, not on a test of this gap.
- **A party with no enrolled approval key anywhere now pays a hold allowance per redemption.** A misconfigured party — `ValidationUrl` invitations handed out before any `enrollValidationKey`, or every key since removed — gets 7 seconds (default link declaration) of hold before the same `approval-invalid` it got at once before. This is the same shape as the documented limit "A machine that can never run the host strand holds every redemption to its bound", and it is the price of not refusing finally during the replication window. I did **not** add a doc bullet for it, to keep the limits section from growing a near-duplicate; say so if you want one.
- **`CadreNode`'s `holdsApprovalKey` reads every enrolled key to answer a boolean.** `queryValidationKeys()` returns the sorted list; the walk needs only "any". The enrolled set is a handful of keys and the read is made only for `ValidationUrl` invitations, so this did not seem worth a new `ControlDatabase` method — but it is a read that could be an existence check.
- `packages/cadre-client/examples/react-native/InvitationPanel.tsx` holds the exhaustive `Record<FormationReadinessGap, string>` of human phrases and I added the new row. That file is outside `cadre-client`'s tsconfig `include`, so nothing typechecks it; the new wording ("being told which approval service may sign your guest in") is unverified prose, not compiled code.

## Validation run

- `yarn workspace @serfab/cadre-core build` — clean.
- `yarn workspace @serfab/cadre-core test` — 206 files, 2802 passed, 1 skipped. No pre-existing failures surfaced.
- `yarn workspace @serfab/cadre-client build` and `test` — 9 files, 86 passed (it re-exports the gap type).
- `yarn lint` (ESLint plus `yarn check:docs`) — clean. The new limit bullet was trimmed to 114 words to clear the 120-word block budget.

## Out of scope, per the implement ticket

How `approval-invalid` is classified (it is the right code for an approval that really is wrong), the approval hook's contract, and anything about whether a control write will commit — the last is the limit this ticket documents rather than fixes.
