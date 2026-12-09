description: Finish moving Sereus onto the new major version of the SQL engine it is built on: the dependency ranges and the one renamed type are already updated, so what is left is running the remaining test suites, noting anything an app schema author would notice, and clearing out the two older tickets this replaces.
prereq: quereus-6-folds-new-is-null-on-delete
architecture: docs/cadre/control-schema.md#how-a-row-proves-it-belongs
files: docs/schema-guide.md, .release-notes.pending.md, tickets/.pre-existing-known.md, tickets/blocked/optimystic-sibling-checkout-behind-declared-range.md, tickets/blocked/1-extension-database-composition.md, packages/integration-tests/src/scenarios/cadre-invite-any-member.integration.ts, packages/integration-tests/src/scenarios/control-delete-while-alone-convergence.integration.ts
difficulty: easy
----
# Finish the Quereus 6 adoption

The `fix/adopt-quereus-6` pass landed the mechanical half and found the one defect behind the 64 failures. That defect is upstream and parked in `blocked/quereus-6-folds-new-is-null-on-delete`, which is this ticket's prereq: the removal branch of four `Authorized` constraints is folded to `false` by Quereus 6, so every authorized delete in a cadre or a strand is refused. Nothing in sereus's own code or schemas is wrong. Do not work around it here — the blocked ticket weighs that option and rejects it.

## Already landed by the fix pass — do not redo

- The six `@quereus/quereus` ranges are `^6.1.0` (`cadre-core`, `quereus-plugin-sereus`, `integration-tests`, and the three reference apps). `node scripts/check-dep-ranges.mjs` reports no drift across all 10 linked packages.
- `Libp2pConnectionTimeouts` is renamed to `Libp2pConnectionLimits` at its three use sites (`packages/cadre-core/src/link-budget.ts` twice, `packages/integration-tests/src/scenarios/relayed-dial-cost-by-latency.integration.ts` four times). It is not a pure rename upstream — the type now also covers three admission counts (`maxConnections`, `inboundConnectionThreshold`, `maxIncomingPendingConnections`) beside the three dial deadlines — but every sereus use either `Pick`s the two deadline fields it wants or spreads a caller-supplied object, so the wider type needs nothing else. `yarn workspace @serfab/cadre-core typecheck` exits 0.
- `yarn lint` is clean (ESLint plus `check-docs`: 76 Markdown files OK).

## Suite state measured on 2026-12-09, with the upstream defect still present

Green: `quereus-plugin-sereus` (153), `cadre-client` (86), `cadre-cli` (303), `cadre-rn` (146), `cadre-host` (480), `cadre-provider` (246). `config-check` has no `test` script — only `build` and `typecheck` — so the original ticket's checklist item for it is satisfied by `yarn lint` and the root typecheck; do not add a suite for it here.

Red: `cadre-core` only — 16 files, 64 tests, every one of them a removal, revocation, departure or rotation. 11 throw `CHECK constraint failed: Authorized` at commit and the other 53 assert downstream of the refused write. Full log: `tickets/.logs/0-adopt-quereus-6.cadre-core.log` until it ages out. If any failure survives the upstream fix, or names a constraint other than `Authorized`, it is a second cause and wants its own ticket.

The integration scenarios were not run: they need a real network and the sibling `../optimystic` was being edited throughout the fix pass (its `dist` went stale mid-pass, twice).

## Watch out for

`@serfab/cadre-core`'s own `dist` goes stale the moment `src` is edited, and the dependent suites (`cadre-client`, `cadre-cli`, `cadre-rn`, `cadre-host`) then refuse to run against it. Run `yarn workspace @serfab/cadre-core build` after any edit there. The sibling checkouts are read-only (tickets/rules/sibling-repos.md): if `../optimystic` or `../quereus` reports a stale `dist`, stop and record that, do not build it.

Vitest's harness asserts an uppercase drive letter, so run from `C:\Projects\sereus`, not `c:\Projects\sereus`. A shell that lands on the lowercase form fails every suite in global setup with `assertUppercaseDriveLetter` and no test output.

## TODO

- Confirm the prereq actually landed: `../quereus` is built at a version whose `constraint-builder.ts` types the DELETE-path NEW image nullable. The one-line check is reproduction case 1 from the blocked ticket — a `check on delete (new.K is null)` over a primary key column must let the delete through.
- `yarn workspace @serfab/cadre-core test` — expect 0 failures. Compare the file list against the 16 in the log before declaring it clean.
- Re-run the suites that depend on `cadre-core`'s build, since the sibling moved under them: `cadre-client`, `cadre-cli`, `cadre-rn`, `cadre-host`.
- Run the integration files that exercise control writes: at least `cadre-invite-any-member`, `control-delete-while-alone-convergence` and one strand formation scenario. Several entries in `tickets/.pre-existing-known.md` cover integration flakiness under full-suite load — read it before reporting one.
- Decide whether Quereus 6 changes anything an app schema author sees, and if so say it in `docs/schema-guide.md`. The candidate is the new commit-time rule for auto-deferred checks, which `docs/schema-guide.md` currently covers in one line ("A `check` that reads other rows or an aggregate is deferred automatically and runs at commit") and in "Foreign keys, composite keys and deferred checks". Quereus 6 narrowed what runs at commit: a deferred check queued by an INSERT or UPDATE no longer runs if the row was deleted later in the same transaction, only the latest check per row per constraint runs, and a row an UPDATE moves to a new primary key carries its checks to the new key. `../quereus/docs/sql-constraints.md` § 7.4.1 is the upstream statement of it. Judge whether a schema author writing a sApp schema can observe that; one short paragraph in the section that owns deferred checks, or nothing at all, not a new section.
- Add a line to `.release-notes.pending.md` for the engine major bump.
- Delete `tickets/blocked/optimystic-sibling-checkout-behind-declared-range.md`. Both of its arms are resolved: the declared range drift is gone, and the `Libp2pConnectionTimeouts` import is renamed. Its remaining content is history.
- Update the 2026-12-09 entry in `tickets/.pre-existing-known.md` to resolved, with the confirmation that `cadre-core` is green, following that file's in-place delta convention.
- `extension-database-composition` was moved back to `implement/` by the tending agent with `prereq: adopt-quereus-6`; nothing to do for it here.
- `yarn lint`.

- **Raise the six `@quereus/quereus` ranges from `^6.1.0` to `^6.1.1`** (added 2026-12-09 by the tending agent). 6.1.0 has the delete-check defect, so a range that admits it would let a consumer install a Quereus on which every authorized removal is refused. Note it in the release notes.
