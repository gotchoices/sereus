description: One of the checks that must pass before a release currently fails on every branch, for reasons unrelated to whatever anyone is working on. It complains that four of the packages list software they no longer use. Until it is fixed, nobody can tell a real problem from the noise.
architecture: docs/contributing/gates.md#dependency-check-coverage
files: packages/cadre-rn/package.json, packages/reference-app-ns/package.json, packages/reference-app-web/package.json, packages/reference-app-ns/src/polyfills/websocket.ts, packages/reference-app-ns/src/polyfills/hermes.ts, knip.ts
difficulty: easy
tradeoffs: Three of the six findings are about packages a reference app needs at run time without importing them by name, so "fix" may mean writing an exemption rather than deleting a dependency — which is bookkeeping that buys a green gate and nothing a user can see, and a maintainer may prefer to leave the gate red and read past it.
----

# `yarn dep-check` fails on dependency drift in four manifests

`yarn dep-check` is a declared gate (`docs/contributing/gates.md` → "Dependency-check coverage"): knip's dependency rules are `error` in `knip.ts`, so an unused declared dependency fails it. It exits 1 today, and has since before the work that found it. Nothing in the failing set is code: the three manifests it names were last touched by `chore: release v2.0.0` (`804759be`, 2026-12-01) and `knip.ts` by `6f888ae9` (2026-11-16).

Measured by running `yarn dep-check` at `a464543a`:

- **Unused dependencies (5).** `@libp2p/circuit-relay-v2` and `@libp2p/websockets` in `packages/cadre-rn`; `@libp2p/circuit-relay-v2`, `@libp2p/websockets` and `@optimystic/db-core` in `packages/reference-app-ns`.
- **Unused devDependency (1).** `@libp2p/peer-id` in `packages/reference-app-web`.
- **Configuration hints (4).** `knip.ts` carries `ignoreDependencies` entries that are no longer needed: `@optimystic/quereus-plugin-optimystic` and `@serfab/cadre-cli` in `packages/integration-tests`, `@achingbrain/nat-port-mapper` and `@serfab/cadre-cli` in `packages/cadre-host`. The gate document says a hint means an exemption to remove.

Knip's dead-code findings in the same output (95 unused exports, 29 unused types, the duplicate export in `packages/reference-app-ns/src/shims/noise-crypto.js`) are `warn` and do NOT fail the gate; they belong to `dead-code-cleanup-and-knip-gate` and are out of scope here.

## Why each case needs a decision, not a delete

Two of the three reference-app findings are packages the app genuinely needs at run time and never imports by name, which is the case `knip.ts` exists to declare:

- `packages/reference-app-ns/src/polyfills/websocket.ts` installs a global `WebSocket` **for** `@libp2p/websockets`, and `packages/reference-app-ns/src/polyfills/hermes.ts` installs globals **required by** `@optimystic/db-core`. Both say so in their comments. The app declares each so that its own `node_modules` holds it — the three reference apps set `installConfig.hoistingLimits: "workspaces"` — so deleting the declaration may break the app while making the gate green.
- `@libp2p/circuit-relay-v2` in both packages, and `@libp2p/peer-id` in `reference-app-web`, have no mention anywhere in those packages' sources. Those look like plain leftovers.

So the work is: for each of the six, establish whether the package is reached at run time without an import, and then either delete the declaration or add an `ignoreDependencies` entry with the reason beside it, as the surrounding entries have. The four hints are the opposite direction — an exemption whose dependency is now imported directly, which is a plain removal.

## What done looks like

`yarn dep-check` exits 0 on a clean tree, with no configuration hints. The gate document's claim that a hint means a stale exemption stays true, and no exemption is added without a comment saying what reaches the package.
