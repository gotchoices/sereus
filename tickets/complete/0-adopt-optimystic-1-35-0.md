description: Sereus now requires Optimystic 1.35.0 and Quereus 6.4.0. On phones this swaps the native storage library for its renamed successor, which lets saved data survive a power cut.
architecture: docs/contributing/gates.md#declared-dependency-ranges
files: packages/cadre-cli/package.json, packages/cadre-core/package.json, packages/cadre-notifier/package.json, packages/cadre-rn/package.json, packages/integration-tests/package.json, packages/quereus-plugin-sereus/package.json, packages/reference-app-ns/package.json, packages/reference-app-rn/package.json, packages/reference-app-web/package.json, yarn.lock, packages/reference-app-rn/src/cadre-phone.ts, packages/cadre-rn/src/phone-node/leveldb-storage.ts, packages/cadre-rn/src/phone-node/node.ts, packages/cadre-rn/README.md, packages/cadre-core/src/types.ts, test-harness/fake-rn-leveldb.ts, docs/platforms/react-native.md, docs/cadre/node-storage.md, docs/cadre/node.md, docs/strands/writes.md, .release-notes.pending.md, tickets/backlog/later/6-first-eas-build.md
----

# Adopt Optimystic 1.35.0 and Quereus 6.4.0

No runtime logic in this repository changed. The change is declared ranges, one import, comments, docs and release notes.

## What changed

- **Ranges.** Every `@optimystic/*` range is `^1.35.0` and every `@quereus/quereus` range is `^6.4.0`. The root `resolutions` links are untouched.
- **The phone's LevelDB binding.** `reference-app-rn` depends on `@optimystic/rn-leveldb` `^3.12.0` in place of `rn-leveldb` `^3.11.0`, and `src/cadre-phone.ts` imports it. `cadre-rn` declares no peer for the binding; the peer comes from `@optimystic/db-p2p-storage-rn`.
- **Docs.** `docs/platforms/react-native.md` has the section "What a crash or a power cut can lose" and an entry under its limits. The kit README and the `LevelDBNative` type's comment warn against passing the old package, which ignores a request to sync.
- **Release notes.** Two sections in `.release-notes.pending.md`: the two floors, and the React Native steps.
- **The fake binding** (`test-harness/fake-rn-leveldb.ts`) accepts the new sync option and ignores it, because it has no disk.

## Review findings

**Fixed in this pass**

- The release notes said without qualification that a commit now survives a power cut. A commit that other machines also hold may be synced up to 5 seconds later by default (`maxWindowMs` in Optimystic's storage guide). The sentence now says so, as `docs/platforms/react-native.md` already did.
- The note added to `tickets/backlog/later/6-first-eas-build.md` gave a path that does not exist. It now names `packages/reference-app-rn/scripts/eas-build-pre-install.sh`. The finding itself is right: the script strips only `portal:` links and the root uses `link:`.

**Checked, nothing wrong**

- **Ranges and names.** No older `@optimystic/*` or `@quereus/quereus` range remains in any `package.json`, and `rn-leveldb` is gone from `yarn.lock`. The old name remains only in the warnings, the fake, and the fake's importers.
- **An existing phone's data.** I repeated the comparison of `rn-leveldb` 3.11.0 with the installed 3.12.0. The Android and iOS folders are identical. The native code that is built differs only in the sync argument and the spelling of an atomic memory order. 3.12.0 also drops LevelDB's bundled `third_party` folder, which only its tests and benchmarks use, and the Android build turns both off.
- **Durability claims in the docs.** They match Optimystic's source: a commit no other machine holds gets no delay, the key-value store always syncs on flush, and each blob piece is one synced write.
- **The advice about `@quereus/plugin-react-native-leveldb`.** npm confirms that 6.3.0 has a peer dependency on the old name and 6.4.0 on the new one.
- **"Quereus's engine is otherwise unchanged from 6.3.0."** `packages/quereus/src` has no difference between the two tags.
- **Other platform docs.** `browser.md` and `nativescript.md` describe their own stores and needed no change.

**Tickets filed:** none. Nothing found needs more code. `debt-strand-write-budget-not-remeasured-on-optimystic-1-32-0` asked for a measurement that this review made, with every figure unchanged; the result is recorded there and that ticket can be closed.

**Tripwires:** none added. The one conditional concern, that syncing may be slow on phone storage, is already in the limits of `docs/platforms/react-native.md`. The matching one, that the old binding cannot be detected at run time, is a `NOTE:` in Optimystic's `rn-opener.ts`.

**Tests:** none added or cut. The implement pass added none, and no defect was found that a test here could reproduce.

## Validation

- **Run in this review, all passing:** `yarn lint`, `yarn check:dep-ranges`, `yarn typecheck`, and the unit suites of cadre-core (2,916), cadre-cli (314), reference-app-rn (180), quereus-plugin-sereus (153), cadre-rn (150), cadre-client (105), reference-app-ns (72), cadre-notifier (50) and reference-app-web (11). The storage and write budget specs pass.
- **Not repeated here, passing in the implement pass:** the integration suite, the cadre-host and cadre-provider suites, `yarn build`, the script tests, and the Metro and Hermes bundle test. This review changed no code after them.

## Known gaps

- Nothing ran on a phone, and no native build was made for Android or iOS. The release notes and the docs say so.
- `yarn dep-check` exits 1 in its knip half (unused files and exports). The implement pass inferred that this is older than the change; this review did not check it.
- `check:published` and `smoke:published` are left to the tending agent, as the implement ticket said.
