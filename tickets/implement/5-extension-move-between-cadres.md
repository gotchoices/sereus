description: When an app moves from the small party it set up for itself into a person's main party, carry its private tables across with its other data, so a note or a reading position is not silently left behind.
prereq: edge-node-extensions
architecture: docs/cadre/apps.md
files: packages/cadre-core/src/extension-move.ts (new), packages/cadre-core/src/strand-move.ts (the NOTE at `adoptPendingJoin`, `readStrandHoldings`, `unheldBundleContent`), packages/cadre-core/src/edge-node/strand-move.ts (`StrandMoveRecords`, `adoptMovesInto`, `pendingMove`), packages/cadre-core/src/edge-node/edge-node.ts (`joinCadre`, `finishStrandMove`, `pendingStrandMove`), packages/cadre-core/src/edge-node/dissolve.ts, packages/cadre-core/src/edge-node/node-local.ts, packages/cadre-core/src/extension-manager.ts, docs/cadre/apps.md, docs/cadre/extensions.md
difficulty: medium
----

# An extension moves with the app

Last of five tickets for control database extensions. An app that founded a one-node cadre of its own (party B) and then joins the user's main cadre (party A) moves its strands across as data, because no node is ever in both parties (docs/cadre/apps.md → "Moving the app's strands"). Its extension tables have to move the same way, or the note the user wrote on an invitation and the reading position the app kept are silently lost at the join.

## Why this is a row copy and not a block copy

An extension's collections live on `control-<B>` and in B's control storage scope. A has a different control network and a different scope, and collection ids are fixed by schema and table name, so B's blocks cannot be reused: adopting them into A would be two histories of one collection id on two networks. **So the move copies rows.** The plan's "move the app's extension database whole" is the rule, implemented as every row of every table of each of the app's extensions.

## The record, and why it is not the strand bundle

Extension rows go in their **own** node-local record, not into `StrandBundle`.

- `StrandMoveRecords` keeps the strand bundle in the **key store**, because it holds read secrets, party keys and bearer invitations — and it carries a `NOTE` about expo-secure-store's 2048-byte records. An extension's rows are the wrong size and the wrong kind for that store.
- Extension rows were already replicated in plaintext to every machine of the party and written to each one's control store on disk, so a node-local record is the same exposure, not a new one.

So: an `ExtensionMoveRecords` over `EdgeNode.nodeLocalRecords()`, keyed `extension-move.<fromPartyId>` through a key builder added to `edge-node/node-local.ts` beside the others, holding `{ v: 1, targetPartyId, extensions: [{ id, installedVersion, schema, tables: [{ name, columns, rows }] }] }`. `StrandBundle` stays at `v: 1` and gains nothing, which keeps the strict shape gate in `edge-node/strand-move.ts` untouched.

## Export and adopt

**Export**, while B's node still runs, in a new `extension-move.ts` built over `CadreNode`'s public surface the way `strand-move.ts` is:

- the extensions to export are the ones **this node has open**, because `openExtension` was called with the definition and the manager holds it; an app uses its extensions, so it has opened them;
- an `Extension` row this process never opened cannot be exported, because A needs the schema text to create the tables. Report it, do not guess: a reconstructed declaration would be a second source for the schema;
- rows come from the extension's own catalog: the table list from the schema, the column list per table, `select *` per table;
- **refuse an extension whose declaration has a `blobref` column**, reporting it. Blob pieces live outside the rows and are not carried, and a moved row with a dangling reference is worse than a refused move. Document it as a limit.

**Adopt**, on A's node once the app's key is an owner there:

1. `installExtension` with the carried definition — which is already insert-if-absent against a live `Extension` row, and already refuses while A's node could fork, so the move inherits that protection;
2. per table, per row, an insert-if-absent: catch a primary-key conflict, read the live row, and count it moved when it matches and `refused` when it differs, exactly as `seatJoinRequest` resolves the same race. Every write is an ordinary extension write, so it is queued like any other and needs no owner signature;
3. a report in the shape of `StrandMoveReport` — `moved`, `refused`, `failed` per extension, with a row count — so a partial adoption can be retried by adopting the same record again.

