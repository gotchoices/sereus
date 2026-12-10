description: A machine that is always on can now run add-on packages chosen by whoever runs that machine, which work on the party's own private tables, hear when new data arrives and answer requests from the party's phones — but only while the party itself has installed that add-on from an owner's app.
architecture: docs/cadre/node.md
files:
  - packages/cadre-core/src/node-extension.ts (the interface a package implements and the context it is handed)
  - packages/cadre-core/src/node-extension-protocol.ts (`extensionProtocolId`, `answerExtensionRequest`, the name validator)
  - packages/cadre-core/src/node-extension-host.ts (the activation pass, the deactivation order, the node-local store, `RESERVED_LOCAL_KEY_SEGMENT`)
  - packages/cadre-core/src/extension-manager.ts (`registerRelease`, `release`, `closeHandle`)
  - packages/cadre-core/src/control-protocol-guard.ts (`classOf`'s `/sereus/ext/` rule)
  - packages/cadre-core/src/cadre-node.ts (the host's construction, `start`'s `arm()`, `cleanup`, `extensionStatus`, `subscribeExtensionStrandActivity`, the `Extension` watch, `onControlCohortGrew`)
  - packages/cadre-core/src/types.ts (`CadreNodeConfig.extensions`, `CadreNodeEvents['extension:installed']`), packages/cadre-core/src/index.ts
  - packages/cadre-core/test/node-extension-host.spec.ts, packages/cadre-core/test/node-extension-protocol.spec.ts, packages/cadre-core/test/node-extension-fixture.spec.ts
  - packages/cadre-core/test/control-protocol-guard.spec.ts, packages/cadre-core/test/global-setup.ts
  - docs/cadre/extensions.md ("Packages an operator loads on a machine"), docs/cadre/control-security.md, docs/api.md
----

# What landed

The host interface a third-party package runs against when an operator loads it into a node, and the supervisor that decides when such a package may act for the party.

Two decisions stay apart, and the whole design rests on the separation: **loading a package is the operator's decision** — only the person running the machine can add one, and cadre-core resolves no module itself, so the program embedding the node hands it already-imported objects; **acting for the party is the party's decision** — a loaded package runs only while the party's own `CadreControl.Extension` row makes its extension live, and the node never writes that row itself, not even when it holds an owner key.

Three new modules in `@serfab/cadre-core`:

- **`node-extension.ts`** — `NodeExtensionModule` (what a package exports) and `NodeExtensionContext` (what it is handed: its own `Database`, that handle's write queue, a node-local key-value slot, an arrival signal, one request/response protocol surface, an abort signal), plus `NODE_EXTENSION_API_VERSION`, `NodeExtensionStatus` and `NodeExtensionEntry`. No module loading and no file reading.
- **`node-extension-protocol.ts`** — `extensionProtocolId(extensionId, name)` builds `/sereus/ext/<id>/<name>` from a checked id and a checked name, and `answerExtensionRequest` frames one exchange so third-party code sees request bytes in and reply bytes out, never a stream.
- **`node-extension-host.ts`** — one `NodeExtensionHost` per `CadreNode`: the activation pass, the deactivation order, per-package failure isolation, the namespaced node-local store and the status report.

Plus `ExtensionManager.registerRelease` (awaited before a handle's `Database` closes, so a package that flushes in `stop()` still has somewhere to write), a `/sereus/ext/` rule in `ControlProtocolGuard.classOf` (class `members`), and the `CadreNode` wiring: the host built in the constructor, `arm()` after `start()` resolves, `notifyChanged` from the `Extension` watch and from a sibling becoming reachable, `host.stop()` in `cleanup()` before the handles close, `extensionStatus()`, and the `extension:installed` event.

Documented in `docs/cadre/extensions.md` → "Packages an operator loads on a machine", with the admission rule in `docs/cadre/control-security.md` and the new event in `docs/api.md`.

## What is deliberately not here

No module loading — the `import()`, the configuration key and the version check at load belong to `implement/7-cadre-cli-loads-extensions`. No `EdgeNode` pass-through for an app that bundles packages statically (`backlog/feat-apps-bundle-extension-packages`). No way for a node to install an `Extension` row, so a party whose only machine is a headless server still cannot install an extension at all (`backlog/feat-cli-installs-an-extension-row`). All three gaps are in `docs/cadre/extensions.md`'s limits list.

## Review findings

**Read first.** The two implement commits' diffs (`ticket(implement): node-extension-host` and its partial predecessor), fresh, before the handoff summary. Then: every reader and writer of the control scope's key-value store, Optimystic's `IKVStore` contract and `FileKVStore`/`FileBatchBackend` (the backend a `cadre start` node actually runs on), `ExtensionManager.closeHandle`/`closeAll`/`openOnce`, `readStreamToEnd` and `collect` in `control-stream.ts`, `ControlProtocolGuard.classOf`, `TableChangeWatcher.run`, `assertExtensionId`, and the three new spec files. Checked by reading and running: the four activation verdicts, the pass's idempotence, the deactivation order, the three ways a package can fail, the node-local namespace, and the protocol-name validator.

**Major findings.** None filed. The one finding that reaches outside this repository — `sereus-ext/` being a key-value namespace Optimystic does not know about — is answered inside it, below, because the sibling repositories are read-only here.

**Minor findings, fixed in this pass.**

- **A package could fabricate a block id.** The node-local slot writes into the control scope's key-value store, which shares one directory with block storage on a `cadre start` node. A file-backed store writes the key `a/b` as the file `a/b.json`, and Optimystic's block listing yields every directory holding a `meta.json` as a block it holds (`FileBatchBackend.listBlockIds`), skipping only the namespaces declared in `NODE_KV_NAMESPACES` — a list `sereus-ext/` is not on and cannot be added to from here. So a package writing the key `meta` would have made this node report `sereus-ext/<extensionId>` as one of its blocks. `assertLocalKey` now refuses a key whose last segment is `meta`, named as `RESERVED_LOCAL_KEY_SEGMENT`, and the NOTE on `NODE_EXTENSION_LOCAL_KEY_PREFIX` states the upstream constraint and that declaring the prefix upstream would be the structural fix. A listing prefix is not a record and so is not refused for it; the shape check the two share is now `assertLocalPathShape`. Reachable by any loaded package today, which is why this is not a tripwire.
- **A protocol could outlive the package that registered it.** The handoff flagged this window and asked for a second pair of eyes; it is real. `registerProtocol` checked the context's abort signal before calling `node.handle` but pushed the id onto `active.protocols` after it resolved, so a row tombstoned while that registration was in flight swept an empty list and the handler stayed registered for the life of the node — serving the party's members a package nothing is running. It now re-checks `supervised.active`, which `deactivate` clears before it awaits anything, and unregisters the protocol instead of recording it. It does not throw: the deactivation's verdict stands, so a package the party withdrew stays `idle` rather than being reported `failed`. `unregisterProtocols` now takes the id list rather than the whole run, which is what let one call serve both sites.
- **A failing reconcile could cost a package its install edge.** The `Extension` watch awaited `reconcileOpenExtensions()` and then notified the host, so a reconcile that threw — the open handles failing to catch up, which says nothing about whether a package may now start — delayed activation to the host's 60-second backstop. The notification is now in a `finally`.
- **`CadreNodeConfig.extensions` promised more than the code did.** Its documentation says an empty list means "no host, no timer"; `config.extensions ? ...` built a host and scheduled one pass for `{ modules: [] }`. Now gated on a non-empty list.
- **The documented remedy for a disabled package was wrong.** `docs/cadre/extensions.md` said "installing the extension again also retries it". It does not: `settle` returns early for any state but `idle`, and only `arm()` clears `failed`. The bullet now says that nothing the party does retries a package that threw, which is what the module doc and the spec already claimed.

**Considered and left alone.**

- **`settleAfterDeactivation` marks a package `failed` when only its `stop()` failed.** The handoff asked whether this is the reading an operator wants. It is: a package that cannot wind up should not be restarted by the next pass, and the status detail names the stop failure. The one odd case — a clean shutdown whose final `stop()` throws leaving `failed` in the status — is on a node that is going away, where nothing reads it.
- **An edge arriving in the narrow window between a pass's last iteration and its promise settling** is delayed to the backstop rather than lost, because `schedulePass` always arms a fresh timer and the backstop is held exactly while a package is idle. Not worth a lock.
- **The activity-feed subscription is dropped only in `stop()`,** not when the last package is deactivated. `dispatchActivity` skips inactive packages, and a re-activation reuses the one subscription, so this costs a relayed event with no listeners.
- **A package writing in `stop()` during an owner's `uninstallExtension` enqueues a transaction after the uninstall's control write,** so the call's "queue must be empty" refusal does not cover it. That write lands in the extension's own rows, which `docs/cadre/extensions.md` already documents as surviving an uninstall and resuming on re-install — the behaviour the fixture spec asserts — so it is consistent rather than wrong.
- **`index.ts` exports `NodeExtensionHost`, its deps and its two constants** for an embedder nothing in this repository is yet. Left as it is: the next two tickets (`cadre-cli-loads-extensions`, `cadre-host-enables-extension-packages`) are the first callers, and the project carries no backward-compatibility obligation if the surface turns out wider than needed.
- **`@serfab/config-check` as a `dependency` rather than a `devDependency`,** for a type-only import. Correct: `NodeExtensionModule.checkOptions` is in the published `.d.ts`, so a consumer type-checking against cadre-core needs it resolvable. The `test/global-setup.ts` entry and its comment are right about why a stale `dist` there cannot produce a false green.
- **`node-extension-host.ts` at 708 lines (452 of them code)** against a package whose median source file is larger. Not size debt; the node-local store at the tail is the only separable piece and it is small.

**Tripwires.** None added. The three the implement pass parked — the journal-collision argument behind `NODE_EXTENSION_LOCAL_KEY_PREFIX`, case-folding node-local keys on a filesystem-backed store, and why a deactivation during `start` wins — are all still accurate and stay where they are. The first was extended with the block-listing constraint above, which is a current fact rather than a conditional one.

**Tests.** Kept every case the implement pass wrote; cut none — each pins a distinct claim that is invisible from outside the host, and the 12-row protocol-name table is one `it.each` over a validator with real branching. Moved the protocol-id and name-validator cases into a new `node-extension-protocol.spec.ts`, so the module's own tests sit together. Added four:

- **The request/response exchange** (`node-extension-protocol.spec.ts`), which the handoff named as the largest untested surface in the change: a reply is written and the stream closed, answering nothing still closes it, a handler that throws resets the stream and does not rethrow, and a request over the cap resets it without calling the package. Four behaviours of one function, all of them the documented contract a package relies on.
- **The reserved node-local key** and a `meta` that is not the last segment — the reproduction of the first finding above.
- **A protocol registered as the package was being stopped** — the reproduction of the second, driven by holding the fake control node's `handle` open across a tombstone.
- **An arrival listener that throws disables its own package only** — the third of the three documented ways a package can fail, and the only one that had no case.

Still not covered, deliberately: the five-second `stop()` timeout (`withTimeout` has its own tests and the combination is glue), `CadreNode.subscribeExtensionStrandActivity`'s relay, and the `CadreNode` wiring itself, which is settled by types and by one seam — `control-start-storage-op-budget.spec.ts` would notice extension work falling inside the control start, though only on a node configured with packages, which no spec is. No test dials an extension protocol over a real libp2p node; `node-extension-fixture.spec.ts` proves the protocol is registered, and the first consumer (`backlog/feat-notifier-extension-package`) will be the first to dial one. That consumer will also want a client-side helper for the exchange, which this change does not export — there is no reverse of `answerExtensionRequest`.

**Validation.**

| Check | Result |
|---|---|
| `yarn lint` (includes `yarn check:docs`) | pass, 77 docs OK |
| `yarn workspace @serfab/cadre-core typecheck` | pass |
| `yarn workspace @serfab/cadre-core build` | pass |
| `yarn workspace @serfab/cadre-core test node-extension control-protocol-guard` | 4 files, 38 pass |
| `yarn workspace @serfab/cadre-core test --shard=1/2` | 111 files, 1,628 pass, 1 skipped |
| `yarn workspace @serfab/cadre-core test --shard=2/2` | 111 files, 1,278 pass |

The skipped test is the pre-existing Windows-conditional `it.skipIf` in `key-store.spec.ts`. No pre-existing failure surfaced, so `tickets/.pre-existing-error.md` was not written. The full suite was sharded to stay inside the runner's idle window; `@serfab/integration-tests` was not run, since nothing here changes a protocol an existing scenario drives.
