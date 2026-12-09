description: The SQL engine and storage libraries Sereus is built on have moved to a new major version, and on it Sereus no longer typechecks and 64 of its core tests fail because control-database writes are refused; move Sereus onto the new version and make it pass again.
architecture: docs/cadre/control-schema.md#how-a-row-proves-it-belongs
files: package.json (root), packages/cadre-core/package.json, packages/quereus-plugin-sereus/package.json, packages/integration-tests/package.json, packages/reference-app-rn/package.json, packages/reference-app-ns/package.json, packages/reference-app-web/package.json, scripts/check-dep-ranges.mjs, packages/cadre-core/src/link-budget.ts, packages/integration-tests/src/scenarios/relayed-dial-cost-by-latency.integration.ts, schemas/control.qsql, packages/cadre-core/src/control-schema.ts, packages/cadre-core/src/control-database.ts (`registerPartyIdFunction`), ../quereus (read-only), ../optimystic (read-only)
repro: verified
----
# Adopt Quereus 6 (and the Optimystic that requires it)

Filed by the tending agent on 2026-12-09. It is pressing because every ticket in the control database extensions chain needs the suites green. It needs no design decision: `../optimystic` already declares `@quereus/quereus` `^6.1.0`, so staying on 5.7 would mean pinning Optimystic back as well. The history is in `blocked/optimystic-sibling-checkout-behind-declared-range`. Once this lands, that ticket can be closed.

## State at filing

- **The siblings are built and fresh.** Quereus 6.1.0 is at `../quereus` `796a4de9d`, and Optimystic 1.31.x at `../optimystic` `219530dc`, rebuilt 00:35–00:38. The stale-build guard passes.
- **Six packages declare `@quereus/quereus` `^5.7.1`:** `cadre-core`, `quereus-plugin-sereus`, `integration-tests` and the three reference apps. `node scripts/check-dep-ranges.mjs` reports all six.
- **`yarn workspace @serfab/cadre-core typecheck` fails on one import:** `src/link-budget.ts(205,37)` imports `Libp2pConnectionTimeouts` from `@optimystic/db-p2p`, which now exports `Libp2pConnectionLimits` (`packages/db-p2p/src/connection-monitor.ts`). `relayed-dial-cost-by-latency.integration.ts` imports the same name. Check that the renamed type has the same shape; it may not be a pure rename.
- **`yarn workspace @serfab/cadre-core test`: 64 failed, 2788 passed, in 16 of 213 files.**
  - Eleven failures throw at commit with `ConstraintError: CHECK constraint failed: Authorized`, from Quereus's `DeferredConstraintQueue.runDeferredRows`, and with no other constraint name.
  - The other 53 are assertions downstream of a refused write, for example `strand-party-key-rotation` reading `outcome: 'pending'`.
  - Log: `tickets/.logs/1-strand-activity-detector.test.log`, until it ages out.

## Find the cause first

Something a control-schema `Authorized` check depends on behaves differently on Quereus 6. Reproduce it with the smallest failing cadre-core spec, then compare with Quereus's own changelog and release notes for 6.0 and 6.1 (`../quereus`, read-only). Candidates, from what those checks use (schemas/control.qsql):

- deferred checks with subqueries, and when the deferred check sees sibling rows written in the same transaction;
- `committed.<Table>`, the pre-transaction snapshot;
- `context.*` values supplied with `with context`, including nullable context columns;
- the zero-argument scalar `party_id()`, registered as `DETERMINISTIC` (`registerPartyIdFunction`);
- `digest(...)` and `verify(...)` from the crypto plugin, and their argument coercion (`cast(... as text)` over integers and datetimes);
- null handling in `coalesce(col, '')` comparisons.

Find which branch of which `Authorized` fails, before changing anything.

**A fix that rewrites the control schema has a cost.** Every change to `schemas/control.qsql` is a new control schema version, with a fixture and a classifier pass (docs/cadre/control-schema.md → "Changing the schema"). A change to a signed digest's arguments must keep old rows verifiable. Prefer a fix that keeps the schema text and signed bytes unchanged. If only a schema change will do, it must still classify as migratable, and the handoff must say why it was unavoidable.

If the cause is a Quereus 6 defect rather than an intended change, do not edit `../quereus`. Route to `blocked/` with a minimal reproduction, written for the Quereus project.

## Done means

- The six ranges are raised to `^6.1.0`, and `check-dep-ranges.mjs` is clean.
- `cadre-core` typechecks, and the full `cadre-core` and `quereus-plugin-sereus` suites pass.
- The other workspace suites pass: `cadre-cli`, `cadre-client`, `cadre-host`, `cadre-provider`, `cadre-rn`, `config-check`.
- The integration files that exercise control writes pass: at least `cadre-invite-any-member`, `control-delete-while-alone-convergence` and one strand formation scenario.
- `yarn lint` passes.
- If Quereus 6 changes anything an app schema author sees, `docs/schema-guide.md` says so, and there is a line in the pending release notes.
