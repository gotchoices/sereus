description: A per-machine setting now stops a phone from storing every large file anyone in its group attaches — it keeps only the files that machine actually put or read — and an always-on machine still keeps them all.
architecture: docs/cadre/node.md#node-classes
files: packages/cadre-core/src/node-roles.ts, packages/cadre-core/src/index.ts, packages/cadre-core/src/types.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/test/node-roles.spec.ts, packages/cadre-core/test/strand-instance-manager-storage-ownership.spec.ts, packages/cadre-cli/src/config/schema.ts, packages/cadre-cli/src/config/env.ts, packages/cadre-cli/src/config/types.ts, packages/cadre-cli/src/commands/status-query.ts, packages/cadre-cli/test/config-validation.spec.ts, packages/cadre-cli/test/status.spec.ts, packages/cadre-cli/example.cadre.yaml, packages/cadre-cli/README.md, packages/cadre-core/README.md, docs/cadre/node.md, docs/cadre/node-storage.md, docs/concepts.md, docs/architecture.md, docs/schema-guide.md
difficulty: medium
----

First of two tickets for [gotchoices/sereus#67](https://github.com/gotchoices/sereus/issues/67)'s second ask. The app-facing way to put and read these large files is ticket `strand-blobs-app-api`, which follows and carries the release note for both.

# What landed

`blobHold` is the fifth node role, taking Optimystic's own `BlobHoldPolicy` values — `'eager' | 'on-demand'` — preset `'on-demand'` for `device` and `'eager'` for `server`, and reaching each strand node as `NodeOptions.blobs.hold`.

- **cadre-core.** The role on `NodeRoles`, with the type imported from `@optimystic/db-p2p` and re-exported beside it; added to `NODE_ROLE_PRESETS`, `ROLE_NAMES` and `resolveNodeRoles`'s `checkedOneOf`; re-exported from `index.ts` so cadre-cli can write the value set without depending on db-p2p; `blobs: { hold: config.roles.blobHold }` in `buildStrandRuntime`'s `createLibp2pNode` call, with the control node built with no `blobs` option at all.
- **cadre-cli.** `roles.blobHold` in the config schema, `CADRE_ROLE_BLOB_HOLD` in `ENV_MAPPINGS`. `formatRoles` needed no change — it walks the object's keys, so `cadre status` prints `blobHold=<value>` on its own.
- **Docs.** A role row and a paragraph in `docs/cadre/node.md`; a new `## Holding the network's blobs` section in `docs/cadre/node-storage.md` with the mechanism, the strands-only scoping, the one-copy consequence and the not-a-backfill note, plus a bullet in that document's limits list; the role-list sentences in `docs/concepts.md` (which also gained a **Blob** glossary entry) and `docs/architecture.md`; both READMEs and `example.cadre.yaml`; and `docs/schema-guide.md`'s `blobref` limit bullet, which had asserted the behaviour this change reverses.

The implement handoff is `ticket(implement): strand-blob-hold-is-a-node-role`.

# Review findings

## Checked

**The upstream contract, by reading it.** `BlobHoldPolicy = 'eager' | 'on-demand'` and `NodeOptions.blobs.hold` are as the ticket says, and an absent `blobs` option defaults to `'eager'` upstream — which is what makes the control node's omission behave exactly as before this change.

**What `'on-demand'` actually changes upstream**, so the claims made here could be judged rather than taken: an announcement is answered `declined` before any lookup; a blob a read brought here is not upgraded to a `responsible` hold; a restart pulls nothing; and this node stops counting itself toward a blob's durability in the owed-copies drain. Two worries that follow were chased and are handled upstream, not left to this repo. A party where nobody takes blobs does **not** spin re-announcing: the drain remembers a peer that answered `declined` and classifies such a blob `local`. And the writer's single copy is **not** reclaimed: the reclaim pass releases a hold only for a blob listed in no reference tree, so a committed reference keeps it.

**Both scoping claims, against the tree.** No `blobref` column exists in `schemas/` or `control-schema.ts`, and `cadre-node.ts` names `blobs` nowhere — so "the control node is built without the option, and nothing announces a blob into the control network" is true as stated, not merely intended.

**Nothing stale left behind.** No "four roles" or "other three" survives in code or documents; `CADRE_ROLE_*` is confined to cadre-cli; no other package surfaces `NodeRoles` at all (cadre-host and cadre-provider set only `nodeClass`, and their children are `server`, so their behaviour is unchanged); and no non-test code hand-writes a full `NodeRoles` literal, which the type check confirms.

**That skipping the integration suite was defensible.** `blob` appears in the scenarios only in two comments of `strand-client-node-holds-no-blocks.integration.ts`, never in an assertion, and no schema declares a `blobref` column for a scenario to exercise.

**Happy path, edge and error paths by running them**: the presets, an explicit value beating a preset, a role present as `undefined`, a value outside the set, the config file key, and the environment variable overriding the file.

## Found and fixed in this pass

- **A comment claimed a guarantee the code did not give.** `node-roles.ts` said the imported `BlobHoldPolicy` means "a policy added upstream is a compile error here", but `BLOB_HOLD_POLICIES: readonly BlobHoldPolicy[]` accepts a *short* list: a third upstream policy would have compiled here and then been refused at run time as a typo. Now derived from `{ eager: true, 'on-demand': true } satisfies Record<BlobHoldPolicy, true>` — the idiom `ROLE_NAMES` in the same file and config-check's `oneOf` already use, and the reason cadre-cli's schema was already safe where cadre-core was not. Verified by dropping a member: `TS1360`.
- **"A client receives no announcements" is false.** Both `node-roles.ts` and `docs/cadre/node-storage.md` said a client is offered nothing to hold. A client is announced to by any peer that has not read it as a client, and answers — `not-responsible` when eager, `declined` when on-demand. Corrected in both, keeping the conclusion that matters: it takes no `responsible` hold either way, so the role still matters precisely on the default device, which is a serving cohort member.
- **A false superlative in `CadreNodeConfig.roles`.** It called `blobHold` the one role the two classes differ on "beyond their capacity settings"; `alwaysOn` also differs and is not a capacity setting. Replaced with the plain statement.
- **A mannered and untrue sentence in `docs/cadre/node.md`.** "The one role whose value turns on what a machine should be asked to keep rather than on what it can do" — `strandCohortMember` is also about what a machine keeps; it just happens to have one preset. Replaced with why the presets differ: only an always-on machine can be asked to keep large files it did not write.
- **"Keeps what it read" overstated durability.** Under `on-demand` a blob a read brought here stays an evictable cache entry; under `eager` it is upgraded to a non-evictable hold. `docs/cadre/node-storage.md`, which owns the mechanism, now says so in a clause; the source comment keeps the summary and its pointer to that section.

## Tests

Both additions were reviewed as code and **kept**; nothing was cut and nothing was added.

The `blobs.hold` wiring case in `strand-instance-manager-storage-ownership.spec.ts` looks like glue, which the default is not to test, but it earns its place: the upstream option is optional and defaults to `'eager'`, so dropping the pass-through silently reverts every device and no type catches it. Both of its rows are kept — one row cannot tell a pass-through from a hard-coded constant.

The override row in `node-roles.spec.ts` is strictly redundant (every string role goes through the same ternary and the same checker, which is that file's own stated reason for one rejection row rather than one per role), but the override table's existing shape is one row per role and this is one line of it. Left alone rather than made inconsistent.

No new test was written because no defect was found that one would reproduce, and no contract was left unverified: what `'on-demand'` does inside Optimystic is upstream behaviour with upstream tests, and was checked here by reading it.

## Major findings

**None filed as new tickets.** Two findings were real but belonged on tickets that already own their site, so each was appended as an arm:

- `feat-edge-node-states-its-node-roles` — `blobHold` is now a **third** setting that cannot be reached from the machines it was designed for. An always-on machine that runs the phone kit — a kiosk, a set-top box, a tablet left plugged in — is the one thing that would make a phone-only party's large files redundant, and it cannot ask to be it. The ticket's four-role counts were corrected in the same edit.
- `debt-cadre-node-doc-at-its-word-budget` — `docs/cadre/node.md` measured 5,891 words of the 6,000 after the implement ticket and 5,864 after this review's trim, so the headroom is about 136 words, bought by trimming prose twice. Its "four roles" was corrected too.

## Tripwires

**None recorded at a code site**, and that is a deliberate answer rather than an empty category. The one conditional concern this change carries — the `blobs` option is handed to every strand node including a client, so it would matter if `hold` ever gained a client-visible meaning upstream — is knowledge about what the role does, and its home is the role's own doc comment on `NodeRoles.blobHold`, which now states the client case precisely. A `NOTE:` at the call site would be a second copy of it.

## Release note

**None added, deliberately.** No schema in this repository declares a `blobref` column, so nothing announces a blob and the change is inert for every existing deployment; a note now would announce a knob for a feature apps cannot yet use. `strand-blobs-app-api`'s release-note task already covered the holding default, and it now also names the `roles.blobHold` key and the `CADRE_ROLE_BLOB_HOLD` variable an operator sets it with, so the operator surface lands with the feature instead of ahead of it.

## The handoff's own stated gaps

Each was checked rather than taken on trust. **`blobs.hold` reaching a client** stays as built — the claim it rested on is now accurate, and a guard would make the option's absence mean two things. **Hibernation verified by inspection** stands: `blobs` sits inside `buildStrandRuntime`'s `createLibp2pNode` call, which the existing quiesce-and-resume arms of that spec already drive, so a re-assert after a resume would re-test the rebuild path rather than the option. **Upstream `'on-demand'` behaviour not re-tested here** is the right boundary. **The two edits beyond the ticket's file list** were both correct and necessary: `docs/schema-guide.md`'s bullet asserted the opposite of what now happens, and the glossary is the only glossary.

# Validation

All green, after the review's edits:

- `yarn lint` (ESLint plus `yarn check:docs`)
- `yarn typecheck` (whole workspace, plus the coverage and wiring checks)
- `yarn workspace @serfab/cadre-core build` and `test` — 203 files, 2,766 passed, 1 skipped
- `yarn workspace @serfab/cadre-cli build` and `test` — 25 files, 298 passed, 1 skipped

No pre-existing failures surfaced. The integration suite was not run, for the reason recorded above.
