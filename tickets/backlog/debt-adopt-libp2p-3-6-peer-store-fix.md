description: The networking library we build on has fixed a bug we work around, so three of our tests fail with its newest version even though the product behaves correctly. Move to the new version once Optimystic does, then remove the workaround.
prereq:
files: packages/cadre-core/src/peer-addr-book.ts, packages/cadre-core/test/peer-addr-book.spec.ts, package.json, yarn.lock, docs/contributing/gates.md
difficulty: medium
----
`libp2p` 3.6.0 (published 2026-12-19) brings `@libp2p/peer-store` 12.0.38, in which `peerStore.merge` stores an expired address again with a new timestamp. `mergePeerAddrs` exists partly to work around the absence of that: when an address is still unreadable after a merge, it writes the entry again with `save`.

This repository pins `libp2p` 3.5.4 in the root `resolutions`, so `yarn test` passes here. A new consumer install gets 3.6.0, because the published range is `^3.5.4`. `yarn check:published` also gets 3.6.0, and there these three cases in `peer-addr-book.spec.ts` fail:

- "keeps an address readable across 200 minutes of passes, where a plain merge cannot"
- "a restamp carries protocols, metadata, tags and the peer-record envelope forward"
- "a restamp revives every address it is handed, including one merged after the freeze"

Each expects `'restamped'` and gets `'merged'`. In the first case the address was readable at every step before the failing assertion. The spec's header says it is meant to fail when upstream fixes the bug.

## Expected

- The root `libp2p` and `@libp2p/peer-collections` pins move to the versions the linked `../optimystic/packages/db-p2p` resolves. Wait until that checkout is on 3.6 (`docs/contributing/gates.md`, "Packages that are not linked").
- The declared `libp2p` floor moves to `^3.6.0`, so no consumer can keep a peer store that needs the workaround. Only then remove the `save` path and `restampData`.
- The specs assert the outcome, that addresses stay readable and that protocols, metadata, tags and the envelope survive, rather than which write path ran.

## Also seen

`yarn check:published` keeps this repository's lockfile entries, so with 3.6.0 it installs `@libp2p/interface` 3.4.0 and 3.5.0 together, and the build of `quereus-plugin-sereus` fails with TS2769. Running `yarn dedupe '@libp2p/*' libp2p` in the scratch worktree fixes it. Until the pins move, the gate needs that step; consider having the script do it, since a new consumer install has no old lockfile to mix with.
