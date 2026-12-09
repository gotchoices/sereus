description: Let a phone or browser app carry the same kind of extra package an always-on machine can load, so one package written once can run on either end.
architecture: docs/cadre/extensions.md
files: packages/cadre-core/src/node-extension.ts (the interface, already platform-neutral), packages/cadre-core/src/edge-node/edge-node.ts, packages/cadre-core/src/edge-node/index.ts
tradeoffs: The interface is already usable from an app and the missing piece is only a small pass-through, so building it before a real package wants to run on both ends risks shaping that pass-through around a guess; and an app can already do by hand everything a package would do for it, because it holds the extension handle directly.
----

# An app runs an extension package too

`node-extension-host` put the extension host interface in `@serfab/cadre-core` rather than in cadre-cli, so that one package could run both on an always-on machine and inside an app. The server half shipped. The app half did not.

## What is missing

Only the way in. A headless node gets its packages by module name and imports them (`cadre-cli-loads-extensions`); a phone or browser app cannot, because a bundler resolves no dynamic specifier — it has to `import` the package statically and hand the object over. So the app-side surface is a pass-through: a list of already-imported modules on the edge node's start options, reaching `CadreNodeConfig.extensions` the way every other edge-node option reaches the node it builds.

## Why it would be wanted

A package that keeps a party's private state and reacts to arrivals is useful on a phone for the same reasons it is useful on a server — a reading position, a private note, a local reaction to new data — and an app author who has written one for their home server should not write it twice. The interface was deliberately kept free of anything server-only so that this is possible.

## What has to be decided when this is planned

- **The lifecycle is not the same.** A phone app is suspended, resumed, and moved between foreground and background; an always-on node runs until it is stopped. A package's `start` / `stop` contract was written for the second. Decide whether an app's package is stopped on suspend or kept, and say which in the interface's contract rather than letting each platform differ.
- **The signal a package reacts to may not fire.** The strand arrival signal needs the machine to store the strand's blocks, which a phone does by default but a client node does not. A package that only wakes on arrivals does nothing on a client.
- **The protocol surface may not be reachable.** A package can serve a protocol to the party's own machines; whether an app's node is dialable by them is a different question per platform.
- **Two machines of one party running the same package** both act on the same arrival. That is the duplicate-work question `feat-notifier-extension-package` also carries, and it gets sharper when one of the two is a phone.

## Out of scope

Any module loading on the app side. The app bundles the package; nothing resolves a name at runtime, and nothing should try to.