The extension adoption runs **after** the strand adoption in `adoptMovesInto`, because a read position keyed by strand id is meaningless until A holds the strand.

## What the dissolve must wait for

`EdgeNode.dissolveFormerParty()` deletes B's local storage once A holds everything B holds (`unheldBundleContent` over `readStrandHoldings`). It must not delete B's control store while extension rows are unadopted — that store is where they live. Extend the check with an extension arm: B's extension record is not yet held until every extension in it is installed in A and every row is present. `pendingStrandMove()` should report an unfinished extension move too, so an app can tell the user what is still waiting.

## Edge cases & interactions

- **The record exists but the owner key is not wired yet.** Same `deferred` outcome the strand move has; the next start whose key is wired adopts it, and `finishStrandMove()` adopts it on demand. Reuse the existing deferral, do not add a second one.
- **The same record adopted twice** after a crash or a transient failure finishes what is left. One test: idempotency is the property the whole design rests on.
- **A row A already holds with different content** is `refused`, permanently, and A keeps its own. One test, with the matching row and the differing row as its two arms.
- **An extension installed in A already, under the same id, by the app's earlier life there.** `installExtension` finds the live row and opens it; the rows then merge by key under the rule above. By inspection.
- **An `Extension` row in B this process never opened** — reported, not guessed at. By inspection.
- **A `blobref` column** — refused and reported. By inspection; the declaration is inspected, not the rows.
- **A large extension.** The whole record is built and held in memory, and written as one node-local value. State it as a limit with a revisit condition (a streaming or chunked move), and say what the failure looks like if an app exceeds it, so a maintainer reading a report can recognise it.
- **Adoption while A's node could fork** is refused by `installExtension`, which makes the whole adoption deferrable rather than half-done. By inspection.
- **Rows queued in A's extension queue when the adoption finishes.** They land as the queue drains; the report says moved because the local commit is the acknowledgement. Say so in the report's doc comment, since "moved" otherwise reads as "the other machines have it".
- **B's own queued extension writes** that never drained are in B's journal and are not exported — the rows they would have written do not exist to read. Name it in the doc: an app that wants them carried drains its queue before the join, and `joinCadre` is a good place to say so in the error if the queue is not empty. Decide between warning and refusing when you write it; refusing is consistent with how a strand leave treats a held queue.

## Docs

- **docs/cadre/apps.md → "Moving the app's strands":** a subsection on extensions — the row copy and why the blocks cannot move, the separate node-local record and why it is not in the key store, the order (strands then extensions), and what the dissolve now waits for. Add extensions to "What stays in B" as well: adoption deletes nothing there either.
- **docs/cadre/extensions.md:** the limits this ticket adds (the whole extension in memory, no blobs, an unopened extension cannot move, queued writes in B are not carried).
- **The `NOTE:` in `strand-move.ts` at `adoptPendingJoin`** was corrected when this ticket was planned: it now states the row-copy rule, the separate record and the ordering, and cites this ticket. Once `docs/cadre/apps.md` says all of that, cut the NOTE down to a pointer at `extension-move.ts` — the project's rule is one home per fact.

## TODO

- Add the `extension-move.<partyId>` key builder to `edge-node/node-local.ts` and `ExtensionMoveRecords` beside `StrandMoveRecords`.
- Add `extension-move.ts` with the export and adopt halves and their report type.
- Have `ExtensionManager` expose the open extensions with their definitions, for the export.
- Wire both halves into `joinCadre`, `adoptMovesInto`, `finishStrandMove` and `pendingStrandMove`; extend `unheldBundleContent`/`readStrandHoldings` and the dissolve check.
- Decide and implement the behaviour when B's extension queue is not empty at the join.
- Specs: a round trip over two parties (export in B, adopt in A, rows present); the same record adopted twice; a row A holds with differing content; a refused `blobref` extension. One test per behaviour.
- Update docs/cadre/apps.md and docs/cadre/extensions.md, then trim the `strand-move.ts` NOTE to a pointer.
- `yarn workspace @serfab/cadre-core test`, the `strand-moves-between-cadres` scenario, and `yarn lint`.
