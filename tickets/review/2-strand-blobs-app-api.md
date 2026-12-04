description: An app can now store a large file — a photo, a document — on a strand and read it back, through a handle on the strand it already holds. Review the new surface, the writing order it documents, and the three places the file-path mode is turned on.
architecture: docs/strands/blobs.md
files: packages/quereus-plugin-sereus/src/types.ts, packages/quereus-plugin-sereus/src/compose-strand.ts, packages/quereus-plugin-sereus/src/connect.ts, packages/quereus-plugin-sereus/src/connect-browser.ts, packages/quereus-plugin-sereus/src/index.ts, packages/quereus-plugin-sereus/test/e2e/blobref.e2e.spec.ts, packages/quereus-plugin-sereus/test/schema-guide-examples.spec.ts, packages/cadre-core/src/strand-blobs.ts, packages/cadre-core/src/strand-database.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/index.ts, docs/strands/blobs.md, docs/schema-guide.md, docs/api.md, docs/cadre/node-storage.md, docs/README.md, packages/quereus-plugin-sereus/README.md, packages/cadre-core/README.md, .release-notes.pending.md
----

Second of two tickets for [gotchoices/sereus#67](https://github.com/gotchoices/sereus/issues/67); the holding default landed as `strand-blob-hold-is-a-node-role`. This one shipped the app-facing surface for a strand's large values, the writing order that makes a committed reference resolvable, and the removal of the limit that told apps not to declare the column.

## What landed

**The handle.** `StrandDatabase.blobs` (cadre-core) and `SereusPluginResult.blobs` (the plugin) hand out the SQL plugin's blob service, narrowed to nine methods: `put`, `pathAccess`, `read`, `stat`, `fetch`, `pin`, `unpin`, `onProgress`, `onDurability`. `announce`, `pinsOf` and `listPins` are deliberately omitted, with the reason recorded at the type — the SQL layer announces every reference a commit stages, and the other two are how the plugin's own reconciliation finds what it owes. Unlike `offline`, `blobs` is never `undefined`: nothing configures it and the backend resolves on first use, so a strand whose app never touches it builds no blob store.

It is the plugin's service and not the libp2p node's (`node.blobs`), because only the plugin's carries the pin discipline — a put pinned under the open transaction, a staged reference announced when the commit lands. `cadre-core`'s `StrandBlobs` re-states the same `Pick` over the plugin's type rather than aliasing it, so a method the plugin stops exporting is a compile error in cadre-core.

**The vocabulary.** `isBlobRef`, `parseBlobRef`, the `BlobRef`/`BlobPutResult`/`BlobStat`/`BlobDurability`/`BlobPathAccess`/`BlobProgressEvent`/`BlobDurabilityEvent` types and the `BlobRefError`/`BlobUnavailableError`/`BlobCorruptError`/`BlobImportError` classes are re-exported from the plugin and from cadre-core, for the `cohortOutOfSpaceOf` reason: an app reads a reference out of a row as a plain `string` and declares neither the plugin's dependencies nor `@optimystic/db-core`.

**File-path mode `'verify'`, at three sites, not the two the plan named.** The plan listed `NodeOptions.blobs.paths` in cadre-core's `buildStrandRuntime` and `blob_paths` in the plugin's `registerStrandPlugins`. Reading the resolution order showed a third: on the `network` transactor the connection's blob service IS the registered node's, so the plugin-level `blob_paths` never reaches it, and the plugin's own Node entry (`connect.ts`) created its node with no `blobs` option at all. A `network` connection through `connectToStrand` on file storage would therefore have answered `pathAccess()` as `undefined` on the one platform that has path access. `connect.ts` now passes `blobs: { paths: 'verify' }`; `hold` is left at Optimystic's default there, since a host that wants a holding policy builds its own node as cadre-core does. **This third site has no test — see Gaps.**

**The stale `storageFactory` NOTE, replaced and its condition dropped.** The old comment said a `network` connection over a client node "holds no blocks and so carries no blob service"; that is false at Optimystic 1.30.0 and later — `blobs` is on `OptimysticNodeAttachmentsBase`, and `resolveBlobBackend` takes `node.blobs` off the registered node for a `network` transactor. So there was no defect, and the plan's fourth item was withdrawn. `storageFactory` is now passed whenever `storage` is defined: inert on `network`, correct on `test` with an injected node (where a blob store would otherwise be built over memory beside real storage), one branch fewer.

**Docs.** New `docs/strands/blobs.md` ("Large values in a strand") and its line in `docs/README.md`; a `### Large values` section plus a rewritten limit bullet in `docs/schema-guide.md`; a `StrandDatabase` row in `docs/api.md`; `## Large values` in both package READMEs; a release-note section for app builders.

## Using it

```ts
const blobs = node.getStrand(strandId)?.database?.blobs;   // `database` is unset while syncing or hibernating
const paths = await blobs.pathAccess();                     // undefined off Node.js — keep the stream path
const put = paths ? await paths.putFile(localPath) : await blobs.put(streamOf(localPath));
await db.exec('insert into App.Attachment (Id, Content) values (?, ?)', [id, put.ref]);
// later, from a row:
const bytes = blobs.read(parseBlobRef(row.Content));
```

The three app rules the document exists to state: **never wait unconditionally for `majority` or `full`** (a party of phones holds on demand, so the class stays `local` for ever and such a wait never returns — wait with a deadline, say "still only on this device", commit anyway); **in offline mode nothing about durability moves** until the queue finishes with the transaction; **a full cohort is a deferral**, not the `CohortOutOfSpaceError` a block write raises.

## Tests

One new file, `packages/quereus-plugin-sereus/test/e2e/blobref.e2e.spec.ts`, over the `local` transactor on `fileNodeStorage` — the lowest layer that reproduces "an app has no supported way to hand us the bytes", and the first exercise of a declared `blobref` column anywhere in this repository. A 1 MiB deterministic payload, so the blob is really cut into several 256 KiB pieces and a list piece.

| Case | What it verifies |
| --- | --- |
| puts a value, holds its reference in a `blobref` column and reads the bytes back | The type registration on a strand connection, the service passed through to the result, and the round trip in one. |
| keeps the bytes across a reopen of the same storage path | The pieces are in the storage this connection was given, not a memory store beside it — the half the 1.30 storage adoption claimed and nothing here had ever checked end to end. This is also the assertion that covers `storageFactory` being passed unconditionally; a memory store would lose the second session's bytes. |
| puts and reads by file path, giving the same reference a stream put gives | `blob_paths: 'verify'` actually reaching a `FilePieceStore`, and reference equality between the two forms — the one assertion that would catch the import mode or the piece size being wired wrongly, since a different cut or digest gives a different reference for the same bytes. |
| refuses a column value that is not a well-formed reference | Only that Sereus registered the type, rather than reading the column as plain text. The rule itself is upstream's. |

One line added to `schema-guide-examples.spec.ts`: `db.registerType('blobref', BLOBREF_TYPE)`, so the guide's new example plans. Registering the whole Optimystic plugin there would build a collection factory and a blob store the harness has no use for.

Not added, deliberately: a Sereus copy of the two-commit pattern (upstream's `two-node-blob-reference.integration.spec.ts` owns it over two real machines), and a test that `storageFactory` is passed (the reopen case is that assertion).

## What the run measured

- **`pathAccess()` was non-`undefined` under the e2e, with `mode === 'verify'`** — which is the whole proof that `blob_paths: 'verify'` and `FilePieceStore` reached each other. Asserted, not merely observed.
- **`putFile` of 1 MiB under `'verify'`: 40 ms**, on a Windows desktop with file storage. That is the only figure this repository has for the native path, and it is a desktop, not a device: the 0.2–0.6 s phone figures in the doc are the reporter's, from the upstream issue. The `verify`-against-`trust` comparison the doc names as the revisit condition is still unmeasured.

## Validation run

`yarn lint` (ESLint + `yarn check:docs`), `yarn check:docs` alone, `yarn typecheck` across the workspace, then `yarn workspace @serfab/quereus-plugin-sereus typecheck`/`build`/`test` (15 files, 153 passed, 1 todo) and `yarn workspace @serfab/cadre-core typecheck`/`build`/`test` (203 files, 2766 passed, 1 pre-existing skip). All green at the final state; the plugin was rebuilt before cadre-core compiled against it. The integration suite was not run — nothing in it declares a `blobref` column.

## Gaps, for the reviewer

- **`connect.ts`'s `blobs: { paths: 'verify' }` is untested.** No spec exercises the plugin's own `network` connect with no injected node: the networked e2e builds its node in the spec, so it would assert that node's options rather than Sereus's. Weigh whether this deserves a test; the argument against is that it is one literal field forwarded into an option type, and upstream's own `blob-paths-setting.spec.ts` covers the chain that carries the mode in an optional field. The argument for is that this exact kind of gap is what I found by reading, not by a failing test.
- **Two tripwires parked as `NOTE:` comments, not tickets.** At `compose-strand.ts`'s `storageFactory`: the unconditional pass is inert on `network` only while the node key the plugin derives (`strand-<id>:0`) matches `registerLibp2pNode`'s, which holds because nothing passes a port; add a port to `pluginConfig` and upstream builds a second libp2p node over the same piece store. At `connect-browser.ts`'s `createNode`: the browser's direct path gets eager holding and no path access, which matters to nobody today because no app in this repository takes it, with what to pass if one ever does.
- **Nothing proves durability rising past `local` across two machines here.** That needs an app in this repository that declares the column, which is `feat-rn-piece-store-puts-and-reads-blobs-by-file-path`'s neighbourhood rather than this ticket's. Recorded in the new document's limits.
- **One file beyond the plan's list:** `docs/cadre/node-storage.md`'s limits bullet still said "an app has no supported way to put or read these bytes yet", which this ticket falsifies. Rewritten to point at the two-commit pattern instead.
- **The never-posted draft reply** in `tickets/complete/5-optimystic-1-30-release-notes-and-fold.md` is left where it is; posting to the issue stays a human's call. Its items 2 and 3 are now answered in substance by the `.release-notes.pending.md` section.
- **Verified by inspection, not by a test, and stated in the document:** closed-strand admission already covers the blob protocol (`StrandRevocationEnforcer.authorizeStream` admits by peer, not by protocol); a put interrupted by hibernation resumes into the same storage scope, with orphan pieces left for the piece sweep; a client node's blobs are only ever the ones it put, pinned or read; a build without the `blobref` type refuses to open or write a catalog record for such a table rather than silently misreading the column.
