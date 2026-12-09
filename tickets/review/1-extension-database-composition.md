description: Review the plumbing that lets a party keep its own private set of tables on the machines it already owns, as a second database riding the connection those machines already share.
architecture: docs/cadre/control-replication.md
files: packages/quereus-plugin-sereus/src/compose-extension.ts (new), packages/quereus-plugin-sereus/src/schema-version-guard.ts (new), packages/quereus-plugin-sereus/src/extension-schema-version.ts (new), packages/quereus-plugin-sereus/src/optimystic-plugin.ts (new, extracted), packages/quereus-plugin-sereus/src/party-id-function.ts (new, moved), packages/quereus-plugin-sereus/src/types.ts, packages/quereus-plugin-sereus/src/index.ts, packages/quereus-plugin-sereus/src/compose-strand.ts, packages/quereus-plugin-sereus/src/connect-browser.ts, packages/cadre-core/src/extension-id.ts (new), packages/cadre-core/src/control-schema-version.ts, packages/cadre-core/src/control-database.ts, packages/cadre-core/src/index.ts, packages/cadre-core/test/extension-database.spec.ts (new), packages/cadre-core/test/control-schema-versions.spec.ts
difficulty: hard
----

# Read this first: NO TEST WAS RUN

`yarn lint` is clean, both touched packages build, and `yarn workspace @serfab/cadre-core typecheck` (which covers `test/` as well as `src/`) passes. **Not one test executed, including the new spec.** The stale-build guard refuses every suite that would exercise this work:

```
Error: Stale build detected: these tests run real compiled output.
  - @quereus/quereus: dist is stale — src was edited after the last build.
```

`../quereus` was being edited throughout this pass by another project's agent: its `packages/quereus/dist` was last built at 11:20 on 2026-12-09, while `packages/quereus/src` kept moving (16:04, then 16:18), and the checkout sat at `a2f7e7913` with `packages/quereus/src/runtime/emit/merge-join.ts`, two docs and a new spec uncommitted. `tickets/rules/sibling-repos.md` forbids building a sibling from here, and the guard has no escape hatch, so the pass could not run its own validation. The only src file newer than that dist is the one uncommitted `merge-join.ts`, which nothing in this ticket touches — so the dist is very likely a correct build of Quereus 6.1.1 as committed, and these tests would probably have passed — but that is a guess and it is being reported as one.

**First action of this review: re-check freshness and run the validation below.** Everything after this section is written as if the code works; treat it as unverified.

```
yarn workspace @serfab/cadre-core vitest run test/extension-database.spec.ts
yarn workspace @serfab/cadre-core vitest run test/control-schema-versions.spec.ts test/control-store-migration.spec.ts
yarn workspace @serfab/cadre-core test
yarn workspace @serfab/quereus-plugin-sereus test
yarn lint
```

The first command is the one that matters: `test/extension-database.spec.ts` is both the composition spec and the probe this ticket was gated on. The second is the behaviour-must-not-change check on the schema-version classifier that was split out. If `@quereus/quereus` is still stale, say so and stop rather than building it.

# What the probe answered, and what it did not

The implement ticket asked for a throwaway probe before any code was written. It could not run, so the questions were instead written as permanent assertions in `packages/cadre-core/test/extension-database.spec.ts` — the composition spec is the probe. **Nothing below has been observed; each item says what the spec asserts and what reading established.**

| Question | What the spec asserts | Status |
|---|---|---|
| Can a second optimystic plugin instance share the control node, repo, key network and storage? | An extension write and read, then a control-database read on the same node | asserted, never run |
| Do the two databases' collection ids collide? | `tree://default/notes/Note` against `tree://default/cadrecontrol/OwnerKey`, with `createEmptyCollections` as the proof those are the ids actually registered | asserted, never run |
| Does the offline queue work on a control-network database? | Solo arm only: the write settles rather than waiting for a cohort (`entries()` empty after `whenDrained()`) | asserted, never run; **two-machine arm not covered at all** |
| Can a queued write create a table's first collection? | **Not answered.** The design does not depend on it — collection genesis happens at install with a sibling reachable — so no case drives it | open |

The two-machine arm is the real gap: "a write journaled while a sibling is known and unreachable, then committed when it returns" needs two nodes and belongs in `integration-tests`. It is the arm that proves `allowSoloCommit: false` does what the design needs it to do. A reviewer should decide whether this ticket ships without it or whether that scenario is a `debt-` ticket. Upstream's own `OfflineQueueOptions.allowSoloCommit` doc says a genuinely alone node commits either way, which is why the solo arm cannot show the fork protection working.

Two facts the implement pass took from reading `../optimystic`, not from running anything, and which the review should re-derive if the spec misbehaves: the control network's peer-join block catch-up (`peer-join-backfill.ts`) enumerates the whole raw store with no collection, schema or database filter, so it carries an extension's blocks; and a machine that never opened an extension still stores its blocks and approves its commits, because its cluster-member check is per peer and nothing supplies Optimystic's SQL validator today (`blocked/decide-whether-cluster-members-revalidate-writes`).

