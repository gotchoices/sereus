description: The release gate that installs our published packages into a throwaway project now fails when that install ends up with two copies of a package whose single identity the code depends on, instead of only printing them.
architecture: docs/contributing/releasing.md#published-package-checks
files: scripts/lib/published-smoke-support.mjs, scripts/smoke-published-install.mjs, scripts/smoke-published-install.test.mjs, docs/contributing/releasing.md, docs/contributing/gates.md
difficulty: low
----

# What landed

`yarn smoke:published` walks the whole installed tree of its scratch project and refuses the run when a package in a refuse set has more than one copy. Each copy is printed with its version, its path, and the installed packages that resolve *that* copy together with the range they declare — which is what says whose declared range is wrong.

`duplicateInstances(projectDir, refuseSet = REFUSED_DUPLICATES)` and the tree walk `installedPackages(projectDir)` are in `scripts/lib/published-smoke-support.mjs`; `reportDuplicateInstances` in the entry script does the printing, following the split the entry script's header already describes (decisions in the support module, reporting in the script).

## The refuse set, and the four candidates the ticket asked about

Refused, because what crosses the package boundary is a live object or module-level state:

- **`@quereus/quereus`** — the type registry is module level, one per copy. This is the reported failure.
- **`@optimystic/*`** — cadre-core builds the Optimystic transactor and collections and registers Optimystic's two Quereus plugins into the same database.
- **`@serfab/*`** — **this one is beyond the candidates the ticket named, and is the main thing to weigh.** Our own packages hand each other live objects (a `ControlDatabase` from cadre-core is what `quereus-plugin-sereus` operates on), and `tarballProvenance` only sees the copy at the project root, so a nested registry copy of one of our packages would otherwise go unnoticed. It cost nothing in the real run, because every tarball is declared at the top level.

Printed but not refused: **`libp2p`, `@libp2p/interface`, `@libp2p/peer-collections`**. `gates.md` calls these nominal, and that is a type-level problem, which a runtime install-and-run gate cannot see anyway. The runtime side was checked rather than assumed: every brand libp2p tests across a copy boundary in `@libp2p/interface` 3.3.0 is a `Symbol.for` registry symbol (`transportSymbol`, `peerIdSymbol`, `serviceCapabilities`), so it is the same symbol in every copy. The reasoning for all of this is at the `REFUSED_DUPLICATES` site, candidates included.

## Judgment calls a reviewer should check

- **Copies are counted per directory, not per version**, where the ticket said "more than one version". The real split install is why: it holds *three* copies of Quereus, two of them both 5.10.0 (one under `@serfab/cadre-core`, one under `@serfab/quereus-plugin-sereus`). Same version, separate registries.
- **All three post-install checks now run before the verdict** instead of short-circuiting at the first failure, so one release-gate run reports everything wrong with the install. The exit code is unchanged.
- The `nestedCopies` `NOTE:` that said "widen this to walk the installed tree if a duplicate ever hides there" is now answered by the new walk, so it is no longer a tripwire; its comment points at `duplicateInstances` instead.
- A **tripwire** is recorded at the `REFUSED_DUPLICATES` site: a real consumer install also carries `multiformats` four times and two unrelated packages both named `@libp2p/noise`. Not refused, because this repository declares none of those ranges and no observed defect has been attributed to them; the note says what evidence would change that.

## How it was validated

- **Against the reported install.** `npm install @serfab/cadre-host@2.2.0` in a throwaway project, then `duplicateInstances` over it: it names `@quereus/quereus` 6.1.1 (pulled in by the two `@optimystic/*` plugins at `^6.1.0`) and the two nested 5.10.0 copies (`@serfab/cadre-core` and `@serfab/quereus-plugin-sereus`, both `^5.7.1`). That is the field report, reproduced by the check.
- **The real gate passes at HEAD.** `yarn smoke:published --skip-build` (after rebuilding cadre-core, whose `dist` was stale at HEAD): 663 packages installed, no refuse-set duplicate, all 5 scenario cases pass. The current declared ranges — Quereus `^6.1.1`, Optimystic `^1.32.0` — resolve to one copy of each, so this check is not red today.
- **The real failure path.** Run once with `nanoid` temporarily added to the refuse set, because the install genuinely duplicates it (`@serfab/cadre-provider` keeps a nested 5.1.16 while `@libp2p/circuit-relay-v2` pulls the hoisted 6.0.2). The gate printed both copies with their dependents, still ran the remaining checks, kept the scratch project, and exited 1. The temporary entry was removed afterwards; `REFUSED_DUPLICATES` holds exactly the three entries above.

## Tests

Two cases added to `scripts/smoke-published-install.test.mjs` (26 pass, `yarn test:published-smoke-support`):

- *duplicateInstances refuses a split refuse-set package and says which dependent reaches each copy* — fixture tree shaped like the reported install, including the two same-version nested copies; pins the refusal, the per-copy dependents with their ranges, and the copy ordering.
- *duplicateInstances tolerates a duplicate outside the refuse set* — a nested `multiformats` alongside a single Quereus; pins that an ordinary duplicate still passes.

No test covers `reportDuplicateInstances`'s console output. That matches how `reportProvenance` and `reportExportTargets` are already left: the printing lives in the entry script on purpose, and it was exercised by the forced run above rather than by a test.

## Gaps and notes

- `duplicateInstances` reads the consuming project's `package.json` without a guard, so a project without one throws `ENOENT` rather than returning a message. The smoke always writes that file.
- The refuse set is a hand-maintained list. Nothing fails when a new package starts carrying module-level state across the boundary; the reasoning at the site is what a future reader has to work from.
- `tickets/.garden-report.md` is modified in the working tree and is not from this ticket — it changed during the run, so leave it as it is.
- No pre-existing test failure was seen. `yarn check:docs` passes (77 files); ESLint does not cover `scripts/`.
