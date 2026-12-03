description: A phone that shares a strand with other machines currently keeps a copy of every large file anyone in the group attaches, even files it never sent or opened. This adds a per-machine setting, on by default for phones and browsers, that keeps only the files that machine actually put or read.
architecture: docs/cadre/node.md#node-classes
files: packages/cadre-core/src/node-roles.ts, packages/cadre-core/src/types.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/test/node-roles.spec.ts, packages/cadre-core/test/strand-instance-manager-storage-ownership.spec.ts, packages/cadre-cli/src/config/schema.ts, packages/cadre-cli/src/config/env.ts, packages/cadre-cli/src/config/types.ts, packages/cadre-cli/src/commands/status-query.ts, packages/cadre-cli/test/config-validation.spec.ts, packages/cadre-cli/test/status.spec.ts, packages/cadre-cli/README.md, packages/cadre-core/README.md, docs/cadre/node.md, docs/cadre/node-storage.md, docs/concepts.md, docs/architecture.md
difficulty: medium
----

First of two tickets for [gotchoices/sereus#67](https://github.com/gotchoices/sereus/issues/67)'s second ask: a phone should not store the group's photo library because it happens to be in the cohort responsible for it. The app-facing way to put and read those files is ticket `strand-blobs-app-api`, which follows this one.

# Blob holding is the fifth node role

## What a blob is, and what "holding" decides

Optimystic calls a large value stored outside a row a **blob**: it is cut into content-addressed pieces, kept outside transactions, copied to the machines responsible for it, and referenced from a SQL row by a `blobref` column (`../optimystic/docs/blobs.md`).

A blob's reference carries a digest, and the key network turns that digest into a cohort exactly as it does for a block. So every machine that serves a strand's blocks is also in the cohort of some of that strand's blobs, and by default accepts every one of them. Optimystic's `NodeOptions.blobs.hold` is the switch: `'eager'` (its default) takes a `responsible` hold on every blob the cohort assigns, `'on-demand'` answers every announcement `declined` before any lookup, never takes a `responsible` hold, runs no reader repair, and keeps only what the machine put, pinned or read.

The `device` preset today is `strandCohortMember: true`, so a phone running a strand is a serving cohort member and does hold eagerly. A `responsible` hold is not evictable — only a blob held purely because it was read counts against the read-cache budget — so on a phone this grows until the node's storage allotment refuses new data. That is the defect.

## The decision: a role, not a class lookup

`blobHold` becomes the **fifth entry in `roles`**, with `'on-demand'` for `device` and `'eager'` for `server`.

`node-roles.ts` already states the principle this follows: a node class says what kind of machine this is and not what it should do, and every per-machine behaviour decision is a role with a per-class preset, read from the resolved `NodeRoles` and never by comparing `nodeClass` to a literal. Blob holding is such a decision, the two classes genuinely want different answers, and a deployment needs to set it on its own.

**Two alternatives were weighed and rejected.**

Deriving it from `alwaysOn`, the way `hostUnclaimedStrands` is derived, reads attractive — one fewer role — but gets the main case backwards. An always-on phone is a deployment `node-roles.ts` explicitly provides for (`roles: { alwaysOn: true }` on a `device`), and it is still a phone that should not hold the group's photo library. Keying off `alwaysOn` would flip it to eager for exactly the machine this ticket exists to protect.

Mapping it from `nodeClass` at the build site is what the module's header forbids and what the `roles` block was introduced to end: every consumer would map the class again in its own place with its own reasoning.

**The cost, stated honestly:** a fifth role is a fifth entry in four places that enumerate them (cadre-core's presets and validator, cadre-cli's config schema and its environment variables) and in the prose that says there are four. That is the price of the principle, and the tree already pays it four times.

## Values, not a boolean

The role takes Optimystic's own two values, `'eager' | 'on-demand'` (its `BlobHoldPolicy`), rather than a Sereus boolean. The role then reads as the option it sets, a third policy added upstream needs no translation here, and the validation path is the one `overlayTier` and `reactivity` already take (`checkedOneOf`). Import the type from `@optimystic/db-p2p` rather than restating the union, so an upstream rename is a compile error here.

## Where it is applied, and where it deliberately is not

**Strand nodes only.** `buildStrandRuntime` in `strand-instance-manager.ts` gains `blobs: { hold: config.roles.blobHold }` beside the existing `servesBlocks` and `fretProfile` lines.

**Not the control node.** The control schema declares no `blobref` column and no Sereus code announces a blob into the control network, so `NodeOptions.blobs` on the control node would be a setting nothing reads. `strandCohortMember` is scoped the same way and documented the same way ("Strands only: the control network always replicates to every party member"), so follow that precedent and say so at the role's own doc comment.

**Nothing to do on a client.** A node with `strandCohortMember: false` is in no cohort, so it receives no announcements and never takes a `responsible` hold whatever this says — it is already effectively on demand. The role is meaningful precisely on the default device configuration, which is a serving cohort member. State this at the role, so a reader does not take the two settings for duplicates.

## The consequence a reader has to be told about

In a party where no member accepts blobs — every machine a phone on the new default — a put's durability class stays `local` for ever: the writer keeps the bytes under an `owed` hold and readers fetch them from the writer on demand. The reference is still resolvable, since a committed reference is always backed by at least the writer's copy, but there is no second copy, and a phone that is lost or wiped takes its attachments with it.

That is the right trade — it is what "a phone joins a group without storing every file in it" means — and the remedy is the one Sereus already gives a party that wants availability: include an always-on machine. A `server` holds eagerly, and a server with `hostUnclaimedStrands` runs the party's strands as storage replicas, which is what makes the party's blobs redundant.

Record this in `docs/cadre/node-storage.md`, which owns storage behaviour and has word budget to spare. What an app must do about it — never wait unconditionally for a durability class that may never arrive — belongs to ticket `strand-blobs-app-api`, which owns the app-facing document; do not pre-empt it here beyond a sentence naming where it is covered.

## Documentation

`docs/cadre/node.md` is the anchor and sits at roughly 5,790 of its 6,000-word budget (`yarn check:docs` counts every line outside a fenced block), so spend it carefully: one row in the roles table and the smallest edit to the surrounding prose that makes it true. The paragraph explaining why two of the four presets agree gains the third case — `blobHold` differs between the classes, and why.

The detail — what holding means, what `on-demand` keeps, the read cache, and the no-second-copy consequence above — goes in `docs/cadre/node-storage.md` (about 1,340 words) as its own section, linked from the role row. That is also the doc that already owns the allotment, which is the budget a `responsible` hold spends.

`docs/concepts.md` and `docs/architecture.md` each describe the roles in one sentence that says "four"; `packages/cadre-core/README.md` and `packages/cadre-cli/README.md` each carry a role block and a preset list. All four need the fifth entry.

## The exact sites that say "four"

Eleven, found by `grep -rn "four decisions|four separate decisions|four .CADRE_ROLE|other three|four roles|naming the four"` (extended regexp) over `docs/`, `packages/*/README.md` and `packages/*/src`, plus the module header of `node-roles.ts` itself ("Four decisions follow from it by default"). Re-run that grep rather than trusting this count — it is what the review will run.

`formatRoles` in `cadre-cli/src/commands/status-query.ts` needs no behaviour change: it is built from the object's own keys precisely so a role cadre-core adds shows up without an edit. Only its comment names the four.

## Edge cases and interactions

- **A role present but `undefined`** takes the preset, like every other role. Covered by the existing `resolveNodeRoles` case for that shape once the preset rows gain the new key.
- **A misspelled role key, or a value outside the set**, throws rather than resolving to the preset. `blobHold` is a third `checkedOneOf` role, so the existing rejection rows already prove the checker; that spec's own comment states the policy of one row per rejection rather than per role — follow it and add none.
- **A node of a different build reporting a role this one does not know.** `cadre status` renders whatever keys the node reports, and `resolveNodeRoles` refuses an unknown key only on the local config path. Unchanged by this ticket; verify by inspection.
- **Hibernation.** `quiesceStrand` then `resumeStrand` rebuilds the runtime and so rebuilds the node from `config.roles`, which the manager re-reads on every build. A role changed between a quiesce and a resume therefore takes effect on the resume; the storage, and so every pin and piece already on disk, is the same scope reopened. Verify by inspection against the storage-ownership spec's existing quiesce and resume arms.
- **A machine switched from `on-demand` back to `eager`** does not go and fetch the blobs it declined while on demand: a move-in fetches nothing, and what delivers a gained range is the cohort's own announcements and read repair. Worth one sentence in `node-storage.md` so an operator does not read the switch as a backfill.
- **A strand launched with no storage opener at all** still starts (there is an existing arm for it) and gets Optimystic's in-memory default; the hold option is independent of storage and applies unchanged.
- **cadre-host and cadre-provider** configure no `roles` block and run `nodeClass: 'server'`, so they take the `eager` preset and need no edit. Verified: `grep -rn "roles" packages/cadre-host/src packages/cadre-provider/src` finds nothing.

## Tests

Two existing specs, no new file.

- **`node-roles.spec.ts`** — the two preset rows gain `blobHold`, which `toEqual` forces, and one override row proves a device told to hold eagerly keeps every other device default. That file is the one mapping from a class to what a node does, which is the named specification this ticket extends. Add no rejection row, for the reason that spec states.
- **`strand-instance-manager-storage-ownership.spec.ts`** — one parameterized case asserting what reaches `createLibp2pNode`: a `device` strand node is built with `blobs.hold === 'on-demand'` and a `server` with `'eager'`. This is the preset-to-option wiring, which `node-roles.spec.ts` deliberately does not cover ("the wiring from here into each build site is pinned beside that site"). This file already imports `NODE_ROLE_PRESETS`, already stubs `createLibp2pNode`, and already owns the storage topic a `responsible` hold spends, so the case costs no second harness.

Nothing else here has branching worth pinning: the config-schema entry and the environment variable are one line each, and `config-validation.spec.ts` and `status.spec.ts` already build a full `NodeRoles`, so both fail to compile until the key is added — update them rather than adding cases.

## TODO

- Add `blobHold: BlobHoldPolicy` to `NodeRoles` in `node-roles.ts`: the doc comment says what the two values do, that it is strands only and why, that it is moot on a client and why, and cites `docs/cadre/node-storage.md` and its new heading.
- Add it to `NODE_ROLE_PRESETS` (`device: 'on-demand'`, `server: 'eager'`), to `ROLE_NAMES`, and to `resolveNodeRoles` through `checkedOneOf` over a `BLOB_HOLD_POLICIES` constant beside the existing two.
- Update the module header of `node-roles.ts` and the `roles` doc comment on `CadreNodeConfig` in `types.ts` — both say "four".
- Pass `blobs: { hold: config.roles.blobHold }` in `buildStrandRuntime`'s `createLibp2pNode` call, with a comment saying why the control node does not get one.
- cadre-cli: the `roles` block in `config/schema.ts`, `CADRE_ROLE_BLOB_HOLD` in `config/env.ts`, the "four decisions" comment in `config/types.ts`, and the comment on `formatRoles` in `commands/status-query.ts`.
- Update `config-validation.spec.ts` and `status.spec.ts` where they build a full `NodeRoles`.
- Extend `node-roles.spec.ts` and `strand-instance-manager-storage-ownership.spec.ts` as above.
- Docs: the role row and the preset-agreement paragraph in `docs/cadre/node.md`; a new section in `docs/cadre/node-storage.md`; the one-sentence role lists in `docs/concepts.md` and `docs/architecture.md`; the role blocks and preset lists in `packages/cadre-core/README.md` and `packages/cadre-cli/README.md`, including cadre-cli's reference-table `roles` row and its Node-roles section.
- Re-run the "four" grep and a `grep -rn "strandCohortMember"` sweep to find any site this list missed.
- Validate: `yarn lint` (ESLint plus `yarn check:docs`, which is what enforces `node.md`'s word budget), `yarn workspace @serfab/cadre-core typecheck`, `build` and `test`, then `yarn workspace @serfab/cadre-cli typecheck` and `test`. The integration suite is not this ticket's to run — nothing in it configures `blobHold`.
