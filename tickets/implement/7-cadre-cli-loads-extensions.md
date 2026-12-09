description: Let the person running a headless Sereus machine list extra packages in its configuration file, so the machine loads them at start, checks their settings strictly, and reports in its status whether each one is doing anything.
prereq: node-extension-host
architecture: docs/cadre/node.md#configuration
files: packages/cadre-cli/src/config/types.ts (`CliConfig.extensions`, `ResolvedConfig`), packages/cadre-cli/src/config/schema.ts (the entry field table), packages/cadre-cli/src/config/env.ts (`ENV_MAPPINGS` — deliberately unchanged, see "No environment variable"), packages/cadre-cli/src/extensions/load-extensions.ts (new), packages/cadre-cli/src/commands/start-node.ts (`buildNodeConfig`), packages/cadre-cli/src/commands/start.ts (where the modules are loaded), packages/cadre-cli/src/server/health.ts (`HealthServerOptions`, `HealthStatus`), packages/config-check/src/validate.ts (`checkValue`, new), packages/config-check/src/index.ts, packages/cadre-cli/test/extensions-config.spec.ts (new), packages/cadre-cli/test/fixtures/extensions/ (new), packages/cadre-cli/README.md
difficulty: medium
----

# `cadre start` loads the extension packages its config names

Second of three tickets that let an operator add packages to an always-on machine. `node-extension-host` built the interface and the supervisor in cadre-core. This ticket is cadre-cli's half: the config key, the strict check over it, the one dynamic import in the repository, and the status surface.

## The config key

```yaml
extensions:
  - module: "@example/sereus-notifier"
    options:
      server: "https://ntfy.sh"
      topic: "home-5f2a"
  - module: "/opt/sereus/my-extension/index.js"
```

`extensions` is a list. Each entry names a `module` — anything Node's resolver accepts from the config file's own directory, so both a package name and a path work — and may carry `options`, a mapping the package itself owns.

Absent or empty means no packages, which is every existing deployment. Nothing is saved with the start and nothing is persisted: the list is config, read fresh on every start, like `roles` or `strandFilter`.

### Two validation passes, because only one of them can run before the import

`validateConfig` runs on the merged tree before anything is imported, so it can only check the *entry* shape: `module` is required and a non-empty string; `options`, when present, is a plain mapping; the list itself is a list. That is the pass that reports every problem in the file at once, which is what the whole validator exists for.

A package's own option shape can only be checked once the package is loaded. So the loader runs a second pass per entry: when the module exports `checkOptions`, run it over that entry's `options` and report a problem at `extensions[<i>].options.<key>`, naming the config file exactly as the first pass does. A module with no `checkOptions` gets its options through unchecked — its author's choice, and the doc says so.

**`@serfab/config-check` gains the seam for that second pass**, rather than cadre-cli building a `ValidationContext` by hand. `validateTree` cannot serve it: it insists the value it is handed is a mapping at the root and it reports paths from `''`, so an options problem would read `server` instead of `extensions[1].options.server`. Add:

```ts
export interface CheckValueOptions extends ValidateOptions {
	/** The path the checked value sits at, so problems read `extensions[1].options.<key>`. */
	keyPath: string;
}

/** Check one value with `checker` at `keyPath`, throwing one `Error` listing every problem. */
export function checkValue<T>(value: unknown, checker: Checker<T>, options: CheckValueOptions): T;
```

It shares `sourceOf` and the one-problem-per-line message format with `validateTree`, so both passes read the same to an operator. Nothing else in the repository needs it yet; it is here because the alternative is cadre-cli reaching into config-check's internals, and a second message format is the thing config-check exists to prevent.

### What fails the start

All four of these are configuration errors and fail `cadre start` with a message naming the module, for the reason `node-extension-host` sets out — a package the operator asked for that the machine cannot run is not something to report in a status field and carry on from:

- the module does not resolve, or throws while being imported;
- it does not export the shape (`hostApiVersion`, `definition`, `start`);
- its `hostApiVersion` is not this release's `NODE_EXTENSION_API_VERSION`, with a message giving both numbers and saying the package was built for another release;
- two entries, or two modules, claim the same extension id — naming both module specifiers, since neither is obviously the wrong one.

Collect them the way the config validator does: one `Error` listing every problem, so an operator with two bad entries fixes both before restarting.

### The import

One `await import(entry.module)`, in `load-extensions.ts` and nowhere else. This is the project's sanctioned dynamic import (AGENTS.md → "No inline `import()` unless dynamically loading"); put the justification in the module's own doc comment so the next reader of the lint rule does not have to look it up. Resolve a relative or absolute `module` against the config file's directory before importing, so a path in the config means what an operator reading the file thinks it means, and say which it was in the error when resolution fails.

The module's export is read as `default` when present, else the namespace object itself, so both `export default` and a set of named exports work. Check the shape once, in one predicate, and report which member was missing.

### Where it happens in the start

`start.ts` loads the modules **before** the node is built, and passes them to `buildNodeConfig` as `extensions: { modules }`. Before, not after, because a load failure must stop the start before any store is opened or any port bound — the same position as the identity key load and the transport resolution.

A claimed node's in-process restart builds a second `CadreNode` from the same resolved config; the already-imported module objects are reused, and each node's host calls `start` on them again. That is why `node-extension-host` makes start → stop → start part of the module contract; nothing extra is needed here, but the restart path must pass the same `modules` array rather than re-importing.

