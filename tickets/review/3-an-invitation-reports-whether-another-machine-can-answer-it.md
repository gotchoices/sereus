description: An app can now ask whether another of the party's machines is able to let a guest in through an invitation, instead of guessing from a signal that was wrong in both directions.
prereq: first-sync-rule-gets-its-own-document
architecture: docs/strands/formation.md#whether-a-named-machine-can-answer-yet
files: packages/cadre-core/src/formation-readiness-protocol.ts (new), packages/cadre-core/test/formation-readiness-protocol.spec.ts (new), packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/control-protocol-guard.ts, packages/cadre-core/src/peer-addr-book.ts, packages/cadre-core/src/strand-addr-protocol.ts, packages/cadre-core/src/types.ts, packages/cadre-core/src/index.ts, packages/integration-tests/src/scenarios/control-stream-authz.integration.ts, docs/strands/formation.md, docs/api.md, docs/cadre/control-security.md, docs/cadre/control-replication.md, .release-notes.pending.md
difficulty: hard
----

**From [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75), endpoint E8.** Implements `implement/3-an-invitation-reports-whether-another-machine-can-answer-it`.

# What was built

A party-internal control-network probe — "could you answer a redemption of this invitation right now?" — plus the two `CadreNode` calls an inviting app makes, replacing the inference `@serfab/cadre-client` draws from a commit being held elsewhere. The next ticket (`the-app-helper-asks-the-library-whether-an-invitation-is-ready`) switches that client onto these calls; nothing in this repo calls them yet.

## The protocol

`packages/cadre-core/src/formation-readiness-protocol.ts`, id `/sereus/formation-ready/1.0.0`, built on the same framing as `strand-addr-protocol.ts`: one request and one response, 4-byte big-endian length-prefixed JSON frames, the shared `ControlStream` primitives, `decodeLengthPrefixedFrame` for the prefix and length guards, a 4 KB frame cap, a 10 s read timeout, 32 concurrent inbound streams, `relayedRequestBudgetMs` per attempt. Classed `members` in `control-protocol-guard.ts`.

The request carries the invitation's token. The response carries a status — `answerable`, `gaps`, `spent`, `unavailable` — and, for `gaps`, which of five things the machine is missing: `invitation-record`, `strand-record`, `membership-key`, `strand-runtime`, `strand-database`. Nothing else.

## Where the decision lives

`decideFormationReadiness` (in the protocol module) walks the pre-checks a redemption makes, in a redemption's order, stopping at the first thing that is missing. It takes four reads as an interface, so it is testable with no node:

- `readToken` / `resolveStrand` — `CadreNode` supplies these from its own `ControlFormationUsageRecorder` over its control database, deliberately NOT from the recorder inside an installed formation responder (an embedder may have replaced it; the limit is documented).
- `holdsMembershipKey` — `queryStrandPartyKey`, read only for a closed host strand.
- `hostStrandRuntime` — `CadreNode.hostStrandRuntime`, the one classification `issueStrandMembershipInvite` now also reads (`live` | `waking` | `building` | `absent`). The issuer was rewired onto it, so the probe's answer cannot drift from the issuance it predicts. `waking` (hibernating or quiescing) counts as answerable and is not woken.

## The two calls

- `readInvitationReadiness(invitation)` — one probe per machine the bootstrap list names, grouped by the peer id each address ends in, in list order. This machine is answered locally and reported with `self: true`, and is excluded from the report's `answerable` summary.
- `whenInvitationAnswerable(invitation, { budgetMs })` — the same probe on a 2 s → 15 s doubling ladder until another machine answers yes, else `InvitationNotAnswerableError` carrying the last report. `budgetMs` is required; there is no default.

## Incidental refactor

`dialTargetsFor` / `describeDialTarget` moved out of `strand-addr-protocol.ts` into `peer-addr-book.ts` and are now shared by both protocols — the "peer id first to reuse the open connection, then the resolved addresses" policy is one decision. `strand-addr-protocol.spec.ts` covers it unchanged and passes.

# Use cases to exercise

**The main case (PR #74's arms).** A phone founds a closed strand and mints an invitation naming an always-on machine. `readInvitationReadiness` should walk `invitation-record` → `strand-record` → `strand-database` → answerable as the always-on machine catches up, and must NOT report answerable while that machine's copy is still syncing with no database — the exact false positive the old inference produced at 147 s under a per-frame cap.

**A party of one.** The invitation names no other machine: `{ answerable: false, machines: [] }`, or one `self` entry. Never "ready".

**A machine that is offline / on an older build.** `outcome: 'unreachable'`, `gaps: []` — distinct from reachable-but-not-answerable.

**A spent or expired invitation.** `spent`, not `invitation-record`.

**Unbound and open-bound invitations.** Both answerable once the invitation's row (and, bound, the strand's row) is here — no key, no runtime, no database needed. Worth confirming against `issueBoundMembershipInvite`, which returns no invite for an open host strand.

