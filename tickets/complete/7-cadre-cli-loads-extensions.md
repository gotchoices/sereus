description: A person running a headless Sereus machine can now list extra packages in its configuration file; the machine loads them at start, checks their settings strictly, refuses to start if one cannot be run, and reports in its status whether each one is doing anything.
architecture: docs/cadre/node.md#configuration
files: packages/cadre-cli/src/extensions/load-extensions.ts (new — the repository's one runtime `import()`), packages/cadre-cli/src/config/types.ts (`ExtensionConfig`, `CliConfig.extensions`, `ResolvedConfig.configFile`), packages/cadre-cli/src/config/schema.ts (`extensionOptions`, the entry table), packages/cadre-cli/src/config/loader.ts (`configFile`), packages/cadre-cli/src/commands/start.ts (the load, the health supplier), packages/cadre-cli/src/commands/start-node.ts (`NodeProcessResources`, `buildNodeConfig`), packages/cadre-cli/src/commands/node-session.ts (the one-shot config's comment), packages/cadre-cli/src/server/health.ts (`HealthServerOptions.extensions`, `HealthStatus.node.extensions`), packages/config-check/src/validate.ts (`checkValue`, `configSource`), packages/config-check/src/index.ts, packages/config-check/README.md, packages/cadre-cli/test/extensions-config.spec.ts (new), packages/cadre-cli/test/fixtures/extensions/ (new, 4 fixture modules), packages/cadre-cli/test/status.spec.ts, packages/cadre-cli/README.md, packages/cadre-cli/example.cadre.yaml, docs/cadre/extensions.md
difficulty: medium
----

# `cadre start` loads the extension packages its config names

Implemented in `ticket(implement): cadre-cli-loads-extensions`; reviewed here. Second of three tickets letting an operator add packages to an always-on machine — `node-extension-host` built the host interface and the supervisor in cadre-core, and `cadre-host-enables-extension-packages` is the third.

## What shipped

**The config key.** `CliConfig.extensions` is a list of `{ module, options? }` (`ExtensionConfig` in `config/types.ts`). `module` is required and non-blank; `options` is checked only for being a mapping, with `nullIsAbsent` so `options:` with its children commented out means no settings. Absent and empty mean the same thing — no packages, nothing imported. No `CADRE_*` variable, deliberately: a container that could name a package through a variable still could not have the module in its image.

**The loader.** `extensions/load-extensions.ts` holds the repository's one runtime `import()`, with the justification in its own module comment. Per entry: resolve (a relative or absolute `module` against the config file's directory, as a `file:` URL, since a bare `C:\…` is not an import specifier; a package name left to Node), import, check the exported shape, check `hostApiVersion`, check the extension id, then run the package's own `checkOptions` over `options ?? {}`. Then one duplicate-extension-id pass over what loaded. Every problem is collected into one `Error`, each line in `@serfab/config-check`'s format, so an operator with two bad entries fixes both before restarting.

**`checkValue` in config-check.** The seam for the second pass: one value, checked at the key path it sits at, in `validateTree`'s message format. `configSource(configPath)` came with it, so a program reporting a problem config-check did not find writes the one `Config <path>: ` prefix rather than a second format that happens to match.

**The start.** `start.ts` imports the modules after the owner key and before `openNodeStorage`, so a load failure stops the start before a store is opened or a port bound, and the same module objects are reused by the in-process restart into a claimed party (they travel in a new `NodeProcessResources` alongside the storage handle). The line printed for each one names the module and the extension id it claims.

**The status.** `/status`'s `node.extensions` carries `CadreNode.extensionStatus()` through a `HealthServerOptions.extensions` supplier that reads the current node, so it follows the claim restart. A health server built without the supplier — the start of a node removed from its cadre, which loads no packages at all — answers `[]`.

## Review findings

