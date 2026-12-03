description: An app can declare a column that points at a large file — a photo, a document — kept outside the row, but it has no supported way to hand us the bytes or read them back. This gives it one, on the strand handle it already holds, and documents the order it has to write things in so other members never see a reference before the file has moved.
prereq: strand-blob-hold-is-a-node-role
architecture: docs/schema-guide.md#limits-and-accepted-tradeoffs
files: packages/quereus-plugin-sereus/src/types.ts, packages/quereus-plugin-sereus/src/compose-strand.ts, packages/quereus-plugin-sereus/src/index.ts, packages/quereus-plugin-sereus/README.md, packages/quereus-plugin-sereus/test/e2e/blobref.e2e.spec.ts, packages/quereus-plugin-sereus/test/schema-guide-examples.spec.ts, packages/cadre-core/src/strand-blobs.ts, packages/cadre-core/src/strand-database.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/index.ts, packages/cadre-core/README.md, docs/strands/blobs.md, docs/schema-guide.md, docs/api.md, docs/README.md, .release-notes.pending.md
difficulty: hard
----

Second of two tickets for [gotchoices/sereus#67](https://github.com/gotchoices/sereus/issues/67). The holding default is ticket `strand-blob-hold-is-a-node-role`; this one is the third ask — a supported way for an app to put bytes and read them back — plus the writing order that makes a committed reference resolvable, and the removal of the limit that currently tells apps not to use the column at all.

# An app can put and read a strand's large values

## Where this stands

Optimystic calls a large value stored outside a row a **blob**: it is cut into content-addressed pieces, kept outside transactions, copied to the machines responsible for it, and referenced from a SQL row by a `blobref` column (`../optimystic/docs/blobs.md`). Everything underneath is built and adopted: the type is registered on every Sereus strand connection (`applyRegistrations` registers the Optimystic plugin's `types`, so a table may declare the column today), and every platform's storage keeps blob pieces and blob records across a restart, a strand client included.

What is missing is the surface. The only way in is `instance.libp2pNode.blobs`, which is not a supported API, is untyped on the `Libp2p` the field is declared as, and is the **wrong service** besides (below). `docs/schema-guide.md` therefore tells an app not to declare the column.

## The decision: the SQL service, on the strand handle

**The service is the SQL plugin's, not the node's.** Optimystic has two: `node.blobs` answers from the machine and its cohort and nothing more, while the plugin's `SqlBlobService` is the one that carries the pin discipline a SQL app depends on — a put is pinned under the transaction open when it started, a reference a commit stages is pinned when the commit starts and announced into the table's reference tree when it lands, a put outside any transaction is held for a bounded period and then swept, and a pin no arm got to release is finished by a reconciliation after a restart. An app putting bytes through `node.blobs` would get a `default` pin that nothing releases and no announcement on commit; it would be writing references the rest of the party cannot resolve while leaking bytes locally. So the app-facing service is `plugin.blobs`.

**The handle is the one the app already holds.** `node.getStrand(id).database` is where a strand's SQL surface lives, and `StrandDatabase.offline` is the precedent for exactly this shape: a narrow `Pick<>` of a plugin controller, reached through a getter, documented as dying with the database. `blobs` becomes its sibling. Nothing is keyed on the table: `plugin.blobsFor(table)` exists because a host can bind tables to several networks, and a Sereus strand connection has exactly one network (`strand-<id>`), so `plugin.blobs` — the default network's service — is the whole answer here. Say that where the type is declared, so a later reader does not add `blobsFor` for symmetry.

**Rejected:** a method on `CadreNode` (`node.getStrandBlobs(id)`). It would duplicate the `getStrand(id)?.database` liveness check that every other per-strand accessor already makes the app do, and it would have to invent an answer for a hibernating strand that `database` being unset already gives.

## The surface

In the plugin, `SereusPluginResult` gains `blobs`, the Optimystic plugin result's own `blobs` passed through, typed as the plugin's public `StrandBlobService` — a `Pick` of upstream's `SqlBlobService`:

```ts
export type StrandBlobService = Pick<SqlBlobService,
	'put' | 'pathAccess' | 'read' | 'stat' | 'fetch' | 'pin' | 'unpin' | 'onProgress' | 'onDurability'>;
```

`announce`, `pinsOf` and `listPins` are deliberately left out. The SQL layer announces every reference a commit stages, into the scope that table's reference tree names, and awaits the release before the commit returns; an app announcing by hand would take a second `owed` hold on a blob the commit already holds, and the other two are how the plugin's own reconciliation finds what it owes. Record that reasoning at the type — it is the one thing a reader will want to re-add.

In cadre-core, a new `strand-blobs.ts` beside `strand-offline.ts` declares `StrandBlobs` as the same `Pick` over the plugin's type (so a method the plugin stops exporting is a compile error here), and `StrandDatabase` keeps the handle from the composition result and exposes it:

```ts
get blobs(): StrandBlobs
```

Present whenever the database is initialized — there is no configuration behind it, and upstream resolves the backend on first use, so a strand whose app never touches it builds no blob store and pays nothing. Unlike `offline` it is therefore never `undefined`; `ensureInitialized()` guards it as every other accessor does, and the doc comment says what `offline`'s says about listeners dying with the database.

An app reads a reference out of a row as a plain `string` and needs it as a `BlobRef` to pass back in, so cadre-core must also re-export the vocabulary — `isBlobRef` and `parseBlobRef`, the `BlobRef`, `BlobPutResult`, `BlobStat`, `BlobDurability`, `BlobPathAccess`, `BlobProgressEvent` and `BlobDurabilityEvent` types, and the `BlobUnavailableError`, `BlobCorruptError`, `BlobRefError` and `BlobImportError` classes. This is the `cohortOutOfSpaceOf` case again and for the same stated reason: an app reaches Sereus through cadre-core and declares neither the plugin nor `@optimystic/db-core`, so without this it cannot name what a failed read threw or turn a column value back into a reference. Re-export from the plugin, and from the plugin into cadre-core, as `appSchemaRefusalOf` and `cohortOutOfSpaceOf` already are.

## Putting and reading by file path

Optimystic 1.31.0 added path forms so bytes never cross the JavaScript bridge: `putFile(path)` and `readToFile(ref, path)`, reached through `await blobs.pathAccess()`, available exactly when the network's piece store can cut and join files in its own code and the mode is not `'off'`. The reporter measured a 1 MB photo on a Galaxy S7 at 0.18–0.57 s natively against 1.1–1.4 s through JavaScript, and writing a received 1.68 MB file out at 17 ms natively on an S21 against 2.7–3.4 s through JavaScript.

**The mode is `'verify'`, everywhere Sereus configures a blob service.** `'verify'` imports natively and then reads each imported piece back and hashes it with the service's own digest, which keeps the invariant that this node checked every piece it stores — and that invariant is what makes a local read's unhashed fast path sound, since a local read takes this store's pieces as already checked. `'trust'` would trade exactly that for the store's native hash, leaving this machine able to serve and locally read a piece it never checked; the cost `verify` avoids is the base64 crossing and the copy out of the host's file library, which is where the measured time actually goes. The remaining hashing cost is not measured here — say so, and give the revisit condition: measure `verify` against `trust` on a real device before anyone argues for `trust`.

Two sites, both set unconditionally:

- `NodeOptions.blobs.paths: 'verify'` in `buildStrandRuntime`, beside the `hold` the prereq ticket adds.
- `blob_paths: 'verify'` in `registerStrandPlugins`' plugin config, which is what a transactor with no libp2p node uses — the `local` transactor, and so the e2e below.

Unconditional rather than a role or a config option, because what decides availability is the piece store, not a setting: a store with no file access leaves `pathAccess()` answering `undefined` whatever the mode says, and logs one `blob:paths` line saying which it got. A knob here would be a setting nothing in this repository sets. Sereus is the host Optimystic's `'off'` default is waiting on, and turning it on at `'verify'` is that consent.

**Only Node has it today.** `FilePieceStore` in `@optimystic/db-p2p-storage-fs` is the only piece store in either repository that implements `importFile`/`exportFile` — verified by grepping `offersFiles`, `importFile` and `exportFile` across all four `db-p2p-storage-*` packages. So path access is present for cadre-cli, cadre-host, cadre-provider and the Node test fixtures, and absent on React Native (LevelDB), NativeScript (SQLite) and the browser (IndexedDB). The phone case — which is the one the measurements are from — is `backlog/feat-rn-piece-store-puts-and-reads-blobs-by-file-path`, filed by this plan. The new document must say this plainly: an app must branch on `pathAccess()` being `undefined` and fall back to the stream forms, and on a phone today it always will.

## What the two-commit pattern is, and what an app must not do

No member checks whether the bytes exist when it votes on a commit, so a reference can land before the bytes have moved anywhere. An app that wants the bytes on the network before anyone can see the reference commits twice: first a row that holds only the reference, which is what authorizes the cohort to store the blob; then, once durability has risen, the row people act on. Upstream pins the pattern over two real machines in `packages/quereus-plugin-optimystic/test/two-node-blob-reference.integration.spec.ts` — do not reproduce it here.

Two Sereus-specific things an app has to be told, and they are the reason this document exists rather than a link to upstream:

**Never wait unconditionally for `majority` or `full`.** With the prereq ticket's default, a party of phones has no member that accepts blobs, so the class stays `local` for ever and a wait on `majority` never returns. An app waits with a deadline, shows "still only on this device" when it expires, and commits the second row anyway — the reference is resolvable, because a committed reference is always backed by at least the writer's copy and a reader that cannot reach it sees "not yet" rather than a broken file. A party that wants a second copy includes an always-on machine; that is the same answer `docs/cadre/node.md` already gives for strand availability.

**In offline mode the announcement waits for the queue.** A queued transaction's reference pins are released, and the blob announced, only when the queue finishes with it, so nothing about durability moves while a strand is offline. An app showing attachment state has to read that as queued rather than as failed.

Also worth one line each: a put made outside a transaction is held for the plugin's unstaged holding period (24 hours by default, left at the default here — nothing measured says otherwise) and then swept, so an app that puts bytes and never commits a row referencing them loses them, deliberately; and a blob put inside a transaction that the transaction never references loses its bytes when the transaction ends, which is upstream's documented footgun and the reason the normal shape is to put outside any transaction.

## The document

Make `docs/strands/blobs.md`, "Large values in a strand", and add it to the `strands/` list in `docs/README.md`.

One owning document rather than spreading this across four, for two reasons: it is one subsystem with its own mechanism, and the docs that would otherwise carry it are at or near their budgets (`docs/strands/writes.md` has about 155 words of headroom, `docs/cadre/node.md` about 210). It owns: what a blob is here and the one-line pointer to upstream for the mechanics; declaring the column; the API, with the `StrandDatabase.blobs` shape and what each call promises; path access, the `'verify'` decision and which platforms have it; the two-commit pattern and the three app rules above; what holding means for an app, linking to `docs/cadre/node-storage.md`, which owns the role's behaviour; and a "Limits and accepted tradeoffs" section carrying the `'verify'` cost, the Node-only path access, the unstaged holding period, and the one-writer-per-store rule.

Then the small edits:

- **`docs/schema-guide.md`** — a short `### Large values` under "Tables, keys and constraints" with one `sql schema` example declaring a `blobref` column and a link to the new document, and the `blobref` limit bullet replaced by what is actually still missing: path access is Node-only, so a phone's bytes still cross the JavaScript bridge (ticket `feat-rn-piece-store-puts-and-reads-blobs-by-file-path`). Do not delete the bullet outright — the old one told apps not to use the column, and the new one tells them the one thing that is still slower than it should be.
- **`docs/api.md`** — one row in the `StrandDatabase` table beside `offline`, pointing at the new document.
- **`packages/quereus-plugin-sereus/README.md`** — a `## Large values` section after "Durability and offline mode": the result's `blobs`, `pathAccess()`, the `blob_paths` mode this package sets, and the re-exported types. **`packages/cadre-core/README.md`** — the same in one paragraph, linked to the new document.
- **`.release-notes.pending.md`** — a section for app builders: a `blobref` column is now usable, how an app puts and reads, the two-commit pattern, the phone's holding default from the prereq ticket together with the `roles.blobHold` config key and `CADRE_ROLE_BLOB_HOLD` variable an operator sets it with (the prereq deliberately shipped no note of its own, since no schema declared a `blobref` column for it to affect), and that path access is Node-only for now. This section is also the answer to items 2 and 3 of the draft reply in `tickets/complete/5-optimystic-1-30-release-notes-and-fold.md`, which was never posted; posting to the issue stays a human's call, so leave the draft where it is and note in the handoff that the release note now carries the substance.

## The stale note at `compose-strand.ts`

The `NOTE:` at `pluginConfig.storageFactory` says a `network` connection over a client node "holds no blocks and so carries no blob service", leaving the plugin to build one over memory. **That reason is false at Optimystic 1.30.0 and later**: `blobs` is declared on `OptimysticNodeAttachmentsBase`, so serving and client nodes both carry it, precisely because the machine a blob is put on holds its only copy until a row referencing it commits. Read upstream's `resolveBlobBackend`: for a `network` transactor it takes `node.blobs` off the registered node and only falls through to a single-machine service over `storageFactory` when there is no node or the node carries no blob service. Every real Sereus path registers a node built by `createLibp2pNode`, under the key the plugin derives (`strand-<id>:0`, matched against `registerLibp2pNode`'s own `${networkName}:0`), so no Sereus connection has ever been at risk of a memory blob store on the `network` path.

So there is no defect to fix, and the plan ticket's fourth remaining item is withdrawn. Two things to do instead:

- Replace the `NOTE:` with what is true: the key name is the load-bearing part, and the blob store of a `network` connection comes from the node's own `NodeOptions.storage` rather than from this factory. Keep the existing first half about the key name and its warm-restart cases.
- Drop the `resolvedTransactor === 'local'` condition and pass `storageFactory` whenever `storage` is defined. It is inert on `network` (nothing asks for it: the node is registered and carries its own blobs) and correct on `test` with an injected node, where today a blob service would be built over memory beside real storage. One branch fewer, and the whole class of "which transactors get the real stores" stops being a question. Verified safe against upstream: `storageFor` is read only by the local transactor's block store, by a node the plugin builds itself, and by the single-machine blob service; the only other reader is a schema-manager cache fingerprint, where the value only changes which cache key is used.

## Edge cases and interactions

- **A hibernating or syncing strand.** `instance.database` is unset, so `.blobs` is unreachable, exactly as it is for `offline` and `getDatabase()`. The document says to check `database` first, as `docs/api.md` already does.
- **A `BlobPathAccess` captured across a quiesce and resume.** Upstream's object holds the backend it was taken over, and a resume rebuilds the runtime and the composition. So an app must call `pathAccess()` when it needs it rather than caching the pair for the life of the strand. State it where the method is documented.
- **A put interrupted by hibernation or a stop.** The pieces a put flushed stay in the piece store and the pin, if its record was flushed, survives — storage is the same scope reopened on resume. A put that never wrote its record leaves orphan pieces for the piece sweep. Nothing to build; verify by inspection and say it in the document's limits.
- **Closed-strand admission.** The blob protocol is already gated: `StrandRevocationEnforcer.authorizeStream` admits by peer and not by protocol, so a peer this machine holds no claim for cannot stat, get or announce a blob either. Verify by reading that method and `docs/strands/app-schema.md`'s existing statement that the per-stream check covers the blob protocol; no change.
- **A client node's blobs.** A client is in no cohort, so its blobs are only ever the ones it put, pinned or read, and its copy drain is what gets a blob it put out to the strand's serving machines. Its blob service is real, and its storage scope exists for exactly this. One sentence in the document; no code.
- **A full cohort.** A member with no room answers `out-of-space`, which is not remembered and is retried on a later pass, so a put whose cohort is momentarily full is a deferral rather than a failure. Distinct from `cohortOutOfSpaceOf`, which is about a BLOCK write being refused; do not conflate them in the document.
- **Two processes over one strand's storage.** Upstream states plainly that a blob store has one writer per machine and that two processes reconciling pins could release a pin the other's open transaction relies on. Sereus already gives one storage scope per strand per node and `levelDbNodeStorage` refuses a second open over one handle, so this is the same constraint the block store is already under. Record it in the limits; nothing to build.
- **The browser's direct `connectToStrandBrowser` path** creates its own serving node with no `blobs` option, so eager holding and no path access. No app in this repository uses it — `reference-app-web` goes through cadre-core's edge node — so there is nothing to wire and no setting to add. Leave a `NOTE:` at that `createNode` call saying so, with what to pass if an app ever connects that way directly. A tripwire, not a ticket.
- **A build without the type.** Upstream refuses both opening and writing a catalog record for a table with a `blobref` column when the type is unregistered, naming the table and the column, so an older Sereus that lacks the type cannot silently make the table unopenable. Worth a sentence: an app adding a `blobref` column raises its schema version, and the existing app-schema version machinery is what stops an older member writing to it.

## Tests

One new e2e file, `packages/quereus-plugin-sereus/test/e2e/blobref.e2e.spec.ts`, over the `local` transactor on `fileNodeStorage` — the lowest layer that reproduces "an app has no supported way to put the bytes or read them back", and the first exercise of a declared `blobref` column anywhere in this repository, which is exactly what the limit bullet said was missing. Follow `local-transactor.e2e.spec.ts`: every session closes the storage it opened, which is what makes a reopen a real one.

Four cases, each a distinct behaviour:

- A schema declaring a `blobref` column opens, and a put through `result.blobs` gives a reference that inserts and reads back out of the row. This is the type registration, the service passthrough and the round trip in one.
- The bytes survive a reopen of the same storage path: a second session reads the row and streams the blob back byte-identical. This is the half the storage adoption claimed and nothing in this repository has ever checked end to end.
- `pathAccess()` is present on this backend, and `putFile` of a file gives the **same reference** a stream put of the same bytes gives, with `readToFile` writing them back. The equality is the property that matters: it is what lets a host move between the two forms freely, and it is the only thing that would catch the mode or the piece size being wired wrongly.
- A value that is not a well-formed reference is refused where it is written. One case, because the refusal is upstream's type and this proves only that Sereus registered it.

Do not add: a test that `storageFactory` is passed unconditionally (the reopen case above is the assertion, since a memory store loses the second session's bytes); a Sereus copy of the two-commit pattern (upstream's two-machine integration spec owns it); or an integration scenario. An integration scenario proving durability rises past `local` across two real machines is worth having eventually, but it needs an app in this repository that uses the column, which is the backlog ticket's business — say so in the handoff rather than building it here.

`schema-guide-examples.spec.ts` must register the `blobref` type for the guide's new example to plan: `db.registerType('blobref', BLOBREF_TYPE)` with `BLOBREF_TYPE` imported from `@optimystic/quereus-plugin-optimystic` (exported from its package root for exactly this). One line in `guideDatabase()`, with a comment saying the production path gets the same type with the plugin's `types` registration. Do not register the whole Optimystic plugin there — it would build a collection factory and a blob store the guide harness has no use for and would have to dispose.

## TODO

- Plugin: `StrandBlobService` in `types.ts` as the `Pick` above, with the reasoning for the three omissions; `blobs` on `SereusPluginResult`; add `blobs` to the local `OptimysticPluginResult` shim and pass it through in `composeStrand`.
- Plugin: re-export the blob vocabulary (`isBlobRef`, `parseBlobRef`, and the types and error classes listed above) from `src/index.ts`.
- Plugin: set `blob_paths: 'verify'` in `registerStrandPlugins`; replace the stale `storageFactory` `NOTE:` and drop its transactor condition.
- Plugin: the `NOTE:` at `connect-browser.ts`'s `createNode` about eager holding and no path access on that unused direct path.
- cadre-core: new `strand-blobs.ts` with `StrandBlobs`; keep the handle in `StrandDatabase.initialize` and add the `blobs` getter; `blobs: { paths: 'verify' }` in `buildStrandRuntime` beside the prereq's `hold`; re-export `StrandBlobs` and the vocabulary from `src/index.ts`.
- Tests: the new `blobref.e2e.spec.ts`; the type registration in `schema-guide-examples.spec.ts`.
- Docs: new `docs/strands/blobs.md` and its line in `docs/README.md`; `### Large values` plus the rewritten limit bullet in `docs/schema-guide.md`; the `StrandDatabase` row in `docs/api.md`; the README sections in both packages; the release-note section.
- Validate: `yarn lint`, then `yarn workspace @serfab/quereus-plugin-sereus typecheck`, `build` and `test` (the plugin must be rebuilt before cadre-core compiles against it), then `yarn workspace @serfab/cadre-core typecheck`, `build` and `test`. Run `yarn check:docs` on its own too — it is what catches the new document's word and link budgets. The integration suite is not this ticket's to run: nothing in it declares a `blobref` column.
- Report in the handoff: whether `pathAccess()` was actually non-`undefined` under the e2e (which is the whole proof that `'verify'` plus `FilePieceStore` reached each other), and the measured time of the `putFile`-equals-`put` case, since that is the only figure this repository will have for the native path.
