description: A joiner turned away from a shared workspace used to be told only "conflict, try again", and the real reason was written nowhere an operator could see it. Each cause the software can name now gets its own answer, and every refusal is written to the answering machine's log.
architecture: docs/strands/formation.md#formation-rejection-codes
files: packages/cadre-core/src/strand-formation-manager.ts, packages/cadre-core/src/member-redemption.ts, packages/cadre-core/src/strand-formation-rejection.ts, packages/cadre-core/src/strand-formation-protocol.ts, packages/cadre-core/src/control-database.ts, packages/cadre-core/src/cadre-invite-protocol.ts, packages/cadre-core/src/owner-grant-protocol.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/index.ts, eslint.config.mjs, docs/strands/formation.md, docs/contributing/gates.md, packages/cadre-core/test/strand-formation-consent.spec.ts, packages/cadre-core/test/strand-formation-protocol.spec.ts
difficulty: hard
----

# A formation refusal records and names its cause — review

Implements `tickets/implement/1-formation-refusal-records-and-names-its-cause.md` (from [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75) / [PR #77](https://github.com/gotchoices/sereus/pull/77)). Every TODO item in that ticket landed; the deviations and the known gaps are called out below, each under its own heading, and the reviewer should treat the two marked **judgement call** as the places to push.

## What changed

**The shared classifiers are now generic over the refusal's shape.** `member-redemption.ts` grew `RefusalCause<Code>` — `{ code, reason }` with no wrapper — and `constraintRefusal` / `writeFailureRefusal` return that instead of `RedemptionRejection`. A new one-line `refused(cause)` puts the `accepted: false` back on, and `cadre-invite-protocol.ts` and `owner-grant-protocol.ts` each wrap their two call sites with it. The formation responder wraps the same cause as `approved: false` instead. Nothing new is exported from `index.ts` for this: the two classifiers were already package-internal.

**Formation is the third user of that table, not a third copy of the loop.** `strand-formation-manager.ts` gained `FORMATION_CONSTRAINT_CODES`, four rows covering what a real control database refuses a formation write with, and the catch-all is now `constraintRefusal(...) ?? writeFailureRefusal(...)` behind two type checks.

**One new rejection code.** `consent-already-recorded` in `FormationRejectionCode`, for a redemption whose consent nonce (`FormationUsage.UsageStampId`) is already recorded on the answering machine — the state a joiner reaches when a machine of the inviting party records the row and then fails to deliver its reply, and `dialFormationByMachine` sends the same contact to the next machine.

**The code assignments, as they shipped.** All four were the ticket's recommendations, re-derived rather than taken on faith:

| Cause | Code | Reason text |
| --- | --- | --- |
| `UsageStampId` already recorded | `consent-already-recorded` | names the recovery: redeem the invitation again for a fresh consent |
| `StrandExists` CHECK | `host-strand-unknown` | the same wording the `missing` resolution already uses, now one shared constant |
| `Authorized` CHECK | `token-unknown` | "This invitation is no longer open on this machine" |
| `PeerConsented` CHECK | `consent-invalid` | the same wording the pre-write check uses, now one shared constant |
| `MissingHostStrandError` | `host-strand-unknown` | as above |
| control database closed or uninitialized | `internal` | "This machine cannot record consent right now, retry" |
| transient cluster failure, retries out | `conflict` | from `writeFailureRefusal` — see the wording note below |
| anything else | `internal` | from `writeFailureRefusal` |

**The operator line.** One `console.warn` at the refusal site, before the rejection is returned: the `[sereus] ` prefix, the invitation by `secretTag` and never the token, the host strand id when the invite bound one, the chosen code, `describeThrown(err)`, and whether the joiner was told it may retry. The argument for a console surface here — the manager is a standalone library object with no event surface, an embedder may have replaced the whole responder, and nothing else records that a join was turned away — is recorded at the site, and `CadreNode.escalateIfSelfRecordStale`'s note now points at it.

**The lint guard.** `TOKEN_CARRIER` in `eslint.config.mjs` split into `TOKEN_PRINTER` (the `debug` logger plus `console.warn` / `console.error`) and the carrier set built from it, so both selectors — the direct argument and the template literal — cover the new surface. Both `TOKEN_IN_LOG_GUARD` entries in `docs/contributing/gates.md` match, including the "what the guards miss" bullet, which now names `console` methods other than `warn` and `error`.

## The open design call, decided

`consent-already-recorded` is **retryable: true**, and the argument is recorded at the `FORMATION_REJECTION_RETRYABLE` row. The flag drives two different retries and they disagree:

- `cadre-client`'s pending-join retry calls `formStrand` again, which mints a **fresh** nonce. That retry works, and making the code final would dead-end `requestJoin` permanently.
- `dialFormationByMachine`'s hand-over sends the **same** contact to the next machine, which cannot accept it once the row has converged. That retry is useless and costs the joiner a dial per remaining machine.

The doc's new table row says plainly which retry helps. The `shouldTryNextMachine` refinement that would stop only the hand-over was deliberately left out of scope and is **recorded as a tripwire** — a `NOTE:` at `shouldTryNextMachine` in `strand-formation-protocol.ts` saying what trips it (a redemption seen spending its whole machine list on this one code) and what to do then.

## Deviations from the ticket, for the reviewer to weigh

**Judgement call — the closed database got a named error type, not a message match.** The ticket says "name the closed / uninitialized control database, with its own reason text" without saying how. `ControlDatabase.ensureInitialized` threw a plain `Error` whose text nothing matched; it now throws a new exported `ControlDatabaseNotInitializedError` (same message), and the formation refusal branches on the type. A type beats matching our own message text, and AGENTS.md prefers it, but it does add one class to cadre-core's public surface for one call site. The alternative — a fifth row in the constraint table matching `/ControlDatabase not initialized/` — would have kept the surface unchanged and is a defensible thing to prefer.

**Judgement call — `escalateIfSelfRecordStale`'s count was corrected, not incremented.** Its note said "the second `console.*` in this library". Measured: `grep -c` over `packages/cadre-core/src` finds 13 `console.warn` / `console.error` call sites across 6 files (`cadre-node.ts`, `strand-membership-reconciler.ts`, `relay-reservation.ts`, `peer-join-backfill.ts`, `joined-strand-store.ts`, `control-protocol-guard.ts`), so the library-wide claim was already wrong before this ticket. Rather than write a new number I cannot keep true, the note now says "the second `console.*` in this FILE", keeps the bar it was really stating, and names the formation refusal as a site that cleared it. A reviewer who wants the original library-wide claim restored would have to audit those 13 sites against the bar first, which is its own ticket.

**`writeFailureRefusal`'s generic wording now reaches formation.** `conflict` reads "The redemption write failed transiently; nothing was recorded" and `internal` reads "Internal redemption error" — the texts the two member-dialed protocols already send, not formation-specific ones. That is the point of being the table's third user rather than its third copy, and the old `'Formation conflict, retry'` text is gone from the tree. If a reviewer wants formation-flavoured wording back, it costs a per-protocol reason override on the helper, which is the copy this ticket set out to avoid.

**`INVALID_CONSENT_REASON` was extracted.** `'Invalid joiner consent'` was a literal in `strand-formation-protocol.ts`; the `PeerConsented` row has to agree with it, so it is now an exported constant used in both places.

**One stale comment outside the TODO list.** `InvitationExhaustedError`'s doc and `assertSeatRemains`'s doc in `control-database.ts` both said the generic `Authorized` CHECK "the manager reports as a retryable conflict" / "as a retryable `Formation conflict, retry`". Both now say `'token-unknown'`, which is what it answers.

## Tests, and what each verifies

In `packages/cadre-core/test/strand-formation-consent.spec.ts`, all three driven through the real responder stack over a real control database:

- **(o), extended rather than duplicated** — a reused joiner nonce. Verifies the code is `consent-already-recorded`, the reason names the recovery, no second usage row is written, a fresh nonce then succeeds, and — new — that exactly one operator line was written, that it carries the code, the host strand id and `UsageStampId`, and that it carries `secretTag(token)` and **not** the token. This is the ticket's reproduction, at the layer that reproduces it.
- **(q), new** — the host strand removed after `resolveStrand` saw it, so the consent insert meets the deferred `StrandExists` CHECK. Verifies `host-strand-unknown` with the same wording the `missing` resolution sends, no usage row, and that the operator line names the constraint.
- **(r), new** — an invitation that expires during its outside approval, so the insert meets the `Authorized` CHECK. Verifies `token-unknown`, no usage row, and the operator line. The approver waits on the clock rather than a fixed sleep, so a slow machine cannot close the window early.

Both new cases use the fake approver as the window between the session's reads and its write — that is the only place a real redemption spends long enough for either state to arise, and it keeps both cases free of fakes for anything the database owns.

In `packages/cadre-core/test/strand-formation-protocol.spec.ts`: `consent-already-recorded` added to the written-out `RETRYABLE` set, which is the existing parity assertion over `FORMATION_REJECTION_RETRYABLE`.

Nothing was added for the mapping table's registration, the enum entry, or the `FORMATION_REJECTION_RETRYABLE` row — a type and that parity assertion already carry them.

### Verified by running, not inferred

- `UNIQUE constraint failed: FormationUsage.UsageStampId`, `CHECK constraint failed: StrandExists` and `CHECK constraint failed: Authorized` are the real messages the three cases above produce; each pattern was written against an observed failure, not guessed.
- The widened lint guard fires. A throwaway probe file in `packages/cadre-core/src` with `console.warn(token)` and `` console.error(`token is ${token}`) `` was flagged on both lines by `npx eslint`, while `console.info(token)` passed as documented. The probe was deleted.
- `yarn workspace @serfab/cadre-core test` — 206 files, 2801 passed, 1 skipped (the skip predates this work). `yarn lint` (which runs `check:docs`) and repo-wide `yarn typecheck` are clean. `docs/strands/formation.md` is at 5,757 of its 6,000-word budget after the edit.

## Known gaps, honestly

- **Two mappings ship untested.** `ControlDatabaseNotInitializedError` → `internal` and `MissingHostStrandError` → `host-strand-unknown` are single `instanceof` branches with no logic in them, and reaching either from the real harness would mean closing the database mid-session or wiring a recorder with no `authorizeUsage`. Left per the ticket's "one case per *named* mapping a real database can produce from that same harness". A reviewer who reads the `ControlDatabaseNotInitializedError` arm as the reported occurrence's likeliest cause may well want it pinned.
- **The cross-machine nonce collision is not covered end to end.** Case (o) produces the same refusal on one machine; the real sequence — machine A records and loses its reply, machine B refuses the replayed contact — needs two nodes and lives in `packages/integration-tests`, which is not agent-runnable.
- **The unbound path's own two refusals are unnamed on purpose.** `Strand.AuthorizedInsert` and a `Strand` id or stamp collision fall through to `writeFailureRefusal`'s `internal`. Production publishes no unbound invitations at all, and neither names a state a joiner could act on differently; the constraint table's doc says so at the site.
- **`formation-token-redaction.spec.ts` was not touched.** The new line's "no raw token" property is pinned inside case (o) instead, which costs no new case. That spec's own doc argues the lint guard covers log-line wording rather than asserting it there, and the same argument covers the warn line.
- **The reported occurrence is still not explained,** and this ticket never claimed to explain it. The point is that the next one names itself.
