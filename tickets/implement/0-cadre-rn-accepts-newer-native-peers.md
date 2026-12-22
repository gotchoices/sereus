description: Apps moving to the current React Native release need newer versions of two native libraries, which our React Native kit currently refuses. Widen the accepted versions.
architecture: docs/platforms/react-native.md
files: packages/cadre-rn/package.json (`peerDependencies`), packages/cadre-rn/README.md (the peer table), packages/cadre-rn/polyfills/webrtc.js, packages/cadre-rn/polyfills/hermes.js, docs/platforms/react-native.md, yarn.lock
----

# cadre-rn accepts newer react-native-webrtc and react-native-get-random-values

Requested as gotchoices/sereus#91, for apps moving to React Native 0.89.

## Change

| Peer | Now | New |
|---|---|---|
| `react-native-webrtc` | `^124.0.6` | `>=124.0.6` |
| `react-native-get-random-values` | `^1.11.0` | `^1.11.0 \|\| ^2.0.0` |

Read from the npm tarballs of `react-native-webrtc@155.0.2` and `react-native-get-random-values@2.1.0`:

- The kit uses only `registerGlobals()` from webrtc. 155 still exports it, and it still installs `RTCPeerConnection`, `RTCSessionDescription` and `RTCIceCandidate`.
- get-random-values 2.1 still installs `crypto.getRandomValues` as an import side effect. It needs React Native 0.81 or later, so 1.x stays accepted for older apps.

## Edge cases & interactions

- **Not tested on a device.** Only the JavaScript was read. State in the README's peer table that the reference app runs 124 and 1.x, and that newer versions are accepted but untested by us.
- **`@libp2p/webrtc` has its own `react-native-webrtc` range.** If it excludes 155, an app gets a second copy on disk. The kit's Metro configuration resolves the kit's peers from the app, which should leave one copy in the bundle. Confirm by reading, and note it in the README if the app needs an override.
- **The reference app's own versions do not change.** It is on React Native 0.79.

## Tests

None. A version range has no behaviour of its own; the existing cadre-rn suite must still pass.

## TODO

- Change the ranges; run `yarn install` so `yarn.lock` records them, and check that nothing else in the lockfile moves.
- README and docs.
- Lint, build, `yarn check:dep-ranges`, cadre-rn tests.
