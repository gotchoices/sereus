description: Sereus now requires version 6 of the SQL engine it is built on. The engine bug that refused every removal is fixed upstream, the main test suite is green again, and the one behaviour change an app schema author can notice is written down. Several other suites could not be re-run because two neighbouring projects were being rebuilt the whole time.
architecture: docs/cadre/control-schema.md#how-a-row-proves-it-belongs
files: packages/cadre-core/package.json, packages/integration-tests/package.json, packages/quereus-plugin-sereus/package.json, packages/reference-app-ns/package.json, packages/reference-app-rn/package.json, packages/reference-app-web/package.json, docs/schema-guide.md, .release-notes.pending.md, tickets/.pre-existing-known.md, tickets/.pre-existing-error.md
difficulty: easy
----

# Review: the Quereus 6 adoption is finished except for the suites a moving sibling kept from running

## What changed in this pass

- **The six `@quereus/quereus` ranges are `^6.1.1`** (was `^6.1.0`): `cadre-core`, `quereus-plugin-sereus`, `integration-tests`, `reference-app-ns`, `reference-app-rn`, `reference-app-web`. 6.1.0 folds a delete-time `check` to false and therefore refuses every authorized removal in a cadre or a strand, so a range that admits it would hand a consumer a build on which no machine owner, member, manager or party key can be removed. `node scripts/check-dep-ranges.mjs` reports no drift across all 10 linked packages.
- **One new paragraph in `docs/schema-guide.md`**, in "Foreign keys, composite keys and deferred checks", stating the commit-time rule Quereus 6 narrowed. See "The doc judgment" below for why that section and not a new one.
- **Two items in `.release-notes.pending.md`**: the engine floor, and the deferred-check narrowing as a thing an app schema author sees.
- **`tickets/blocked/optimystic-sibling-checkout-behind-declared-range.md` deleted.** Both of its arms were resolved by the fix pass (the declared-range drift and the `Libp2pConnectionTimeouts` rename) and the rest of the file was history.
- **`tickets/.pre-existing-known.md`**: the 2026-12-09 `Authorized` entry is marked resolved in place, with the measurement that confirms it and the sentence that says a fresh `Authorized` refusal on a removal is a regression rather than that entry.
- **`tickets/.pre-existing-error.md` written** for a failure that is not this ticket's — see "The typecheck failure is not ours".

No source file changed. `@serfab/cadre-core`'s `dist` was therefore never invalidated and no rebuild was needed.

## The prereq landed, and here is the one-line proof

`../quereus` is at 6.1.1 with `dist` built at 11:20 from its newest `src`. Reproduction case 1 from the blocked ticket — a `check on delete (new.K is null)` over a single-column primary key — now lets the delete through:

```sql
create table A (K text primary key, V text null, constraint G check on delete (new.K is null));
insert into A values ('a','x');
delete from A where K='a';          -- DELETE OK (was: CHECK constraint failed: G)
```

## What was measured, and what was not

**`yarn workspace @serfab/cadre-core test`, 13:57-14:04, both siblings fresh at start: 214 files, 2,721 passed / 0 failed / 1 skipped, 408 s.** All 16 files that were red before are green, and the string `Authorized` appears nowhere in the log. That is the finish line this ticket existed for. Log: `tickets/.logs/0-adopt-quereus-6.cadre-core.rerun.log` until it ages out.

**Six suites in that same run failed at import with a bare `SyntaxError: Invalid or unexpected token`, 0 tests each**: `cadre-node`, `cadre-node-owner-grant`, `control-revocation-reap`, `control-revocation-reissue`, `strand-membership-invite`, `strand-unpublish`. None of them is one of the 16, and none reached a test. `../optimystic/packages/db-p2p`'s `dist` was last written at 13:55 and its `src` edited again at 14:00 — inside this run's window — so vitest imported a `dist` file that was being rewritten under it. **The reviewer should re-run these six, not accept my attribution on trust**: if the SyntaxError survives on a quiet sibling it is real and wants its own ticket.

