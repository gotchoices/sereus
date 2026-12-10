description: Raise every declared `@optimystic/*` range from `^1.31.0` to `^1.32.0`. Sereus master no longer works with 1.31.0, which uses Quereus 5, libp2p `^3.3.11` and the old `Libp2pConnectionTimeouts` name.
prereq:
architecture: docs/contributing/gates.md#declared-dependency-ranges
files: packages/cadre-cli/package.json, packages/cadre-core/package.json, packages/cadre-rn/package.json, packages/integration-tests/package.json, packages/quereus-plugin-sereus/package.json, packages/reference-app-ns/package.json, packages/reference-app-rn/package.json, packages/reference-app-web/package.json, yarn.lock, .release-notes.pending.md
difficulty: low
----

# Adopt Optimystic 1.32.0

Optimystic 1.32.0 is released (tag `v1.32.0` in `../optimystic`, released by the maintainer on 2026-12-09). It is the first published Optimystic that matches what Sereus master now requires:

- **Quereus 6.** `quereus-plugin-optimystic` and `quereus-plugin-crypto` declare `@quereus/quereus` `^6.1.0`, while 1.31.0 declared `^5.7.1`. Since `adopt-quereus-6`, Sereus declares `^6.1.1`. An app that resolved 1.31.0 would get two Quereus majors, and `instanceof` checks across them fail.
- **libp2p 3.5.4.** `db-p2p` declares `libp2p` `^3.5.4`, and this repository pins 3.5.4 in root `resolutions` (`bb7a1334`, `docs/contributing/gates.md`).
- **`Libp2pConnectionLimits`.** cadre-core imports this name, which 1.31.0 does not export.

So `^1.31.0` admits a version that cannot build or run with Sereus master. `check:dep-ranges` passes anyway, because the linked checkout is 1.32.0; that check tests only whether a range admits the linked version, not its floor.

## Do

1. Run `yarn upgrade:optimystic`, or edit by hand. Move every `@optimystic/*` declaration in the workspaces from `^1.31.0` to `^1.32.0`, and nothing else. Leave the root `resolutions` links untouched.
2. Run `yarn install` and `yarn check:dep-ranges`.
3. Run `yarn typecheck` and `yarn lint`.
4. Check the cost-budget specs that record an Optimystic version in their provenance comments: `control-start-storage-op-budget.spec.ts`, `strand-solo-write-budget.spec.ts` and `control-founding-consult-budget.spec.ts`. Re-measure if 1.32.0 moved a figure. Do not widen a budget. `implement/2-control-extension-row` carries a note about one unexplained extra consult in `control-founding-consult-budget`. If you see it, record what you measured on that ticket and do not absorb it here.
5. Add a section to `.release-notes.pending.md` for app builders. The Optimystic floor is now 1.32.0, and it moves together with the Quereus 6.1.1 floor, so an app has to move both.

## Not here

The full release check is not part of this ticket: the reference apps and the full integration suite. The tending agent runs it once the extension chain lands.
