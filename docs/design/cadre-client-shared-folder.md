# Apps sharing a folder

Design, not built. Nothing here is implemented yet; when a part is built, its description moves to
the package's documentation and leaves this file.

An implementation spec for `@serfab/cadre-client` and the platform kits: one folder on the device,
the **Sereus folder**, that any Sereus app may use once the person lets it in. Apps keep entries
there about the things the person sets up once and wants every app to use: which Sereus apps are
installed, the person's cadre and its cadrons, and configuration that is hard to enter (AI assistant
settings with their keys, notifier settings, relays, cadron names, a hosting account), and further kinds added later. An app reads the folder, offers the person what it found, and remembers the
answers. It is written for whoever implements it.

## Scope

**What the folder is for:**

- **Finding the person's other Sereus apps,** including apps a build does not know, with the URL
  scheme to open each one.
- **Finding the person's cadre and cadrons,** so a new app can join the cadre the person already
  has instead of founding another, and so a cadron added from any app (from cadre-host or a
  provider) is offered to every app.
- **Entering hard configuration once:** the person sets something up in one app and publishes it
  to all their Sereus apps; another app offers to import it, and the same app offers to reload it
  after losing its storage.
- **Letting the person's other apps join their cadre:** at the person's request, an app in the cadre
  leaves an owner grant in the folder for a time the person chooses, open or sealed with a password;
  every app the person launches in that time finds it and joins through a cadron, with no other app
  open.
- **Later kinds of entry,** added without changing the folder or breaking older apps.

**What it is not:**

- **Not a replacement for the cadre's own checks.** Joining a cadre still needs an invitation or
  owner grant that a member accepts; the folder says where to ask and carries the answer.
- **Not a sync channel between devices.** It is one device's folder. A folder in iCloud Drive or a
  synced Android folder may reach other devices; nothing depends on that, and the cadre already
  replicates to every device in it.

## Background and decisions

- **A Sereus app is any app built on the Sereus stack,** from any publisher. Nothing limits the
  folder to apps a list knows; the person decides which apps to let in.