## No environment variable

`ENV_MAPPINGS` is deliberately not extended, and `extensions` cannot be set from the environment. A variable would be the only way a container could ask for a package, and a container cannot have one: the module must be installed in the image. Offering `CADRE_EXTENSIONS` would accept a setting that resolves to nothing on exactly the deployment that needs it.

This is the shape of cadre-provider's gap too. Record it as a limit in the cadre-cli README: a provider-hosted node runs no extension packages, and would need the package baked into the image and a variable to name it. Do not build either here — cadre-provider is out of scope for this chain.

## The status surface

`/status`'s `node` object gains `extensions: NodeExtensionStatus[]`, straight from `CadreNode.extensionStatus()`. Wire it as a supplier on `HealthServerOptions` in the shape `claim`, `invitation` and `ownerGrant` already use, so a health server built without one answers an empty list rather than a missing key.

`[]` on a node with no packages configured and on a node with no node attached. A package the party has not installed shows `idle` with the reason, which is the question an operator actually asks: *I installed the package, why is nothing happening?*

No metrics counter. `/metrics` carries counts a scrape graphs over time, and "how many packages are active" is not one of them; an operator reads `/status`.

## Edge cases & interactions

- **`extensions:` present but empty.** No packages, no host, no behaviour change. Unlike `network.publicPorts`, empty and absent say the same thing here — there is no "restrict to nothing" meaning for a list of packages — so no cross-field rule is needed; say so in the type's comment, because the publicPorts precedent invites the opposite assumption.
- **`options` present with no `checkOptions`.** Passed through. The entry-shape pass has already refused a non-mapping.
- **A module that imports slowly or hangs.** The start waits. No timeout: a hanging import is a broken package the operator must fix, and a timeout would turn it into an intermittent start failure. Note it in the doc.
- **A module that throws at import time** (a side effect in its top level) is reported as a load failure with the described throw, not as a shape problem.
- **The same module listed twice** is the duplicate-id refusal, since both entries resolve to the same module object and so the same id. The message should name the duplicate module once rather than reading as two different packages.
- **A node started removed from its cadre** runs no node, so no package is activated and `/status` reports `[]`. By inspection of the removed-start path.
- **A relative `module` and a config supplied entirely through the environment.** `CADRE_CONFIG` always names a file, so the config file's directory always exists; a config read from a path the loader cannot resolve a relative module against is not reachable. Assert it with a clear throw rather than reasoning about it at runtime.
- **`yarn check:published`** must still pass: the new `extensions/` directory has to be in the package's build output and its exports, like every other `src` subdirectory. `build-targets.spec.ts` is the guard that notices.

## Tests

Two files, both without a node — the activation behaviour is `node-extension-host`'s to prove.

- `extensions-config.spec.ts`: the entry-shape rejections as one table (not a list, missing `module`, empty `module`, `options` not a mapping, an unknown key in the entry), each asserting the reported path and that the config file is named.
- the same file, over fixture modules in `test/fixtures/extensions/`: a module missing an export, a version mismatch, and two modules claiming one id — one case each, asserting the message names the module. Plus one case for the second pass: a fixture module whose `checkOptions` rejects, asserting the problem reads `extensions[0].options.<key>` with the config file named. That last case is the only reason `checkValue` exists, so it is the one that has to be pinned.

Nothing tests that `/status` carries the array, that the modules reach `buildNodeConfig`, or that the README is right: the first two are glue a type already holds, and the third is not testable.

## Docs

- **packages/cadre-cli/README.md → `## Configuration`**: a new `### Extension packages` subsection beside `### Node roles` and `### Push credentials` — the key with a worked example, that the module must be installed where the node runs, that a load failure fails the start, that the party must have installed the extension for the package to do anything, and where to read the status. Link to `docs/cadre/extensions.md` by GitHub URL, as the README's other links do.
- **packages/cadre-cli/README.md → `## Limits`**: one item, that a provider-hosted node runs no extension packages.
- **packages/cadre-cli/README.md → `### Environment variables`**: no entry — but say in the `### Extension packages` subsection that this one setting has no variable, and why, so an operator does not go looking.
- **docs/cadre/extensions.md**: the config key is the README's to own; add only a pointer from the node-loaded-package section. Do not restate the key.
- **Do not add to docs/cadre/node.md** — it is at its word budget (`backlog/debt-cadre-node-doc-at-its-word-budget`).

## TODO

- Add `checkValue` to `@serfab/config-check` beside `validateTree`, sharing its message format, and export it.
- Add `CliConfig.extensions` and its entry field table in `schema.ts`; leave `env.ts` alone.
- Add `extensions/load-extensions.ts`: resolution against the config directory, the one `import()`, the shape predicate, the version check, the duplicate-id check, the per-entry `checkOptions` pass, and one collected `Error`.
- Load the modules in `start.ts` before the node is built, pass them through `buildNodeConfig`, and reuse the same array on the claimed-node restart.
- Add the `extensions` supplier to `HealthServerOptions` and the field to `HealthStatus.node`; wire it to `CadreNode.extensionStatus()`.
- Write `extensions-config.spec.ts` and the fixture modules.
- Write the README sections; `yarn check:docs`.
- `yarn workspace @serfab/cadre-cli test`, `yarn workspace @serfab/config-check test`, and `yarn lint`.
