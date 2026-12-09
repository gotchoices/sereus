description: Built and reviewed the plumbing that lets a party keep its own private set of tables on the machines it already owns, as a second database riding the connection those machines already share.
architecture: docs/cadre/control-replication.md
files: packages/quereus-plugin-sereus/src/compose-extension.ts (new), packages/quereus-plugin-sereus/src/schema-version-guard.ts (new), packages/quereus-plugin-sereus/src/extension-schema-version.ts (new), packages/quereus-plugin-sereus/src/optimystic-plugin.ts (new, extracted), packages/quereus-plugin-sereus/src/party-id-function.ts (new, moved), packages/quereus-plugin-sereus/src/extension-id.ts (new, moved here by review), packages/quereus-plugin-sereus/src/types.ts, packages/quereus-plugin-sereus/src/index.ts, packages/quereus-plugin-sereus/src/compose-strand.ts, packages/quereus-plugin-sereus/src/connect-browser.ts, packages/cadre-core/src/control-schema-version.ts, packages/cadre-core/src/control-database.ts, packages/cadre-core/src/index.ts, packages/cadre-core/test/extension-database.spec.ts (new), packages/cadre-core/test/control-schema-versions.spec.ts, docs/cadre/control-schema.md
----

# What landed

`connectToExtension` in `@serfab/quereus-plugin-sereus` turns a bare Quereus `Database` into one **control database extension**: a party's own named, versioned set of tables, stored as Optimystic collections on the control network its machines already share. The libp2p node, its coordinated repo and its storage all belong to the party's control node and are injected, never built in the composition — that is what keeps an extension's blocks in the one raw store the control scope opened, and therefore on exactly the machines the control database reaches.

Implemented by `ticket(implement): extension-database-composition`. The parts:

- **`compose-extension.ts`** — the connect. Checks the id and the schema text, registers crypto and the Optimystic plugin (`cost_profile: 'localDisk'`, `enable_cache: true`, no `storageFactory`, no port, offline queue with `allowSoloCommit: false` and journal label `ext-<id>`), registers `party_id()` and the control node, routes the default vtab to optimystic, hydrates, declares the schema, refuses an incompatible store, applies, and only then enters the offline queue and never leaves it. Everything from the plugin registration on is inside one `try` that releases the plugin on any throw.
- **`extension-id.ts`** — `isValidExtensionId` / `assertExtensionId` / `InvalidExtensionIdError`. `/^[a-z][a-z0-9]{1,30}$/`, and not one of `cadrecontrol`, `strand`, `app`, `main`, `temp`, `default`, `committed`, `optimystic`, `sereus`, `ext`.
- **`schema-version-guard.ts`** — the schema-neutral half of the old `control-schema-version.ts`: the change classifier, the pending-DDL listing, and the warm-store refusal. Both guarded schemas now share it. The control arm stays in cadre-core with its own error and messages; the extension arm is `extension-schema-version.ts`, baseline version 1, tag `sereus.extensionSchemaVersion`, which exactly one declared table must carry with the version the connect was given.
- **`optimystic-plugin.ts`** — the shims over the published plugin signature, `applyRegistrations` and `releaseOptimysticPlugin`, extracted out of `compose-strand.ts` so the two compositions share one copy.
- **`party-id-function.ts`** — `registerPartyIdFunction` moved out of cadre-core (cadre-core depends on the plugin package, not the reverse) and re-exported from `control-database.ts`, so one SQL function has one definition.

# Review findings

The implement handoff arrived with **no test having been run**: the stale-build guard refused every suite because `../quereus`'s `dist` trailed its `src` while another project's agent was editing it. The first action of this pass was to re-check freshness; the sibling rebuilt at 16:32 and the whole validation below then ran. Everything the handoff reported as a guess is now measured.

## Checked and clean