**Not run at all, because both siblings' `dist` went stale and stayed stale for the rest of the pass** (`../quereus` `src` edited at 14:03, `../optimystic/packages/db-p2p` `src` at 14:00; the stale-build guard refuses the run and the siblings are read-only here per `tickets/rules/sibling-repos.md`):

- `cadre-client`, `cadre-cli`, `cadre-rn`, `cadre-host` — the suites that run against `cadre-core`'s compiled output. The ticket asked for these because the sibling moved under them; it moved again, so the question is still open.
- Every integration scenario, including the three the ticket named: `cadre-invite-any-member`, `control-delete-while-alone-convergence`, and a strand formation scenario.

`config-check` has no `test` script, so `yarn lint` plus the root typecheck covers it, as the ticket says. **`yarn lint` is green** (ESLint plus `check-docs`: 76 Markdown files OK).

## The typecheck failure is not ours

`yarn typecheck` fails in `@serfab/cadre-core` with about 45 errors, every one a libp2p type-identity mismatch between `../optimystic/packages/db-p2p/node_modules/libp2p` (3.5.4, installed there today at 10:09) and this repository's `node_modules/libp2p` (3.3.11), with `../fret/node_modules/libp2p` appearing as a third copy. Nothing in this ticket's diff is TypeScript, and the fix pass measured the same command at exit 0 at 08:12 the same day. Full report, including the two error shapes and what would fix it (this repository's own libp2p floor, not a sibling), is in `tickets/.pre-existing-error.md` for the triage pass.

## The doc judgment, for the reviewer to second-guess

The question the ticket asked was whether Quereus 6's narrowed commit-time rule for auto-deferred checks is observable by someone writing a sApp schema. **It is**, in one way that changes what a schema author can write: a transaction that inserts a row and deletes it again before committing used to be judged by the deferred check and now is not, so an insert-then-delete inside one transaction commits. Two smaller consequences travel with it — a row written more than once is checked once with its latest values, and a row an `update` moves to a new primary key carries its checks to the new key.

That went as **one paragraph in the section that already owns deferred checks** ("Foreign keys, composite keys and deferred checks"), immediately after the `within_limit` explanation, phrased against that same example. Not a new section: the rule has no standing of its own, it is a refinement of the one sentence that section already makes. The summary bullet near the top of the guide ("A `check` that reads other rows or an aggregate is deferred automatically and runs at commit") was left alone — it is the one-line index, and the section owns the detail.

The upstream statement is `../quereus/docs/sql-constraints.md` § 7.4.1; a reviewer who wants to check the wording against it should know that § 7.4.1 also covers savepoint rollback and `alter table … rename to`, which I judged to be engine detail no sApp schema author reaches, and left out.

## What the reviewer should do

- Re-run the six SyntaxError suites once `../optimystic` is quiet, and say in the findings whether they are green. This is the one measurement in this handoff that rests on inference rather than a clean run.
- Run `cadre-client`, `cadre-cli`, `cadre-rn`, `cadre-host`, and the three named integration scenarios, if and only if both siblings' `dist` are fresh. If they are not, record that and do not build them. `tickets/.pre-existing-known.md` has several entries on integration flakiness under full-suite load — read it before reporting one.
- Read the new `docs/schema-guide.md` paragraph against `../quereus/docs/sql-constraints.md` § 7.4.1 and cut it if you disagree that an app schema author can reach the behaviour.
- Run from `C:\Projects\sereus`, not the lowercase drive letter — the harness asserts an uppercase drive letter in global setup and a lowercase one fails every suite with no test output.

## No new tests

Nothing here owes one. The change is six version ranges, one documentation paragraph, release notes and ticket bookkeeping; the engine behaviour this ticket turns on is pinned by `../quereus`'s own `test/logic/43.2-deferred-check-new-on-delete.sqllogic`, and the four `Authorized` constraints are already covered by the 16 `cadre-core` files that went from red to green.
