description: A machine that turns a guest away because part of its own network's settings database sits on a machine that is offline now says so with a refusal of its own, instead of reusing the code it sends for a passing hiccup. Three documentation tables and the five app wording lists were updated to match.
architecture: docs/strands/formation.md#formation-rejection-codes
files: packages/cadre-core/src/member-redemption.ts (`writeFailureRefusal`, `reportsUnavailableBlock`, `CONTROL_DATA_UNREACHABLE_REASON`), packages/cadre-core/src/strand-formation-rejection.ts, packages/cadre-core/src/cadre-invite-protocol.ts, packages/cadre-core/src/owner-grant-protocol.ts, packages/cadre-core/test/member-redemption-write-refusal.spec.ts (new), packages/cadre-core/test/strand-formation-protocol.spec.ts, packages/reference-app-rn/src/join-failure.ts, packages/reference-app-rn/src/owner-keys.ts, packages/reference-app-ns/src/join-failure.ts, packages/reference-app-web/src/lib/join-flow.ts, packages/reference-app-web/src/lib/owner-grants.ts, docs/strands/formation.md, docs/cadre/membership.md, docs/cadre/owner-keys.md
difficulty: medium
----

Implements `implement/3-a-control-write-blocked-by-a-missing-block-gets-its-own-refusal`, from [gotchoices/sereus#79](https://github.com/gotchoices/sereus/issues/79).

## What changed

**One classifier.** `writeFailureRefusal` in `member-redemption.ts` — the function all three redemption protocols classify their control-write failures with (`strand-formation-manager.ts` via `provisioningRefusal`, `cadre-invite-protocol.ts` and `owner-grant-protocol.ts` at their two write sites each) — gained a third code, `control-data-unreachable`, with the shared reason "Part of this party's control database has not reached this machine and the machine holding it cannot be asked; nothing was recorded". The old two answers were both untrue for this failure: nothing was transient and nothing was internal.

Detection is by TYPE over `causeChain(error)` — any link that is a `BlockUnavailableError` from `@optimystic/db-core` — in the style `reportsUnreachableCohort` already uses, and for the reason its comment gives (upstream builds the error on the node doing the read, and every rewrap keeps `cause`). It sits **after** the `isRetriableControlWriteFailure` check, which is the load-bearing part of the change: that classifier already claims `peers-unreachable` and `cohort-unreachable` as transient, so those two keep answering `conflict`, and only the reasons no retry can improve on (`named-by-log`, `claimed-elsewhere`, `unmaterializable`) reach the new code. The reason the order is that way round is stated in a comment at the site.

**Three code unions, three retryable tables.** `FormationRejectionCode`, `CadreInviteRejectionCode` and `OwnerGrantRejectionCode` each gained the code and a `true` entry. Retryable yes, because on the wire in all three protocols retryable means "the asker's next machine", which is the move that can actually work; a final code would make a joiner give up on a party whose other machines can answer. No per-protocol logic was added.

**Beyond the ticket's list: five reference-app wording maps.** `Record<CadreInviteRejectedError['code'], string>` and `Record<OwnerGrantRejectedError['code'], string>` are total by design ("a code added to cadre-core fails typecheck here until it has words"), so the four apps' maps had to gain a line each (`reference-app-rn` twice, for joins and for grants). The new lines name the remedy rather than reusing the generic "try again": "That member is missing part of your cadre's records and cannot reach the machine that has them; try again when that machine is online". **This is the part worth a reviewer's eye** — it is user-facing wording the ticket did not specify, and the four apps are hand-copied twins of each other by design, so the lines were kept identical in substance across them.

**Docs.** One table row in each of the three rejection-code tables (`docs/strands/formation.md` → "Formation rejection codes", `docs/cadre/membership.md` → "Rejection codes", `docs/cadre/owner-keys.md` → the owner-grant table), saying the same thing in all three: this machine lacks part of the party's own control database, the machine holding it cannot be asked, so ask another machine. The formation doc also lists `control-data-unreachable` among the refusals a responder can only name by attempting the write and reading the failure, which is the set that gets a `console.warn` on the answering machine — accurate, since `refuseProvisioning` logs every refused session by code.

## Tests

| Test | What it verifies |
| --- | --- |
| `packages/cadre-core/test/member-redemption-write-refusal.spec.ts` — "answers control-data-unreachable for a block nothing on this machine can make readable" | A `BlockUnavailableError` with `named-by-log`, `claimed-elsewhere` or `unmaterializable`, nested two `cause` levels deep as the real failure arrives, is classified `control-data-unreachable`. |
| same file — "leaves the unreachability reasons a retry can improve on answering conflict" | The same error with `peers-unreachable` or `cohort-unreachable` still answers `conflict`. This is the half that fails if the two tests are ever reordered. |

`packages/cadre-core/test/strand-formation-protocol.spec.ts` needed its hand-written `RETRYABLE` list extended — that list exists so a change to `FORMATION_REJECTION_RETRYABLE` has to change the spec too, and it did its job.

Nothing else earned a test: the three unions and their `Record` tables are total, so a missed entry is a type error; the five app maps are total for the same reason; the doc tables are checked by `yarn check:docs`.

## Validation run

- `yarn lint` — clean (75 Markdown files OK; every new table cell is inside the 50-word budget).
- `yarn typecheck` — clean. Note it needed `yarn workspace @serfab/cadre-core build` first: the reference apps type-check against cadre-core's `dist`, so the four app maps report the missing key only once the new union is built. A reviewer who skips the build will see `TS2353` in `reference-app-ns` and should build rather than treat it as a defect.
- `yarn workspace @serfab/cadre-core test` — 209 files, 2818 passed, 1 skipped (pre-existing skip, untouched).
- `yarn workspace @serfab/integration-tests test cadre-invite-row-unreplicated` — 1 passed.
- `yarn workspace @serfab/integration-tests test strand-formation-e2e` — 22 passed.
- `yarn workspace @serfab/integration-tests test strand-formation-concurrent-redemption` — 3 passed.

No pre-existing failures surfaced, so `tickets/.pre-existing-error.md` was not written.

## Known gaps, honestly

- **No test exercises the new code end to end over the wire.** The reported state (a machine whose only other holder of a control collection is offline) is the one `implement/2-a-claimed-node-holds-the-partys-control-database-before-the-claim-returns` removes the main route into, and no existing scenario reaches it; building a scenario that does would mean standing up a node with a deliberately unreplicated collection and cutting off its holder. The classifier branch is unit-pinned and the three wire paths carry no logic of their own, so what is untested is the plumbing a type already enforces — but it does mean the code has never been observed on a real refusal frame.
- **Verification of the original failure is static.** The failure in the issue report was observed by the reporter, not reproduced here; what was checked by reading the code is that `isRetriableControlWriteFailure` declines a `named-by-log` `BlockUnavailableError` and that `writeFailureRefusal` was its only downstream classifier.
- **Tripwire, parked as a `NOTE:` at `reportsUnavailableBlock`:** a cause chain the write classifier vetoed as possibly-stored (a non-final `TornActionError`, a `PartialCommitError`) that *also* carries a `BlockUnavailableError` now reaches the new code, whose reason sentence claims nothing was recorded where part of it may have been. Only the sentence is wrong — all three codes are retryable and every redemption is keyed by the holder's usage stamp, so no retry writes a second row. The `NOTE:` says what to do if such a chain is ever seen (let the veto run ahead of the block test and keep `internal`). Not fixed here because `reportsPossiblyStoredWrite` is private to `control-write-retry.ts` and exporting it to improve one refusal sentence is more change than the inaccuracy is worth.
- **The user-facing wording is a judgement call, not a specification.** See the reference-app paragraph above.

## Use cases to check

- A joiner dialing a party whose answering machine has never received the control collection the usage write reads, with the holder offline: the refusal frame should carry `control-data-unreachable` with `retryable: true`, and the joiner should move to the next machine rather than re-asking this one until its patience runs out.
- The same party with the holder online but slow: the refusal should still be `conflict`, because the write loop's own retry is what covers that.
- A mixed-version party: a build that predates the code reads it as `'unrecognized'` and retryable in all three protocols, so behaviour degrades to today's. Verified by inspection of each decoder, not by a test.
- A schema constraint that names a block: `constraintRefusal` runs before `writeFailureRefusal` in every caller, so a named constraint still wins.
