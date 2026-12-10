description: When an app moves from the small party it set up for itself into a person's main party, its private tables now travel with the rest of its data, so a note or a reading position is not silently left behind.
architecture: docs/cadre/apps.md
files: packages/cadre-core/src/extension-move.ts (new; `exportExtensionBundle`, `adoptExtensionBundle`, `installedExtensionIds`, `cellComparable`), packages/cadre-core/src/edge-node/extension-move.ts (new; `ExtensionMoveRecords`, `recordAfterAdoption`, `pendingExtensionMove`, `unsettledExtensionsOf`), packages/cadre-core/test/extension-move.spec.ts (new), packages/cadre-core/test/extension-move-record.spec.ts (new, review), packages/cadre-core/src/extension-manager.ts (`OpenedExtension`, `opened()`), packages/cadre-core/src/cadre-node.ts (`openedExtensions`), packages/cadre-core/src/edge-node/strand-move.ts (`MoveDeferral`, `requireOwnerJoin`, `joinMoveRecord`, `pendingMove`, `StrandsNeedOwnerJoinError`), packages/cadre-core/src/edge-node/edge-join.ts (`recordPartyMove`, `exportParty`, `settleJoinMove`), packages/cadre-core/src/edge-node/edge-node.ts (`adoptWaitingMoves`, `pendingStrandMove`, `finishStrandMove`, `dissolve`, `nodeLocalRecords`), packages/cadre-core/src/edge-node/dissolve.ts, packages/cadre-core/src/edge-node/node-local.ts, docs/cadre/apps.md, docs/cadre/extensions.md, docs/api.md, docs/platforms/reference-apps.md, packages/cadre-rn/README.md, packages/reference-app-rn/src/{join-flow.ts,use-join-flow.ts,join-cadre-section.tsx}, packages/reference-app-web/src/{JoinCadre.svelte,lib/join-flow.ts,lib/join-cadre.svelte.ts}
----

# What landed

Last of five tickets for control database extensions. An app that founded a one-node cadre of its own (party B) and then joins the user's main cadre (party A) now carries its extension rows across with its strands.

**The row copy.** `exportExtensionBundle(node)` reads every row of every table of every extension the node has OPEN; `adoptExtensionBundle(node, bundle)` installs each one in A from the carried schema text and writes its rows there, each insert-if-absent. B's collections cannot be adopted — a collection id is fixed by schema and table name, and A is another control network — so the move copies rows.

**The record is node-local, not in the key store.** `ExtensionMoveRecords`, keyed `extension-move.<fromPartyId>`. `StrandBundle` and `StrandMoveRecords` are untouched, so the strict shape gate in `edge-node/strand-move.ts` is unchanged.

