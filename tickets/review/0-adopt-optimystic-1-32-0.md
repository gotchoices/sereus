description: Every Optimystic package Sereus depends on now has to be at least version 1.32.0, because the older one is built on last year's SQL engine and cannot run beside Sereus. One check this ticket asked for could not be run and is handed to the reviewer.
architecture: docs/contributing/gates.md#declared-dependency-ranges
files: packages/cadre-cli/package.json, packages/cadre-core/package.json, packages/cadre-rn/package.json, packages/integration-tests/package.json, packages/quereus-plugin-sereus/package.json, packages/reference-app-ns/package.json, packages/reference-app-rn/package.json, packages/reference-app-web/package.json, yarn.lock, .release-notes.pending.md, packages/cadre-core/test/control-start-storage-op-budget.spec.ts, packages/cadre-core/test/strand-solo-write-budget.spec.ts, packages/cadre-core/test/control-founding-consult-budget.spec.ts
----

# Adopt Optimystic 1.32.0

`^1.31.0` admitted a version Sereus master cannot run with: 1.31.0's Quereus plugins declare `@quereus/quereus` `^5.7.1` against Sereus's `^6.1.1`, its `db-p2p` declares `libp2p` `^3.3.11` against this repository's 3.5.4 pin, and it does not export `Libp2pConnectionLimits`, which `cadre-core/src/link-budget.ts` imports. `yarn check:dep-ranges` could not see any of that, because it only asks whether a range admits the linked checkout's version — and that checkout is already 1.32.0.

## What landed

**28 declarations across 8 workspaces, `^1.31.0` → `^1.32.0`**, and nothing else: cadre-cli (2), cadre-core (5), cadre-rn (2), integration-tests (5), quereus-plugin-sereus (6), reference-app-ns (3), reference-app-rn (2), reference-app-web (3). The root `resolutions` block is untouched, so every suite here still runs the linked `../optimystic` working copy, not a published version. `yarn install` rewrote the matching 28 descriptors in `yarn.lock` and nothing else — the `link:` resolutions still win, so no package's resolution moved.

Edited by hand rather than with `yarn upgrade:optimystic`: that script runs `ncu`, which reaches npm, and the floor wanted here is a version already known from the sibling's tag.

**`.release-notes.pending.md`** gained a section for app builders. Its claims: the floor is `^1.32.0`; it moves with the Quereus `^6.1.1` floor, so an app has to move both, because 1.32.0 is the first Optimystic built on Quereus 6 and holding 1.31.0 installs two Quereus majors in one process; an app that pins `libp2p` itself has to move to `^3.5.4`; no Sereus API, behaviour or stored data changes. The three improvements the section names (settable connection limit, fewer address decodes per save, reachability fixes) are read off Optimystic's own release notes and attributed there — nothing in them was measured here.

## The one step that is NOT done: the cost budgets

Step 4 of the implement ticket — re-measure `control-start-storage-op-budget`, `strand-solo-write-budget` and `control-founding-consult-budget` against 1.32.0 — **was not performed, and no cadre-core suite can run on this tree.** The stale-build guard aborts every cadre-core run before the first test:

```
Stale build detected: these tests run real compiled output.
  - @quereus/quereus: dist is stale — src was edited after the last build.
```

`../quereus` had six modified tracked files and, on the second attempt, a new untracked `packages/quereus/test/zz-probe.spec.ts` — its own agent is mid-investigation. `tickets/rules/sibling-repos.md` forbids building it from here, so the run was attempted twice about twenty minutes apart and then abandoned. Nothing was built in a sibling.

**What the reviewer has to do, once `../quereus` is built by its owner:**

- Run the three specs. Do **not** widen a budget. Each is two-sided with headroom already — COLD 66 ops against a 73 budget, WARM 14 against 17, GENESIS 1,010 ops / 105 blocks / 181 barriers against 1,100 / 115 / 200 — so a figure that drifted a little still passes, and a figure that moved is a **provenance edit** (`BASELINE_UPSTREAM`, `GENESIS_UPSTREAM`, `MEASURED_ON` and the prose that explains them), not a budget edit. The specs' own comments say to leave a constant at the run that last moved it when nothing moved, so an unchanged measurement means no edit at all.
- The last measurement of all three was at `optimystic 54724474` (1.31.0) on 2026-11-30. The linked checkout is now `v1.32.0-6-ga1ad9169`, so the substrate has moved and the figures are unverified against it either way.
- `control-founding-consult-budget`: if the fifth consult against a budget of four shows up, record what you measured on `implement/2-control-extension-row`, which carries the salvaged report for exactly that spec, and do not absorb it here.

## Validation performed

Every command from `C:\Projects\sereus`.

- `yarn install` — completed; the only warnings are the pre-existing peer-dependency notices (react-native-quick-crypto, esbuild-loader, the android gradle plugin).
- `yarn check:dep-ranges` — `all declared ranges admit their linked workspace version (10 linked package(s))`.
- `yarn test:dep-ranges` — 9 of 9 passed. This is the gate's own unit suite, and it is the one that would catch a mistake in this ticket's class of edit.
- `yarn typecheck` — every workspace clean, plus the three coverage checks (vitest config, test files, stale-build-guard wiring).
- `yarn lint` — clean, including `check:docs` over 76 Markdown files. Run again after the release-note edit (`.release-notes.pending.md` is excluded from the doc-size check, by `EXCLUDED_FILES` in `scripts/check-docs.mjs`).
- **Not run:** every suite that boots compiled output, for the reason above; and the reference apps and the full integration suite, which the implement ticket put out of scope for the release check.

## Tests

None added. A declared-range edit is enforced by `yarn check:dep-ranges`, which already has a companion unit suite (`scripts/check-dep-ranges.test.mjs`, run above) covering an unsatisfied range, an unparseable range, a non-`link:` resolution and the passing case. A test asserting that a `package.json` holds a particular version string would restate the gate.

## One observation, deliberately not filed

Optimystic 1.32.0 makes `maxConnections`, `inboundConnectionThreshold` and `maxIncomingPendingConnections` settable on a node, and Sereus states none of them: `cadre-core/src/link-budget.ts` fills only `addressDialTimeout` and `dialTimeout` of the same `connectionManager` bag. Nothing changes for a Sereus node — `DEFAULT_MAX_CONNECTIONS` in the linked `db-p2p/src/connection-monitor.ts` is 16, the same ceiling 1.31.0 hard-coded — and the new 256 default upstream describes belongs to its peer **program**, not to the `createLibp2pNode` library path Sereus takes. So this is an unadopted capability, not a regression.

No ticket was filed because whether a cadre node ever reaches 16 simultaneous connections is unmeasured here, and the rules forbid filing a magnitude nobody measured. The board does not claim it: `backlog/debt-libp2p-nodes-built-outside-cadre-core-miss-the-ping-defaults` has a "connection limits" arm, but it is about the two **deadlines** reaching nodes built outside cadre-core, not about stating a connection **count** anywhere. If the reviewer thinks a relay or `cadre-host` node serving many phones is the case to measure, that measurement is the ticket.

## Also worth a glance

`git status` lists `packages/cadre-client/package.json` as modified while `git diff` on it is empty — a CRLF/LF stat artefact, not a content change. This ticket never edited that file and did not revert it, per the rule against sanitizing the working tree.
