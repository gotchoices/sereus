description: A person running a headless Sereus machine can now list extra packages in its configuration file; the machine loads them at start, checks their settings strictly, refuses to start if one cannot be run, and reports in its status whether each one is doing anything.
architecture: docs/cadre/node.md#configuration
files: packages/cadre-cli/src/extensions/load-extensions.ts (new — the repository's one runtime `import()`), packages/cadre-cli/src/config/types.ts (`ExtensionConfig`, `CliConfig.extensions`, `ResolvedConfig.configFile`), packages/cadre-cli/src/config/schema.ts (`extensionOptions`, the entry table), packages/cadre-cli/src/config/loader.ts (`configFile`), packages/cadre-cli/src/commands/start.ts (the load, the health supplier), packages/cadre-cli/src/commands/start-node.ts (`NodeProcessResources`, `buildNodeConfig`), packages/cadre-cli/src/server/health.ts (`HealthServerOptions.extensions`, `HealthStatus.node.extensions`), packages/config-check/src/validate.ts (`checkValue`, `configSource`), packages/config-check/src/index.ts, packages/config-check/README.md, packages/cadre-cli/test/extensions-config.spec.ts (new), packages/cadre-cli/test/fixtures/extensions/ (new, 4 fixture modules), packages/cadre-cli/test/status.spec.ts, packages/cadre-cli/README.md, packages/cadre-cli/example.cadre.yaml, docs/cadre/extensions.md
difficulty: medium
----

# `cadre start` loads the extension packages its config names

Second of three tickets letting an operator add packages to an always-on machine. `node-extension-host` built the host interface and the supervisor in cadre-core; this is cadre-cli's half.

## What landed

**The config key.** `CliConfig.extensions` is a list of `{ module, options? }` (`ExtensionConfig` in `config/types.ts`). `module` is required and non-blank; `options` is checked only for being a mapping, with `nullIsAbsent` so `options:` with its children commented out means no settings. Absent and empty mean the same thing — no packages, nothing imported. No `CADRE_*` variable, deliberately.

**The loader.** `extensions/load-extensions.ts` holds the repository's one runtime `import()`, with the justification in its own module comment. Per entry: resolve (a relative or absolute `module` against the config file's directory, as a `file:` URL since a bare `C:\…` is not an import specifier; a package name left to Node), import, read `default` when present else the namespace, check the three members, check `hostApiVersion`, then run the package's own `checkOptions` over `options ?? {}`. Then one duplicate-extension-id pass over what loaded. Every problem is collected into one `Error`, each line in `@serfab/config-check`'s format.

**`checkValue` in config-check.** The seam for the second pass: one value, checked at the key path it sits at, in `validateTree`'s message format. It also gained `configSource(configPath)` — see the deviations.

**The start.** `start.ts` imports the modules after the owner key and before `openNodeStorage`, so a load failure stops the start before a store is opened or a port bound, and the same module objects are reused by the in-process restart into a claimed party (they travel in a new `NodeProcessResources` alongside the storage handle).

**The status.** `/status`'s `node.extensions` carries `CadreNode.extensionStatus()` through a `HealthServerOptions.extensions` supplier that reads the current node, so it follows the claim restart. A health server built without the supplier — the removed-node start — answers `[]`.

## How to exercise it by hand

The fixtures under `packages/cadre-cli/test/fixtures/extensions/` are loadable packages. From a scratch directory with a `cadre.yaml` whose `extensions` names one by absolute path (`.js` for a real node; the fixtures are `.ts` and only load under vitest), `cadre start` prints `✓ Loaded extension package …` and `GET /status` shows the package `idle` with the reason that the party has not installed its extension — which is the question the status exists to answer. Break the entry five ways (misspell the module, remove a required option, name the same module twice, point at a module missing `start`, raise its `hostApiVersion`) and the start should fail before any port is bound, with every problem in one message.

## Tests, and what each pins

All in `packages/cadre-cli/test/extensions-config.spec.ts` (14 cases from 7 blocks). None starts a package: activation is `node-extension-host.spec.ts`'s.

| Case | What it pins |
|---|---|
| Entry-shape table, 5 rows | Each entry rejection reaches the operator with the key path and the config file: not a list, no `module`, blank `module`, non-mapping `options`, a misspelled key in an entry |
| Empty list accepted | Absent and empty say the same thing: the validator takes it and the loader imports nothing |
| A module that does not resolve | The message says which KIND of specifier it was taken for and what the path resolved to — the half an operator cannot work out otherwise |
| A module missing `start` | The shape predicate names the member that was missing |
| A package one version ahead | Both numbers appear, so an operator knows it is the package and not the setting |
| Duplicate id, 2 rows | Two modules claiming one id name both; one module listed twice names it once |
| A `checkOptions` that refuses | The second pass reports at `extensions[0].options.topic`, naming the config file — the only reason `checkValue` exists |
| Both export forms accepted | `default` is read when present, else the namespace, and the checked options and the operator's own specifier reach the entry |

