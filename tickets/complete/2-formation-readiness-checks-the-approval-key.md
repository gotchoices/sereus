description: The readiness check an inviting app runs before closing now also asks each machine whether it holds an approval key, so a machine cannot say yes and then turn the guest away permanently; the two things that check genuinely cannot predict are written down.
architecture: docs/strands/formation.md#whether-a-named-machine-can-answer-yet
files: packages/cadre-core/src/formation-readiness-protocol.ts, packages/cadre-core/src/types.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/formation-hold.ts, packages/cadre-core/test/formation-readiness-protocol.spec.ts, packages/cadre-core/test/formation-hold-helpers.ts, packages/cadre-client/examples/react-native/InvitationPanel.tsx, docs/strands/formation.md, docs/api.md
----

# Complete: formation readiness checks the approval key

From [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75), through `ticket(fix): formation-conflict-refusal-hides-its-cause` and `ticket(implement): formation-readiness-checks-the-approval-key`.

## What shipped

A sixth readiness gap, `approval-key`. `decideFormationReadiness` reports it when the invitation carries a `ValidationUrl` and no `ValidationKey` row has replicated to the machine asked; `FormationReadinessReads` gained `holdsApprovalKey()`, which `CadreNode.formationReadinessReads` answers from `ControlDatabase.queryValidationKeys()`. The gap is in `FORMATION_READINESS_GAPS`, so the wire filter keeps it, and in the `FormationReadinessGap` union, so every consumer sees it.

Because `CadreNode.formationReadinessReads` feeds both the readiness probe and `FormationHold`, the consequence is not only a better diagnostic: a redemption that is merely early for the approval key is now **held** for the machine's one allowance rather than refused `approval-invalid`, which the joiner treats as final. That was the defect.

The gap sits between the `strand-record` step and the unbound / open-strand early returns, which is where a redemption meets it: `ControlFormationUsageRecorder.authorize` obtains the approval on **both** write paths and before any membership invitation is issued. The implementer deviated from the implement ticket's stated placement ("alongside the membership-key and runtime gaps") to get this, and the deviation is correct — review confirmed it against `StrandFormationManager.provisionAsResponder`, where `authorizeBoundUsage` precedes `issueBoundMembershipInvite`, and against `provisionAndRecord`, where the unbound path calls `obtainApproval` too. The ticket's placement would have fixed the closed-bound-strand case only.

Docs: gap tables in `docs/strands/formation.md` and `docs/api.md`; the held-code counts in the hold section, the rejection-code section and `formation-hold.ts`; a "What the walk cannot test" section at `decideFormationReadiness` and a matching limits bullet, both covering the approval hook's own answer and the two writes.

## Review findings

### Checked and sound

- **The walk's order against the real redemption.** Read `provisionAsResponder`, `authorize` / `authorizeUsage`, `provisionAndRecord` and `obtainApproval`. The approval is obtained after the host strand resolves and before the membership invitation on the bound path, and after the unbound resolution on the unbound path. The new step's position matches both, and matches `docs/strands/formation.md` → "What the responder checks, in order", step 5.
- **The reordering the diff did.** The `unbound` early return moved below the `missing` check to make room. `ControlFormationUsageRecorder.resolveStrand` returns `unbound` whenever there is no `StrandId` and only reads the `Strand` row after that, so the two kinds are mutually exclusive and the reorder is behaviour-preserving.
- **The RAW read the implement ticket asked to be changed.** That ticket said to confirm the read excludes keys retired in `Revocation`. The implementer left it raw and argued the opposite; review agrees. `ControlDatabase.queryValidationKeys` is raw, `queryValidationKeyStampId` is raw by documented design, and the schema's `FormationUsage.Authorized` CHECK selects `ValidationKey` with no `Revocation` exclusion — so filtering here would report a gap for a redemption that succeeds, which is the one disagreement the shared walk exists to prevent. No change.
- **Every consumer of the widened union.** Grepped `FormationReadinessGap` and the gap-name string literals across `packages/`, `docs/` and `ops/`. The only exhaustive mapping is `InvitationPanel.tsx`, which the diff updated; `cadre-client`'s `missingAcross` and `readinessOf` are gap-agnostic by construction. Nothing was missed.
- **The hold's handling of the new gap.** `FormationHold.runHold` is generic over the gap list, and `boundFor` special-cases `invitation-record` alone, so there is no approval-specific path that could mishandle it. `ValidationKey` rows land in the control store, which is the feed that wakes a hold, so the wake source is right.
- **Resource cleanup and error handling.** The new read adds no handle, no timer and no subscription. A throw from it is already covered: `FormationHold.walk` catches and lets the normal path answer, and `FormationReadinessService` answers `unavailable`. Nothing to add.
- **Type safety.** `read.invite?.validationUrl` reads optional because `FormationTokenCheck`'s valid arm does not narrow `invite`; the `?.` is necessary rather than lazy, and it matches how `authorize` reads the same field.

### Found and fixed in this pass

