# Apps sharing a folder

An implementation spec for `@serfab/cadre-client` and the platform kits: a folder the person picks
once in each Sereus app, in which every app keeps a small signed notice about itself. Apps read each
other's notices to learn which Sereus apps are on the device, which cadre each runs in, and how to
reach each one, without being open at the same time. It is written for whoever implements it. It
starts from an outside guide to shared-folder discovery and corrects it where Sereus has better
tools or where the guide is wrong.

## Scope

**What the folder is for:**

- **Finding the person's other Sereus apps,** including apps not on a build's known-apps list, with
  the URL scheme to open each one.
- **Finding the person's cadre on first launch:** "Health on this phone runs your cadre; join it?",
  then the existing join-request link flow ([Between apps on one phone](../../../docs/cadre/apps.md#between-apps-on-one-phone)).
- **Carrying a join request and its answer as files** where a link cannot: two apps that cannot
  open each other (a desktop browser app and a desktop app), or a person who prefers not to switch
  apps.
- **Announcing settings an app shares,** such as an AI provider the person configured, so another
  app can offer to use it. The settings themselves travel through the cadre, not the folder
  ([Sharing settings between apps](#sharing-settings-between-apps)).

**What it is not:**

- **Not a credential store.** No owner key, owner grant, open invitation, member backup or API key is
  ever written to it in the clear.
- **Not an authority.** A notice says what its writer claims. Membership, ownership and admission
  stay with the cadre's own checks.
- **Not a sync channel between devices.** It is one device's folder. A folder in iCloud Drive or a
  synced Android folder may reach other devices; nothing depends on that, and the cadre already
  replicates to every device.

## Background and decisions

- **Why a folder.** Unrelated apps from different vendors share almost nothing on a phone:
  - iOS App Groups and shared Keychain need one Team ID.
  - iOS `canOpenURL` answers only for schemes the app declared in `LSApplicationQueriesSchemes`, so
    an app cannot discover an app it does not already know.
  - A phone accepts no inbound connections and iOS does not run two apps at once
    ([Whether another machine could redeem it](../../../docs/cadre/apps.md#whether-another-machine-could-redeem-it)).

  A folder the person grants to each app (Android's Storage Access Framework, an iOS security-scoped
  bookmark) is readable while the writer is not running.
- **What it replaces and what it does not.** On iOS, B currently finds an owner app only among the
  known apps `canOpenURL` reports ([How B finds an owner app](../../../docs/cadre/apps.md#how-b-finds-an-owner-app)).
  The folder adds apps not on that list. The join itself is unchanged: a targeted invitation,
  confirmed in the owner app.
- **Signatures, not a shared secret.** The guide signs each manifest with HMAC under a secret every
  app shares. A secret compiled into every participating app, several of them open source, is known
  to anyone, so it proves nothing. Every Sereus app already has an Ed25519 identity key whose public
  half is its peer id. A notice is signed with that key, so a reader verifies it from the peer id
  alone.
- **What a signature proves, and what the cadre adds:**
  - **Proves:** the notice was written by the holder of that peer id's key, unaltered.
  - **Does not prove:** that the writer is the app it names (anyone can sign a notice calling itself
    "Health").
  - **The cadre adds:** a reader in the same party checks the peer id against its own control
    database. A live `CadrePeer` row means the writer is one of the person's machines, which no
    forged notice can fake.
- **Decisions (2026-12):**
  - Platform-neutral: the notice format, signing, verification, scanning and the stores go in
    `@serfab/cadre-client/shared-folder`.
  - The folder access is per platform, passed in as a small interface: `@serfab/cadre-rn` for React
    Native, the web app's code for the File System Access API.
  - One file per app instance, written only by that instance.
  - Opt-in per app, through a setting the person turns on, because a notice tells any reader which
    apps the person uses (a health app's presence is itself sensitive).

## The folder

The person picks or creates one folder, suggested name `Sereus`, once in each app. The app keeps its
access and never asks again unless the access is lost.

```
Sereus/
  sereus-folder.json                 the marker: { "format": "sereus-folder", "version": 1 }
  app-<peerId>-<seq>.json            one app instance's notice; the highest <seq> is current
  request-<nonce>.json               a join request left for an owner app
  response-<nonce>.json              the answer to it
```

- **The marker** tells an app that the person picked a Sereus folder and not, say, their Downloads.
  It is a plain file, not a dotfile: the iOS Files app and some Android providers hide or refuse
  names starting with a dot. An app that finds neither the marker nor any notice asks once whether
  this is the right folder, then writes the marker.
- **Names are identifiers, not display names.** `peerId` is the app's node identity, so a notice
  needs no separate instance id. A reinstall gets a new identity and a new file, and the old file
  ages out ([Stale notices](#stale-notices)).

### Writing without a rename over the old file

The guide writes a temporary file and renames it over the old one. Neither platform's folder API
offers that reliably:

- **Android SAF:** `DocumentsContract.renameDocument` cannot replace an existing document, and
  creating a document whose name exists makes the provider choose another name (`app.json (1)`).
- **iOS:** a file provider may not support an atomic replace.

So every write is a new file:

1. Write `app-<peerId>-<seq+1>.json`, where `seq` is the highest this app has written.
2. Then delete its own older files.

A reader takes, for each peer id, the highest `seq` whose content parses and verifies, and ignores
the rest. A half-written file fails to parse or to verify and is skipped. A crash between the two
steps leaves an extra old file, which the next write deletes.

### What a reader ignores

- Names that match none of the patterns, and names an app did not choose (`app-…-3 (1).json`).
- A file larger than 16 KiB, before parsing it.
- A notice whose signature does not verify against the peer id in its own name and body.
- A notice whose `updatedAt` is more than a minute in the future.

## The notice

```jsonc
{
  "format": "sereus-app-notice",
  "version": 1,
  "seq": 7,
  "updatedAt": 1766700000000,
  "peerId": "12D3KooW…",                     // the app's node identity; the file name repeats it
  "app": {
    "id": "org.example.health",              // the app's own id, as in KNOWN_SEREUS_APPS
    "name": "Health",
    "scheme": "health",                      // a lowercase custom scheme, checked as reply schemes are
    "platform": "ios"                        // 'ios' | 'android' | 'web' | 'desktop'
  },
  "cadre": {
    "partyId": "…",
    "ownerFingerprint": "…",                 // the fingerprint the cadre screen shows
    "role": "owner",                         // 'owner' | 'member'
    "origin": "founded"                      // 'founded' | 'joined', from the saved start
  },
  "answers": ["join-request-link", "join-request-file"],
  "shares": [{ "id": "ai-providers", "extension": "ai-providers" }],
  "signature": "<base64url ed25519(identity key, \"sereus-folder:1\\n\" + canonicalJson(notice without signature))>"
}
```

- **`canonicalJson`** is cadre-core's, the same canonical form every other Sereus text signs.
- **`app.scheme`** passes `requireCadreJoinReply`'s check, so a notice cannot point an app at a web
  URL ([The reply is a custom scheme, never a web URL](../../../docs/cadre/apps.md#the-reply-is-a-custom-scheme-never-a-web-url)).
- **`cadre` is optional.** An app that does not want to say which cadre it runs in leaves it out and
  is listed as installed only.
- **No addresses.** Cadron addresses are in an invitation, which an owner app mints on request;
  a notice that held them would hand them to every app the person ever gave the folder.
- **`answers`**: how this app takes a join request: by link, by file, or not at all.
- **`shares`**: settings this app keeps in a control database extension of its cadre and offers to
  other apps in the same cadre.
- **Unknown fields are ignored;** a change of meaning bumps `version`.

### Verifying a notice

1. Parse; check `format`, `version`, the size, and that the name's peer id equals `peerId`.
2. Take the Ed25519 public key from the peer id (`peerIdFromString(…).publicKey`) and verify
   `signature` over the domain prefix and the canonical body ([Implementation notes](#implementation-notes)). The peer id is self-certifying, so no key is fetched from anywhere.
3. Grade the notice:
   - **`mine`:** the reader runs in `cadre.partyId` and its control database holds a live,
     trusted `CadrePeer` row for `peerId`. The writer is one of the person's machines.
   - **`same-owner`:** the reader is in another party with the same owner fingerprint. Rare; shown
     as "another of your cadres".
   - **`claimed`:** everything else. What it says about itself is unverified: the screen names the
     app from the reader's own known-apps list when its id or scheme is there, and otherwise as
     "calls itself Health".

The grade is what a screen may say. Only `mine` is said without qualification.

### Stale notices

- A notice whose `updatedAt` is older than 30 days is not shown, and one whose writer is graded
  `mine` but whose `CadrePeer` row was removed is shown as removed.
- An app never deletes another app's files. The guide allows deleting stale files under a TTL; with
  several vendors' apps in one folder, a bug in one would wipe the others'. The cost is a few dead
  files of a few hundred bytes each.
- An uninstalled app's notice stays. Before offering to open an app, the reader checks it is
  installed:
  - **Android:** `queryIntentActivities` for the scheme, which needs a `<queries>` entry for it.
  - **iOS:** `canOpenURL` answers only for declared schemes, so for an undeclared one the reader calls
    `openURL` and treats a refusal as not installed.

## Uses

### Finding the person's cadre on first launch

On a fresh install with folder access (`firstLaunch` in [cadre-formation.md](cadre-formation.md#first-launch)):

1. Scan the folder. Keep notices with a `cadre` and `role: owner` that `answers` join requests.
2. Group them by `partyId`. Each group is one cadre, named by its apps and owner fingerprint
   ("Health and Notes, cadre 3F2A…").
3. Offer "Join this cadre" beside "New" and "Join another way".
4. On "Join", open the chosen owner app with a join request link at its `app.scheme`, the existing
   flow. The owner app confirms as it does for any request.

Nothing from the folder authorizes anything: a forged notice can at worst make B open an app that
then asks the person to confirm a request they did not mean to make. Such a notice is graded `claimed`,
since a fresh app has no party to check against, and the screen says so.

### Finding an owner app on iOS

Where B today lists only `installedSereusApps(canOpenURL)`, it adds the folder's owner apps for B's
own party, graded `mine`, which need no `LSApplicationQueriesSchemes` entry because B opens them with
`openURL`. Android keeps the system chooser, and may use the folder to name the apps it will show.

### A join request by file

For two apps that cannot open each other by link:

1. B writes `request-<nonce>.json`: the join request text (`sereus-join-request:1.…`, no `reply`)
   and the nonce, signed by B's identity like a notice. B saves the open request in its
   `LinkRequestStore` as for a link, so the same 30-minute window and single take apply.
2. A, on its next start or foreground, finds the request, shows the usual confirmation, and writes
   `response-<nonce>.json` holding the join response text (`sereus-join-response:1.…`): a targeted
   invitation, or a refusal.
3. B reads the response, takes it with `LinkRequestStore.take`, joins, and deletes both files.
4. A deletes a request it answered; either side deletes a request or response older than 30 minutes.

**Why this is safe to leave in a folder:** the invitation is targeted at B's peer id, so whoever
reads it can learn the cadre's machine addresses and gain nothing else, as with a link
([Security](../../../docs/cadre/apps.md#security)). An open invitation or an owner grant is never
written as a file.

**What it costs:** A answers only when the person opens A, so B's screen says "Open Health to
approve" and waits on a store that rescans the folder while B is in front.

### Sharing settings between apps

The person sets up an AI provider (endpoint, model, their own API key) in one app and wants a second
app to use it. The folder announces it; the cadre carries it.

- **The setting lives in a control database extension** of the person's cadre, `ai-providers` in
  the notice above ([Control database extensions](../../../docs/cadre/extensions.md)). Every app in
  the same cadre opens the extension by its definition and reads the same rows, on every device the
  cadre reaches. A folder holds it only on one device.
- **The notice's `shares` entry** lets an app that has not opened the extension learn it exists and
  offer "Use the AI provider you set up in Notes".
- **An app in another cadre** cannot read it. The screen offers to join the cadre first, through the
  flows above.

**An API key is a secret, and the control database is not secret from the cadre's own machines.**
Every machine of the party holds it, including a provider-hosted cadron
([The trust boundary](../../../docs/cadre/extensions.md#the-trust-boundary)). A key kept there in the
clear is readable by the provider's operator. The extension therefore holds the key sealed to the
devices that use it:

- **Sealing:** each entry is encrypted with XChaCha20-Poly1305 under a fresh key, and that key is
  sealed to each recipient device. The recipient key is X25519, derived from the device's Ed25519
  identity key. The sealing is the kit's: the private half never leaves it, and the client calls
  `host.identity.open(sealed)`.
- **Recipients:** the person chooses which of their machines may use the key; by default the edge
  devices (phones, browsers) and not the cadrons.
- **A new device** gets the key sealed to it when an app on a device that holds it reseals it, with
  the person's confirmation.

The sealing is a design of its own, beyond what this spec builds. [Open questions](#open-questions)
lists what is undecided. The first build announces shareable settings and carries non-secret
settings only.

## Platforms

### The interface the client needs

```ts
interface SharedFolder {
	/** File names in the folder, no subfolders. */
	list(): Promise<string[]>;
	read(name: string, maxBytes: number): Promise<Uint8Array | null>;   // null: gone since the list
	/** Create a new file; refuses if the name exists (the platform must not rename it). */
	create(name: string, data: Uint8Array): Promise<void>;
	remove(name: string): Promise<void>;
}
interface SharedFolderAccess {
	/** The folder, or null when the person has not picked one or the access was lost. */
	open(): Promise<SharedFolder | null>;
	/** Ask the person to pick or create the folder; persists the access. */
	pick(): Promise<SharedFolder | null>;
	forget(): Promise<void>;
}
```

`create` must detect a provider that renamed the file (Android) and report it as an existing name, so
the client moves to the next `seq`.

### Android (`@serfab/cadre-rn`)

- **Pick:** `Intent.ACTION_OPEN_DOCUMENT_TREE`, then `takePersistableUriPermission` with read and
  write. Keep the tree URI in the node-local store. Expo's `expo-file-system` legacy
  `StorageAccessFramework` (`requestDirectoryPermissionsAsync`, `readDirectoryAsync`,
  `createFileAsync`, `deleteAsync`) covers this without a native module of the kit's own.
- **List:** a query on `DocumentsContract.buildChildDocumentsUriUsingTree` is much faster than
  `DocumentFile.listFiles()`, which makes one query per file.
- **Lost access:** the folder was deleted or the permission revoked; `open()` returns null and the
  app asks again.

### iOS (`@serfab/cadre-rn`, a native module)

- **Pick:** `UIDocumentPickerViewController(forOpeningContentTypes: [.folder])`. Inside
  `startAccessingSecurityScopedResource()`, make a bookmark with `bookmarkData(options: [])` and keep
  it. `.withSecurityScope` is macOS only; on iOS the picker's URL already carries its scope.
- **Open:** resolve the bookmark; when `bookmarkDataIsStale` is true, make and keep a new one. Every
  read and write runs between `startAccessingSecurityScopedResource()` and its stop, under
  `NSFileCoordinator`.
- **iCloud Drive:** a file another device wrote may be a placeholder not yet downloaded. The module
  starts the download (`startDownloadingUbiquitousItem`) and reports the file as absent until it is
  there. "On My iPhone" avoids this, so the pick screen suggests it.
- **No expo module covers persistent folder bookmarks,** so the kit ships a small native module, as
  it does for Noise crypto.

### Web

- **Chromium on the desktop:** the File System Access API. `showDirectoryPicker({ mode: 'readwrite' })`,
  the handle kept in IndexedDB. The permission must be confirmed again in each new session
  (`requestPermission`, from a user gesture), so the app shows "Reconnect your Sereus folder" rather
  than rescanning silently.
- **Two web apps of different origins** can share a folder this way: each origin holds its own
  handle to the same directory.
- **A desktop web app and a native app on the same computer** share it the same way, which is where a
  join request by file is most useful.
- **Not available:** Safari, Firefox and every mobile browser. The origin-private file system is per
  origin, which defeats the purpose. A web app there uses links and pasted text, as today.

### Desktop and servers

cadre-host and cadre-cli are not apps the person opens, and they join a cadre by claim or invitation
([cadre-formation.md](cadre-formation.md)). They do not read the folder. Whether cadre-host's local UI
should, to hand its node code to a desktop app, is left until someone needs it.

## API

In `@serfab/cadre-client/shared-folder`, stack-free except for signing and verification, which take
functions so the entry point loads no cadre-core:

```ts
function createSharedFolder(opts: {
	access: SharedFolderAccess;
	sign(bytes: Uint8Array): Promise<Uint8Array>;      // the identity key, from the host
	verify(peerId: string, bytes: Uint8Array, sig: Uint8Array): Promise<boolean>;
	membership(peerId: string): 'mine' | 'removed' | 'unknown';   // from the client's machine list
	self(): SelfNotice | null;                          // what to announce; null to announce nothing
	knownApps: readonly KnownApp[];
}): SharedFolderModel;

interface SharedFolderModel {
	readonly state: Store<{ access: 'none' | 'granted' | 'lost' | 'reconnect'; enabled: boolean }>;
	pick(): Promise<CadreResult<void>>;
	setEnabled(on: boolean): Promise<CadreResult<void>>;  // off: remove this app's own notices
	/** Write this app's notice now; also run on start, on foreground, on `changes.cadre`. */
	announce(): Promise<CadreResult<void>>;
	readonly apps: Store<FolderApp[]>;                   // verified, graded, newest first, one per peer id
	readonly cadres: Store<FolderCadre[]>;               // apps grouped by partyId, for first launch
	requestByFile(request: string, nonce: string): Promise<CadreResult<void>>;
	readonly requests: Store<FileRequest[]>;             // for an owner app: requests waiting
	answerByFile(nonce: string, response: string): Promise<CadreResult<void>>;
	readonly response: (nonce: string) => Store<string | null>;
}
```

- `@serfab/cadre-client/sereus` supplies `sign`, `verify` and `membership` from a running client
  (`createCadreClient(host).sharedFolder(access)`), so an app writes only the platform's `access`.
- A scan runs on subscribe, on foreground (the background runner's resume), and every 10 seconds
  while a request or response is awaited; never in the background.
- New error kind `folder-unavailable`, reasons `no-access`, `lost`, `reconnect`, `write-failed`.

## Security

- **A notice is a claim.** Only `mine` is shown without qualification; everything else names the app
  from the reader's own list or as "calls itself".
- **Nothing that grants anything is ever in the folder in the clear.** The one credential written there
  is a targeted invitation, useless to any other device.
- **Privacy is opt-in.** The setting is off until the person turns it on in that app. Turning it off
  deletes the app's notices.
- **A notice reveals:** the app's presence, its peer id, its party id and owner fingerprint. A peer
  id lets a reader recognise this device elsewhere, and a party id does not let anyone in. Both are
  already in every invitation the person hands out.
- **Size and count are bounded:** 16 KiB per file, the newest 200 files scanned. A folder filled by a
  hostile app costs one scan.
- **Never log** request or response contents.

## Tests

- **Codec:** sign and verify round trip; a changed byte fails; a peer id in the name that differs
  from the body's fails; unknown fields ignored; a newer version ignored.
- **Folder logic (in-memory `SharedFolder`):**
  - highest `seq` that verifies wins; a half-written file is skipped
  - a provider rename is detected and the next `seq` used
  - own older files deleted after a write, others never
  - grading `mine`, `same-owner`, `claimed`, removed
  - stale notices hidden
- **Request by file:** the round trip through `LinkRequestStore`; an unsolicited response refused;
  expiry after 30 minutes.
- **Device (manual, `docs/contributing/` device testing):**
  - Android: two apps pick the same folder; one survives the other's uninstall.
  - iOS: the same on "On My iPhone", then on iCloud Drive with a placeholder file.

## Open questions

1. **Sealing a secret to devices:** the identity key is the obvious recipient key. Is converting it
   Ed25519 → X25519 acceptable, or should each device hold a separate encryption key, published in
   its control record? Who reseals for a device added later, and how is a lost device's access ended
   (re-encrypt for the remaining devices, as removal re-keys strands)?
2. **Should the shared AI-provider extension be a Sereus-wide schema** (one `ai-providers` definition
   every app opens), or per vendor? One schema is what makes it shareable; it then needs a home and
   versioning like the strand schemas in `schemas/`.
3. **Should the folder also carry an app's offer to answer join requests for the cadre** when it is
   not an owner (it could relay a request to an owner app)? Not needed for the flows above.
4. **Should Android rely on the folder at all,** given the system chooser already finds every owner
   app? The first-launch cadre list is the one thing it adds there.

## Implementation notes

- **Repository rules:** read `AGENTS.md`. In particular: think cross-platform; no hand-rolled
  parsers (JSON only, and the platform's `URL`); small single-purpose functions.
- **Files likely to change:**
  - new `src/shared-folder/` (codec, scan, grading, model, stores) and its entry in `package.json`
    `exports`
  - `src/sereus/client.ts` (supplying `sign`, `verify`, `membership`)
  - `packages/cadre-rn` (the Android adapter over `expo-file-system`, the iOS native module, the
    config plugin's `<queries>` entries)
  - `docs/cadre/apps.md` (a section on finding apps through the folder, once built) and
    `docs/platforms/react-native.md`, `docs/platforms/browser.md`
  - `README.md`, `ADOPTING.md`, `examples/`
- **Identity signing:** the host gains `signWithIdentity?(bytes)`, backed by the key store's identity
  slot. It signs only bytes under a fixed domain prefix (`sereus-folder:1\n`), so a signature made
  for the folder can never be replayed as a libp2p or control-record signature.