# What was built

## `connectToExtension`, in `@serfab/quereus-plugin-sereus`

`compose-extension.ts` turns a Quereus `Database` into one control database extension, over the party's **control** node, repo and storage — all injected, never built here, which is what keeps an extension's blocks in the one raw store the control scope opened and therefore on exactly the machines the control database reaches. It is where all knowledge of the Optimystic plugin's option names lives for extensions, as `compose-strand.ts` is for strands.

Order of steps: check the schema text and the journal, register crypto, register the optimystic plugin (`cost_profile: 'localDisk'`, `enable_cache: true`, no `storageFactory`, no port, `offline` with `allowSoloCommit: false` and journal label `ext-<id>`), register `party_id()`, register the caller's reachability gate then the node, route the default vtab to optimystic, hydrate, `declare schema`, refuse an incompatible store, `apply schema`, **then** enter the offline queue and never leave it. Everything from the plugin registration on is inside one `try` that releases the plugin on any throw.

`shutdown()` releases the queue, then the transaction bridge, then the collection factory's `dispose` — never its `shutdown`, which would stop the party's control node.

## The extension id

`packages/cadre-core/src/extension-id.ts`: `isValidExtensionId`, `assertExtensionId`, `InvalidExtensionIdError`. `/^[a-z][a-z0-9]{1,30}$/` and not one of `cadrecontrol`, `strand`, `app`, `main`, `temp`, `default`, `committed`, `optimystic`, `sereus`, `ext`.

## The schema-version guard, generalized

`control-schema-version.ts` was split three ways. The schema-neutral machinery is `packages/quereus-plugin-sereus/src/schema-version-guard.ts` (`classifySchemaChange`, `pendingSchemaChanges`, `declaredSchemaVersion`, `declaredVersionTables`, `refuseIncompatibleStore`, `GuardedSchema`). The control arm stays in cadre-core with every word of its reasoning, its `ControlStoreIncompatibleError`, its three refusal messages and its `storageScope`. The extension arm is `extension-schema-version.ts`, with `ExtensionStoreIncompatibleError`, baseline version 1, and the tag `sereus.extensionSchemaVersion`, which exactly one declared table must carry with the version the connect was given.

# Where this deviates from the implement ticket, and why

Each of these is a judgement a reviewer should weigh, not an accident.

**The neutral guard and the extension arm live in `@serfab/quereus-plugin-sereus`, not cadre-core.** `connectToExtension` has to run the guard, and cadre-core depends on the plugin package rather than the other way round, so cadre-core is not reachable from the composition. cadre-core's `control-schema-version.ts` now imports the neutral module from the package.

**`registerPartyIdFunction` was moved, not duplicated.** Same dependency direction: the ticket offered "export the registration from cadre-core or duplicate the three lines here", and the first is impossible. It now lives in `party-id-function.ts` in the plugin package and is re-exported from `control-database.ts`, so the public surface and every spec import are unchanged and one SQL function has one definition.

**The step order is hydrate → declare → guard → apply, not hydrate → guard → declare → apply.** The ticket listed the guard before the declaration, which cannot work: the guard reads `db.declaredSchemaManager`, so the declaration has to have run. This is the order `ControlDatabase.loadSchema` already uses.

**`connectToExtension(db, options)` takes the `Database`, and the result carries it as `database`.** The ticket's interface listed `ExtensionConnection.database` without saying who makes the `Database`. Taking it matches `composeStrand`/`connectToStrand`, leaves an application room to register its own SQL functions before the extension's CHECKs are parsed, and keeps the ownership rule the rest of the package has: the caller closes `db`, and closes it *before* `shutdown()`. Carrying it on the result is what makes an `ExtensionConnection` a complete handle for the next layer. A reviewer may reasonably prefer the composition to own the `Database` and close it in `shutdown()`; that would remove one ordering rule the caller has to remember.

**`assertExtensionId` stayed in cadre-core, so `connectToExtension` does not validate the id.** The ticket puts the predicate in cadre-core and documents the option as "must already have passed `assertExtensionId`", so the composition only checks that the supplied schema declares the id it was given. The consequence: the "refused id" case is a cadre-core unit test over the predicate, not a composition case, and nothing enforces the precondition at the seam. `cadre-node-extensions` is where the assertion actually runs. If a reviewer wants the seam to enforce it, the predicate has to move down into the plugin package and be re-exported from cadre-core, the way `registerPartyIdFunction` now is.

**The reserved-name check is a plain set lookup, not a case-folded one.** The ticket says "compared case-insensitively"; the charset admits only lowercase, and `isValidExtensionId` tests the charset in the same conjunction, so `toLowerCase()` there could never change an answer. The set is written lowercase and the comment says why.

