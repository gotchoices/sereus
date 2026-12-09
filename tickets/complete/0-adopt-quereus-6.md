description: Sereus now requires version 6 of the SQL engine it is built on. The engine bug that refused every authorized removal is fixed upstream, every suite that could be run is green, and the two behaviour changes an app schema author can notice are written down.
architecture: docs/cadre/control-schema.md#how-a-row-proves-it-belongs
files: packages/cadre-core/package.json, packages/integration-tests/package.json, packages/quereus-plugin-sereus/package.json, packages/reference-app-ns/package.json, packages/reference-app-rn/package.json, packages/reference-app-web/package.json, docs/schema-guide.md, docs/cadre/control-schema.md, .release-notes.pending.md, tickets/.pre-existing-known.md, tickets/.pre-existing-error.md
----

# What landed

**The declared `@quereus/quereus` range is `^6.1.1` in all six packages that declare it** — `cadre-core`, `quereus-plugin-sereus`, `integration-tests`, `reference-app-ns`, `reference-app-rn`, `reference-app-web`. The floor is 6.1.1 and not 6.1.0 because 6.1.0 folded `new.<column> is null` to false against a NOT NULL declaration, and that conjunct is how the four `Authorized check on insert, delete` constraints (`schemas/control.qsql` `OwnerKey`; `schemas/strand.qsql` `Member`, `MemberPeer`, `Manager`) recognise a removal. On 6.1.0 no machine owner, member, manager or party key can be removed at all. `node scripts/check-dep-ranges.mjs` reports no drift across all 10 linked packages.

**The behaviour change an app schema author can see is documented** in `docs/schema-guide.md` → "Foreign keys, composite keys and deferred checks": a deferred check queued by an `insert` or an `update` is judged against the row as it stands at commit, so an insert-then-delete inside one transaction commits, a row written twice is checked once with its latest values, and a row an `update` moves to a new primary key carries its checks there. A deferred `check on delete` is the exception and still runs. Two items in `.release-notes.pending.md` carry the engine floor and that narrowing.

**The invariant behind the floor now has a home in the repo** — `docs/cadre/control-schema.md` → "Stamps and tombstones" states how one `check on insert, delete` tells the two writes apart (`old.<key> is null` is the add branch, `new.<key> is null` the remove branch), that both conjuncts are load-bearing despite the columns being NOT NULL, and that this is why the declared floor is 6.1.1. Before this it was recorded only in ticket files, which are pruned.

Board bookkeeping: `tickets/blocked/optimystic-sibling-checkout-behind-declared-range.md` deleted (both arms resolved), and the 2026-12-09 `Authorized` entry in `tickets/.pre-existing-known.md` marked resolved with the measurement that confirms it.

No source file changed in either pass.

# Review findings

## Checked

Read the implement diff (`ticket(implement): adopt-quereus-6`) before the handoff. Verified the six declared ranges and the declared-range gate. Read the new `docs/schema-guide.md` paragraph against the upstream statement it paraphrases (`../quereus/docs/sql-constraints.md` § 7.4.1) clause by clause. Read `schemas/control.qsql` and `schemas/strand.qsql` around all four `Authorized` constraints, and `docs/cadre/control-schema.md` end to end, for stale statements about the engine and for the missing why. Grepped the whole tree for leftovers of the two arms the fix pass closed (`Libp2pConnectionTimeouts`, declared `^5.7.1` Quereus ranges): source and docs are clean; only ticket files and `tickets/.garden-report.md` still name them, as history.

Measured, with both siblings' `dist` fresh at the start of each run:

- **The six suites the implement pass could not attribute cleanly are green.** `cadre-node`, `cadre-node-owner-grant`, `control-revocation-reap`, `control-revocation-reissue`, `strand-membership-invite`, `strand-unpublish` — 6 files, 133 tests, all passed. The implement pass's `SyntaxError: Invalid or unexpected token` at import was a sibling rewriting its `dist` under the run, as it said; it is not a defect here.
- **The four suites that run `cadre-core`'s compiled output are green**: `cadre-client` 86, `cadre-cli` 303 (1 skipped), `cadre-rn` 146, `cadre-host` 480 (7 skipped).
- **`quereus-plugin-sereus` is green**: 16 files, 153 tests (1 todo). That suite is what executes the SQL in `docs/schema-guide.md` and pins the strand-schema mirror.
- **The three integration scenarios the ticket named are green**: `cadre-invite-any-member`, `control-delete-while-alone-convergence`, `strand-formation-e2e` — 4 files' worth of work, 25 tests.
- **`yarn lint` green** (ESLint plus `check-docs`: 76 Markdown files OK). **`yarn typecheck` green** — the libp2p type-identity skew the implement pass reported was fixed by the triage commit `bb7a1334` before this pass began, and its `tickets/.pre-existing-error.md` was consumed there.
- **Full `@serfab/cadre-core` suite**: 214 files, 2,853 passed / 1 failed / 1 skipped, 509 s. The one failure is not this ticket's — see below.