Nothing tests that the modules reach `buildNodeConfig` or that `/status` carries the array (glue a type holds; `status.spec.ts`'s envelope now carries `extensions: []`, which is a compile-time hold only).

## Deviations from the implement ticket — read these first

- **The README does not own the key; `docs/cadre/extensions.md` does.** `packages/cadre-cli/README.md` had **73 words** of its 6,000-word budget left (`backlog/debt-cadre-node-doc-at-its-word-budget`, fourth arm) and the ticket's README plan measured about **175**. Rather than delete 100 words of existing cadre-cli documentation — the exact failure that debt ticket exists to stop — the key is documented in full in a new `### Naming the packages in a machine's configuration` under the section that already owns the mechanism, and the README carries a 50-word pointer plus the limits item the ticket asked for. Defensible under AGENTS.md ("Docs own … config + defaults"), but it is the opposite of what the ticket said, and an operator reading only the published README must follow a link to use the key. Measured after: README **5,998**, extensions.md **4,735**. A new arm on that debt ticket records this.
- **config-check gained `configSource` as well as `checkValue`.** The loader reports four problems config-check never found, and spelling `` `Config ${file}: ` `` by hand in cadre-cli would be the second message format that package exists to prevent. Four lines, used by `sourceOf` too.
- **`ResolvedConfig` gained `configFile`** (the absolute path the values came from). A relative `module` needs the config file's directory, and `nodeStateDir` is only that directory by default. `loadExtensions` asserts it is absolute rather than reasoning about the unreachable case, as the ticket asked.
- **`buildClaimedNode` / `buildConfiguredNode` / `buildNodeConfig` take a `NodeProcessResources`** (`{ storage, extensions }`) in place of the bare storage handle, rather than gaining a sixth positional parameter. Its doc comment carries the reason the restart must reuse the array.
- **`extensions: { modules }` is passed unconditionally**, not gated on a non-empty list: cadre-core now owns that gate (its own review fixed `{ modules: [] }` building a host), and duplicating it here would be two places to keep agreeing.
- **`cadre status` does not print the list.** The ticket named `/status` as the surface and said nothing about the CLI command, so `status-query.ts` is untouched. If the reviewer thinks an operator running `cadre status` should see it, that is a small addition — but the cadre-cli README has 2 words of headroom to document it in.
- **`example.cadre.yaml` gained a commented block.** Not in the ticket; added because an operator who reads the example file and not the README would otherwise never learn the key exists.

## Known gaps and judgement calls

- **No test loads a package by NAME.** Only the path branch is exercised; the package-name branch is one `return` with no transformation, and testing it needs a `node_modules` fixture. Judged not worth it — say so if you disagree.
- **A bare package name is deliberately not resolved from the config file's directory.** Doing that means `createRequire(<config dir>).resolve(name)`, which resolves under the `require` condition and refuses an ESM-only package's `exports` map — the shape an extension package will usually have. The reason is a `NOTE:` at `resolveModule`, and the documented way to load a module from beside the config file is to name its entry file as a path.
- **Tripwire parked:** a `checkOptions` that *throws* rather than reporting reaches the operator as the package's own message, which names the key path and the file but not the module. `NOTE:` at `checkedOptions` in `load-extensions.ts`.
- **The fixtures are `.ts`,** so the spec's imports go through vitest's transform rather than a native `import()` of compiled JavaScript. That is what makes them typecheck against the host interface, but it means no test proves the production path imports a real `.js` package.
- **`yarn check:published` was not run.** It refuses a dirty tree and its own doc comment puts it at "the better part of an hour" — not agent-runnable. Checked by inspection instead: cadre-cli ships `src` and `dist` wholesale with only `.` and `./bin/cadre.js` in `exports`, so the new `extensions/` directory needs no exports entry, `dist/extensions/load-extensions.js` is produced and is reached through `dist/commands/start.js`, and `build-targets.spec.ts` passes.
- **config-check has no test suite** (no `test` script in its `package.json`), so `checkValue` is pinned only through cadre-cli's spec. The ticket's TODO asked for `yarn workspace @serfab/config-check test`, which does not exist.

## Validation

| Check | Result |
|---|---|
| `yarn lint` (includes `yarn check:docs`) | pass, 77 docs OK |
| `yarn workspace @serfab/config-check typecheck` + `build` | pass |
| `yarn workspace @serfab/cadre-cli typecheck` + `build` | pass |
| `yarn workspace @serfab/cadre-cli test` | 26 files, 317 pass, 1 skipped |
| `yarn workspace @serfab/cadre-provider test` (the other config-check consumer) | 32 files, 246 pass |
| `yarn workspace @serfab/cadre-provider typecheck` | pass |

The skipped test is the pre-existing Windows-conditional `it.skipIf` in `code.spec.ts`. No pre-existing failure surfaced, so `tickets/.pre-existing-error.md` was not written. cadre-core was not re-run: nothing here changes it, and its `extensions` config field was already exercised by `node-extension-host`.
