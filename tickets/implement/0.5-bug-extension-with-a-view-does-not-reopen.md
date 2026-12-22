description: An app's private extension whose schema contains a view works until the machine restarts, then can never be opened again. Reopening it must work, because a view holds no stored data that could be lost.
architecture: docs/cadre/control-schema.md
files: packages/quereus-plugin-sereus/src/schema-version-guard.ts (`classifySchemaChange`, `SchemaChangeKind`), packages/quereus-plugin-sereus/src/compose-extension.ts (hydrate, then declare, guard, apply), packages/quereus-plugin-sereus/src/extension-schema-version.ts, packages/cadre-core/test/control-schema-versions.spec.ts, ../quereus/packages/quereus/src/schema/schema-differ.ts (read only: which statements a view change emits), ../quereus/packages/quereus/src/parser/ast.ts (read only), docs/cadre/control-schema.md, docs/cadre/extensions.md
----

# An extension that declares a view cannot be reopened

Reported as gotchoices/sereus#94, with a repro against 2.5.0.

## Cause

Optimystic's catalog hydrate restores tables and indexes, not views. After a restart, `diff schema` therefore emits `create view …` for every view an extension declares. `classifySchemaChange` has no case for `createView`, so it answers `unmigratable`, and `refuseIncompatibleStore` refuses the store with `ExtensionStoreIncompatibleError` (`not-migratable`). The error advises uninstalling, which discards the rows.

## Fix

Classify statements by whether they can rewrite or discard a stored row, which is what the kinds already mean:

- `createView`: `additive`. A view stores nothing.
- `drop` of a `view`, and `alterView`: `catalog-only`.

The control schema uses the same guard, so the change applies to it too.

## Edge cases & interactions

- **Assertions.** The hydrate reports tables and indexes only, so `createAssertion` probably fails on reopen in the same way. Confirm with the same reproduction. If it does, fix it here: creating or dropping an assertion rewrites no row. Creating one may validate stored rows and fail the apply; if so, record that as a `NOTE:` like the ones on `unique index` and `addConstraint`.
- **Materialized views hold rows.** Do not classify them with plain views. Establish what a reopen emits for one, and either support it or state the limit in `docs/cadre/extensions.md`.
- **A changed view body** in a later extension version: check which statements the differ emits (drop then create, or an alter) and that the apply lands them.
- **A view and a refused table change in one diff** must still be refused: the least migratable statement decides.
- **Offline or alone.** Reopening while the party's other machines are away must work, so recreating the view must not need a commit to the network. Verify; if it does commit, say so in the handoff.

## Tests

One regression test at the lowest layer that reproduces it: open an extension that declares a view, write a row, close, reopen over the same storage, read the row through the view. It must fail before the change. Cover assertions in the same test if they turn out to be affected.

## TODO

- Reproduce; fix the classifier and its doc comments.
- Settle assertions and materialized views as above.
- Update the kinds table in `docs/cadre/control-schema.md` and, if a limit remains, `docs/cadre/extensions.md`.
- Lint, build, tests.
