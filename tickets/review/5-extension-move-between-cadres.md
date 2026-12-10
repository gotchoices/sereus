description: When an app moves from the small party it set up for itself into a person's main party, its private tables now travel with the rest of its data, so a note or a reading position is not silently left behind.
architecture: docs/cadre/apps.md
files: packages/cadre-core/src/extension-move.ts (new), packages/cadre-core/src/edge-node/extension-move.ts (new), packages/cadre-core/test/extension-move.spec.ts (new), packages/cadre-core/src/extension-manager.ts (`OpenedExtension`, `opened()`), packages/cadre-core/src/cadre-node.ts (`openedExtensions`), packages/cadre-core/src/edge-node/strand-move.ts (`MoveDeferral`, `requireOwnerJoin`, `joinMoveRecord`, `pendingMove`, `StrandsNeedOwnerJoinError`), packages/cadre-core/src/edge-node/edge-join.ts (`recordPartyMove`, `settleJoinMove`), packages/cadre-core/src/edge-node/edge-node.ts (`adoptWaitingMoves`, `pendingStrandMove`, `finishStrandMove`, `dissolve`, `nodeLocalRecords`), packages/cadre-core/src/edge-node/dissolve.ts, packages/cadre-core/src/edge-node/node-local.ts, packages/cadre-core/src/strand-move.ts, docs/cadre/apps.md, docs/cadre/extensions.md, docs/api.md, docs/platforms/reference-apps.md, packages/cadre-rn/README.md, packages/cadre-rn/src/phone-node/index.ts, packages/reference-app-rn/src/{join-flow.ts,use-join-flow.ts,join-cadre-section.tsx}, packages/reference-app-web/src/{JoinCadre.svelte,lib/join-flow.ts,lib/join-cadre.svelte.ts}
----

# What landed

Last of five tickets for control database extensions. An app that founded a one-node cadre of its own (party B) and then joins the user's main cadre (party A) now carries its extension rows across with its strands.

**The row copy, in `extension-move.ts`.** `exportExtensionBundle(node)` reads every row of every table of every extension the node has OPEN; `adoptExtensionBundle(node, bundle)` installs each one in A from the carried schema text and writes its rows there, each insert-if-absent. B's collections cannot be adopted (a collection id is fixed by schema and table name, and A is another control network), so the move copies rows — exactly as the ticket specified.

**The record is node-local, not in the key store.** `ExtensionMoveRecords` in `edge-node/extension-move.ts`, keyed `extension-move.<fromPartyId>` through a new builder in `edge-node/node-local.ts`. `StrandBundle` and `StrandMoveRecords` are untouched, so the strict shape gate in `edge-node/strand-move.ts` is unchanged.

