description: Sereus now requires the latest version of the storage library it is built on. No Sereus code changed — the promised minimum version was raised, one performance measurement was re-recorded, and the review corrected the notes that say which version each measurement came from.
architecture: docs/contributing/gates.md#declared-dependency-ranges
files: packages/cadre-cli/package.json, packages/cadre-core/package.json, packages/cadre-rn/package.json, packages/integration-tests/package.json, packages/quereus-plugin-sereus/package.json, packages/reference-app-ns/package.json, packages/reference-app-rn/package.json, packages/reference-app-web/package.json, packages/cadre-core/test/control-start-storage-op-budget.spec.ts, packages/cadre-core/test/strand-solo-write-budget.spec.ts, .release-notes.pending.md
----

# Adopt Optimystic 1.31.0

Implemented in `ticket(implement): adopt-optimystic-1-31-0`, reviewed and amended in this pass. No Sereus source file changed in either pass: the work is 28 declared dependency ranges, `yarn.lock`, two cost-budget specs' recorded measurements and the comments that date them, and one release-note section.

## What landed

**The dependency floor.** Every `@optimystic/*` declaration in the eight workspaces that have one moved from `^1.30.0` to `^1.31.0` — 28 lines, and no other declaration anywhere. The root `resolutions` block, which points those names at the sibling checkout rather than at a version, is untouched.

**One measurement moved.** Founding a party ("genesis") issues 181 durability flushes where it issued 183. That is the whole visible effect of the upstream release in this repository: every storage-operation and block count in both budget specs is unchanged, on three runs each. Optimystic 1.31.0 makes a write that spans several collections cost two flushes instead of two per collection; Sereus founds a party one collection at a time, so 35 of its 36 commits cannot benefit and only the founding row insert collapsed.

**Release note.** `.release-notes.pending.md` gained a section for app builders: the floor has moved, an app pinned to 1.30.0 must move with it, nothing about embedding Sereus changes, and 1.31.0's new blob-by-file-path capability is off and unreachable from a Sereus app until a later ticket turns it on.

**One tripwire, no ticket.** A `NOTE:` on the `INSERT` budget in `strand-solo-write-budget.spec.ts`: that phase writes one app table with no index, so the one write shape 1.31.0 actually speeds up is unmeasured anywhere here, and an upstream regression in it would move no figure in this repository. It names where that arm belongs if such a write ever needs a cost guarantee.

**No new test.** The two budget specs already *are* the assertion that storage cost did not move, and `yarn check:dep-ranges` already is the assertion that the declared floors admit what is linked. Nothing in this change has branching logic to pin, so a new test would only restate one of those two.

## Review findings

