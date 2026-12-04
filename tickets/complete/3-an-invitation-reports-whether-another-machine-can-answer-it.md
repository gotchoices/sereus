description: An app can now ask whether another of the party's machines is able to let a guest in through an invitation, instead of guessing from a signal that was wrong in both directions.
architecture: docs/strands/formation.md#whether-a-named-machine-can-answer-yet
files: packages/cadre-core/src/formation-readiness-protocol.ts, packages/cadre-core/test/formation-readiness-protocol.spec.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/seed-bootstrap.ts, packages/cadre-core/src/strand-wake-protocol.ts, packages/cadre-core/src/strand-addr-protocol.ts, packages/cadre-core/src/strand-admission-protocol.ts, packages/cadre-core/src/member-redemption.ts, packages/cadre-core/src/control-protocol-guard.ts, packages/cadre-core/src/peer-addr-book.ts, packages/cadre-core/src/types.ts, packages/cadre-core/src/index.ts, packages/integration-tests/src/scenarios/control-stream-authz.integration.ts, docs/strands/formation.md, docs/api.md, docs/cadre/control-security.md, docs/cadre/control-replication.md, .release-notes.pending.md
----

**From [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75), endpoint E8.** Implemented by `ticket(implement): an-invitation-reports-whether-another-machine-can-answer-it`; reviewed and finished here.

# What landed

A party-internal control-network probe — "could you answer a redemption of this invitation right now?" — and the two `CadreNode` calls an inviting app makes with it, replacing the inference `@serfab/cadre-client` drew from a commit of the strand being held elsewhere.

**The protocol.** `/sereus/formation-ready/1.0.0` in `formation-readiness-protocol.ts`, on the same framing as `strand-addr-protocol.ts`: one request carrying the invitation's token, one response carrying a status (`answerable`, `gaps`, `spent`, `unavailable`) and, for `gaps`, which of five things the machine is missing (`invitation-record`, `strand-record`, `membership-key`, `strand-runtime`, `strand-database`). Classed `members` in the control-protocol guard, so only an authorized machine of the party is answered.

**The decision.** `decideFormationReadiness` walks the pre-checks a redemption makes, in a redemption's order, stopping at the first thing missing. It takes its four reads as an interface, so it runs with no node. `CadreNode` supplies them from its own control database and strand manager — deliberately not from an installed formation responder, which an embedder may have replaced (recorded as an accepted tradeoff in `docs/strands/formation.md`).

**The two calls.** `readInvitationReadiness(invitation)` probes one machine per peer id the bootstrap list names, answers this machine locally, reports it as `self` and leaves it out of the `answerable` summary. `whenInvitationAnswerable(invitation, { budgetMs })` repeats that probe on a 2 s → 15 s doubling ladder until another machine says yes, else rejects with `InvitationNotAnswerableError` carrying the last report.

**One classification, two readers.** `CadreNode.hostStrandRuntime` (`live` | `waking` | `building` | `absent`) is read by both the probe and `issueStrandMembershipInvite`, so the probe's answer cannot drift from the issuance it predicts. `dialTargetsFor` / `describeDialTarget` moved from `strand-addr-protocol.ts` into `peer-addr-book.ts` and are shared by both protocols.

Nothing in this repo calls the two new methods yet; the first consumer is `the-app-helper-asks-the-library-whether-an-invitation-is-ready`.

# Review findings

Read the implement diff first, then the handoff. Checked: the decision ladder against what `issueStrandMembershipInvite` and `provisionAsResponder` actually require; the service against its three siblings (wake, strand-addr, admission) for framing, caps, timeouts and failure paths; the guard wiring; resource cleanup on `stop()`; the public surface in `index.ts`; every doc the change touched plus `docs/cadre/control-security.md` and `control-replication.md`, which were already updated correctly.

## Fixed in this pass

- **`whenInvitationAnswerable` waited out the whole budget on a dead invitation.** `spent` exists as its own status precisely so an app is not left watching a replication that has already happened, but `awaitFormationReadiness` only exited on `answerable`, so a spent or expired invitation was re-probed on the full ladder and then reported as a timeout. It now gives up on the first report that says spent, and `InvitationNotAnswerableError.spent` tells the two apart; one machine saying spent is authoritative, since an expiry is the same everywhere and a machine that has seen a use is ahead of one that has not. A test pins it, and `docs/api.md`, `docs/strands/formation.md` and the release note say so.
- **A machine that does not serve the protocol was dialed on every address anyway.** `askFormationReadiness` treated a refused protocol negotiation as an ordinary dial failure and tried the remaining targets, each of which reaches the same machine and refuses the same way. It now ends the loop on `UnsupportedProtocolError` with one clear log line, the way `dialOneSibling` already did. The outcome is unchanged (`unreachable`, as documented), so the existing test still holds.
- **A fourth verbatim copy of the one-frame read.** `readFrame` — read to EOF under a timeout, decode the length prefix, `JSON.parse`, cast — existed identically in the wake, strand-addr and admission protocols, twice inline in `member-redemption.ts` and twice in `seed-bootstrap.ts`, and the new protocol added a seventh. The logic now lives once as `readJsonFrame` in `seed-bootstrap.ts`, beside the `decodeLengthPrefixedFrame` guard every caller already imported; each protocol keeps a one-line binding of its own cap and label. Not in `control-stream.ts`, which documents that it imports no decoder so the import graph stays acyclic. A fifth protocol can no longer re-copy it.
- A needless array copy of `invitation.bootstrap` before a pure read.

