description: A joiner turned away from a shared workspace used to be told only "conflict, try again", and the real reason was written nowhere an operator could see it. Each cause the software can name now gets its own answer, and every refusal the machine had to work out from a failed write is written to its own log.
architecture: docs/strands/formation.md#formation-rejection-codes
files:
  - packages/cadre-core/src/strand-formation-manager.ts (`FORMATION_CONSTRAINT_CODES`, `refuseProvisioning`, `provisioningRefusal`, the three shared reason constants)
  - packages/cadre-core/src/member-redemption.ts (`RefusalCause`, `refused`, `constraintRefusal`, `writeFailureRefusal`)
  - packages/cadre-core/src/strand-formation-rejection.ts (`consent-already-recorded` and its `FORMATION_REJECTION_RETRYABLE` row)
  - packages/cadre-core/src/strand-formation-protocol.ts (`INVALID_CONSENT_REASON`, the `shouldTryNextMachine` tripwire)
  - packages/cadre-core/src/control-database.ts (`ControlDatabaseNotInitializedError`), packages/cadre-core/src/index.ts (its export)
  - packages/cadre-core/src/cadre-invite-protocol.ts + owner-grant-protocol.ts (four `refused(...)` call sites)
  - packages/cadre-core/src/cadre-node.ts (`warnIfAnnounceAddrsDiscardRelay` and `escalateIfSelfRecordStale` notes: the console bar)
  - eslint.config.mjs (`TOKEN_PRINTER`, `TOKEN_CARRIER`), docs/contributing/gates.md (`TOKEN_IN_LOG_GUARD` rows)
  - docs/strands/formation.md ("Formation rejection codes")
  - packages/cadre-core/test/strand-formation-consent.spec.ts (cases (o), (q), (r), `captureWarnings`), packages/cadre-core/test/strand-formation-protocol.spec.ts (`RETRYABLE` parity set)
----

# What landed