The implement diff was read first, then the handoff. Checked: every branch of the loader, by hand against real compiled output as well as through the spec; the two-pass validation seam and `checkValue`'s divergence from `validateTree`; the ordering of the load against the owner key, the storage open and the port binds; the removed-node start, which returns before the load; the claim-restart path and what it reuses; the `/status` supplier's lifetime against the node variable it closes over; what cadre-core's `NodeExtensionHost` constructor re-checks and what it does not; the one-shot command path, which takes no packages; every other producer and consumer of `HealthStatus` and `ResolvedConfig` in the repository; cross-platform specifier handling; the new tests against this repository's stated bar; and every doc the change touched.

**Fixed in this pass (minor).**

- **An extension id cadre-core cannot use escaped the loader's report.** `shapeProblem` (was `missingMember`) checked that `definition.id` was a string, nothing more. A package declaring, say, `Bad-Id` therefore passed the loader and was refused later by `NodeExtensionHost`'s constructor inside `new CadreNode()` — after the node's stores were opened, with an error naming the id but not the entry or the config file it came from. The loader already front-runs the other two checks that constructor makes (`hostApiVersion`, duplicate ids) precisely so the message names the entry; leaving one of the three behind was the inconsistency. `assertExtensionId` is now called beside the version check and its message relabelled with the entry, so the rule stays owned by the package that defines it rather than being restated. Verified by hand against `dist`: `extensions[0].module './bad-id.mjs' cannot be used: Extension id "Bad-Id" cannot be used: …`.
- **A package exporting `checkOptions` or `stop` as something other than a function was not refused.** `checkOptions: 42` reached `checkValue`, which called it and produced `checker is not a function` — a start failure naming neither the module nor the entry; a non-function `stop` would have surfaced only while the node was already shutting down, where nothing can be done about it. Both are now members `shapeProblem` checks. Verified by hand: `… is not an extension package: its checkOptions is not a function`.
- **`requireConfigDirectory` returned the config FILE, not a directory.** Renamed `requireAbsoluteConfigFile`.
- **The cadre-cli README claimed `extensions` is "the one key with no variable".** It is not: `strandReactivity` has no `CADRE_*` variable either (`config/env.ts`). Reworded to "deliberately has no variable", which is the point the sentence was making and three words shorter — the file measures **5,995** of 6,000 now.
- **`oneShotNodeConfig`'s comment lists what `cadre start`'s config has that a one-shot command's does not, and had not gained extension packages.** A one-shot `cadre strand` or `cadre validation-key` correctly loads none; the comment now says so.
- **Four of the five entry-shape test rows restated config-check's own behaviour.** `config-validation.spec.ts`'s header states this repository's rule for exactly this: "Per-field type checks are not tested: the field tables are compile-checked against the config type and the checkers are one-liners" — and it already pins the did-you-mean suggestion. The rows for `arrayOf`, `objectOf`'s `required` and `nonEmptyString`, and the misspelled key, are cut; the `options` row stays, because `extensionOptions` is the one checker hand-written for this key. The block no longer needs the filesystem either: it validates a tree through `validateConfig`, as `push-config.spec.ts` does, so the per-case `mkdtemp`/`rmSync` harness duplicated from `config-validation.spec.ts` is gone. 313 tests where there were 317.

**Found and deliberately not actioned, with the reason.**

- **The loader duplicates two checks `NodeExtensionHost`'s constructor also makes** (`hostApiVersion`, duplicate extension ids), and now a third. Not collapsed into a shared validator: cadre-core throws one error at a time with no configuration context, while the loader's whole job is to collect every problem and name the entry and the file. A shared "what makes a module unusable" seam would have to return problems rather than throw, which is a change to cadre-core's constructor contract for no operator-visible gain. The cadre-host ticket adds no fourth site — a hosted node is a cadre-cli process reading a generated config file, so this loader is still the only loader.
- **No test loads a package by NAME, and none is added.** The package-name branch of `resolveModule` is one `return` with no transformation, and exercising it needs a `node_modules` fixture. The handoff asked for a view: agreed, not worth it.
- **No test covers the two checks added above.** Both are one-line predicates in a predicate the `missing start` case already pins, and the id check is a catch-and-relabel around `assertExtensionId`, whose rule is tested where it lives. Each was exercised by hand against compiled output instead — which also closes the handoff's noted gap that no test proves the production path imports a real `.js` package through a native `import()`. It does.
- **`cadre status` does not print the list, and should not.** The handoff asked. `status-query.ts` deliberately projects a small summary of `/status` rather than passing it through, `docs/cadre/extensions.md` names `GET /status` as the surface, and the README has five words of headroom. Recorded in that document instead: the "where to read what each package is doing" paragraph now says the endpoint is the only place it is reported.
- **A package exporting the host interface as named exports AND an unrelated `default` is refused.** `default` wins when present, as the module comment says, so such a package reports a missing `hostApiVersion`. Left alone: the host contract is that the module IS the extension package, the rule is documented at the site, and the operator gets a clear refusal rather than a wrong load.
- **config-check has no test suite** (no `test` script in its `package.json`), so `checkValue` is pinned only through cadre-cli's spec. Pre-existing, outside this diff, and the package's checkers are exercised through three consumers' suites. Not filed.
- **No `.release-notes.pending.md` entry.** Neither this ticket nor `node-extension-host` wrote one, and one written now would describe half a capability. Added to `cadre-host-enables-extension-packages`'s Docs list instead, as the single note for the whole chain.