**`optimystic-plugin.ts` was extracted from `compose-strand.ts`.** The `CollectionFactory` / `OptimysticPluginResult` shims over the published plugin signature, `applyRegistrations` and `releaseOptimysticPlugin` are now shared by both compositions instead of copied. `connect-browser.ts` and `app-schema-deferral.spec.ts` import `applyRegistrations` from the new module. `composeStrand`'s behaviour is unchanged — the moved code is byte-identical apart from two comments that now cover the extension case too. **This is the change most likely to have broken something silently, and no strand test has run.**

**`declaredSchemaVersion(db)` in cadre-core is now `declaredControlSchemaVersion(db)`.** Two functions of that name reachable in one package, with different arities, was worse than a two-line spec edit. `control-schema-versions.spec.ts` was updated.

# Tests added, and what each verifies

`packages/cadre-core/test/extension-database.spec.ts` — the only new spec. Five cases, each justified by something nothing else in the suite shows:

- **"writes and reads its own tables beside the control database, under collection ids that cannot collide with it"** — the probe. A founded party, an extension connected on its control node, `createEmptyCollections`, an insert, a drain, a read, then a control-database read. Verifies two plugin instances on one node, the collection id shape the reserved-name list rests on, and the solo offline-queue arm.
- **"hydrates a warm reconnect rather than re-applying its schema, and still holds its rows"** — a second `connectToExtension` with a fresh `Database` over the same storage. `diff schema notes` must be empty, which it would not be if the hydrate had not run; the row must still be there.
- **"refuses a schema text that is not exactly this extension's declaration"** — one case table: another schema name, two declarations, declaration plus apply, a statement that declares nothing.
- **"refuses a declaration that does not say it is the version the connect was given"** — one case table over the three `ExtensionSchemaVersionError` faults: `untagged`, `ambiguous`, `mismatch`.
- **"is 2-31 lowercase alphanumerics starting with a letter, and not a reserved name"** — one case table over `isValidExtensionId` / `assertExtensionId`: length, charset and every reserved name.

Nothing was added for the `MemoryKVStore` journal refusal (the plugin's own refusal is what makes it true; the throw is by inspection), for the `newer-release` / `before-migrations` store reasons (the shared guard is unchanged and `control-store-migration.spec.ts` covers that logic through the control arm), or for the registration and export wiring.

Only the two network cases pay for a party's founding: the two refusal cases start a control database but skip `ensureOwnerKey`, because they never read it. Each step that can hang rather than fail is wrapped in `scopedWithin`, so a queue that decides to hold a write for a cohort fails with `extension-database control op whenDrained timed out` instead of stalling.

# Tripwires parked

- `compose-extension.ts`, at the `apply schema` call — `NOTE:` an apply refused by queued offline transactions (`QueuedEntriesBlockSchemaChangeError`) fails the connect, so an extension whose schema **changed** while writes were still queued cannot open until the queue drains. Unreachable on a first version; `composeStrand`'s step 7 (`applyAppSchemaOrDefer`) is the machinery to copy if a released extension ever ships a version that changes how a table's rows are stored.
- `compose-extension.ts`, on `connectToExtension`'s doc comment — `NOTE:` this layer builds whatever it is asked for, including a second connection for an id already connected on the same node. One instance per id is `cadre-node-extensions`' rule.

# What review should look at hardest

Beyond running the suite:

- **The extracted `optimystic-plugin.ts`.** Diff it against the deleted block in `compose-strand.ts` and satisfy yourself that `releaseOptimysticPlugin`'s order and its reasoning survived intact. A strand regression here would be silent until an e2e run.
- **Whether the two-machine offline arm has to be in this ticket.** It is the only evidence that `allowSoloCommit: false` protects a control-network collection from forking, and it is absent.
- **Whether the caller or the composition should own the extension's `Database`** — see the deviation above. It decides whether `cadre-node-extensions` has to remember a close-then-shutdown order.
- **The `connectToExtension` id precondition.** Nothing at that seam enforces `assertExtensionId`, and an invalid id would become a Quereus schema name, a collection id segment and a journal label before anything complained.
- **`declaredVersionTables` reads a version tag of 0 as "no tag"** (0 is the module's "no version recorded" throughout, inherited from the control arm). A connect given `schemaVersion: 0` against a declaration tagged 0 is therefore refused as `untagged` rather than passing or reporting a mismatch. Every bad combination is still refused; only that one message misleads. No build declares version 0, and the baseline is 1.

# No docs were touched

`docs/cadre/extensions.md` is `cadre-node-extensions`' to write, and this ticket added no mechanism that an existing doc owns: `docs/cadre/control-schema.md` → "Schema versions and migrations" still describes the control schema's version rule correctly, and the extension arm follows it rather than changing it. If review disagrees, the owning doc is `docs/cadre/control-replication.md`.