**Fixed in this pass (four, all in the two budget specs; all are the recorded provenance of a measurement, which is the only thing these specs' comments exist to carry).**

- **`strand-solo-write-budget.spec.ts` re-dated figures that had not moved, breaking three cross-references.** The implement pass set `MEASURED_ON` to 2026-11-30 and `BASELINE_UPSTREAM` to the 1.31.0 commit even though every figure in the spec measured exactly what it already said. Both specs state the convention in their own comments — provenance records the run that last *moved* a figure — and the control spec followed it in the same commit, so the two specs ended up treating the identical situation in opposite ways. It also made three `{@link BASELINE_UPSTREAM}` references in the file untrue: the one they explain ("one more at `BASELINE_UPSTREAM` (2026-11-25): the storage account's start-up scan") arrived at 1.30.0, not at 1.31.0. Both constants are back at the 1.30.0 run, and the 1.31.0 re-run is recorded as a paragraph saying it changed nothing and why the constants therefore stayed.
- **`GENESIS_UPSTREAM`'s rewritten comment asserted something false.** It said the two substrate constants "have converged — as of 2026-11-30 this is the same linked `../optimystic` checkout `BASELINE_UPSTREAM` names". They name different commits of that checkout, which is the actual reason two constants are still needed; the comment reached the right conclusion from a claim that contradicts it. It now says both are commits of the linked checkout rather than one a commit and one an npm release, that they are *different* commits, and why.
- **The genesis barrier comment attributed the drop to an unmeasured record count.** "35 of genesis's 36 commits cover one collection each, so only the few multi-collection records could collapse" — by its own arithmetic there is exactly one, the founding insert, and a saving of two flushes puts that record over two collections. Reworded to say what was measured and name the version the 183 belongs to, instead of a plural the measurement rules out.
- **A stale 183 survived.** `Budget.barriers`' own doc comment still contrasted a start's handful of flushes with "`GENESIS`'s 183" — the one figure the change moved. Now 181, confirmed against the run (a cold start issues 5).

**Checked and clean.**

- **The 28 lines are exactly the declarations.** No `@optimystic/*` range outside them, and the four workspaces that declare none still declare none.
- **The libp2p family did not drift** — the thing `check:dep-ranges` explicitly cannot catch, and which the implement pass checked only as "`yarn.lock` did not change". Compared every `libp2p`, `@libp2p/*`, `@multiformats/*`, `datastore-core` and `uint8arrays` declaration in this repository against `../optimystic/packages/db-p2p/package.json` at the linked commit: eleven differ in spelling (`^13.0.3` against `^13.0.1`, an exact `4.1.14` against `^4.1.14`), every one of them pre-dating this ticket and every one admitting the sibling's version. `yarn.lock` holds a single `@libp2p/interface` entry and a single `@multiformats/multiaddr` entry, so no second copy exists.
- **Both budget specs' figures, re-run after the review edits:** cold 66 over 38 (5 flushes), warm 14 over 3, genesis 1010 over 105 (181 flushes), strand launch 424 over 42, insert 88 over 2, select 0. Every number equals what the specs record. The genesis barrier arm kept both sides — ceiling 200, floor half the measurement — so the drop being recorded is what makes a future large drop announce itself.
- **The release note is accurate against upstream.** Checked line by line against Optimystic's own v1.31.0 notes: the flush claim, the stronger ordering guarantee for a table and its index committed in one record, and the deliberate refusal to quote upstream's speedup for an indexed SQL write, which this repository has not timed. "Unreachable from a Sereus app" holds — nothing in `packages/*/src` names `blobs.paths`, `blob_paths`, `pathAccess`, `offersFiles`, `putFile` or `readToFile`, and the node options are built inside `cadre-node.ts` with no pass-through an embedder could reach.
- **Docs need no change, verified rather than assumed.** `docs/contributing/gates.md` → "Declared dependency ranges" states the rule without naming a version, and no doc, README or app-facing guide states an Optimystic floor; the release notes are where that lives. The remaining `1.30.0` mentions in the tree are all historical statements of what something was measured against, which stay true.
- **Nothing was written to the sibling.** `../optimystic` is clean at `54724474` and was neither built nor installed into.

**No tickets filed, and none warranted.** Every finding was a comment in the diff under review, fixable in place; none named a class of defect, and nothing that is wrong only under a future condition turned up beyond the one tripwire already in the code.

**Not re-run, deliberately.** `yarn check` takes about 96 minutes here, nearly all of it the integration suite, which puts it outside what a ticket should run. The implement pass ran it (lint, build, typecheck and every workspace suite green; `smoke:published` 5 of 5 against the real registry, all eight `@optimystic/*` packages resolving 1.31.0). This pass ran `yarn lint`, `yarn typecheck`, `yarn check:dep-ranges` and both affected specs, which is the full reach of a change confined to two files' comments and two provenance strings. `yarn check:published` belongs to the release gate: it builds from `HEAD`, so it cannot see an uncommitted floor.

**One known-flaky integration file, not a regression.** The implement pass saw `cadre-host-join-by-qr.integration.ts` fail its `afterAll` hook timeout under full-suite load. `tickets/.pre-existing-known.md` already records that exact failure as a `one-off` with a confirm protocol, the protocol was followed, and the file passed 6 of 6 alone. No test was skipped, disabled or loosened, and no `.pre-existing-error.md` was written because the record already covers it.

**One machine-local obstacle worth knowing.** `yarn upgrade:optimystic` cannot run on this machine: `ncu` on PATH is NVIDIA's Nsight Compute profiler, which shadows `npm-check-updates`. The documented fallback was used — single-line replacements restricted to `@optimystic/` declarations, then `yarn install`, then the range gate — and the result is what the script would have produced, but the scripted path went unexercised. A PATH collision on one developer's box, not a repository defect.

## Follow-on

`plan/feat-strand-blobs-persist` has this ticket as its prereq and is where 1.31.0's blob-by-file-path capability gets turned on.
