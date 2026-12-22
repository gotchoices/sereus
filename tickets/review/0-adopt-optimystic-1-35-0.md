description: Sereus now requires Optimystic 1.35.0 and Quereus 6.4.0. On phones this swaps the native storage library for its renamed successor, which lets saved data survive a power cut.
architecture: docs/contributing/gates.md#declared-dependency-ranges
files: packages/cadre-cli/package.json, packages/cadre-core/package.json, packages/cadre-notifier/package.json, packages/cadre-rn/package.json, packages/integration-tests/package.json, packages/quereus-plugin-sereus/package.json, packages/reference-app-ns/package.json, packages/reference-app-rn/package.json, packages/reference-app-web/package.json, yarn.lock, packages/reference-app-rn/src/cadre-phone.ts, packages/cadre-rn/src/phone-node/leveldb-storage.ts, packages/cadre-rn/src/phone-node/node.ts, packages/cadre-rn/README.md, packages/cadre-core/src/types.ts, test-harness/fake-rn-leveldb.ts, docs/platforms/react-native.md, docs/cadre/node-storage.md, docs/cadre/node.md, docs/strands/writes.md, .release-notes.pending.md, tickets/backlog/later/6-first-eas-build.md
difficulty: low
----

# Adopt Optimystic 1.35.0 and Quereus 6.4.0

No runtime logic in this repository changed. The change is declared ranges, one import, comments, docs and release notes.

## What changed

- **Ranges.** Every `@optimystic/*` range is `^1.35.0` and every `@quereus/quereus` range is `^6.4.0`. `cadre-notifier` also declares Quereus and was missing from the implement ticket's file list; it is raised too. The root `resolutions` links are untouched.
- **The phone's LevelDB binding.** `reference-app-rn` depends on `@optimystic/rn-leveldb` `^3.12.0` in place of `rn-leveldb` `^3.11.0`, and `src/cadre-phone.ts` imports it.
- **The old name** is replaced wherever it meant the binding. It remains in three places that warn against passing the old package (kit README, `docs/platforms/react-native.md`, the `LevelDBNative` type's comment), in the header comment of `test-harness/fake-rn-leveldb.ts`, and in that fake's file name and error strings.
- **`cadre-rn` still declares no peer dependency for the binding.** The peer comes from `@optimystic/db-p2p-storage-rn`.
- **Docs.** `docs/platforms/react-native.md` has a new section, "What a crash or a power cut can lose", and a new entry under its limits. The kit README warns beside the import example.
- **Release notes.** Two sections: the two floors, and the React Native steps.

## Findings to check

- **An existing phone's data: established by reading, not by running.** I compared the published tarballs of `rn-leveldb` 3.11.0 and `@optimystic/rn-leveldb` 3.12.0, ignoring line endings. Both vendor LevelDB 1.22. The only C++ differences are the optional sync argument on a batch write and the spelling of an atomic memory order. The path code (app directory plus database name) and the open options are identical. Optimystic's README says its stored keys and bytes are unchanged. The release notes say no upgrade was run on a device.
- **The fake binding still matches.** 3.12 adds an optional second argument to `write`. The fake now declares it and ignores it, because it has no disk. So no test here can tell the new binding from the old one, and the fake's comment says so.
- **Phone storage takes a different path now.** The storage adapter reports that it can sync, so a phone goes through Optimystic's journal and synced writes. The `cadre-rn` and `reference-app-rn` suites run that path over the fake.
- **Possible slowdown on phones, not measured.** Commits made alone now wait for the disk. Founding a party makes 38 commits and 191 flushes (from `control-start-storage-op-budget.spec.ts`). The release notes and the docs' limits say the cost is unmeasured.

## Validation

- `yarn build`, `yarn typecheck`, `yarn lint`, `yarn check:dep-ranges`, and the 201 script tests: pass.
- `yarn workspace @serfab/reference-app-rn test:bundle` (Metro and Hermes, Android): pass, so the renamed import resolves.
- **Unit suites: all pass.** cadre-core 2,916, cadre-host 505, cadre-cli 314, cadre-provider and reference-app-web 259 together, reference-app-rn 180, quereus-plugin-sereus 153, cadre-rn 150, cadre-client 105, reference-app-ns 72, cadre-notifier 50.
- **Integration suite: all pass.** Every scenario file ran, split across up to four processes at a time rather than in one sequential run. 21 tests are skipped, all in the measurement and opt-in scenarios.
- **Budget specs: no figure moved**, so none was edited. Cold start 68 operations over 40 blocks, genesis 1,066 over 111 with 191 flushes, warm start 14 over 3; strand launch 424 over 42, insert 88 over 2, select 0; every consult count equals its recorded baseline. Their comments still name the older Optimystic versions at which each figure last moved.

After those runs I edited only the fake's header comments, then re-ran ESLint on the touched folders, the docs check, and the `cadre-rn` and `reference-app-rn` typechecks.

## Tests added

None, as the ticket asked.

## Known gaps

- Nothing here ran on a phone, and no native build was made on Android or iOS.
- `yarn dep-check` exits 1 in its knip half, which lists unused files and exports across the repository. None of its findings mentions the binding. I did not run knip on the tree before this change, so I am inferring that the failure is older. Its other half, `check:dep-ranges`, passes.
- `check:published` and `smoke:published` were not run; the ticket leaves them to the tending agent.
- `scripts/eas-build-pre-install.sh` strips only `portal:` links while the root uses `link:`, so an EAS cloud build would probably fail to install. That is outside this ticket; I added it to `tickets/backlog/later/6-first-eas-build.md`, which already covers the first EAS build.