- **The extracted `optimystic-plugin.ts`.** Diffed line by line against the block deleted from `compose-strand.ts`: byte-identical apart from two comments widened to cover the extension case, and `releaseOptimysticPlugin`'s order and its reasoning are intact. The whole `@serfab/quereus-plugin-sereus` suite (16 files, 153 passed, 1 todo) confirms it — that suite is where the strand compositions and the browser connect live.
- **Step order against `ControlDatabase.initialize`.** The extension registers the same plugins in the same order on the same node, and the hydrate→declare→guard→apply sequence is the one `ControlDatabase.loadSchema` already uses. The handoff's deviation from the implement ticket's listed order is correct: the guard reads `db.declaredSchemaManager`, so the declaration has to have run first.
- **Case handling throughout the guard.** Traced `getDeclaredSchema`, `SchemaManager.getSchema` and `getTable` in `../quereus`: all three lowercase their key, so the lowercased table name `soleVersionTable` returns resolves against both the declaration and the hydrated catalog. No defect here.
- **`blob_paths` left unset for an extension.** Correct, not an omission: that option configures the blob service of every transactor but `network`, and an extension is always `network`, whose service is the registered node's own. `applyRegistrations` does register the plugin's `types`, so an extension may declare a `blobref` column.
- **Not registering in `offlineControllers`.** Correct: that WeakMap is how Sereus's own strand writers find a queue from a bare `Database`, and both its users are strand-specific. An extension's consumer holds `connection.offline`.
- **Resource release.** `shutdown()` calls `dispose` and never `shutdown` on the collection factory, so the party's control node survives. The failed-connect path releases through the same function. Both match `composeStrand`.

## Fixed in this pass

**The declaration's schema name was compared case-insensitively, which admits a silent split of an extension's storage.** `refuseForeignSchemaText` accepted `declare schema Notes { … }` for extension id `notes`, on the reasoning that Quereus resolves a schema name without regard to case. That is true of Quereus and false of storage: the Optimystic vtab files each table at `default/<schemaName>/<table>` using the catalog's own spelling, and compares collection ids as exact strings. Two machines of one party whose app builds spelled the id differently would have written one extension into two unrelated collection trees, with nothing reporting a difference. The compare is now exact — an id is lowercase-only, so demanding the declaration spell it costs an application nothing — and the existing refusal case table gained one arm for it.

**The reserved-name list rested on a wrong collection id, and so did the spec's own proof of it.** Three comments and an error message said the control database's collections are `default/cadrecontrol/<Table>`. They are `default/CadreControl/<Table>`: `CONTROL_SCHEMA_NAME` is `'CadreControl'` and `defaultCollectionUri` preserves casing. The spec asserted the lowercase form, and that assertion is what surfaced it on the first run. So reserving `cadrecontrol` was not, as written, what keeps an extension off the party's control collections — nothing can reach them, because an extension id is lowercase and now exactly spelled. The name is still reserved, for the honest reason: one character of casing is too thin a margin to rely on when nothing promises the control schema keeps its spelling and a store that ever keyed a collection id case-insensitively would make the two one collection. Corrected in `extension-id.ts`, in the spec's file comment and in the assertion.

**Nothing at the `connectToExtension` seam enforced the id rule.** The handoff named this as the thing review should look at hardest, and it is a real gap rather than a conditional one: `connectToExtension` is a published export, and an invalid id becomes a Quereus schema name, a collection id segment and a journal label before anything complains. Resolved at the highest rung that applies rather than by filing a ticket for the instance — `extension-id.ts` moved into `@serfab/quereus-plugin-sereus`, beside the composition, and `connectToExtension` now calls `assertExtensionId` first. cadre-core re-exports all three names from its index, so its public surface is unchanged. This is the same move, for the same dependency-direction reason, that the implement pass already made for `registerPartyIdFunction`.

**The extension's queue exposed `enter` and `exit`.** `ExtensionConnection.offline` was typed `StrandOfflineController`, so an application could leave a queue the composition's own comment calls load-bearing with "deliberately no way to turn it off", and `cadre-node-extensions` states as "the mode cannot be turned off". Narrowed to a new `ExtensionOfflineController = Omit<StrandOfflineController, 'enter' | 'exit'>`, which says the invariant where the next layer reads it.