A formation responder used to answer every write failure it could not name with one retryable `conflict` and the text `'Formation conflict, retry'`, and the underlying error went only to `debug` — which a deployed node never sets. A joiner was told to retry something that might never succeed, and nobody could find out why. Implemented by `ticket(implement): formation-refusal-records-and-names-its-cause` (gotchoices/sereus#75 / PR #77), reviewed here.

**The causes are named.** `strand-formation-manager.ts` grew `FORMATION_CONSTRAINT_CODES`, four rows mapping the control schema's own refusals of a formation write onto rejection codes, and two `instanceof` branches above it for a closed control database and a recorder that found no host strand stamp. Everything else still falls through to the shared `writeFailureRefusal` — `conflict` for a transient cluster failure whose retries ran out, which is the one state the old blanket code described correctly.

**Formation is the third user of the shared classifier table, not a third copy of the loop.** `constraintRefusal` and `writeFailureRefusal` now return a bare `RefusalCause<Code>` instead of a `RedemptionRejection`, and each caller puts its own wrapper back on: `refused(cause)` for the two member-dialed protocols' `accepted: false`, a spread for formation's `approved: false`. All of it stays package-internal, so the public API is unchanged.

**One new code: `consent-already-recorded`,** for a redemption whose consent nonce is already recorded here — the state a joiner reaches when a machine records the row and then fails to deliver its reply. It is retryable, because the retry that works (a fresh redemption, which mints a new nonce) matters more than the retry that cannot (handing the same contact to the next machine); the argument is at its `FORMATION_REJECTION_RETRYABLE` row and the alternative is a tripwire at `shouldTryNextMachine`.

**Every refusal worked out from a failed write is now written to the operator's log,** one `console.warn` naming the invitation by its short tag, the host strand when the invite bound one, the code chosen, the underlying failure and whether the joiner was told it may retry. The lint guard that keeps a bearer token out of log lines was widened to cover `console.warn` / `console.error` as well as `debug`, in both its shapes, with `docs/contributing/gates.md` following.

# Review findings

## Checked

Read the implement diff first, then the handoff. Re-derived all four code assignments against `schemas/control.qsql` rather than taking them on faith: `FormationUsage`'s primary key is `UsageStampId` alone, and the `StrandExists`, `Authorized` and `PeerConsented` constraints are the three CHECKs a consent insert can meet. The word boundary in the `Authorized` pattern does real work — it keeps the unbound path's `Strand.AuthorizedInsert` out of that row, which is exactly what the table's comment says is deliberately left unnamed.

Checked the seams the change crosses. `ResolvedHostStrand` carries `strandId` on `bound` and `missing` and not on `unbound`, so the warn's conditional covers every case. `RefusalCause`, `refused`, `constraintRefusal` and `writeFailureRefusal` are all absent from `index.ts`, so making the classifiers generic is not a public-API change. `IssuedRowNotHereYetError` is raised only for `CadreInvite` / `OwnerGrant` seating, so `writeFailureRefusal`'s member-flavoured "has not synced the credential yet" reason cannot reach a formation joiner; only the generic `conflict` and `internal` texts do, which the handoff already called out as the price of sharing the table.

Re-ran the lint-guard probe rather than trusting the handoff's: a throwaway file passing a token to `console.warn` as an argument and to `console.error` inside a template literal was flagged on both lines, `console.info(token)` passed as the gates doc now documents, and the probe was deleted. Re-measured the console surface: 14 call sites in `packages/cadre-core/src` outside `edge-node/`, so 13 before this ticket — the handoff's number checks out, and `[sereus] ` is the house prefix for the non-edge-node ones.

`yarn lint` (which runs `check:docs`), repo-wide `yarn typecheck`, and the full `@serfab/cadre-core` suite all pass: 206 files, 2801 passed, 1 skipped — the same skip that predates this work. `docs/strands/formation.md` is at 5,832 of its 6,000-word budget.

## Found and fixed in this pass

**The note the new console site cites as its policy was itself false.** `CadreNode.warnIfAnnounceAddrsDiscardRelay` claimed to be "the only direct `console.*` in this library" and told a second one to become an event instead. There are 14 in `packages/cadre-core/src` plus more under `edge-node/`, and three of them are later in that same file — so the implement stage's correction of the *downstream* note ("library" to "this FILE") left the upstream claim wrong and the policy unreadable. Both notes now state the bar instead of a count: the condition costs the node or the party something it would otherwise lose in silence, and the person who can fix it is the operator reading the log, not the embedder's code. There is no number left to keep true, and the two sites that claim the bar cite it rather than their position in a file. This also resolves the second judgement call the handoff flagged — neither restoring the library-wide count nor keeping a positional one.

**The doc overclaimed what gets logged.** It said "every refusal decided at the consent write" is written to the machine's log. A spent invitation is decided at the consent write — `InvitationExhaustedError` comes from the seat re-check inside `recordFormationUsage` — and is caught above the new handler, so it gets no operator line. The sentence now names the set that is logged and the one exception, with why leaving it out is right: a spent invitation explains itself, and the use counts an operator would want from it are already in the diagnostic trace.

**The `shouldTryNextMachine` tripwire understated its own cost** as "a dial each". A sibling machine handed the same contact runs the whole session: the invitation's outside approval hook is called again, and a single-use membership invitation is issued into the host strand and orphaned, both before the consent write refuses — because `issueBoundMembershipInvite` runs before `record()`. A tripwire that understates its cost will not trip on the right evidence, so the NOTE now names what a hand-over actually spends.

**The test helper could silence later cases.** `captureWarnings` replaces `console.warn` process-wide and each case calls `restore()` inline; a case throwing before that line — or a throwing `invoke` — would leave every later case's warnings swallowed. Added an `afterEach` that restores mocks.

**One contract was pinned on only one of its three paths.** The operator line interpolates `describeThrown(err)`, and on the two constraint paths that text comes from the database verbatim — which is where a token leak would come from. Case (o) asserted the line carries the short tag and not the token; cases (q) and (r) did not. Added that one assertion to each (no new cases), and both pass: no raw token on any of the three database-sourced paths.

## Recorded as a tripwire, not a ticket

The warn is one line per refused session, and a joiner holding a live multi-use invitation can repeat one refusal at will — a replayed contact answers `consent-already-recorded` every time, and a failed write consumes no seat. This is the library's first per-request, remote-triggered console write. Each repeat costs that joiner a whole session including the outside approval, so the rate is bounded by the hook rather than by anything in this code; a `NOTE:` at the site says to key the line per invitation tag instead of per session if it is ever seen dominating a node's log.

## Weighed and left alone

**The two untested mappings** the handoff invited pushing on. `ControlDatabaseNotInitializedError` to `internal` and `MissingHostStrandError` to `host-strand-unknown` are single `instanceof` branches with no logic in them, and reaching either from the real harness means closing the database mid-session or wiring a recorder with no `authorizeUsage`. A test there would verify glue. Worth knowing for whoever reads them next: if any layer ever wraps one of those errors, the `instanceof` misses and the fall-through answers `internal` or `conflict` — same retryability, different reason text — so the failure mode is benign either way.

**`PeerConsented` answered with a final `consent-invalid`** is right for the case that matters. The pre-write signature check lives in `FormationListener`, so an embedder's own responder makes the schema CHECK the real gate, and a joiner whose consent does not verify should not retry. (`INVALID_CONSENT_REASON`'s doc says "this check runs before the write", which holds for the listener and not for every responder; it names the shared wording, not a global invariant, so it was left as is.)

**`ControlDatabaseNotInitializedError` as a named type** — the handoff's other judgement call — is the better of the two options it names. A type beats matching our own message text, and `index.ts` already exports every other control-database error class, so the public surface grows by one consistent member rather than an odd one.

**`log()` and `console.warn` both firing at the refusal** is deliberate duplication, kept: the trace carries the full error object with `%o`, the warn carries `describeThrown`. Relatedly, `describeThrown` does not walk `cause`, so the warn can carry a generic outer message where `constraintRefusal` found the constraint name deeper in the chain — no change, because the chosen code names the cause in the same line.

## Empty categories, and why

**No tickets filed.** Nothing found rose to the filing bar: the three code-level findings were comment and doc accuracy, fixable in this pass, and the one conditional concern is a tripwire by the rules. No latent defect was found whose anchor is deferred to a later release.

**No tests cut.** The implement stage added two cases and some assertions in place, each at the lowest layer that reproduces its state, and its `RETRYABLE` parity entry is one word inside an existing assertion. None restates the implementation or verifies a mock, so there was nothing to remove.

**Nothing routed to `blocked/`.** The specification and the architecture doc both covered this work; the one open design call (the retryability of the new code) was decided in the implement stage with its argument recorded at the site, and the review agrees with it.

**No pre-existing failure reported.** The single skipped test predates this work and no test failed, so `tickets/.pre-existing-error.md` was not written.