**Nothing was filed as a ticket**, and no tripwire was added beyond the two the implementer already placed (`resolveModule`'s package-name resolution, `checkedOptions`' throwing checker) — both re-read and both still accurate. Every finding above was either fixed here or is a decision whose reason is recorded where a future reader meets it. One interaction was carried forward instead: a relative or absolute `module` resolves against the config file that named it, which for a hosted node is the `cadre.json` cadre-host generates, not the `host.config.json` an admin typed the path into. That is a README sentence for `cadre-host-enables-extension-packages`, and an arm was added to that ticket; nothing in code changes.

## Deviations from the implement ticket, confirmed

Each of the implementer's seven stated deviations was checked and stands:

- **`docs/cadre/extensions.md` owns the key, not the README.** The README had 73 words of its 6,000-word budget and the planned section measured about 175. Documenting the key in the document that already owns the mechanism, with a 50-word pointer from the README, is right under this repository's "docs own config + defaults" rule, and far better than deleting 100 words of existing cadre-cli documentation — which is the failure `backlog/debt-cadre-node-doc-at-its-word-budget` exists to stop. A new arm on that ticket records it. extensions.md is at **4,763** of 6,000 after this review's edits.
- **config-check gained `configSource` alongside `checkValue`**, used by `sourceOf` too: four lines that stop a second message format existing.
- **`ResolvedConfig.configFile`**, because a relative `module` needs the config file's directory and `nodeStateDir` is only that by default.
- **`NodeProcessResources`** in place of a sixth positional parameter on the three node builders.
- **`extensions: { modules }` passed unconditionally**, with cadre-core owning the empty-list gate (`cadre-node.ts` builds no host for an empty list) rather than two places agreeing.
- **`example.cadre.yaml` gained a commented block.** Not in the ticket, and right: the operator who reads the example file and not the README would otherwise never learn the key exists.
- **The fixtures are `.ts`**, which is what makes them typecheck against the host interface.

`yarn check:published` was not run in this pass either: it refuses a dirty tree and its own doc comment puts it near an hour, so it is not agent-runnable. The implementer's reasoning by inspection was re-checked — cadre-cli ships `src` and `dist` wholesale with only `.` and `./bin/cadre.js` in `exports`, so `extensions/` needs no entry — and `build-targets.spec.ts` passes.

## Validation

| Check | Result |
|---|---|
| `yarn lint` (includes `yarn check:docs`) | pass, 77 docs OK |
| `yarn typecheck` (every workspace, plus the three coverage gates) | pass |
| `yarn workspace @serfab/cadre-cli test` | 26 files, 313 pass, 1 skipped |
| `yarn workspace @serfab/cadre-provider test` (the other config-check consumer) | 32 files, 246 pass |
| The loader's branches against compiled `dist`, by hand | a bad id, a non-function `checkOptions` and an unresolvable path each refused, naming the entry and the file |

The skipped test is the pre-existing Windows-conditional `it.skipIf` in `code.spec.ts`. No pre-existing failure surfaced, so `tickets/.pre-existing-error.md` was not written.
