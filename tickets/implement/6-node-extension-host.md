description: Let a package that an operator installs on an always-on machine use that party's private tables, hear when new data arrives, and answer requests from the party's own machines — while the party keeps the final say over whether the package acts for it at all.
prereq: cadre-node-extensions
architecture: docs/cadre/node.md
files: packages/cadre-core/src/node-extension.ts (new — the interface), packages/cadre-core/src/node-extension-host.ts (new — the supervisor), packages/cadre-core/src/node-extension-protocol.ts (new — the protocol id and its framing), packages/cadre-core/src/extension-manager.ts (from `cadre-node-extensions`: the release-before-close hook), packages/cadre-core/src/control-protocol-guard.ts (`controlProtocolClasses`, `ControlProtocolGuard.classOf`), packages/cadre-core/src/control-stream.ts (`readStreamToEnd`, `replyAndClose` — the framing to reuse), packages/cadre-core/src/cadre-node.ts (`start`, `cleanup`, the host's construction, `CadreNodeConfig.extensions`), packages/cadre-core/src/types.ts (`CadreNodeEvents`, `CadreNodeConfig`), packages/cadre-core/src/index.ts, packages/cadre-core/test/node-extension-host.spec.ts (new), packages/cadre-core/test/node-extension-fixture.spec.ts (new), packages/cadre-core/test/control-protocol-guard.spec.ts, docs/cadre/extensions.md, docs/cadre/control-security.md, docs/api.md
difficulty: hard
----
<!-- resume-note -->
RESUME: A prior agent run on this ticket did not complete.
  Prior run: 2026-12-10T07:34:57.810Z (agent: claude)
  Log file: C:\Projects\sereus\tickets\.logs\6-node-extension-host.implement.2026-12-10T07-34-57-810Z.log
Read the log to see what was done. Resume where it left off.
If the prior run hit a timeout or repeated error, be cautious not to rush into the same situation.
<!-- /resume-note -->

# The host interface a node-loaded extension package runs against

First of three tickets that let an operator add packages to an always-on machine. `cadre-node-extensions` gave a `CadreNode` the calls to install, open and remove a party's private tables; `strand-activity-detector` (landed) gave it a signal when another machine's data arrives on a strand it stores. This ticket is the interface a third-party package runs against, and the supervisor in cadre-core that decides when such a package may act for the party.

cadre-core owns both because everything the interface hands out is private to `CadreNode`: the control libp2p node, the control scope's key-value store, the extension handle. Nothing here imports a module or reads a config file — `cadre-cli-loads-extensions` does that and hands this layer already-imported objects, which keeps the project's one sanctioned inline `import()` in cadre-cli and leaves this interface usable by a phone app that bundles a package statically (see "What is deliberately not here").

## Two layers, two kinds of failure

The split is the thing to get right, because it decides what takes a machine down.

**A package that cannot be loaded at all is a configuration error.** A module that is not installed, does not export the right shape, or declares a host-interface version this release does not serve, fails `cadre start` with a message naming the module — the way a `/webrtc` listen address or a missing `node-datachannel` binary does. The operator named a package their machine cannot run; starting anyway and reporting it in a status field nobody reads would hide it.

**A package that is loaded and then misbehaves is isolated.** A throw from `start`, from `stop`, or from a signal delivery disables that one package, is logged, and shows in the node's status. It never stops the node, never fails `CadreNode.start()`, and never delays the control start.

## The interface

A new `node-extension.ts`, exported from the package index. It is the whole of what a package may reach.

```ts
/** The host interface version this release serves. A module must declare exactly this. */
export const NODE_EXTENSION_API_VERSION = 1;

/** What a loaded module must be. */
export interface NodeExtensionModule {
	readonly hostApiVersion: number;
	/** The extension this package is. Its `id` is what a party's `Extension` row must name. */
	readonly definition: ExtensionDefinition;
	/**
	 * Checks the operator's `options` for this package, in `@serfab/config-check`'s `Checker`
	 * shape. Absent: the package takes responsibility for its own options.
	 */
	readonly checkOptions?: Checker<unknown>;
	/** Called when the party's live `Extension` row makes the package active. */
	start(context: NodeExtensionContext): Promise<void> | void;
	/** Called before the handle closes: a tombstoned row, or the node stopping. */
	stop?(): Promise<void> | void;
}

export interface NodeExtensionContext {
	readonly extensionId: string;
	readonly partyId: string;
	/** The operator's options, after `checkOptions`. */
	readonly options: unknown;
	/** The extension's own tables. Every write is queued — docs/cadre/extensions.md. */
	readonly database: Database;
	/** The extension handle's write queue, so a package can report what is still waiting. */
	readonly offline: ExtensionHandle['offline'];
	/** Node-local and never replicated. */
	readonly local: NodeExtensionLocalStore;
	/** Data another machine wrote landing on a strand this machine stores. Returns an unsubscribe. */
	onStrandActivity(listener: (activity: NodeExtensionStrandActivity) => void): () => void;
	/** Serve one request/response protocol under this extension's own id prefix. */
	registerProtocol(name: string, handler: NodeExtensionRequestHandler): Promise<void>;
	log(message: string, ...args: unknown[]): void;
	warn(message: string, ...args: unknown[]): void;
	/** Aborted when the package is being stopped. */
	readonly signal: AbortSignal;
}

/** One arrival. There is no writer identity — see "What the activity signal can say". */
export interface NodeExtensionStrandActivity {
	readonly strandId: string;
	/** The app the strand belongs to, when this node knows it (`StrandInstance.sAppInfo`). */
	readonly sAppId?: string;
	readonly at: Date;
}

/** A reply, or `undefined` to answer nothing and close. */
export type NodeExtensionRequestHandler = (
	request: Uint8Array,
	from: { readonly peerId: string },
) => Promise<Uint8Array | undefined> | Uint8Array | undefined;

/** This package's own slice of the node's local key-value store. Keys are its own namespace. */
export interface NodeExtensionLocalStore {
	get(key: string): Promise<string | undefined>;
	set(key: string, value: string): Promise<void>;
	delete(key: string): Promise<void>;
	/** Keys under `prefix`, as the package wrote them: the namespace prefix is stripped. */
	list(prefix: string): Promise<string[]>;
}
```

**What it is denied, and why each denial is structural rather than a convention.** No owner signer and no `signOwner`: a package that could mint an owner approval under `Ext.<id>` would be acting as the person, and an operator's choice to install a package is not the party's choice to let it sign. No `CadreControl` handle: the extension `Database` cannot see the control tables at all (`extension-database-composition`). No strand database and no `CadreNode`: the context carries neither, so a package cannot reach a strand it was not given — the activity signal tells it a strand id, not a way to read that strand. No libp2p node: `registerProtocol` is the only network surface, and the node builds the protocol id itself.

Say plainly in the doc that these denials bound what a package can do with the *party's* data, not what it can do with the *machine*: a module runs in the node's own process with the host's full trust, so an operator installing one is trusting its author with the machine. That is the same trust as installing any other software on a server, and it is the reason loading is the operator's decision and nobody else's.

### The node-local slot

`NodeExtensionLocalStore` is the `kv` of the one `NodeStorage` the control scope already opened (`controlStorageScope(partyId)`), with every key prefixed `sereus-ext/<extensionId>/` and the prefix stripped on `list`. No new platform hook and no second store over the same handle, for the reason docs/strands/writes.md → "Where queued transactions are saved" gives.

The prefix is safe against the one other writer of that store: the offline journal keys its records under `optimystic-offline/<journalLabel>/` (Optimystic's `offline-config.ts`), so no journal label — `ext-<id>` included — can produce a `sereus-ext/` key. Keep that argument as a comment at the prefix, because it is the only thing keeping a package out of the journal.

Two packages must not see each other's keys. `list` prefixes the caller's argument and strips the namespace from every result, so an extension passing `''` gets its own keys and nothing else.

### The protocol seam

A new `node-extension-protocol.ts` owns the two halves nothing else may do.

**The protocol id is built here, never supplied.** `extensionProtocolId(extensionId, name)` returns `/sereus/ext/<extensionId>/<name>`, with `extensionId` already through `assertExtensionId` and `name` matching one lowercase segment plus a three-part version (`notify/1.0.0`), so the whole id reads like every core protocol (`/sereus/strand-addr/1.0.0`). A name with another slash, a dot segment, an empty segment or the wrong charset is refused with a message naming the rule.

**A collision with a core protocol is impossible by construction,** because no core protocol's second segment is `ext` and `extensionProtocolId` is the only thing that can produce that prefix. A spec asserts it over `controlProtocolClasses` rather than leaving it to inspection, so a core protocol named `/sereus/ext/...` in a later release fails CI.

**The guard classes these as `members`.** `control-protocol-guard.ts`'s `classOf` gets one rule after its table lookup and before the unclassified default: a protocol starting with `/sereus/ext/` is `members` — the voucher-anchored live read (`CadreNode.isAuthorizedMember`), not the snapshot. `members` is right for the same reason wake and strand-addr are in it: no control-database read depends on an extension protocol, so the live read cannot deadlock, and the snapshot's open window during `start()` is avoided. The table lookup stays first so nothing declared can be shadowed by the prefix.

**The extension never touches a stream.** `registerProtocol` wraps the handler in the request/response framing cadre-core already has (`readStreamToEnd`, then `replyAndClose`), so the libp2p 3.3.11 trap the guard's `members` branch warns about — a plain `for await` over a stream whose peer has half-closed never ends — cannot be reached by third-party code. A handler that throws is logged, the stream is reset, and the package is **not** disabled: one malformed request from one member is not a reason to stop serving the party.

### What the activity signal can say

The signal is `CadreNode`'s `strand:activity-detected`, re-shaped. It carries the strand id, the app id when this node knows it, and the time. **It carries no writer identity** — the storage change feed does not have one (`blocked/report-change-event-carries-no-writer-identity`), so a package cannot tell which party, machine or person wrote what landed. The plan this ticket came from asked for "its strand and origin"; there is no origin to give, and a package that needs one must read the arriving rows itself. State that as a limit in the doc rather than leaving an extension author to discover it.

What the signal does promise is what the detector promises: data this machine did not write, coalesced per 250 ms window, on a strand this machine stores. A package gets no signal for a strand the machine holds no blocks of, and none while a strand is hibernating.

## The supervisor

`node-extension-host.ts` holds one `NodeExtensionHost` per `CadreNode`, built from an explicit dependency object in the style of `ControlProtocolGuardOptions` and `StrandActivityDetectorDeps`, because everything it needs is private to `CadreNode`.

**Loading is the operator's choice; acting for the party is the party's.** The host activates a loaded package only while the party's control database holds a live `Extension` row for that package's id. With no row the package is **idle**: never started, no database, no protocols, and it says so in the status. This is the one invariant the whole design rests on, and it is why the host never installs a row itself — not even on a node that holds an owner key. An operator's decision to run a package is not the party's consent to its tables.

**Activation pass.** One idempotent pass, run on edges and a backstop:

- the `CadreControl.Extension` watch firing (see the events below);
- `control:connected`, because a cold `openExtension` refuses while no sibling is reachable (`cadre-node-extensions`), and that refusal is retryable;
- a backstop timer (`EXTENSION_ACTIVATION_RETRY_MS`, 60 s) that runs only while at least one configured package has a live row and is not yet active, so a node with nothing to do holds no timer.

Each pass, per configured package: a live row and not active → `openExtension(definition)`, build the context, `await start(context)`, mark active. A live row and already active → nothing. No live row and active → deactivate. No live row and not active → nothing.

**Nothing runs inside `start()`.** The first pass is armed after `CadreNode.start()` resolves, not inside it: the control start's storage operations are budgeted (`control-start-storage-op-budget.spec.ts`) and an extension must not enter that budget. A node configured with no packages does nothing new at all, which is what keeps that spec's bound honest.

**Deactivation, in this order:** unregister the package's protocols (so no new inbound stream reaches it), abort the context's signal, `await stop()` under `EXTENSION_STOP_TIMEOUT_MS` (5 s, logged and abandoned on expiry), then release the handle. An inbound handler still running is cut off when the node's libp2p stops, as every other protocol's is; `unhandle` does not abort one, and pretending otherwise would need a stream registry this does not earn.

**The handle must not close under a running package.** `cadre-node-extensions` has the `Extension`/`Revocation` watch close an open handle on a tombstone and emit `extension:uninstalled`. That order would run a package's `stop()` against a closed database. So `extension-manager.ts` gains one hook: a release callback the host registers per id, awaited before the handle is closed, on both the tombstone path and `cleanup()`. Name this as a required edit to that module rather than working around it — a `stop()` that cannot write is a silent data-loss path for a package that flushes on stop.

**Failure isolation.** Every call into a module (`start`, `stop`, a signal delivery, an options check) is wrapped. A throw from `start` or `stop` marks the package `failed` with the described throw, deactivates it, and leaves every other package alone. A `failed` package is not retried by the backstop — a package that threw on start will throw again, and a retry loop would fill the log; it is retried on the next node start, or on the next install edge for its id. Say that in the doc so an operator knows a restart is the remedy.

### Status

```ts
export interface NodeExtensionStatus {
	/** The module specifier the operator configured. */
	readonly module: string;
	readonly extensionId: string;
	/** `active`: running for the party. `idle`: no live `Extension` row, or waiting to open. `failed`: it threw. */
	readonly state: 'active' | 'idle' | 'failed';
	/** Why it is idle (no row, a refused cold open) or how it failed. */
	readonly detail?: string;
}
```

`CadreNode.extensionStatus(): readonly NodeExtensionStatus[]` reports it; `cadre-cli-loads-extensions` puts it in `/status`. An empty array on a node with no packages configured, never `undefined`, so a reader has one shape.

### Events and config

`CadreNodeConfig` gains `extensions?: { modules: readonly NodeExtensionModule[] }` — already-imported objects, no module specifiers and no file paths. The specifier reaches cadre-core only as `NodeExtensionStatus.module`, which the loader supplies, because cadre-core must not look like it resolves modules.

`CadreNodeEvents` gains `extension:installed` with the extension id, emitted from the same watch `cadre-node-extensions` arms, when a live row appears for an id that had none. That ticket deliberately added only `extension:uninstalled`, justified by an app reading its handle directly; a node-loaded package has no app to call `openExtension` for it, so it needs the install edge. Add the row to docs/api.md's event table beside `extension:uninstalled`.

## What is deliberately not here

**No module loading.** `cadre-cli-loads-extensions` owns the `import()`, the config key and the version check at load.

**No edge-node surface.** The interface is cadre-core's precisely so one package could later run both on a server and inside a phone app — the recommendation the plan ticket carried, settled this way. What is missing for a phone is only the loader: a bundler resolves no dynamic specifier, so an app would pass statically imported modules through `EdgeNode`'s start options. That pass-through is parked as `backlog/feat-apps-bundle-extension-packages` rather than built blind, because nothing in the repository needs it yet and the first real consumer will shape it.

**No install from a node.** A party whose only machine is a headless server therefore cannot install an extension at all: no app exists to sign the row. That gap is real and is parked as `backlog/feat-cli-installs-an-extension-row`. Do not close it here — the plan ticket settled that an `Extension` row comes from the person's app.

## Edge cases & interactions

- **A module whose `hostApiVersion` is not `NODE_EXTENSION_API_VERSION`.** Refused at load, in cadre-cli. This layer asserts it too, in the host's constructor, so an embedder passing modules directly gets the same refusal; by inspection, since the loader's spec covers the message.
- **Two configured packages whose definitions claim the same extension id.** Refused in the host's constructor, naming both modules — not at the activation pass, where one would silently win. One case in the host spec.
- **A live `Extension` row whose schema version differs from the module's.** `openExtension` applies the module's schema to this machine's own catalog and the schema-version guard decides, exactly as a control schema step does. A refusal surfaces as `failed` with the guard's message. By inspection: the guard has its own tests, and wrapping it here would hide which rule refused.
- **A row tombstoned while the package holds an open stream or a pending outbound request.** Deactivation's order handles the inbound half; a pending outbound request is the package's own to abandon on the abort signal. Covered by the deactivation-order case in the host spec.
- **A node that changes party.** `cadre start` replaces the `CadreNode` when an unclaimed node is claimed, so the host is per node and the new node builds a new one. The same module object is `start`ed again with a fresh context — so a module must tolerate start → stop → start, and the interface's doc comment has to say so, because a module keeping state in a module-level variable is the obvious way to get this wrong.
- **A node removed from its cadre.** It stops; `cleanup()` deactivates every package. Nothing new.
- **A package that registers the same protocol name twice,** or two packages registering the same name. The second is refused — the first by the extension's own id namespace being per package, the second impossible because the id carries the extension id. By inspection of `extensionProtocolId`.
- **A memory-storage embedder.** `openExtension` refuses (no durable journal), so every package stays `idle` with that refusal as its detail. Make sure the named error reaches the status detail intact rather than being flattened.
- **A party above the control replication breadth, or machines on mixed extension versions.** Exactly as `cadre-node-extensions` describes for an app's handle; nothing here differs. One sentence in the doc pointing at it.
- **The strand activity signal on a node holding no strand blocks** never fires, and a package that only wakes on arrivals does nothing on such a machine. One line in the doc — an operator who ran a notifier on an announce-only node would otherwise see silence and suspect the package.

## Docs

- **docs/cadre/extensions.md** (created by `cadre-node-extensions`) gains a section on node-loaded packages: the two layers of failure, what the context grants and what it denies and why, activation by the party's row, the deactivation order, the protocol class, the node-local slot, the activity signal's lack of writer identity, and that a module runs with the host's own trust. Add the limits to that document's own "Limits and accepted tradeoffs" list rather than starting a second one.
- **docs/cadre/control-security.md → "Per-stream protocol guard" → "The classes"**: one item for the `/sereus/ext/` prefix rule and why it is `members`. That document owns the classes; do not restate them in extensions.md.
- **docs/api.md**: the `extension:installed` row.
- **Do not add to docs/cadre/node.md.** It is at 5,978 of the gate's 6,000-word budget (`backlog/debt-cadre-node-doc-at-its-word-budget` carries the measurement), so the sentence it would want belongs in extensions.md. Run `yarn check:docs` and, if extensions.md is over budget once this section lands, split that document by topic — the model and the app API in one, the node-loaded package in another — rather than trimming the limits.

## TODO

- Add `node-extension.ts`: the interface, the version constant, the status type, and the doc comment stating the start → stop → start contract and the host-trust boundary.
- Add `node-extension-protocol.ts`: `extensionProtocolId`, the name validator, and the request/response framing over `readStreamToEnd` / `replyAndClose`.
- Add the `/sereus/ext/` rule to `control-protocol-guard.ts`'s `classOf`.
- Add `node-extension-host.ts`: the dependency object, the duplicate-id and version assertions, the activation pass, the deactivation order, the per-package failure isolation, the namespaced local store, and the status report.
- Add the release-before-close hook to `extension-manager.ts`; wire the host into `CadreNode` (config, arming after `start()` resolves, deactivation in `cleanup()` before the control database closes, `extensionStatus()`, `extension:installed`); export everything new from the index.
- `node-extension-host.spec.ts`, one file over fake dependencies: the four activation verdicts and the pass's idempotence; a tombstone calling `stop` before the handle is released; a module whose `start` throws is `failed` while a second module still activates; `local.list('')` returns only the calling package's keys.
- Extend `control-protocol-guard.spec.ts`: an extension protocol id is classed `members`, and no `controlProtocolClasses` entry starts with `/sereus/ext/`.
- A rejection-table test for the protocol-name validator.
- `node-extension-fixture.spec.ts`: a fixture module over a real control node with file-backed storage (`control-db-node-helpers.ts`), proving the whole mechanism — idle with no row, active once the row is installed, a row written through the context's database, and idle again once the row is tombstoned.
- Write the docs above; `yarn check:docs`.
- `yarn workspace @serfab/cadre-core test` and `yarn lint`.
