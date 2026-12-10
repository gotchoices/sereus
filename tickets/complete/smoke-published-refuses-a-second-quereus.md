description: The release gate that installs our published packages into a throwaway project now fails when that install ends up with two copies of a package whose single identity the code depends on, instead of only printing them.
architecture: docs/contributing/releasing.md#published-package-checks
files: scripts/lib/published-smoke-support.mjs, scripts/smoke-published-install.mjs, scripts/smoke-published-install.test.mjs, docs/contributing/releasing.md, docs/contributing/gates.md
----

# What the gate does now

`yarn smoke:published` walks the whole `node_modules` tree of its scratch project and refuses the run when a package in a refuse set resolved to more than one copy. Each copy is reported with its version, its path, and the installed packages that resolve *that* copy together with the range they declare — the dependents are what say whose declared range is wrong, which is the fix.

Copies are counted per directory, not per version. That is required rather than a liberty: the install behind the original report holds three copies of Quereus, two of them both at 5.10.0 under different packages. Two directories are two module instances whatever the version says.

The refuse set is `@quereus/quereus`, `@optimystic/*` and our own `@serfab/*` — the packages that cross a package boundary as live objects or as module-level state. Every other duplicate is printed by the existing nested-copy report and tolerated, including `libp2p` and `@libp2p/*`, whose two-copy problem is a nominal-type clash inside this repository's `yarn typecheck` rather than a runtime one. The reasoning per entry, and the reason this is a refuse list rather than an allow list, are at the `REFUSED_DUPLICATES` site.

Decisions live in `scripts/lib/published-smoke-support.mjs` (`duplicateInstances`, over the tree walk `installedPackages`) and reporting in the entry script (`reportDuplicateInstances`), following the split the entry script's header already describes. All three post-install checks now run before the verdict, so one release-gate run reports everything wrong with the install; the exit code is unchanged.

# Review findings

## Checked

The implement diff (`ticket(implement): smoke-published-refuses-a-second-quereus`) was read before the handoff summary. Beyond reading:

- **The real gate, end to end.** `yarn smoke:published --skip-build` (nothing was stale): 663 packages installed, no refuse-set duplicate, every `exports` target present, 5/5 scenario cases pass, exit 0.
- **The reported failure, reproduced.** `npm install @serfab/cadre-host@2.2.0` into a throwaway project, then `duplicateInstances` over it. It names `@quereus/quereus` with all three copies and the right dependents: 6.1.1 reached by `@optimystic/quereus-plugin-crypto` and `@optimystic/quereus-plugin-optimystic` at `^6.1.0`, and 5.10.0 twice, under `@serfab/cadre-core` and `@serfab/quereus-plugin-sereus`, both at `^5.7.1`. The check does what the ticket asked for.
- **The scratch project's layout versus a consumer's.** The smoke declares every tarball at the top level, where a consumer installs one package. Checked that this does not weaken the refusal: the split is produced by the declared ranges, which are the same either way, not by which package is named at the top.
- **Scope matching**, by hand against a fixture tree, before deciding whether it needed a test.
- **The walk's inputs**: a `node_modules` entry with no manifest, and one whose manifest names no package.
- **The duplicate landscape of a real consumer install**, to check the tripwire's evidence and the refuse-list choice: 643 package directories under 559 names, 40 names with more than one copy.
- **Gates.** `yarn lint` (ESLint, then `check-docs` over 77 files) and `yarn test:published-smoke-support` are green. ESLint ignores `scripts/**`, so the new code is held only by those unit tests and by a real run. No pre-existing failure was seen.

## Found and fixed in this pass

- **`installedPackages` crashed on a `node_modules` directory whose manifest names no package.** `collectInstalled` pushed `{ name: undefined }` and the refuse-set match then threw `Cannot read properties of undefined (reading 'startsWith')` — an opaque crash out of a release gate, reproduced against a fixture tree. Such a directory is skipped now, which is also what lets every caller treat `name` as a string.
- **The refuse-set entry's evidence note cited 2 of the 40 duplicated names and one of them unreadably** ("two unrelated packages both named `@libp2p/noise`" — they are copies at 1.0.1 and 17.0.11, versions too far apart to be one package's history). It now states the measurement it rests on, names the larger offenders (`uint8arrays` seven copies, `ws` five), and says why the check is a refuse list and not an allow list. Only the conditional half keeps the `NOTE:` tag.
- **The `releasing.md` bullet carried four claims in one list item,** against this repository's one-claim-per-item rule, and it restated the libp2p reasoning that `gates.md` already owns. The bullet is now the refusal and its reason; the fact that a consumer's duplicate `libp2p` is tolerated is a new item in `gates.md` → "Declared dependency ranges", beside the nominal-type fact it follows from.
- **One test added**, for the two refuse-set entries that are whole scopes (`@optimystic/*`, `@serfab/*`): nothing exercised the prefix match, and a prefix one character short would refuse unrelated scopes while a wrong slice would refuse none and leave the gate quietly green. Mutation-checked — the test fails on `slice(0, -2)`. 27 cases pass.

## Checked and deliberately left

- **`duplicateInstances` reads the consuming project's `package.json` without a guard.** The handoff flagged it. Left as is: the documented input is an installed npm tree, and npm cannot produce one without a root manifest, so the guard would be unreachable.
- **No test covers `reportDuplicateInstances`'s console output.** Correct as it stands — it matches how `reportProvenance` and `reportExportTargets` are left, the printing lives in the entry script on purpose, and both the real run and the implementer's forced failure exercised it.
- **The other 37 duplicated names in a real consumer install** (`asn1js` fourteen copies, `uint8arrays` seven, `ws` five, `protons-runtime` four). The existing tripwire's disposition is right and was not escalated: this repository declares none of their ranges, so a release could not clear such a failure, no observed defect is attributed to them, and the note names the evidence that would change that.
- **`localeCompare` orders the names and the per-copy paths.** Locale-sensitive in principle; the output is a human report, and the repository sorts this way elsewhere.

## No tickets filed

Nothing reached the filing bar. The one class-level concern is that the refuse set is hand-maintained, so nothing fails when a new package starts carrying module-level state across the boundary. There is no higher rung to climb for it: the judgment is about upstream packages, not a state a type here could make unrepresentable, and the inverse design — refuse every duplicate, allow-list the rest — is worse by measurement, since 40 of 559 names in a real install are duplicated and the list would churn on every dependency bump. That measurement is now recorded at the site so the next reviewer does not re-derive it.

No new tripwires. The pre-existing one at the `REFUSED_DUPLICATES` site was kept and sharpened; the `nestedCopies` tripwire that asked for a tree walk is answered by this work and was already retired by the implementer.
