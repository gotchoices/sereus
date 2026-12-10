description: `yarn smoke:published` fails when the consumer install holds more than one copy of a package whose instance identity Sereus relies on (`@quereus/quereus` first). It only prints them today, so a release whose install splits Quereus passes its last gate.
prereq:
architecture: docs/contributing/releasing.md#published-package-checks
files: scripts/smoke-published-install.mjs, scripts/lib/published-smoke-support.mjs, docs/contributing/releasing.md
difficulty: low
----

# The smoke check refuses a second copy of Quereus

## Why

Reported against a cadre-host 2.2.0 node (2026-12-09), GitHub issue gotchoices/sereus#82, whose `npm ls` shows the split: `quereus-plugin-optimystic` and `quereus-plugin-crypto` 1.32.0 on Quereus 6.1.1, and `cadre-core` and `quereus-plugin-sereus` 2.2.0 on 5.10.0. After a restart, a strand whose app schema has a `blobref` column and holds rows never opens again: "Type mismatch for column 'Blob' … its rows were written as 'BLOBREF', but its declared spelling 'blobref' resolves to 'BLOB' in this process".

The cause is the install, not the open path. A fresh `npm install @serfab/cadre-host@2.2.0` resolved after Optimystic 1.32.0 was published gives:

- `@serfab/cadre-core` and `@serfab/quereus-plugin-sereus` (declared `^5.7.1`) get a nested `@quereus/quereus` 5.10.0;
- `@optimystic/quereus-plugin-optimystic` 1.32.0 (declared `^6.1.0`) gets the hoisted 6.1.1.

Quereus's type registry is module-level, one registry per copy. Sereus registers `blobref` on its database, so the type goes into 5.10's registry. The plugin then hydrates the stored table description through 6.1's `inferType`, which has never seen it. Two copies also break `instanceof` checks across the boundary (`docs/contributing/gates.md` → "Declared dependency ranges").

`smoke-published-install.mjs` already finds exactly this. Its `nestedCopies` report exists because a run once showed `@quereus/quereus` 0.16.4 at the root while `@serfab/cadre-core` loaded a nested 4.6.0. But it only prints the copies, and the run still passes.

## Do

1. **Refuse the duplicate.** After the install, fail the run when any package in a refuse set resolves to more than one version anywhere in the consumer tree. Name each copy: its path, its version, and which package pulled it in.
2. **The refuse set** starts with `@quereus/quereus`. Decide, from what crosses a package boundary as a live instance or a nominal type, whether `libp2p`, `@libp2p/interface`, `@libp2p/peer-collections` and `@optimystic/*` belong in it, and write the reason beside each entry. `gates.md` already says why the libp2p ones are nominal. Keep printing the other nested copies without failing on them.
3. **Test it** in the existing support module's unit test, if there is one. It needs a fake installed tree with two Quereus versions (refused) and one with a harmless nested duplicate (passes).
4. **Doc:** in `releasing.md` → "`yarn smoke:published`", replace the "prints … every nested copy" bullet with the refusal and the refuse set.

## Not here

- Whether `@quereus/quereus` becomes a `peerDependency` of the published packages. That was offered to the maintainer and not taken.
- Anything about already-published 2.2.0. The maintainer is giving the reporter an `overrides` workaround.