## Checked and left alone

- **The issuer rewire is behaviour-preserving.** `getInstance(strandId)?.database?.getDatabase()` became `hostStrandRuntime(strandId)` plus `.database.getDatabase()`. `StrandDatabase.getDatabase()` returns a non-nullable `Database`, so the old `!db` branch could only fire when the instance or its database was absent — exactly what `kind !== 'live'` now means.
- **`LAUNCHED_STRAND_STATUSES` covers the union.** Of `StrandStatus`, `hibernating` is handled before the set and `stopping` / `stopped` / `error` fall to `absent`, which is right: none of them can issue. A `stopping` instance that still holds a published database reads `live`, which is what the issuer did before this change too.
- **`membership-key` is the issuer's own check.** `queryStrandPartyKey`, not the `Strand` row's `memberPrivateKey`, which is the read-gating secret and a different thing.
- **The `'unavailable'` arm needs no test of its own.** The handoff offered it as an open question. The concurrency cap and `replyAndClose` are the same lines as the sibling services, and the read timeout and malformed-frame guard are now literally the shared `readJsonFrame`, whose three failure modes `strand-addr-protocol.spec.ts` and the seed specs already cover. A copy of those tests here would verify the same code twice.
- **`budgetMs` rather than `timeoutMs`**, where the neighbouring `whenStrandWritable` takes `timeoutMs`. It bounds a ladder of probes rather than one operation, a single probe may overrun it, and it has no config default on purpose; the divergence is deliberate and documented.
- **The existing four tests all pay for themselves** and none were cut: the party-of-one summary rule, the never-throw contract on an unreachable machine, and one gap and one non-gap answer carried through the real framing — which is also the only coverage of `askFormationReadiness`'s status-to-outcome mapping.

## Tests added

Two, both for things nothing verified:

- `decideFormationReadiness` over ten rows — the gap table in `docs/strands/formation.md` → "Whether a named machine can answer yet", which is the contract this ticket exists to state and had only two of its branches exercised through the wire. Covers the stop-at-the-first-missing-thing walk, the unbound and open-strand shortcuts, each runtime kind, and the one case that reports two gaps.
- `awaitFormationReadiness` gives up at once on a spent invitation (the defect above).

## Tripwires recorded

- `CadreNode.hostStrandRuntime` — a `NOTE:` saying a recorded launch refusal (`strandLaunchRefusals`, a pre-split strand identity) is reported as the `strand-runtime` gap, which reads transient for something permanent on that machine. The gap is true either way and the refusal is rare; if an app is ever seen waiting out a readiness screen on one, give it its own answer the way `spent` is given to an expired invitation.
- Carried forward from the implement pass, both still accurate: nothing coalesces two waits on the same invitation or party (`awaitFormationReadiness`), and an offline machine costs targets × 28.5 s with no whole-machine budget (`askFormationReadiness`). The accepted tradeoff about a replaced formation responder stands in `docs/strands/formation.md` → "Limits and accepted tradeoffs".

## No tickets filed

Nothing left is a latent defect or needs an invariant this pass could not land. The two verification gaps the handoff names are real but belong where a wrong answer would show up rather than in a ticket of their own: `control-stream-authz.integration.ts` type-checks and its change is one added protocol id plus one added field on a shared probe frame, and the end-to-end evidence for the whole feature is PR #74's. Integration scenarios exceed an agent's wall-clock budget, so both are for CI or a human, and the next ticket — `the-app-helper-asks-the-library-whether-an-invitation-is-ready` — is the first caller and the natural place for an end-to-end arm.

# Validation

Run after the review changes, from a clean tree:

- `yarn lint` (ESLint + `check-docs`, 74 Markdown files) — clean.
- `yarn workspace @serfab/cadre-core exec tsc --noEmit` — clean.
- `yarn workspace @serfab/cadre-core build` — clean.
- `yarn workspace @serfab/cadre-core test` — **205 files, 2785 passed, 1 skipped** (2783 before, plus the two tests added here). No pre-existing failures surfaced, so `tickets/.pre-existing-error.md` was not written.
- `yarn workspace @serfab/integration-tests exec tsc --noEmit` — clean. The scenario itself was not run (see above).