- **Two stale counts in `formation-hold.ts`.** `FormationHoldOptions.reads` still said "the four reads" and the `HoldWaiter` doc still said "the walk is four control reads", both contradicted by the same file's own module header, which the diff had updated to five. Corrected; the walk is now up to five reads.
- **The new test duplicated an existing harness.** `formation-readiness-protocol.spec.ts` already holds one table-driven case list that enumerates the gap order row by row, explicitly mirroring the doc's gap table. The implementer added a separate `it` with its own two assertions instead. Folded into the table as three rows, with an `approvalInvite` helper beside `liveInvite`, which keeps the table the single enumeration of the walk's order and lets the row labels do the diagnostic work.
- **The implementer's deliberate deviation was untested.** The headline judgement call — the gap is asked of an UNBOUND invitation too, not only a closed bound one — had no test, and is exactly what a future refactor would silently revert by moving the `unbound` early return back above the approval check. Added as a table row. That is the one test this pass added, and the only defect-shaped hole found in the test set.

### Found and recorded, not fixed

- **The gap closes the "no key at all" window, not the "not *that* key" window.** The walk asks whether any approval key is enrolled; the redemption asks whether the key the service actually signed with is enrolled. A party that adds a second approver, or rotates its key, leaves a machine holding the old row answering `answerable` and then refusing `approval-invalid` finally — the same defect #75 names, keyed on a different row. This is not fixable inside the walk: nothing knows which key the service will use until it answers, so the root cause is the hold's *position* (before the session) rather than the check inside it. Filed as `backlog/bug-approval-key-the-hook-signs-with-is-not-held`, with a `NOTE:` citing that slug at `FormationReadinessReads.holdsApprovalKey`. Deliberately not a tripwire: the failure is a permanently refused legitimate join on a path a supported operation reaches, not a "fine now, matters if X grows later".
- **`InvitationPanel.tsx` is type-checked by nothing.** `packages/cadre-client/tsconfig.json` sets its include to `src`, so the example's exhaustive `Record<FormationReadinessGap, string>` is not checked and the new row's wording is unverified prose. Same class as the existing `backlog/debt-tooling-scripts-unlinted-and-unchecked`, which is the board's home for "source nothing checks", so appended there as a fourth arm with its own measurement (475 lines across 4 files, measured 2026-12-06) rather than filed fresh.

### Weighed and left alone

- **`holdsApprovalKey` reads and sorts every enrolled key to answer a boolean.** The implementer flagged it. `ControlDatabase.queryValidationKeys` documents the enrolled set as a handful of keys and its sort as free, and the read is made only for `ValidationUrl` invitations. No measurement supports a new existence-check method, so adding one would be unmeasured optimization. Not recorded at the site either: the cost claim already lives in the method it calls.
- **A misconfigured party pays a hold allowance per redemption.** A party that hands out `ValidationUrl` invitations having enrolled no key gets the full allowance of waiting before the same refusal it got at once before. This is the identical shape to the already-documented limit "A machine that can never run the host strand holds every redemption to its bound", and is the price of not refusing finally during the replication window. Agreed with the implementer's call not to grow the limits section a near-duplicate bullet.
- **No integration scenario.** No shipped scenario mints a `ValidationUrl` invitation, so an end-to-end test would mean building the approval-service half of the fixture. Out of proportion to a gap whose logic is one readable branch. Left as the implementer did.

### Empty categories, with reasons

- **No correctness defect was found in the shipped behaviour.** The walk's placement, the raw read, the union widening and the hold's generic handling all hold up against the code they mirror. The three things fixed above are a comment drift, a test-structure duplication and a missing test — none changes what the code does.
- **No documentation drift was found outside the diff.** Read every file the change touches and the ones it should have touched: `docs/strands/formation.md` (gap table, hold section, rejection-code section, limits, and "What the responder checks, in order", which already placed the approval before the issuance and needed nothing), `docs/api.md`, `docs/formation-approval-hook.md`, and the source comments in `types.ts`, `cadre-node.ts`, `control-formation-recorder.ts` and `control-database.ts`. The two stale counts above were the only drift, and both sat inside the diff's own files.
- **Nothing routed to `blocked/`.** The specification was not silent anywhere this work touched, and the one judgement call the implement ticket got wrong was settled by reading the redemption rather than by asking a human.

## Validation

All run after this review's own edits.

- `yarn workspace @serfab/cadre-core build` — clean.
- `yarn workspace @serfab/cadre-core test` — 206 files, 2801 passed, 1 skipped. One fewer than the implementer's count, which is the folded `it`.
- `yarn workspace @serfab/cadre-client build` and `test` — 9 files, 86 passed.
- `yarn lint` (ESLint plus `yarn check:docs`) — clean, 75 Markdown files OK.
- No pre-existing failures surfaced, so nothing was written to `tickets/.pre-existing-error.md`.

## Out of scope, carried forward

- Whether `approval-invalid` should separate the "key not trusted" case from the "signature does not verify" case — raised inside `bug-approval-key-the-hook-signs-with-is-not-held`, which is where it has to be decided.
- The approval hook's own contract, and whether a control write will commit: the latter is the limit this ticket documents rather than fixes.
