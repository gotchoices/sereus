description: Review the new per-machine setting that stops a phone from storing every large file anyone in its group attaches — it now keeps only the files that machine actually put or read.
architecture: docs/cadre/node.md#node-classes
files: packages/cadre-core/src/node-roles.ts, packages/cadre-core/src/index.ts, packages/cadre-core/src/types.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/test/node-roles.spec.ts, packages/cadre-core/test/strand-instance-manager-storage-ownership.spec.ts, packages/cadre-cli/src/config/schema.ts, packages/cadre-cli/src/config/env.ts, packages/cadre-cli/src/config/types.ts, packages/cadre-cli/src/commands/status-query.ts, packages/cadre-cli/test/config-validation.spec.ts, packages/cadre-cli/test/status.spec.ts, packages/cadre-cli/example.cadre.yaml, packages/cadre-cli/README.md, packages/cadre-core/README.md, docs/cadre/node.md, docs/cadre/node-storage.md, docs/concepts.md, docs/architecture.md, docs/schema-guide.md
difficulty: medium
----

Implements the first of two tickets for [gotchoices/sereus#67](https://github.com/gotchoices/sereus/issues/67)'s second ask. The app-facing way to put and read these large files is ticket `strand-blobs-app-api`, which follows.

# What landed

`blobHold` is now the fifth node role. It takes Optimystic's own `BlobHoldPolicy` values — `'eager' | 'on-demand'` — with `'on-demand'` preset for `device` and `'eager'` for `server`, and it reaches each strand node as `NodeOptions.blobs.hold`.

## cadre-core

- `node-roles.ts`: `blobHold: BlobHoldPolicy` on `NodeRoles`, the type imported from `@optimystic/db-p2p` and re-exported beside the role so an upstream rename or a third policy is a compile error here. Added to `NODE_ROLE_PRESETS`, to `ROLE_NAMES`, and to `resolveNodeRoles` through `checkedOneOf` over a new `BLOB_HOLD_POLICIES` constant. The module header now says five decisions and names the new one.
- `index.ts`: re-exports `type BlobHoldPolicy` so cadre-cli can write the value set without depending on db-p2p.
- `types.ts`: the `roles` doc comment on `CadreNodeConfig` says five, and gained a paragraph on `blobHold`.
- `strand-instance-manager.ts`: `blobs: { hold: config.roles.blobHold }` in `buildStrandRuntime`'s `createLibp2pNode` call, with a comment on why the control node is built with no `blobs` option at all. The `StartStrandConfig.roles` doc comment now lists the blob hold policy among what is read here.

## cadre-cli

`roles.blobHold` in the config schema (`oneOf` over `eager` / `on-demand`), `CADRE_ROLE_BLOB_HOLD` in `ENV_MAPPINGS`, and the two comments that said "four" and "other three" corrected. `formatRoles` needed no behaviour change — only its comment, which now says "the roles" rather than "the four".

## Docs

One role row and one new paragraph in `docs/cadre/node.md` (now 5,891 of the 6,000-word budget — tight, and worth watching in review). A new `## Holding the network's blobs` section in `docs/cadre/node-storage.md` with the mechanism, the strands-only and moot-on-a-client scoping, the one-copy consequence and the not-a-backfill note, plus one bullet in that document's "Limits and accepted tradeoffs". The role-list sentences in `docs/concepts.md` and `docs/architecture.md`, the role blocks and preset lists in both READMEs, and the commented `roles` block in `example.cadre.yaml`.

# Testing, validation and usage

## What to exercise

**The presets.** `resolveNodeRoles('device')` is `blobHold: 'on-demand'`; `resolveNodeRoles('server')` is `'eager'`. A role absent, or present as `undefined`, takes the preset; `{ blobHold: 'never' }` throws `Invalid roles.blobHold 'never': expected one of 'eager', 'on-demand'.`

**The wiring.** A `device` strand node is built with `blobs.hold === 'on-demand'`, a `server` with `'eager'`. The control node is built with no `blobs` option — `grep -n "blobs" packages/cadre-core/src/cadre-node.ts` finds nothing, which is the whole of that claim.

**The CLI.** `roles: { blobHold: on-demand }` in a config file validates and carries through; `CADRE_ROLE_BLOB_HOLD=eager` writes it over the file. A value outside the set lands in the same start-up report as every other problem in the file. `cadre status` prints `blobHold=<value>` beside the other four, because `formatRoles` walks the object's keys.

**What the default changes for an operator.** A phone or browser in a party now declines every blob announcement its cohort makes it, so a party of nothing but devices keeps one copy of each large file, on the machine that wrote it. The remedy is an always-on machine — `server` holds eagerly, and with `hostUnclaimedStrands` it runs the party's strands as storage replicas. A machine switched from `on-demand` back to `eager` does not backfill what it declined.

## Tests

- `packages/cadre-core/test/node-roles.spec.ts` — the two preset rows gained `blobHold` (forced by `toEqual`), and one override row ("a device told to hold blobs eagerly") verifies an explicit value beats the preset while every other device default stands. **No rejection row added**, per that spec's own stated policy of one row per rejection rather than per role: `blobHold` is a third role through the same `checkedOneOf`. Its comment about "the two string roles" was corrected to "every string role".
- `packages/cadre-core/test/strand-instance-manager-storage-ownership.spec.ts` — one parameterized case, `builds a %s strand node with blobs.hold %s`, verifying that the `device` preset reaches `createLibp2pNode` as `'on-demand'` and the `server` preset as `'eager'`. That is the preset-to-option wiring, which `node-roles.spec.ts` deliberately does not cover. A `blobsOfCall(index)` helper sits beside the existing `storageOfCall`.
- `packages/cadre-cli/test/config-validation.spec.ts` and `packages/cadre-cli/test/status.spec.ts` — updated where they build a full `NodeRoles`; the env-variable case gained `CADRE_ROLE_BLOB_HOLD`, which is what pins the new mapping's path and kind. No new cases: both files already failed to compile (and the env one failed to pass) until the key was added.

## Validation run

All green:

- `yarn lint` (ESLint plus `yarn check:docs`)
- `yarn typecheck` (whole workspace, plus the three coverage and wiring checks)
- `yarn workspace @serfab/cadre-core build` and `test` — 203 files, 2,766 passed, 1 skipped
- `yarn workspace @serfab/cadre-cli build` and `test` — 25 files, 298 passed, 1 skipped

The integration suite was not run: nothing in it configures `blobHold`, and no scenario asserts a blob is held. No pre-existing failures surfaced.

# Known gaps, honestly

- **`blobs.hold` is passed to every strand node, a client included**, rather than behind `servesBlocks` the way `arachnode` is. Deliberate: the option is independent of storage, and a client is in no cohort so the policy is inert on it either way. A reviewer who thinks the option should be omitted on a client should say so — it would be a one-line guard, but it would also make the option's absence mean two different things.
- **Hibernation was verified by inspection, not asserted.** `buildStrandRuntime` re-reads `config.roles` on every build, so a quiesce and resume rebuild picks up whatever the role says; the new spec case asserts only call 0 and does not re-assert after a resume. The existing quiesce and resume arms in that file exercise the rebuild path, so the claim rests on the same code those arms run.
- **What `'on-demand'` actually does inside Optimystic is not re-tested here.** Declining announcements before any lookup, taking no `responsible` hold and running no reader repair are upstream behaviours with upstream tests; what this ticket pins is that the role reaches the option.
- **Two edits beyond the ticket's file list.** `docs/schema-guide.md`'s `blobref` limit bullet asserted "a phone holds its strand's blobs eagerly rather than only what it put or read", which this change makes false — the bullet now cites `strand-blobs-app-api` for the half that remains. And `docs/concepts.md` gained a one-line **Blob** glossary entry, because the glossary is the only glossary and both the new role row and the new storage section lean on the term.
- **`docs/cadre/node.md` is at 5,891 of 6,000 words.** Any further prose there needs a split or a move into `node-storage.md` first; the next ticket should not assume room in it.
