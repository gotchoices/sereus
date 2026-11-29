description: Apps can attach a large file (a photo, a document) to a row, and those files now survive a restart, but an app still has no supported way to hand us the bytes or read them back — and a phone keeps every file its group shares rather than only the ones it sent or opened.
architecture: docs/schema-guide.md#limits-and-accepted-tradeoffs
files: packages/cadre-core/src/strand-instance-manager.ts (the strand node's options), packages/cadre-core/src/node-roles.ts, packages/cadre-core/src/types.ts, packages/quereus-plugin-sereus/src/compose-strand.ts, docs/strands/app-schema.md, docs/schema-guide.md, ../optimystic/docs/blobs.md
prereq: adopt-optimystic-1-31-0
----

**Pulled from backlog for [gotchoices/sereus#67](https://github.com/gotchoices/sereus/issues/67).** The backlog tradeoff ("no Sereus app asks for attachments yet") no longer holds: sereus-chat sends photo and file attachments, and a shared drive per strand, on phones today over its own file layer, and will move them onto `blobref` once the items below land ([#62](https://github.com/gotchoices/sereus/issues/62) is their earlier proposal and comparison). The reporter's priorities, after persistence: (2) `hold: 'on-demand'` for the `device` class, (3) the strand node's blob service reachable from the app without reaching into `instance.libp2pNode.blobs`. They offer to test on a Galaxy S7 and S21 from a branch or prerelease.

**What Optimystic 1.31.0 adds, through `adopt-optimystic-1-31-0`.** Putting and reading a blob by file path (`node.blobs.paths`, `SqlBlobService.pathAccess()`, the registration setting `blob_paths`: `'off'` by default, `'verify'` or `'trust'`), so the bytes do not cross the JavaScript bridge as base64. Chat measured a 1 MB photo on an S7 at 1.1–1.4 s through JavaScript against 0.18–0.57 s natively. The app-facing API below should offer the path forms where the node's piece store supports them. Only `FilePieceStore` (Node) offers file access today, so on React Native, NativeScript and the browser the path forms are absent until those stores offer it; say so in the API's docs. Decide which `blob_paths` mode each node class gets, with `'verify'` as the default where it is on.

**Before planning:** ask the reporter to re-run `blob-survives-hibernate.mjs` on 1.25.0 (the 1.30 adoption should already make it pass); the draft reply in `tickets/complete/5-optimystic-1-30-release-notes-and-fold.md` asks the same and was never posted.

# Strand blobs an app can actually use

## Where this stands

Optimystic calls a large value stored outside a row a **blob**: it is cut into content-addressed pieces, kept outside transactions, copied to the machines responsible for it, and referenced from a SQL row by a `blobref` column (`../optimystic/docs/blobs.md`).

**The storage half landed with the Optimystic 1.30 adoption — do not redo it.** A node now takes one `NodeStorage` carrying its blocks, its node-local records and its blob pieces together, and that value has no part a platform can leave out, so every platform in this repository passes all three. Blob pieces and blob records survive a restart on the CLI, both phone kits and the browser; a strand client gets a storage scope too, since the pieces it holds may be its host's only copy; and the `NOTE:` in `peer-join-backfill.ts` that asked for a key-value store on strand nodes is answered. That was the first of the three things [gotchoices/sereus#67](https://github.com/gotchoices/sereus/issues/67) asked for. The limit line in `docs/schema-guide.md` now says what is actually left.

## What remains

**The hold choice.** Optimystic's `NodeOptions.blobs.hold` decides whether a node keeps every blob its cohort is responsible for (`'eager'`) or only what it put, pinned or read (`'on-demand'`). A phone should not store the group's photo library because it is a cohort member. `'on-demand'` for a device and `'eager'` for a server is the wanted behaviour; the open question is whether that follows the node class or becomes a fifth entry in the `roles` block, which is where every other per-machine behaviour decision now lives.

**The app-facing API.** An app needs a way to hand bytes to its strand and get back the reference it writes into a row, and a way to read the bytes behind a reference it read. Both exist on the strand node's blob service today and are reachable only by reaching inside the instance (`instance.libp2pNode.blobs`), which is not a supported surface. Decide where this belongs: on the strand handle an app already holds, or through the SQL plugin keyed on the table.

**The two-commit pattern, in `docs/strands/app-schema.md`.** No member may see a reference before the bytes have moved, which means the bytes are put and copied first and the row carrying the reference is committed second (`../optimystic/docs/blobs.md` → "Committing a reference"). An app that writes the row in one transaction with the put publishes a reference its partners cannot resolve.

**A `network` connection over a client node builds its blob service over memory.** `composeStrand` passes the storage to the Optimystic plugin's `storageFactory` on the `local` transactor only, so a connection made over a client node — which holds no blocks and carries no blob service of its own — leaves the plugin to build one over memory piece and key-value stores even though the connection was handed real ones. Unreachable while no schema declares a `blobref` column, and a `NOTE:` sits at the site; it becomes a real defect the moment one does.

**Then remove the limit.** `docs/schema-guide.md` → "Limits and accepted tradeoffs" tells an app not to declare a `blobref` column. That line goes when the three above are done, not before.
