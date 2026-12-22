description: Apps moving to the current React Native release need newer versions of two native libraries, which our React Native kit used to refuse. The kit now accepts them, and its documentation says they have not been tried on a phone.
architecture: docs/platforms/react-native.md
files: packages/cadre-rn/package.json (`peerDependencies`), packages/cadre-rn/README.md ("What the app must install"), packages/cadre-rn/polyfills/webrtc.js (header comment only), docs/platforms/react-native.md, yarn.lock
difficulty: easy
----

# cadre-rn accepts newer react-native-webrtc and react-native-get-random-values

Requested as gotchoices/sereus#91, for apps moving to React Native 0.89.

| Peer | Was | Now |
|---|---|---|
| `react-native-webrtc` | `^124.0.6` | `>=124.0.6` |
| `react-native-get-random-values` | `^1.11.0` | `^1.11.0 \|\| ^2.0.0` |

The README and `docs/platforms/react-native.md` give the new ranges, say the newer versions are untested on a device, and explain the second copy of `react-native-webrtc` that `@libp2p/webrtc` brings in. No runtime code changed, and the reference app stays on 124 and 1.x.

## Review findings

**Checked against the npm tarballs** (`react-native-webrtc` 124.0.7 and 155.0.2, `react-native-get-random-values` 1.11.0 and 2.1.0) and the installed `@libp2p/webrtc`:

- `registerGlobals()` in 155 installs the same globals the kit relies on, and neither version installs `RTCDataChannel`. The corrected comment is right.
- Both random-values versions look the native module up inside the call, so the corrected "first call throws" is right. 2.0.0 and 2.1.0 both require React Native 0.81 or newer, as the README says.
- `isKitPeer` in `packages/cadre-rn/metro/index.cjs` sends every import of a kit peer to the app's copy, whoever the importer is. `@libp2p/webrtc`'s React Native variant imports `react-native-webrtc` by its bare name, so the single-copy claim holds as far as the source shows.

**Traced: the lifecycle difference the implementer left open.** 155 removes its listeners and disposes of the native connection when the signaling state becomes `closed`, so `connectionstatechange` with `closed` may never reach libp2p. By reading the code, this is harmless. That signaling state follows only a local `close()`. On that path libp2p's connection marks itself closed right after calling `close()`, without waiting for the event. A lost remote still arrives as connection state `failed`, which libp2p handles. Not run on a device.

**Fixed in this pass:** nothing was wrong enough to need a fix.

**Tripwire:** the `react-native-webrtc` range has no upper bound, so a future major without `registerGlobals()` would be accepted and throw at startup. Recorded as a `NOTE:` in `packages/cadre-rn/polyfills/webrtc.js`.

**Tickets filed:** none. The one remaining gap, no device run with 155 or 2.x, is already stated under "Limits and accepted tradeoffs" in `docs/platforms/react-native.md` with what would settle it.

**Tests:** none added or cut. The change has no branching logic, and the implementer added no tests.

**Other angles:** resource cleanup is covered by the lifecycle trace above. Performance, error handling and type safety have nothing to review, because only version ranges, comments and docs changed.

## Validation

- `yarn workspace @serfab/cadre-rn test`: 150 pass. Typecheck passes.
- `reference-app-rn` `test/polyfills`: 5 pass.
- `yarn lint`, `yarn check:dep-ranges` and `yarn install --immutable`: pass. ESLint on `packages/cadre-rn/polyfills`, the typecheck and the doc check were rerun after the `NOTE:` was added.