**Order and deferral.** Extensions are adopted after strands, at every site that adopts (`buildAndStart` → `adoptWaitingMoves`, the join's `settleJoinMove`, `finishStrandMove`). One deferral covers both halves, because both wait on the same condition: the app's key being wired as an owner of A.

**Five things cannot move, each reported rather than guessed at:** an extension no process has open, one declaring a `blobref` column, one with a table that has no primary key, one with a table declaring a mutation context, and one whose rows do not fit in memory. The first four land in `ExtensionBundle.leftBehind`; the fifth is a stated limit.

**The dissolve waits for both halves.** `FormerPartyNotEmptyError` gains a discardable `extensionIds`, filled from B's move record and from B's own `Extension` rows compared by id against A's. `pendingStrandMove()` reports `extensionIds` beside the strands, and `finishStrandMove()` adopts both halves.

**`StrandsNeedOwnerJoinError` now counts extensions,** from a `requireOwnerJoin(bundle, extensionCount, credential)` that runs before either record is written, so an app whose founded party holds an extension and no strand is refused a machine-invitation join rather than deferring forever.

**Both reference apps' discard answer was widened:** `confirm-discard` carries `extensionIds`, counts them in its question and passes them to `dissolveFormerParty({ discard })`.

Implemented by `ticket(implement): extension-move-between-cadres`; one defect fixed in the review pass, below.

# What it is proven by

`packages/cadre-core/test/extension-move.spec.ts`, four cases over real `CadreNode`s with real control networks and file-backed storage (a memory-backed party cannot run extensions at all — the composition refuses a volatile journal): the round trip; the same bundle adopted twice; a row A already holds, in both arms (identical content counts as moved, different content is refused and A keeps its own); and a `blobref` extension, where nothing is carried and `leftBehind` names the column.

`packages/cadre-core/test/extension-move-record.spec.ts`, added by the review: the move record is deleted once every carried extension has moved, and keeps an extension the joined party refused for good so the dissolve still names it.

# Review findings

## Checked

The implement diff was read before the handoff summary: both new modules in full, the `ExtensionManager`/`CadreNode` additions, the strand-move split into `requireOwnerJoin` + `joinMoveRecord`, the join's two-half settle, the dissolve's comparison, every doc edit, and both reference apps' flows. Then, by reading and by running:

- **The three departures the handoff asked about.** All three hold. The claim behind the first was verified rather than taken: an extension write is acknowledged out of the queue and locally readable at once (`extension-rows-converge.integration.ts`, "The app reads its own write back at once, out of the queue"), so the export carries a queued row like any other and the join refusal the ticket asked for would cost an app a join for nothing; what is actually dropped with B's storage is the pending send, which the dissolve already refuses over. The second — the dissolve reading the record rather than A's rows — is right for the reason given, that reading rows means opening each extension at the version B declared and `requireSameVersion` would then refuse the app's own open at a newer one; its one hole was the defect below. The third, a file of its own at 257 lines, needs no defence.
- **The export's five refusals,** each against the live `TableSchema` rather than the carried text, and each refusing the whole extension at export so it is reported once instead of failing a row at a time in A for good.
- **`decodeCell`'s wrapper discrimination.** A JSON column whose own value has a `$bigint` or `$json` key does not confuse it: the wrapper is the outer object, and `$json` carries the value untouched.
- **The unquoted extension id in every generated statement.** Safe: `ExtensionManager.open` and `install` run `assertExtensionId` before anything reaches this layer, so an id is never arbitrary text.
- **`installedExtensionIds`' "read an unanswerable list as none".** The direction is right at both call sites, as its comment argues; on A an empty answer makes the dissolve refuse rather than delete.
- **The dissolve's two-sided comparison and what a removal deletes,** including the new `extension-move.<partyId>` key in `finishRemoving`, so a dissolved party leaves no record behind.
- **Both reference apps' refusal path**, from `FormerPartyNotEmptyError.extensionIds` through `confirm-discard` to `removeOldCadre`, and `NodeLocalKv`'s new `delete` against every caller of `nodeLocalRecords()`.

## Found and fixed

**A permanently refused extension was recorded as settled, so the left party's rows could then be deleted silently** (`packages/cadre-core/src/edge-node/extension-move.ts`). `keepWhatIsLeft` counted every outcome that was not `failed` — `refused` included — as settled, and deleted the record once nothing failed and nothing was left behind. But a `refused` extension's rows did NOT move: `adoptExtension` returns `refused` after `installExtension` has already written A's `Extension` row, when `adoptTable` finds A's catalog has no such table, declares it with no primary key, declares a key column the carried rows do not carry, or cannot decode a carried value. With the record gone, the dissolve's other half then compared B's installed ids against A's — which now includes that id, because the install succeeded — found nothing unheld, and deleted B's storage with those rows in it.

The record now keeps `moved` and `refused` as two lists, the way the strand record beside it does, and the decision of what the record becomes is one pure function, `recordAfterAdoption`: the record is deleted only once every extension the bundle carries has MOVED and the export left nothing behind, and `pendingExtensionMove` reports a refused id like any other unmoved one, so the dissolve refuses and the person is asked before anything is deleted. A refused extension is still skipped by later attempts — no retry changes it — it is just no longer mistaken for one that arrived. `docs/cadre/apps.md` described the intended behaviour correctly already ("deleted only once every extension in it is installed there with all of its rows and nothing was left behind"); only the code disagreed, and the sentence now names the refusal too.

The new `extension-move-record.spec.ts` pins both halves: the delete path the fix must not break, and the refusal the fix adds. It sits at the record layer with no node, which is where the logic lives.

## Parked as tripwires

- **The row comparison is byte-for-byte on text and key-by-key on JSON** (`NOTE:` at `cellComparable`, answering the handoff's request for a second opinion). A key column declared `collate nocase` can read two differently-cased keys as two rows here and one in the store, and a JSON column two engines order differently reads as a different value. Both cost at most a refusal — the insert's own conflict fallback settles the first, and a refused row leaves A's own row standing — never a wrong row, so neither is work now.
- **Every install refusal during an adoption is read as transient** (`NOTE:` at `adoptExtension`). The one that can be permanent is A already having the extension open at another version, which `installExtension` refuses; the move then never finishes and the dissolve keeps refusing until the person discards. Conditional on apps shipping a schema upgrade between founding a party and joining one, and the note says where the fix goes: carry the refusal's permanence out of `ExtensionManager` instead of guessing it from the error.
- **A join made while the founded party's node is stopped carries no extensions at all** (`NOTE:` at `exportParty`, plus a clause in `docs/cadre/apps.md`). That path reads B on a node built for the read alone, which has nothing open, so every installed extension is reported `not-open`. Nothing is lost silently — the dissolve then refuses — but an embedder that wants its extensions carried has to join with its node running, which nothing said before.

## Considered and declined

- **Both reference apps compute the `move-incomplete` count from `strandIds` alone,** so an extensions-only wait shows the generic "Some … are still waiting to move" line with **Retry moving**. Correct as it stands; adding the extension ids to that count would report an extension as a chat or a strand, which is worse than the vaguer line.
- **`recordPartyMove` keeps a stale extension record when the export could not be read at all** (`readExtensionsToMove` returning `undefined`), where an empty export removes it. The adoption's target-party check gates it and every row write is insert-if-absent, so the residual is the one the strand half already documents: a record from a join that never finished can re-add rows deliberately deleted since. Too narrow to pay for a branch.

## Tests

None cut: the four node cases each pin a distinct contract — the round trip, the idempotency the resumable record rests on, the key conflict in both arms, and the export-time refusal on a real installed extension. One spec added, for the defect above and the delete path it must not break; nothing was added for wiring or for a path a type already settles.

## Gaps left open

The `not-open` arm of the export still has no case against a real unopened extension, and the join's two halves and `unsettledExtensionsOf` are still driven only by the edge node's own suites. `finishStrandMove()` still returns the strand half's report alone, with the extension half's outcome logged and left to `pendingStrandMove()` — deliberate, since widening the return type ripples into both reference apps.

# Gates run on this tree

- `yarn lint` (ESLint plus `check:docs` over 77 Markdown files): clean.
- `yarn typecheck` (every workspace plus the three coverage checks): clean.
- `yarn workspace @serfab/cadre-core test`: **219 files, 2,876 passed / 1 skipped**, the two new cases included.
- `yarn workspace @serfab/cadre-rn test`: 14 files, 146 passed. `@serfab/reference-app-rn`: 20 files, 180 passed. `@serfab/reference-app-web`: 4 files, 11 passed.
- Not re-run in this pass: the `strand-moves-between-cadres` integration scenario (green on the implement tree; nothing here touches a strand path) and the full `@serfab/integration-tests` suite, whose wall clock is past what a ticket can hold.
- One `yarn typecheck` run failed with `Cannot find module '@quereus/quereus'` across `@serfab/integration-tests` and was clean on the next: the sibling `../quereus` was being rebuilt by its owner mid-run. Nothing was built there.

No `tickets/.pre-existing-error.md` was written: nothing failed.