**A hibernating host strand.** Answerable, and the probe must leave it hibernating.

**Authorization.** `control-stream-authz.integration.ts` step 5 reads the members-only protocol list off a live node, so the new protocol is probed by a stranger automatically; its shared probe frame now also carries a `token` field so that probe reaches the real decision path if the guard were ever missing.

# Validation run

- `yarn workspace @serfab/cadre-core exec tsc --noEmit` — clean.
- `yarn lint` (ESLint + `check-docs`) — clean.
- `yarn workspace @serfab/cadre-core build` — clean.
- `yarn workspace @serfab/cadre-core test` — **205 files, 2783 passed, 1 skipped**. No pre-existing failures surfaced, so `tickets/.pre-existing-error.md` was not written.
- `yarn workspace @serfab/integration-tests exec tsc --noEmit` — clean (the one integration file touched; the scenario itself was not run, see gaps).

## Tests added

`packages/cadre-core/test/formation-readiness-protocol.spec.ts`, four tests, each driving the real service and the real client over `duplexPair` the way `strand-addr-protocol.spec.ts` does:

| Test | What it pins |
| --- | --- |
| `formationReadinessReport` over an empty / self-only machine list | A party of one reports not answerable — this machine never counts toward the summary. |
| An unreachable machine (a failed dial, and a refused protocol negotiation) | Both read as `unreachable` with no gaps, and neither throws. |
| A token with no row on the machine asked | The `invitation-record` gap, through the real framing. |
| A metered invitation with its uses recorded | `spent`, not folded into the record gap. |

No scenario of its own, per the ticket: the end-to-end arms are PR #74's, and the next ticket's wiring is where a wrong answer would show up.

# Known gaps — treat this as a starting point

- **Nothing in this repo calls either new method.** Both are exercised only by the unit tests and by hand. The first real consumer is the next ticket.
- **No end-to-end run against a real always-on node.** The "never ready" / "ready too early" evidence is PR #74's; this change was not re-measured against it, and the `an-always-on-machine-starts-a-new-shared-workspace-when-its-record-arrives` work it interacts with landed separately. Worth asking whether the gap sequence a real catch-up produces matches the one above.
- **`control-stream-authz.integration.ts` was edited but not run** (integration scenarios are out of an agent's wall-clock budget). It type-checks. Its assertion is `expect.arrayContaining`, extended with the new protocol id, plus one added field on the shared probe frame — low risk, but unverified at runtime.
- **The `'unavailable'` arm of the service is not directly tested.** The concurrency cap, the read timeout and the malformed-frame guard are copied from `strand-addr-protocol.ts`, whose spec covers all three on its own service; this service's copies are not re-covered. A reviewer may judge that worth one test or not.
- **`hostStrandRuntime`'s `'building'` vs `'absent'` split rests on `LAUNCHED_STRAND_STATUSES`** (`starting`, `syncing`, `active`, `idle`). An `active` instance with no published `database` is therefore reported `strand-database`. That is believed right (a seat-unobtainable strand HAS a published database, so it reads `live`) but was reasoned from `StrandInstance`'s doc comment, not observed.
- **The issuer's behaviour should be unchanged by the rewire.** `getInstance(strandId)?.database?.getDatabase()` became `hostStrandRuntime(strandId)` + `.database.getDatabase()`, which is the same condition. `cadre-node-issue-membership-invite.spec.ts` passes. Worth a second read anyway.
- **Poll-ladder arithmetic is from the steps, not measured.** 2 s, 4 s, 8 s, 15 s, 15 s… — five asks in the first ~44 s, then four a minute.

## Tripwires recorded

- `awaitFormationReadiness` (`formation-readiness-protocol.ts`) — a `NOTE:` saying nothing coalesces two waits on the same invitation or two invitations of the same party; share one poll if an app ever waits on many.
- `askFormationReadiness` (same file) — a `NOTE:` saying an offline machine costs (targets × 28.5 s) with no whole-machine budget, the same shape `collectStrandAddrs` carries, and what to do if a readiness screen is seen sitting on one.
- `docs/strands/formation.md` → "Limits and accepted tradeoffs" — the probe does not consult a replaced formation responder, with its revisit condition.