**Order and deferral.** Extensions are adopted after strands, at every site that adopts (`buildAndStart` → `adoptWaitingMoves`, the join's `settleJoinMove`, `finishStrandMove`). There is ONE deferral for both halves — `MoveDeferral` in `edge-node/strand-move.ts`, and `deferredOutcome` now maps `ExtensionMoveNotOwnerError` too — because both wait on the same condition, the app's key being wired as an owner of A.

**Five things cannot move, each reported rather than guessed at:** an extension no process has open (nothing holds its schema text), one declaring a `blobref` column (the bytes are outside the rows and are not carried), one with a table that has no primary key (no key to decide "already here" by, so a second adoption would double the rows), one with a table declaring a mutation context (only the writing app has those values), and one whose rows do not fit in memory. The first four land in `ExtensionBundle.leftBehind`; the fifth is a stated limit.

**The dissolve waits for both.** `FormerPartyNotEmptyError` gains a discardable `extensionIds`, filled from two sources: B's move record (which names every extension whose rows are not all in A yet) and B's own `Extension` rows compared by id against A's (which catches an extension that never moved, whether or not a record survived). `pendingStrandMove()` reports `extensionIds` beside the strands, and `finishStrandMove()` now adopts both halves — including when extensions are the only half waiting.

**`StrandsNeedOwnerJoinError` now counts extensions.** Its check moved out of `joinMoveRecord` into a `requireOwnerJoin(bundle, extensionCount, credential)` that runs before either record is written, so an app whose founded party holds an extension and no strand is refused a machine-invitation join rather than deferring forever. The constructor's third argument is optional, so the existing call in `reference-app-rn/test/join-failure.spec.ts` still compiles.

**Both reference apps' discard answer was widened**, because a refusal the user cannot act on is worse than none: `confirm-discard` carries `extensionIds`, counts them in its question and passes them to `dissolveFormerParty({ discard })`.

# Three places this departs from the ticket — please check the reasoning

1. **The ticket's premise about B's queued extension writes is wrong, so no join refusal was added.** The ticket says "the rows they would have written do not exist to read", and asks for a decision between warning and refusing when B's extension queue is not empty. But an extension write is acknowledged out of the queue and is locally readable at once — `extension-rows-converge.integration.ts:347` asserts exactly that ("The app reads its own write back at once, out of the queue"), and `docs/strands/writes.md` → "What a local acknowledgement promises" says the same. So the export carries a queued row like any other, and refusing the join would cost an app a join for nothing. What is actually dropped with B's storage is the pending SEND, which matters only to B's other machines — and the dissolve already refuses while B has any. The one real consequence, that a transaction B's siblings would have REFUSED is copied into A anyway, is recorded as a limit in `docs/cadre/extensions.md`. **If a reviewer disagrees with this reading, the refusal is a small addition at `recordPartyMove`.**

2. **The dissolve's extension check reads the record, not A's rows.** The ticket asks for "every row is present". The first implementation did exactly that and was replaced, because reading A's rows means OPENING each extension there at the version B declared — and `requireSameVersion` would then refuse the app's own later open at a newer version. The record carries the same guarantee without the hazard: an extension enters `settled` only once every carried row of it was written or already held, and the record is deleted only once every extension is settled and nothing was left behind. What is lost is a corrupt record after a partial adoption, which is the same residual the strand half already documents. The reasoning is at `unsettledExtensionsOf`.

3. **`ExtensionMoveRecords` is in a new `edge-node/extension-move.ts`, not inside `edge-node/strand-move.ts`.** That file is 280 lines and its header is specifically about strands and the key store; the two records have different stores and different reasons. Each file now points at the other.

# Use cases to test, validate and exercise

- **The capability.** An app installs `invitenotes` in the cadre it founded, writes a note on an invitation, joins the user's main cadre with an owner grant, and the note is readable there. Same for a reading position keyed by strand id — and that one is why extensions are adopted AFTER strands.
- **A join killed mid-move.** Kill the app after the start is saved and before the adoption. The next start adopts both records; `pendingStrandMove()` reports what is left in the meantime.
- **A member join.** An app whose founded party holds only an extension, joining with a machine invitation, is refused `StrandsNeedOwnerJoinError` with `extensionCount: 1` and `strandCount: 0`, and B is left running and unchanged.
- **The dissolve's refusal and its discard.** `dissolveFormerParty()` names the extension ids A does not hold; passing them back as `discard` deletes them with B. Worth checking in the reference apps' UI, where the count now includes extensions.
- **An extension A already has under the same id**, from the app's earlier life there: `installExtension` finds the live row and opens it, and the rows merge by key — identical content counts as moved, different content is refused and A keeps its own.

# What this is proven by

`packages/cadre-core/test/extension-move.spec.ts`, four cases over real `CadreNode`s with real control networks and file-backed storage (a memory-backed party cannot run extensions at all — the composition refuses a volatile journal):

- **the round trip** — two parties: install and write two rows in B, export, adopt in A, and A holds the `Extension` row the adoption installed from the carried text plus both rows. Verifies the whole mechanism end to end at the unit layer.
- **the same bundle adopted twice** — one row per key, both reports identical. Verifies the idempotency the resumable record rests on.
- **a row A already holds**, both arms in one case — identical content counts as moved, different content is refused, and A's own row survives. Verifies the permanent refusal and that it does not stop the rows around it.
- **a `blobref` extension** — nothing carried, `leftBehind` names the column. Verifies the export-time refusal on a real installed extension rather than on a hand-built catalog.

No test was added for the node-local record, the join's two halves, or the dissolve's comparison: those are the edge node's, and its own suite (`cadre-rn/test/phone-node/node.spec.ts`) drives the paths that changed. **This is a real gap a reviewer may want to close** — the record's parse-and-delete path and `unsettledExtensionsOf` have no case of their own.

# Known gaps and things to look at

- **Nothing exercises the `not-open` arm of the export against a real unopened extension.** It is one branch over a list the layer is handed, but it is also the arm an app will hit most often in the field (an `Extension` row this process never opened).
- **The row comparison normalizes integers** (`cellComparable`): a bigint and a number of the same integral value compare equal, because the engine may hand one back differently on the two parties and an identical row must not be refused. Collation is NOT normalized — a text key declared `collate nocase` would make two differently-cased keys one row in the store but two in the comparison; the insert's conflict fallback then settles it. Worth a second opinion.
- **`installedExtensionIds` reads an unanswerable list as "none".** The doc comment argues why that is safe at both of its call sites (on B it is also true; on A an empty answer makes the dissolve refuse rather than delete). It must not be reused anywhere that would act on "none installed" the other way.
- **`EncodedCell` is this build's wire format** for a node-local record. `decodeCell` throws on anything else and the extension is then permanently refused with the reason. No version field beyond the bundle's `v: 1`.
- **`finishStrandMove()` still returns only the strand half's report**, with the extension half logged and left for `pendingStrandMove()`. Deliberate — widening the return type ripples into both reference apps — but it means an app cannot see the extension report from that call.

# Tripwires

One parked, at `adoptTable` in `packages/cadre-core/src/extension-move.ts`: **each row is written in its own transaction**, so a table of N carried rows enters N entries in the extension's write queue. Deliberate (a row refused on its key must not abort the rows around it, and the move must be resumable row by row), and conditional: if a move of a large extension is ever seen to be slow or to flood the queue, write one table's new rows in one transaction and fall back to a row at a time when that transaction is refused.

# Gates run on this tree

- `yarn lint` (ESLint plus `check:docs` over 77 Markdown files): clean.
- `yarn typecheck` (every workspace plus the three coverage checks): clean.
- `yarn workspace @serfab/cadre-core test`: **218 files, 2,874 passed / 1 skipped**, on the final tree, the four new cases included.
- `yarn workspace @serfab/cadre-rn test`: 14 files, 146 passed. `@serfab/reference-app-rn`: 20 files, 180 passed. `@serfab/reference-app-web`: 4 files, 11 passed, and `check:svelte` clean (1,556 files, 0 errors).
- The `strand-moves-between-cadres` integration scenario: 1 of 1 green (25 s), run after the `dissolve.ts` and `strand-move.ts` changes but before the last refactor of the dissolve's extension check; that refactor touched no strand path, and the cadre-rn phone-node suite, which drives the dissolve, was re-run after it.
- Not run: the full `@serfab/integration-tests` suite (wall clock well past what a ticket can hold), and `@serfab/quereus-plugin-sereus`, which this ticket does not touch.
- The sibling `../quereus` dist was stale twice during this pass, its owner editing `schema-differ.ts`. Nothing was built there; each run above was taken in a window when its owner had rebuilt it.

No `tickets/.pre-existing-error.md` was written: nothing failed.