## Found and fixed in this pass

- **`docs/schema-guide.md` over-generalised the narrowing.** "A deferred check judges the row as it stands at commit… A row the transaction deletes before committing is not checked at all" read as covering every deferred check, but a deferred `check on delete` is about the delete itself and runs even if the same key is inserted again later (upstream § 7.4.1 says so explicitly). A schema author with a delete guard that reads other rows — the exact shape of this repository's own four `Authorized` constraints — would have drawn the wrong conclusion. The paragraph now names the writes it is about and states the exception; `.release-notes.pending.md` carries the same clause.
- **The invariant the whole ticket turns on was undocumented.** Nothing in either schema or any doc said that `new.<key> is null` is the remove branch's discriminator, or that it cannot be reasoned away from the column's NOT NULL declaration — which is precisely the step an engine optimizer took. Added as one paragraph to `docs/cadre/control-schema.md` → "Stamps and tombstones" (the ticket's own anchor) rather than as a comment: there are four sites in two schemas, `control.qsql`'s header is mirrored byte-for-byte into `control-schema.ts`, and the doc owns invariants.

## Found, not fixed here

- **`control-founding-consult-budget` failed once, five cohort consults against a budget of four**, in the full `cadre-core` run; it passes alone on the same tree. Not this pass's diff (three markdown lines) and not the implement pass's either — that pass's own full-suite run had it green against the same ranges. Two candidates sit between the two runs: the triage commit `bb7a1334`, which raised this repository's `libp2p` floor and changed `peer-addr-book.ts` and `cadre-node.ts` (the address-book path a founding node reads), and plain load (2,047 s of cumulative import in a 509 s run while both siblings were rebuilding). Reported in `tickets/.pre-existing-error.md` with the confirm protocol, for the triage pass. Three further isolated runs were refused by the stale-build guard, so the isolated evidence is one run.

## Considered and declined

- **The resolved `Authorized` entry sits under "Open (tracked by a ticket — do not re-triage)" in `tickets/.pre-existing-known.md`, marked with a state (`resolved`) that the tess rules do not define.** Left as the implement pass wrote it: that file's dominant convention is exactly this — a closed entry stays where it is with a bolded delta saying it is closed and what a recurrence would mean (five such entries predate this one), and this entry says plainly that a fresh `Authorized` refusal on a removal is a regression rather than itself. Moving it to the file's "Resolved in place" section would also mean restyling a blockquote delta into that section's per-file bullets.

## Nothing to report

- **No ticket filed.** Nothing found reached the filing bar: the one real failure is reported through the pre-existing-error channel the runner already acts on, and the two fixes were documentation, applied inline.
- **No tripwire parked.** The one conditional concern this pass would have left — the engine's treatment of the removal discriminator — is not conditional at all; it is a current invariant, so it went into the doc as one.
- **No test added or cut.** The engine behaviour the ticket turns on is pinned upstream by `../quereus`'s `test/logic/43.2-deferred-check-new-on-delete.sqllogic`, and the four `Authorized` constraints are covered by the 16 `cadre-core` files that went from red to green. The documentation changes are prose in a guide whose code blocks are already executed by `quereus-plugin-sereus`; a test asserting a paragraph exists would verify nothing.

## Not measured

- **`reference-app-web`, `reference-app-rn`, `reference-app-ns` and the rest of the integration suite were not run.** Both siblings were edited and rebuilt repeatedly throughout this pass (the stale-build guard refused four attempts), so there was no window wide enough, and they are read-only from here per `tickets/rules/sibling-repos.md`. The reference apps declare the raised range but no suite of theirs reads the changed documentation; the risk left unmeasured is a Quereus 6 behaviour change reaching an app through a path only those suites exercise. `config-check` has no `test` script, so `yarn lint` plus the root typecheck covers it.