**`docs/cadre/control-schema.md` named a symbol that no longer exists.** Its "What a new version may change" section cited `classifyControlSchemaChange` in `control-schema-version.ts`; the classifier is now `classifySchemaChange` in `schema-version-guard.ts`, shared with extensions. Corrected. The handoff's claim that no doc needed touching was wrong about this one line; it was right about the rest — `docs/cadre/extensions.md` is `cadre-node-extensions`' to write, and the extension arm follows the existing version rule rather than changing it.

## Weighed and left alone

- **The two-machine offline arm.** The handoff asked whether this ticket may ship without it. It may: `edge-node-extensions` already owns exactly that scenario — a row "written on A while it is alone, then converging to B once a sibling is reachable… assert that the write is acknowledged with no sibling connected and that nothing committed, then connect and assert the row arrives at B. This is the one that proves the queue", plus a restart arm. Filing a `debt-` ticket would duplicate a scenario already specified two tickets downstream. The solo arm here is all this layer can show, and its comment says so.
- **Who owns the extension's `Database`.** Left with the caller, as `connectToStrand` has it. The ownership rule (close `db` before `shutdown()`) is the package's existing convention, stated on both the option type and the connect, and moving it would make the two compositions disagree for one fewer sentence of documentation.
- **`declaredVersionTables` reads a version tag of 0 as "no tag".** A connect given `schemaVersion: 0` against a declaration tagged 0 is refused as `untagged` rather than as a mismatch. Every bad combination is still refused and only that one message misleads; no build declares version 0 and the baseline is 1. Already documented at the site, in that function's own comment — nothing added, because a second note would say the same thing twice.
- **`classifySchemaChange` is exported and unused inside this repository.** Deliberate, and the export comment says why: an extension author runs it over consecutive versions of their own schema as the edit-time check, the way `control-schema-versions.spec.ts` does for the control schema.

## Tests

The implementer's five cases were read as code under review. All five pay for themselves and none was cut: each pins something nothing else in the suite shows — two plugin instances on one node, the collection id shape, the solo queue arm, the warm hydrate, and the two refusal paths. One case was **added**, for the defect found above (a declaration spelling the id in another case), as an arm of the existing table, so it costs no extra party founding.

No tripwire was parked: the two the implement pass left in `compose-extension.ts` (an apply refused by queued transactions, and a second connection for an already-connected id) are both still accurate, and this pass found no new conditional concern that is not already a comment at its site.

## Validation

Everything below ran on this tree, with `@quereus/quereus` freshly built by its own checkout:

- `yarn workspace @serfab/cadre-core vitest run test/extension-database.spec.ts` — 5 passed (the composition spec, including the added case).
- `yarn workspace @serfab/cadre-core vitest run test/control-schema-versions.spec.ts test/control-store-migration.spec.ts` — 10 passed: the behaviour-must-not-change check on the split-out classifier.
- `yarn workspace @serfab/cadre-core test` — 215 files, 2,859 passed, 1 skipped, 0 failed.
- `yarn workspace @serfab/quereus-plugin-sereus test` — 16 files, 153 passed, 1 todo, 0 failed.
- `yarn lint` — clean, including `check:docs` over 76 Markdown files.
- Both touched packages build; both typecheck (cadre-core's covers `test/` as well as `src/`).

No pre-existing failure surfaced, so `tickets/.pre-existing-error.md` was not written.

## Follow-on tickets

None filed. Every finding either resolved inline or is already owned by a ticket further down this chain (`control-extension-row`, `cadre-node-extensions`, `edge-node-extensions`, `extension-move-between-cadres`, `node-extension-host`, `cadre-cli-loads-extensions`, `cadre-host-enables-extension-packages`). Two one-line corrections were made to `implement/3-cadre-node-extensions.md` so its `files:` list points at `extension-id.ts`'s new home and its `ExtensionHandle.offline` names the narrowed queue type.
