description: Attaching a photo on a phone is several times slower than it needs to be, because the file's bytes are carried through the app's JavaScript before being stored. The phone kit should hand the file to native code instead, which the storage library already knows how to ask for.
prereq: strand-blobs-app-api
architecture: docs/platforms/react-native.md
files: packages/cadre-rn/src/phone-node/leveldb-storage.ts, packages/cadre-rn/package.json, packages/cadre-rn/README.md, docs/platforms/react-native.md, docs/strands/blobs.md, ../optimystic/packages/db-p2p/src/blob/piece-store.ts
tradeoffs: It is native work in two toolchains for a saving only an app that attaches large files notices, and the stream forms already work everywhere, so a maintainer with no attachment-heavy app in front of them would reasonably defer it until one asks.
----

Raised by [gotchoices/sereus#67](https://github.com/gotchoices/sereus/issues/67) and measured by the sereus-chat team, who offered to test on a Galaxy S7 and an S21. Optimystic's own documentation names this work as Sereus's: "the store that carries this on phones is Sereus's own React Native one (gotchoices/sereus#67), not one of this repository's."

# A React Native app attaches a file without its bytes crossing the bridge

## What is slow, and by how much

A strand can hold a large value outside a row — a photo, a document — referenced from a SQL column. Storing one means cutting the file into fixed-size pieces, hashing each, and keeping them. Today on a phone that journey is: the file, the app's native file library, base64 across the bridge, JavaScript bytes, the hash (another copy), the piece store. Reading one back out is the same journey in reverse.

Measured by the reporter: storing a 1 MB photo on a Galaxy S7 takes **1.1–1.4 s** through JavaScript against **0.18–0.57 s** done natively. Writing a received file out is worse — **2.7–3.4 s** through JavaScript against **17 ms** for 1.68 MB natively on an S21. These are the reporter's figures on the reporter's devices, not ours; nothing in this repository has measured either path on a phone.

## What the storage library already asks for

Optimystic's piece stores may offer an optional pair of calls, and the blob service uses them when they are there: one takes a file path and returns the pieces it cut and stored, the other takes a list of pieces and writes them joined to a path. A store that offers them is asked instead of being handed bytes, so the bytes never reach JavaScript at all. The contract — the exact cut, the piece naming, and that an export leaves nothing behind at the target on failure — is `IPieceStoreFiles` in `../optimystic/packages/db-p2p/src/blob/piece-store.ts`, and there is a conformance suite a store runs to prove it honours all three.

The switch that lets a node use the pair is already on, at the mode that re-checks every piece the store reports (ticket `strand-blobs-app-api`). So nothing outside this package has to change: the moment the phone's piece store answers that it offers file access, `pathAccess()` stops answering `undefined` on React Native and an app's existing path-form branch starts taking the fast route.

Only the Node file store offers the pair today, which is why path access is Node-only and why [`docs/strands/blobs.md`](../../docs/strands/blobs.md) tells an app it will be absent on a phone.

## What this ticket wants

React Native apps get path access, honestly: the pair implemented over native file reading and native hashing, passing the conformance suite's file cases, and reported by `pathAccess()` on a real device.

The phone kit already hands the node its storage, and the kit already carries native hashing. What it has no access to is files — there is no file API among its dependencies — so part of this is deciding what provides one and whether it becomes a required or an optional peer dependency of the kit. An app that does not install it should keep working with path access simply absent, the way a browser does.

The likely shape, not a design: a wrapper over the piece store the kit already builds, delegating everything and adding the two calls, since the contract is duck-typed and the underlying store's own `put` is what a cut leaf should be stored through. Whoever picks this up should settle that against reimplementing the store before writing anything.

## What would make it done

- An app on React Native reads a non-`undefined` `pathAccess()`, and a put by path gives the **same reference** a put of the same bytes gives — that equality is what lets an app move between the two forms, and it is the one thing a wrong cut or a wrong piece name would break.
- The file cases of Optimystic's piece-store conformance suite pass against the phone's store, including the empty file and a file longer than one list piece can hold.
- An export interrupted part-way leaves the target file as it was.
- Measured on a device, in this repository rather than from the issue: the two forms timed against each other for a photo-sized file on at least one of the reporter's two devices. [`docs/contributing/device-testing.md`](../../docs/contributing/device-testing.md) is where that kind of run is recorded.
- [`docs/strands/blobs.md`](../../docs/strands/blobs.md) and [`docs/platforms/react-native.md`](../../docs/platforms/react-native.md) stop saying path access is Node-only, and the limit in [`docs/schema-guide.md`](../../docs/schema-guide.md) that names this ticket goes.

## What this is not

**NativeScript and the browser are out of scope.** A browser store cannot offer this at all — there is no file access to offer — and NativeScript would be its own native work against a different toolchain and its own ticket. Say so in whatever this lands with, so the next reader does not take React Native's gain for a platform-wide one.

**The app-facing API is not this ticket's.** Putting and reading by path, the mode, and the branch an app writes all land with `strand-blobs-app-api`. This ticket only makes the phone's store answer yes.

**No device verification of attachments exists yet either.** Nothing in this repository declares a `blobref` column outside a Node test, so a phone has never stored or read a strand blob end to end. A reference app that attaches a file would be the natural vehicle for the measurement above; whoever takes this should decide whether that is part of it or a sibling.
