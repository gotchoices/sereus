description: Review the newly built layer that lets a package an operator installs on an always-on machine use the party's private tables, hear when new data arrives, and answer requests from the party's own machines — only while the party itself has installed that extension.
architecture: docs/cadre/node.md
files: packages/cadre-core/src/node-extension.ts, packages/cadre-core/src/node-extension-protocol.ts, packages/cadre-core/src/node-extension-host.ts, packages/cadre-core/src/extension-manager.ts (`registerRelease`, `release`, `closeHandle`), packages/cadre-core/src/control-protocol-guard.ts (`classOf`), packages/cadre-core/src/cadre-node.ts (the host's construction, `start`, `cleanup`, `extensionStatus`, `subscribeExtensionStrandActivity`, the `Extension` watch, `onControlCohortGrew`), packages/cadre-core/src/types.ts (`CadreNodeConfig.extensions`, `CadreNodeEvents['extension:installed']`), packages/cadre-core/src/index.ts, packages/cadre-core/test/node-extension-host.spec.ts, packages/cadre-core/test/node-extension-fixture.spec.ts, packages/cadre-core/test/control-protocol-guard.spec.ts, packages/cadre-core/test/global-setup.ts, docs/cadre/extensions.md, docs/cadre/control-security.md, docs/api.md
difficulty: hard
----

# Review: the host interface a node-loaded extension package runs against

Built as specified, over two runs — the first was interrupted after landing the source and was salvaged as commit `cbc802bc`; this run finished the wiring, the tests and the documentation. Everything below is in the working tree with `yarn lint` green and the whole `@serfab/cadre-core` suite passing.

## What the layer is

An operator names a module in their machine's configuration; the node loads it and runs it against a host interface, but only while the party's own `CadreControl.Extension` row makes that extension live. Loading is the operator's decision; acting for the party is the party's. Three new modules in cadre-core:

- **`node-extension.ts`** — the interface a package implements (`NodeExtensionModule`) and the context it is handed (`NodeExtensionContext`: the extension's `Database`, its write queue, a node-local key-value slot, an arrival signal, one request/response protocol surface, an abort signal), plus `NODE_EXTENSION_API_VERSION`, `NodeExtensionStatus` and `NodeExtensionEntry`. No module loading and no file reading: cadre-core is handed already-imported objects.
- **`node-extension-protocol.ts`** — `extensionProtocolId(extensionId, name)` builds `/sereus/ext/<id>/<name>` from a checked id and a checked name, and `answerExtensionRequest` frames one exchange so third-party code never touches a stream.
- **`node-extension-host.ts`** — one `NodeExtensionHost` per `CadreNode`: the activation pass, the deactivation order, per-package failure isolation, the namespaced local store and the status report.

Plus: `ExtensionManager.registerRelease` (awaited before a handle's `Database` closes), a `/sereus/ext/` rule in `ControlProtocolGuard.classOf` (class `members`), and the `CadreNode` wiring — construction in the constructor, `arm()` after `start()` resolves, `notifyChanged` on the `Extension` watch and on a sibling becoming reachable, `host.stop()` in `cleanup()` before the handles close, `extensionStatus()`, and the `extension:installed` event.

## How to exercise it

```
yarn workspace @serfab/cadre-core test node-extension        # the two new spec files
yarn workspace @serfab/cadre-core test control-protocol-guard
yarn workspace @serfab/cadre-core typecheck
yarn lint                                                    # includes yarn check:docs
```

The full suite takes about eight minutes and was run in two shards to stay inside the runner's idle window: `yarn workspace @serfab/cadre-core test --shard=1/2` then `--shard=2/2`. Shard 1: 111 files, 1,614 passed, 1 skipped. Shard 2: 110 files, 1,285 passed. `yarn workspace @serfab/cadre-core build` also passes.

## The cases that matter, and what each one pins

`node-extension-host.spec.ts` (fake manager, control node and key-value store — no libp2p node, control database or storage):

- **The four activation verdicts in one sequence, and the pass's idempotence.** No row → idle, saying the party has not installed it, with no `start` and no install edge. A row → opened, started, `extension:installed` reported once. A second pass over an active package → one `start` and one `open`, not two. A tombstone → deactivated through the release hook, idle again rather than failed, context signal aborted.
- **The deactivation order, as a literal step list.** `open` → `handle(protocol)` → `unhandle(protocol)` → `stop()` → the handle's database closes. This is the one case that proves the release hook does its job in the fake, and the order claim the module doc makes.
- **A package whose `start` throws is `failed` and the next package in the same pass still activates**, and stays `failed` across a later pass (so neither the pass nor the backstop retries it).
- **`local.list('')` returns only the calling package's keys**, as the package wrote them, and the stored keys are namespaced `sereus-ext/<id>/`.
- **Two modules claiming one extension id are refused in the constructor**, naming both module specifiers.
- **A 12-row rejection table for the protocol-name validator** — a second slash, a `..` segment, uppercase, a two- or four-part version, an empty segment, a space, a zero-padded version.

`node-extension-fixture.spec.ts` (one case, real control node, real `ControlDatabase`, real `ExtensionManager`, file-backed storage): a fixture package idle while the party has not installed its extension; the `Extension` row written straight to the control database as another machine's app would; the package then active, its options reaching it unchanged, the install edge reported; a row written through the context's `database` and read back; the protocol really present in `node.getProtocols()`; the row tombstoned and reconciled, after which `stop()`'s own write went through and the protocol is gone; then the extension re-installed and reopened, showing both rows — which is what proves the `stop()` flush reached the party's tables rather than being swallowed.

`control-protocol-guard.spec.ts` gains: no `controlProtocolClasses` entry starts with `/sereus/ext/` (so a core protocol declared under the prefix in a later release fails CI), and three rows in the admission table — an extension protocol admits a live member, refuses a live non-member, and refuses a **snapshot-only** member, which is what distinguishes `members` from the unclassified default.

No other tests were added. The `CadreNode` wiring, the host's host-interface-version assertion, the schema-version guard's refusal reaching the status detail, and the per-extension protocol namespace are each settled by a type or by a seam that has its own tests, as the ticket directed.

## Where this deviates from the ticket, and why

- **`CadreNodeConfig.extensions.modules` carries `NodeExtensionEntry`, not `NodeExtensionModule`.** The ticket's sketch passed bare module objects, but `NodeExtensionStatus.module` has to report the specifier the operator wrote, and the operator's `options` have to arrive from somewhere. An entry is `{ module, exports, options? }` — the loader supplies all three and cadre-core resolves nothing.
- **The reply is raw bytes, not `replyAndClose`.** The ticket named `replyAndClose` as the framing to reuse; it writes a length-prefixed JSON frame, which would corrupt an opaque extension payload. `answerExtensionRequest` reads the request with `readStreamToEnd` and writes the reply bytes followed by a close, which is what releases the sender. The reasoning is in that module's header comment.
- **The protocol-name rejection table lives in `node-extension-host.spec.ts`**, as a second `describe`, rather than a file of its own — the ticket planned two new spec files and the validator is small.
- **`@serfab/config-check` is now a cadre-core dependency**, for the `Checker` type on `NodeExtensionModule.checkOptions`. It is a type-only import, so nothing of that package reaches the runtime graph, but the stale-build coverage spec requires every workspace dependency to be in the suite's target list, so it was added to `test/global-setup.ts` with a comment saying why it cannot produce a false green. This failed the suite on the first full run and is fixed.
- **`docs/api.md` had one word of headroom, and the required event row cost twenty.** It was paid by deleting the one-sentence definition that opened `### Extensions`, which `docs/cadre/extensions.md` owns and the section still links. Recorded as a new arm on `backlog/debt-cadre-node-doc-at-its-word-budget`, which had predicted this ticket would be the one to hit the wall. api.md is back at 5,999 of 6,000 — the same headroom as before, bought with a deleted definition. A reviewer who thinks that trade was wrong should say so there rather than here.
- **`docs/cadre/node.md` is untouched**, as instructed (three words of headroom). The node-loaded package is documented in `docs/cadre/extensions.md`, now 4,245 words.

## Known gaps, honestly

These are the places a reviewer should look hardest; none of them is a known defect, and each is something this ticket left unproven.

- **Nothing dials an extension protocol.** `answerExtensionRequest` — the size cap, the read timeout, a handler that throws resetting the stream rather than disabling the package, `undefined` meaning "answer nothing" — has no test at all. The fixture proves the protocol is *registered*, not that an exchange works. This is the largest untested surface in the change, and the first real consumer (`backlog/feat-notifier-extension-package`) will be the first thing to exercise it.
- **The stop timeout is untested.** A `stop()` that never returns should be logged, abandoned at five seconds, and leave the package `failed`. The path exists and `withTimeout` has its own tests; the combination does not.
- **The arrival signal is untested end to end.** `CadreNode.subscribeExtensionStrandActivity` relays `strand:activity-detected` and adds the app id, and `dispatchActivity` disables a package whose listener throws. Neither has a case; `strand-activity-detector.spec.ts` covers what the detector reports, not what a package receives.
- **No test touches `CadreNode` itself.** That the node builds the host, arms it after `start()` resolves rather than inside it, notifies it from the `Extension` watch and the sibling-reachable edge, stops it before the handles close, and reports `extensionStatus()` is all by inspection. The budget spec (`control-start-storage-op-budget.spec.ts`) still passes, which is the one guard that would notice extension work falling inside the control start — but only on a node configured with packages, which no spec does.
- **A concurrent deactivation during a slow `start` is handled by an identity check** (`supervised.active !== active`) rather than by a lock. The reasoning is in a `NOTE:` at the site. Worth a second pair of eyes on whether a package deactivated mid-`start` can leave a protocol registered — it should not, because `registerProtocol` refuses once the context's signal is aborted, but the window between the abort and the handler's `await node.handle(...)` resolving is not closed by anything.
- **`settleAfterDeactivation` marks a package `failed` when only its `stop()` failed.** That is deliberate — a package that cannot wind up should not be restarted by the next pass — but it means a clean run whose final `stop()` throws reports `failed` in the status until the node restarts. Check that this is the reading an operator wants.

## Tripwires parked in the code

Three `NOTE:` comments, placed at their sites rather than filed as tickets:

- `node-extension-host.ts`, at `NODE_EXTENSION_LOCAL_KEY_PREFIX` — the only thing keeping a package out of Optimystic's offline journal is that no journal label can produce a `sereus-ext/` key; changing the constant means re-checking that argument.
- `node-extension-host.ts`, at `namespacedLocalStore` — a filesystem-backed store makes each key a file, so on Windows and macOS two node-local keys differing only in case are one record; key by lowercase hex where that matters.
- `node-extension-host.ts`, in `activate` — why a deactivation that ran during `start` wins over marking the package active.

## Not in scope, and deliberately so

No module loading (`implement/7-cadre-cli-loads-extensions` owns the `import()`, the config key and the version check at load). No `EdgeNode` pass-through for an app that bundles packages statically (`backlog/feat-apps-bundle-extension-packages`). No way for a node to install an `Extension` row, so a party whose only machine is a headless server still cannot install an extension at all (`backlog/feat-cli-installs-an-extension-row`) — both of those gaps are now recorded in `docs/cadre/extensions.md`'s limits list.