- **Why a folder.** Unrelated apps from different vendors share almost nothing on a phone:
  - iOS App Groups and shared Keychain need one Team ID.
  - iOS `canOpenURL` answers only for schemes the app declared in `LSApplicationQueriesSchemes`, so
    an app cannot discover an app it does not already know.
  - A phone accepts no inbound connections, and iOS does not run two apps at once
    ([Whether another machine could redeem it](../cadre/apps.md#whether-another-machine-could-redeem-it)).

  A folder the person grants to each app (Android's Storage Access Framework, an iOS security-scoped
  bookmark, the File System Access API in a desktop browser) can be read while the app that wrote
  it is not running.
- **The person's grant is the trust boundary.** Any Sereus app the person lets into the folder reads
  and writes everything in it; choosing which apps to let in is the person's decision. No shared
  secret, no per-entry signature, no encryption between the apps in the folder:
  - A secret known to every participating app (the starting guide's HMAC key) protects nothing,
    since every app holds it.
  - A signature would prove which app wrote an entry, but every app in the folder is trusted anyway,
    and an app outside the folder cannot read or write it.
  - Encrypting entries to each other would need a key every app holds, which is the shared secret
    again.
- **Where the cadre checks instead.** What an entry says about a cadre is a hint. A join is checked
  by the member that admits it; a cadron is checked by the cadre's own membership records once the
  app is in that cadre. A wrong or stale entry can make an app offer something that then fails; it
  cannot get an app into a cadre.
- **Decisions (2026-12):**
  - Platform-neutral: the entry format, the scan, the merge, the remembered choices and the stores
    go in `@serfab/cadre-client/shared-folder`. Folder access is per platform, passed in through a
    small interface: `@serfab/cadre-rn` on React Native, the app's own code on the web.
  - **cadre-client is the standard.** The entry formats are defined by this package, its source and
    this document, and versioned with it. An app that wants the folder uses cadre-client, so every
    app reads and writes the same formats.
  - Each file has one writer, and an app deletes only files it wrote.
  - An app asks before it uses anything it finds, and remembers the answer.
  - **Two sorts of entry.** *Facts* (`apps`, `cadres`) an app keeps current by itself once it is in
    the folder. *Settings* (`ai`, `notifier`, `relays`, `cadron-names`, `hosting`) are written only when the person
    chooses "Publish to all my Sereus apps", and a setting stays local to the app until then.
  - Settings never travel through the cadre or a strand: they are local to each app on the device,
    and the folder is how they reach another app on the same device.

## Permission

- **Asking.** An app offers "Use the Sereus folder" once: on first launch, and in its settings. It
  guides the person to the folder every Sereus app uses ([Where the folder is](#where-the-folder-is)),
  and the person picks it in the platform's picker. The grant lasts until it is revoked; the app
  does not ask again.
- **Which folder.** The app judges the picked folder by its `sereus-folder.json` marker, not its
  name ([Checking the pick](#checking-the-pick)). The marker is a plain file, not a dotfile: the iOS
  Files app and some Android providers hide or refuse names starting with a dot.
- **Revoking from inside the app.** "Stop using the Sereus folder" deletes the app's own files,
  releases the grant (`releasePersistableUriPermission` on Android, the bookmark deleted on iOS, the
  handle deleted on the web), and forgets the remembered choices.
- **Revoking from outside the app:**
  - **Uninstalling** the app ends its grant on both platforms. Its files stay; they age out
    ([Stale entries](#stale-entries)).
  - **Moving, renaming or deleting the folder** ends every app's grant. Each app finds its access
    lost at the next scan and offers to pick the folder again.
  - **Android** has no system screen that lists or revokes a folder grant on most devices; clearing
    the app's storage removes it.
  - **iOS** has none either.
  - **Chromium** lists the grant under the site's settings, and asks again in every new session
    anyway ([Web](#web)).

  So an app always offers its own "Stop using" action.
- **Remembered choices.** An app keeps, in its own node-local storage, what the person answered for
  each entry it offered ("use this AI provider": yes; "join this cadre": not now). It offers an
  entry again only when the entry is new or has changed, and its settings list the choices so the
  person can change one.

## Where the folder is

Every app must be given the same folder, and no app can see another app's grant. So cadre-client
names one default folder and one default place on each platform, and every app's pick screen leads
the person there. An expert may use a different folder for all their apps; the apps recognise it by
its marker, so nothing depends on the name.

**The name is `org.sereus`** (`SEREUS_FOLDER_NAME`), on every platform: reverse-DNS, so no other
software is likely to use it, and plain enough to type in a picker's "New folder" box.

| Platform | Default place | Who creates it |
|---|---|---|
| Android | `Documents/org.sereus` in the device's shared storage | The first app, without asking, where the platform allows it; else the person, in the picker |
| iOS, iPadOS | `On My iPhone/org.sereus` (`On My iPad/…`) | The person, in the picker; an app cannot write outside its own container before the grant |
| Web (desktop Chromium) | `Documents/org.sereus` | The person, in the picker |
| A desktop app (no picker needed) | `~/Documents/org.sereus` | The app, directly |

The default place is local on purpose: it keeps published secrets on the device
([Limits](#limits-and-accepted-tradeoffs)). An expert who wants it synced picks a folder in iCloud
Drive or another provider instead.

### Guiding the pick

The pick screen says where the folder is before it opens the picker, and opens the picker as close
to it as the platform allows:

- **Android:** the app first creates `Documents/org.sereus` and its marker if it is absent: a
  MediaStore insert of the marker with relative path `Documents/org.sereus` creates the folder with
  no permission (Android 10 and later). It then opens the tree picker at that folder
  (`EXTRA_INITIAL_URI`), and the person taps "Use this folder" and "Allow". Where the folder cannot
  be created first, the picker opens at `Documents` and the screen says "Create a folder named
  org.sereus and choose it".
- **iOS:** the picker cannot be pointed at "On My iPhone". The screen says: "Tap On My iPhone, then
  org.sereus. If it is not there, tap New Folder and name it org.sereus." It offers a button that
  copies the name.
- **Web:** `showDirectoryPicker({ id: 'org.sereus', startIn: 'documents', mode: 'readwrite' })`,
  with the same words as iOS.

### Checking the pick

| What the person picked | What the app does |
|---|---|
| A folder with a marker | Uses it. |
| An empty folder named `org.sereus` | Writes the marker and uses it: the first app here. |
| An empty folder of another name | Asks "Your other Sereus apps must use this same folder. Use it?", then writes the marker. The expert's path. |
| A folder holding other files and no marker | Refuses: every Sereus app could read those files. Asks for an empty folder or the Sereus folder. |
| A folder whose child `org.sereus` has a marker (the parent was picked) | Asks the person to pick the child instead, so the grant covers only the Sereus folder. |

The marker holds `{ "format": "sereus-folder", "version": 1, "createdAt": … }`. An app that finds a
marker of a version it does not know reads nothing and says the folder needs a newer version.

## Layout

```
Sereus/
  sereus-folder.json                     the marker: { "format": "sereus-folder", "version": 1 }
  apps/<writer>.<seq>.json               one app instance's own notice
  cadres/<partyId>.<writer>.<seq>.json   what one app knows of a cadre and its cadrons
  ai/<entryId>.<writer>.<seq>.json       a published AI assistant setting
  notifier/<entryId>.<writer>.<seq>.json a published notifier setting
  relays/<entryId>.<writer>.<seq>.json   a published relay list
  cadron-names/<partyId>.<writer>.<seq>.json   published cadron names and preferences
  hosting/<entryId>.<writer>.<seq>.json   a published hosting account
  <kind>/…                               later kinds, the same naming
```

- **`<writer>`** is the writing app's node identity (its peer id). A reinstall has a new identity, so
  it writes new files and the old ones age out.
- **`<seq>`** is the writer's own counter for that entry.
- **A kind is a subfolder.** An app ignores the kinds it does not know, so a new kind needs no change
  to older apps. A kind that is not part of this spec is named for its owner (`org.example.notes-…`)
  until it is adopted here.

### Writing without a rename over the old file

Neither platform's folder API replaces a file atomically:

- **Android SAF:** `DocumentsContract.renameDocument` cannot replace an existing document, and
  creating a document whose name exists makes the provider pick another name (`… (1).json`).
- **iOS:** a file provider may not support an atomic replace.

So every write is a new file:

1. Write the entry under the next `seq`.
2. Then delete the writer's own older files for that entry.

A reader takes, for each writer and entry, the highest `seq` that parses, and ignores the rest. A
half-written file does not parse and is skipped. A crash between the two steps leaves an extra old
file, which the next write deletes.

### Several writers, one thing

Two apps can know the same cadre or cadron. Each writes its own file, and the reader merges them:

- **Per field, the newest `updatedAt` wins.**
- **A list of cadrons is the union by peer id,** each cadron's fields merged the same way.
- **A removal is an entry too** (`removed: true` with its own `updatedAt`), so an app that learned a
  cadron was removed overrides an older file that still lists it.

### What a reader ignores

- Names that match none of the patterns, including names a provider chose (`… (1).json`).
- A file larger than 64 KiB, before reading it; more than 500 files in one kind, past the newest.
- An entry whose `updatedAt` is more than a minute in the future.

## Entries

Every entry has the same envelope:

```jsonc
{ "format": "sereus-folder-entry", "kind": "cadre", "version": 1, "updatedAt": 1766700000000, "writer": { "peerId": "12D3KooW…", "app": "org.example.health" }, … }
```

Unknown fields are ignored; a change of meaning bumps `version`. Each kind's fields follow.

### `apps`: this app is here

```jsonc
{ "kind": "app", "app": { "id": "org.example.health", "name": "Health", "scheme": "health", "platform": "ios", "store": "https://apps.apple.com/…" },
  "partyId": "…", "role": "owner", "answers": ["join-request-link"] }
```

- `scheme` must pass `requireCadreJoinReply`'s check, so an entry cannot point an app at a web URL
  ([The reply is a custom scheme, never a web URL](../cadre/apps.md#the-reply-is-a-custom-scheme-never-a-web-url)).
- `role`: `owner` or `member` of `partyId`. `answers`: whether this app takes a join request by link.
- An app rewrites its notice on start, on return to the foreground, and when its cadre changes.

### `cadres`: the person's cadre and its cadrons

```jsonc
{ "kind": "cadre", "partyId": "…", "ownerFingerprint": "…", "name": "Home",
  "cadrons": [
    { "peerId": "12D3KooW…", "name": "home server", "source": "cadre-host", "addrs": ["/dns4/home.example.org/tcp/10003/ws/p2p/…"], "alwaysOn": true, "updatedAt": 1766700000000 }
  ],
  "grant": { "key": "…", "expiresAt": 1766703600000, "uses": 1,
             "text": "sereus-owner-grant:1.…" } }    // open; or, sealed with a password:
             // "locked": { "kdf": { "name": "scrypt", … }, "nonce": "…", "sealed": "…" }
```

- **Written by every app in the cadre** whenever its machine list changes (`changes.cadre`), so a
  cadron added from any app reaches the folder.
- **`source`** says how the cadron came: `cadre-host`, `provider`, `cadre-cli` or unknown. It is
  for the person's display only.
- **`grant`** is present only while the person has [let other apps join](#letting-other-apps-join), with
  exactly one of `text` (open) and `locked` (sealed with a password). `key`, `expiresAt` and `uses`
  are outside the seal, so an app can tell a live grant from a spent one without the password.

### Published settings

Every setting entry adds to the envelope:

```jsonc
{ "entryId": "…", "label": "My Anthropic key", "publishedBy": { "app": "org.example.notes", "name": "Notes" } }
```

- **`entryId`** is chosen by the publishing app and kept when it publishes a change, so readers see
  one entry that changed rather than a new one.
- **The publishing app owns the entry**: it updates it when the person edits the setting there and
  deletes it on "Stop publishing". Another app that imported it holds its own local copy, which does
  not change when the entry does; it offers the update ([Publishing and importing settings](#publishing-and-importing-settings)).
- **Secrets are in the clear**: an API key, a notification service's secret. Every app in the folder
  may read them, by the person's choice of apps, and the publishing app says so before it writes.

| Kind | Body | Source in the client |
|---|---|---|
| `ai` | `provider` (the API protocol, so an app uses only providers it can talk to), `endpoint`, `models`, `apiKey` | the app's own; not a cadre-client setting |
| `notifier` | the service and its settings | `NotifierSettings`, from `notifier.prepare` |
| `relays` | relay addresses | `relays.get()` |
| `cadron-names` | `partyId`, then names, preferred cadrons, cap, this-device and private-address choices | `CadronPreferences` |
| `hosting` | a provider's descriptor URL, its name, and a key or an account hint ([below](#hosting-a-hosting-account)) | the app's provider sign-in |

`cadron-names` is per cadre: names mean something only for that cadre's cadrons. It exists because
cadron preferences are kept per app today ([Limits](../cadre/cadre-client.md#limits-and-accepted-tradeoffs));
once the cadre holds them, the kind is dropped.

### `hosting`: a hosting account

A hosting account lets an app add a cadron on demand, by renting a container, and delete one the
person no longer wants ([Renting a node from an app](../hosting/provider.md#renting-a-node-from-an-app)).
Publishing it lets every Sereus app do that without its own sign-up. How much can be shared depends
on how the provider authenticates:

```jsonc
{ "descriptorUrl": "https://hosting.example/descriptor", "name": "Example Hosting",
  "auth": { "kind": "api-key", "key": "…", "scopes": ["containers:*", "billing:read"], "expiresAt": null } }
```

- **An API key (`auth.kind: 'api-key'`)** is shared as it is. A provider in `api-key` mode accepts a
  customer key with its own scopes and an optional expiry ([API keys](../../packages/cadre-provider/README.md#api-keys)).
  An app that imports the entry builds its provider client with a token source that returns the key.
  The provider has no route that issues such a key to a customer today: the operator's own site does.
- **An OAuth sign-in (`auth.kind: 'oauth-account'`) is not shareable.** Its tokens are bound to the
  signing app's client id, and each refresh uses up the refresh token, so two apps holding one pair
  would sign each other out. The entry then carries only the descriptor URL and an account hint, and
  an importing app runs its own sign-in, which the provider's pages complete in a tap when the
  person is already signed in there.
- **Adding a cadron still makes the app claim it.** A rented container joins the cadre by claim or
  invitation, which an owner app makes ([cadre-client-formation.md → Renting a node](cadre-client-formation.md#renting-a-node)).
  Deleting one is `DELETE /containers/:id` and then `removeMachine`.
- **cadre-host has no remote API to share.** Its management API listens on loopback with no
  credentials ([cadre-host's management API](../hosting/cadre-host-api.md)). A future
  cadre-host with remote management and keys of its own would publish under the same kind.

**An addition to cadre-provider (pull request).** A customer signed in with OAuth mints an API key
for itself (`POST /api-keys`, with scopes no wider than the token's and an expiry), lists and
revokes its keys, and the provider accepts those keys beside its OAuth tokens. The store already
holds key records (`saveApiKey`), so the work is the routes and accepting both kinds of bearer in
`oauth` mode. With it, one app signs in once and publishes a key that every app can use. Written
when the hosting kind is built.

## Uses

### Finding other apps

The scan lists the folder's `apps` entries, newest first, one per writer. Before offering to open an
app, the reader checks it is installed:

- **Android:** `queryIntentActivities` for the scheme, which needs a `<queries>` entry for it.
- **iOS:** `canOpenURL` answers only for declared schemes, so for an undeclared one the reader calls
  `openURL` and treats a refusal as not installed.

On iOS this adds owner apps to the ones `installedSereusApps(canOpenURL)` finds today
([How B finds an owner app](../cadre/apps.md#how-b-finds-an-owner-app)).

### Joining the person's cadre

**Every app's key becomes an owner key of the cadre.** A cadron serves every strand its cadre
records, whichever app founded it, and needs no key to do so. What a cadron cannot do is record a
strand for an app: those control rows are signed by a cadre owner key, so the app needs one to found
or join a strand, and to bring the strands of a cadre it founded before. No strand data moves; only
those records do. [Owners, managers and hosting](cadre-client-formation.md#owners-managers-and-hosting)
sets out the three layers; a strand's own managers are a separate matter.

A machine invitation, which makes a machine and no owner, is for cadrons and servers. The credential
an app joins with is therefore an
[owner grant](../cadre/owner-keys.md#owner-grants), which seats the app's own key as an
owner and admits its node in one step (`EdgeNode.joinCadre`).

**The grant comes from an owner, and a cadron redeems it.** An owner signs the grant ahead of time;
any cadron the grant names checks it and admits the app, while the app that made it is closed
([Joining with a grant](../cadre/owner-keys.md#joining-with-a-grant)). A cadron cannot mint
one itself: a claimed cadron holds no owner key, and it could not tell which app the person wants
admitted.

On first launch with folder access (`firstLaunch` in [cadre-client-formation.md](cadre-client-formation.md#first-launch)):

1. **Read the `cadres` entries.** Usually there is one cadre; show it with its name, owner
   fingerprint, cadrons and the apps in it ("Home: Health and Notes, home server and a provider
   node").
2. **Offer "Join this cadre"** beside "New" and "Join another way".
3. **With a live `grant`:** join with it, asking for the password when it is sealed.
4. **Without one, either of two ways:**
   - **Ask the owner app,** where it takes a join request by link (`answers`): one button, and the
     owner app answers with an owner grant for this app alone
     ([Answering a join request](cadre-client-formation.md#answering-a-join-request)).
   - **Tell the person what to do:** "Open Health and choose *Let other apps join*, then come back."
     The app rescans the folder when it returns to the foreground, so nothing restarts.

### Letting other apps join

In any app that is an owner of the cadre, an action: **"Let other apps join"**.

- **The person chooses for how long:** 15 minutes, one hour (the default) or one day, and whether to
  set a password. Every Sereus app the person launches in that time joins.
- **The app writes an owner grant** into the cadre's entry, valid for that time, with 20 uses as a
  bound rather than a choice
  ([Minting, listing, withdrawing](../cadre/owner-keys.md#minting-listing-withdrawing)).
  Nothing renews it. When it has expired or been used up, the app deletes it from the entry; apps
  launched later get a new one the same way.
- **Without a password,** any app in the folder that reads the entry in that time can join.
- **With a password,** the grant is sealed with the scheme of a locked owner-key export (scrypt over
  the password, XChaCha20-Poly1305;
  [Exporting and importing an owner key](../cadre/owner-keys.md#exporting-and-importing-an-owner-key)),
  and each joining app asks the person for it. Nothing stores the password.
- **"Stop"** withdraws the grant (`withdrawOwnerGrant`) and deletes it from the entry.
- **Seeing who joined:** the grant's redemptions are listed (`listOwnerGrants`), and each app admitted
  appears as a machine and an owner key of the cadre. An unexpected one is removed like any machine
  and owner key (`removeMachine`, `removeOwner`).

**Why short-lived.** The person lets other apps join while setting them up, so the time is
minutes to a day. A spent or expired grant is worth nothing to anyone who copies it later, which bounds what a
synced folder or an offline password guess can do.

**What joining gives an app.** A machine of the cadre receives the cadre's control database, which
holds every strand's membership key and every extension's rows, and an owner can remove machines and
owners. That is true of every join; the grant in the folder removes only the step of carrying it from
one app to the other. Without a password, the folder grant and the time limit are the only checks; with
one, the person confirms in the joining app.

### A cadron added in one app

When any app adds a cadron, by claim, by address or by renting one, it updates the cadre's entry.
What another app does with it depends on where that app stands:

- **In the same cadre:** nothing to do. A cadron is a machine of the cadre and serves every app in
  it; the app sees it in its own `cadreStore` once the control database replicates.
- **In its own cadre, or none:** offer to join the person's cadre ([above](#joining-the-persons-cadre)).
  This is the way to one set of cadrons for all the person's apps.
- **Keeping a separate cadre on purpose:** a cadron serves one cadre, so the app needs a node of its
  own. On cadre-host that is a second hosted node, claimed by its own code
  ([cadre-host: Join a cadre](../hosting/cadre-host.md#join-a-cadre)); the folder names the
  host so the app can say where to get the code.

### Publishing and importing settings

- **Publish.** Wherever an app lets the person set up something on the list of kinds, it offers
  "Publish to all my Sereus apps". Publishing writes the entry; editing the setting later offers to
  update it; "Stop publishing" deletes it. Nothing is published without that choice.
- **Import.** An app that needs a setting it lacks reads that kind's entries and offers them: "Use
  'My Anthropic key' from Notes?". On yes it copies the setting into its own storage and remembers
  the answer. A setting it already has is offered again only when the entry changed ("Notes updated
  'My Anthropic key'; use the new one?").
- **Reload after lost storage.** An app reinstalled, or whose storage was cleared, has a new identity
  and no settings, but its earlier entries are still in the folder under its app id
  (`publishedBy.app`). It offers them first: "Reload the settings this app published before?". An
  entry another app published is offered as an import, as above.
- **Several entries of one kind** are listed by label and publisher; the person chooses.

Reloading settings does not bring back the app's cadre membership or owner key; that is
[cadre-client-member-backup.md](cadre-client-member-backup.md).

### Stale entries

- **An `apps` entry older than 30 days is not shown.** An app rewrites its own on every start, so one
  that old is from an app no longer in use.
- **A cadron that the app's own control database shows removed** is shown as removed, whatever the
  folder says.
- **An app deletes only its own files.** With several vendors' apps in one folder, a bug in one app
  must not wipe the others' entries. The cost is a few dead files of a few hundred bytes each.

## Platforms

### The interface the client needs

```ts
interface SharedFolder {
	/** File names in one kind's subfolder. */
	list(kind: string): Promise<string[]>;
	read(kind: string, name: string, maxBytes: number): Promise<Uint8Array | null>;   // null: gone since the list
	/** Create a new file; refuses if the name exists (the platform must not rename it). */
	create(kind: string, name: string, data: Uint8Array): Promise<void>;
	remove(kind: string, name: string): Promise<void>;
}
interface SharedFolderAccess {
	/** The folder, or null when the person has not picked one or the access was lost. */
	open(): Promise<SharedFolder | null>;
	/** Create the default folder and its marker where the platform allows it without asking; false where it cannot. */
	prepareDefault(): Promise<boolean>;
	/** Open the platform's picker, as near the default place as it allows; keeps the access. */
	pick(): Promise<SharedFolder | null>;
	/** Release the access. */
	forget(): Promise<void>;
}
```

`create` must detect a provider that renamed the file (Android) and report it as an existing name, so
the client moves to the next `seq`.

### Android (`@serfab/cadre-rn`)

- **Pick:** `Intent.ACTION_OPEN_DOCUMENT_TREE` with `EXTRA_INITIAL_URI` at the default place, then
  `takePersistableUriPermission` with read and write. Keep the tree URI in the node-local store.
  Expo's `expo-file-system` legacy `StorageAccessFramework` (`requestDirectoryPermissionsAsync` with
  an initial URI, `readDirectoryAsync`, `createFileAsync`, `deleteAsync`) covers the access.
- **Creating the default folder** needs a MediaStore insert (`MediaStore.Files`, `RELATIVE_PATH`),
  which Expo does not expose: a few lines of native code in the kit. On Android 9 and earlier the
  person creates the folder in the picker.
- **List:** a query on `DocumentsContract.buildChildDocumentsUriUsingTree` is much faster than
  `DocumentFile.listFiles()`, which makes one query per file.
- **Lost access:** the folder was deleted or moved, or the grant released; `open()` returns null and
  the app offers to pick again.

### iOS (`@serfab/cadre-rn`, a native module)

- **Pick:** `UIDocumentPickerViewController(forOpeningContentTypes: [.folder])`, after the guiding
  screen ([Guiding the pick](#guiding-the-pick)). Inside
  `startAccessingSecurityScopedResource()`, make a bookmark with `bookmarkData(options: [])` and keep
  it. `.withSecurityScope` is macOS only; on iOS the picker's URL already carries its scope.
- **Open:** resolve the bookmark; when `bookmarkDataIsStale` is true, make and keep a new one. Every
  read and write runs between `startAccessingSecurityScopedResource()` and its stop, under
  `NSFileCoordinator`.
- **iCloud Drive:** a file another device wrote may be a placeholder not yet downloaded. The module
  starts the download (`startDownloadingUbiquitousItem`) and reports the file as absent until it is
  there. "On My iPhone" avoids this and keeps the keys on the device, so the pick screen suggests
  it.
- **No expo module covers persistent folder bookmarks,** so the kit ships a small native module, as
  it does for Noise crypto.

### Web

- **Chromium on the desktop:** the File System Access API. `showDirectoryPicker({ id: 'org.sereus', startIn: 'documents', mode: 'readwrite' })`,
  the handle kept in IndexedDB. The permission must be confirmed again in each new session
  (`requestPermission`, from a user gesture), so the app shows "Reconnect the Sereus folder" rather
  than scanning silently.
- **Web apps of different origins, and a desktop web app and a native app on the same computer,**
  share one folder this way: each holds its own handle to the same directory.
- **Not available:** Safari, Firefox and every mobile browser. The origin-private file system is per
  origin, which defeats the purpose. A web app there uses links and pasted text, as today.

### Desktop and servers

cadre-host and cadre-cli are not apps the person opens, and they join a cadre by claim or invitation
([cadre-client-formation.md](cadre-client-formation.md)). They do not use the folder. A cadron reaches it through
the app that added it.

## API

In `@serfab/cadre-client/shared-folder`, stack-free:

```ts
function createSharedFolder(opts: {
	access: SharedFolderAccess;
	self: () => SelfFacts | null;          // this app's notice and cadre facts; null to write nothing
	choices: { load(): Promise<string | undefined>; save(text: string): Promise<void> };   // remembered answers
}): SharedFolderModel;

interface SharedFolderModel {
	readonly state: Store<{ access: 'none' | 'granted' | 'lost' | 'reconnect' }>;
	pick(): Promise<CadreResult<void>>;
	/** Delete this app's files, release the access, forget the choices. */
	leave(): Promise<CadreResult<void>>;
	/** Write this app's facts (`apps`, `cadres`) now; also run on start, on foreground and on `changes.cadre`. */
	refresh(): Promise<CadreResult<void>>;
	readonly apps: Store<FolderApp[]>;
	readonly cadres: Store<FolderCadre[]>;          // merged across writers
	/** Published settings of one kind, newest first; this app's own earlier ones marked. */
	settings(kind: string): Store<FolderSetting[]>;
	publishSetting(kind: string, entryId: string, label: string, body: object): Promise<CadreResult<void>>;
	unpublishSetting(kind: string, entryId: string): Promise<CadreResult<void>>;
	/** The person's answer for one entry, and whether it changed since. */
	choice(kind: string, id: string): Store<{ answer?: string; changedSince: boolean }>;
	remember(kind: string, id: string, answer: string): Promise<CadreResult<void>>;
	/** In an owner app: "Let other apps join". Mints an owner grant for `forMs` and writes it to the cadre's entry. */
	offerJoin(opts: { forMs: number; password?: string }): Promise<CadreResult<{ key: string; expiresAt: number }>>;
	cancelJoin(): Promise<CadreResult<void>>;
	/** In a joining app: the grant from a cadre entry, unsealed when it is locked; then `client.join.join`. */
	joinGrant(partyId: string, password?: string): Promise<CadreResult<string>>;
}
```

- `@serfab/cadre-client/sereus` builds `self` from a running client
  (`createCadreClient(host).sharedFolder(access, choices)`): the notice from the app's identity and
  party, the cadre entry from `status()`, and the join grant from `owners.createGrant` while one is
  offered.
- A scan runs on subscribe and on return to the foreground (the background runner's resume); never
  in the background.
- New error kind `folder-unavailable`, reasons `no-access`, `lost`, `reconnect`, `write-failed`.
  A wrong password is `invalid-credential` / `wrong-passphrase`, as for a locked owner key.

## Limits and accepted tradeoffs

- **Every app in the folder reads everything in it,** API keys, notifier secrets and an open join
  grant included.
  That is the person's choice of apps; an app the person regrets letting in has already read what
  was there, and replacing the key with its provider is the remedy.
- **A synced folder carries the secrets off the device.** A folder in iCloud Drive or a synced Android
  folder copies published secrets and any join grant to the sync service. An open grant then admits whoever
  gets the file while it lasts, on any device; a sealed one also needs the password. The pick screen suggests
  a local folder; nothing prevents a synced one.
- **The person can read and edit the files** in the Files app or a file manager. An edited entry is
  read like any other.
- **Entries reveal which apps the person uses** to every app in the folder, and to anyone with the
  device unlocked. A health app's presence is itself sensitive; an app may write no `apps` entry and
  still read the folder.
- **An app in the cadre can read the whole cadre, and with its owner key change it**
  ([limits in cadre-client-formation.md](cadre-client-formation.md#limits-and-accepted-tradeoffs)): every strand's
  membership key and every extension's rows replicate to every machine. An open join grant lets any
  app in the folder join while it lasts with no confirmation; a sealed one asks for the password.
- **A published hosting key can spend the person's money and delete their cadrons,** within its
  scopes and the plan's limits. The publishing app suggests the narrowest scopes the person needs
  (`containers:create` and `containers:read` without `containers:delete`, say) and an expiry, and
  the provider is where a key is revoked.
- **A password can be guessed offline** by an app that copies the sealed grant. scrypt slows each
  guess, and a guess is worth something only until the grant expires or is used.

## What the adopter guide gains

When this is built, [the adopter guide](../../packages/cadre-client/docs/adopting.md) gains a section **The Sereus folder**, in the form of its others:

- **When:** the app should find the person's other Sereus apps, cadre and settings, or offer its own.
- **Permission:** the offer to use the folder; the guiding screen with each platform's words for
  finding `org.sereus`; the pick and its checks; "Stop using the Sereus folder"; a lost or
  reconnect state (`state`). Every app uses the same words, so the person learns them once.
- **First launch:** the cadres found, "Join this cadre", the password prompt, and the instruction or
  the request button when there is no grant.
- **Let other apps join:** the action, for how long, the password, stop, who joined.
- **Published settings:** "Publish to all my Sereus apps" beside each setting the app has, the
  import and reload offers, and the remembered choices in the app's settings.
- **Platform setup:** the kit's adapter on React Native; the File System Access handle and its
  reconnect on the web.

Section 2 (creating the client) gains `sharedFolder(access, choices)`, and the checklist its lines.

## Tests

- **Format:** each kind round-trips; unknown kinds and fields ignored; a newer version ignored; a
  future `updatedAt` ignored.
- **Folder logic (in-memory `SharedFolder`):**
  - the highest `seq` that parses wins; a half-written file is skipped
  - a provider rename is detected and the next `seq` used
  - own older files deleted after a write, others' never
  - two writers of one cadre merged per field; a removal entry overrides an older listing
  - stale `apps` entries hidden
  - remembered choices: offered again only when the entry changed
- **Settings:** nothing written without publish; import copies and remembers; a changed entry
  offered again; a reinstalled app offered its own entries first; stop publishing deletes.
- **Join grant:** open and sealed; a wrong password refused; two apps launched in the time both join;
  deleted from the entry once expired or used up; stop withdraws it; a second app joins with it, as an owner, while no other app runs; an app
  that finds none shows the instruction, and joins after the grant appears on its next foreground.
- **Device (manual):**
  - Android: two apps pick the same folder; one survives the other's uninstall; releasing the grant
    in one leaves the other working.
  - iOS: the same on "On My iPhone", then on iCloud Drive with a placeholder file.

## Open questions

1. **Should Android use the folder to find apps at all,** given the system chooser already finds every
   owner app? Recommended: yes; the cadres, published settings and join grants are what it adds.
2. **To confirm before building,** each with the recommended answer:
   - trust: folder access is the only boundary, and nothing is checked per writer, since any app in
     the folder could fake a check;
   - permission: an in-app "Stop using" is the revoke, since neither platform has a system screen;
   - remembered choices: one answer per entry, plus a per-kind "don't ask again";
   - merge: newest field wins, cadrons a union, and the app's own control database overrides the
     folder;
   - privacy: an app may read the folder without writing an `apps` entry;
   - layout: subfolders and numbered files work on every provider (the device check confirms it).

## Implementation notes

- **First step: prove folder access in React Native.** Choose how the kit gets iOS folder access
  with a bookmark (a community picker library or the kit's own native module) and the Android
  MediaStore insert, then prove the whole pick in a throwaway Expo app outside every repository:
  two builds under two bundle ids, each picking `org.sereus`, writing a file, and seeing the
  other's after a relaunch. Simulator and emulator first; a real phone for iCloud Drive, provider
  apps and a reboot.
- **Repository rules:** read `AGENTS.md`. In particular: think cross-platform; no hand-rolled
  parsers (JSON only, and the platform's `URL`); small single-purpose functions.
- **Files likely to change:**
  - new `src/shared-folder/` (format, scan, merge, choices, model, stores) and its entry in
    `package.json` `exports`
  - `src/sereus/client.ts` (supplying `self`; minting, sealing and clearing the join grant)
  - `packages/cadre-rn` (the Android adapter over `expo-file-system`, the iOS native module, the
    config plugin's `<queries>` entries)
  - `docs/cadre/apps.md` (a section on the folder, once built), `docs/platforms/react-native.md`,
    `docs/platforms/browser.md`
  - `README.md`, [the adopter guide](../../packages/cadre-client/docs/adopting.md), `examples/`
