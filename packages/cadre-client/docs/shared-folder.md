# Apps sharing a folder

An implementation spec for `@serfab/cadre-client` and the platform kits: one folder on the device,
the **Sereus folder**, that any Sereus app may use once the person lets it in. Apps keep entries
there about the things the person sets up once and wants every app to use: which Sereus apps are
installed, the person's cadre and its cadrons, and configuration that is hard to enter (AI assistant
settings with their keys, notifier settings, relays, cadron names), and further kinds added later. An app reads the folder, offers the person what it found, and remembers the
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
- **Letting the person's cadre host their other apps:** an owner app leaves an invitation in the
  folder, open or sealed with a password, so another app joins with no other app open.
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
    ([Whether another machine could redeem it](../../../docs/cadre/apps.md#whether-another-machine-could-redeem-it)).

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
  - Each file has one writer, and an app deletes only files it wrote.
  - An app asks before it uses anything it finds, and remembers the answer.
  - **Two sorts of entry.** *Facts* (`apps`, `cadres`) an app keeps current by itself once it is in
    the folder. *Settings* (`ai`, `notifier`, `relays`, `cadron-names`) are written only when the person
    chooses "Publish to all my Sereus apps", and a setting stays local to the app until then.
  - Settings never travel through the cadre or a strand: they are local to each app on the device,
    and the folder is how they reach another app on the same device.

## Permission

- **Asking.** An app offers "Use the Sereus folder" once: on first launch, and in its settings. The
  person picks the folder in the platform's picker, or creates it (suggested name `Sereus`). The
  grant lasts until it is revoked; the app does not ask again.
- **Which folder.** When the picked folder has no `sereus-folder.json` marker and no entries, the app
  asks once whether this is the right folder, then writes the marker. The marker is a plain file,
  not a dotfile: the iOS Files app and some Android providers hide or refuse names starting with a
  dot.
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
  ([The reply is a custom scheme, never a web URL](../../../docs/cadre/apps.md#the-reply-is-a-custom-scheme-never-a-web-url)).
- `role`: `owner` or `member` of `partyId`. `answers`: whether this app takes a join request by link.
- An app rewrites its notice on start, on return to the foreground, and when its cadre changes.

### `cadres`: the person's cadre and its cadrons

```jsonc
{ "kind": "cadre", "partyId": "…", "ownerFingerprint": "…", "name": "Home",
  "cadrons": [
    { "peerId": "12D3KooW…", "name": "home server", "source": "cadre-host", "addrs": ["/dns4/home.example.org/tcp/10003/ws/p2p/…"], "alwaysOn": true, "updatedAt": 1766700000000 }
  ],
  "invitation": { "key": "…", "expiresAt": 1769292000000, "uses": 20,
                  "text": "sereus-invite:1.…" } }        // open; or, sealed with a password:
                  // "locked": { "kdf": { "name": "scrypt", … }, "nonce": "…", "sealed": "…" }
```

- **Written by every app in the cadre** whenever its machine list changes (`changes.cadre`), so a
  cadron added from any app reaches the folder.
- **`source`** says how the cadron came: `cadre-host`, `provider`, `cadre-cli` or unknown. It is
  for the person's display only.
- **`invitation`** is optional: the cadre's [hosting invitation](#hosting-the-persons-other-apps),
  with exactly one of `text` (open) and `locked` (sealed with a password). `key`, `expiresAt` and
  `uses` are outside the seal, so an app can tell a live invitation from a spent one without the
  password.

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

`cadron-names` is per cadre: names mean something only for that cadre's cadrons. It exists because
cadron preferences are kept per app today ([Limits](../../../docs/cadre/cadre-client.md#limits-and-accepted-tradeoffs));
once the cadre holds them, the kind is dropped.

## Uses

### Finding other apps

The scan lists the folder's `apps` entries, newest first, one per writer. Before offering to open an
app, the reader checks it is installed:

- **Android:** `queryIntentActivities` for the scheme, which needs a `<queries>` entry for it.
- **iOS:** `canOpenURL` answers only for declared schemes, so for an undeclared one the reader calls
  `openURL` and treats a refusal as not installed.

On iOS this adds owner apps to the ones `installedSereusApps(canOpenURL)` finds today
([How B finds an owner app](../../../docs/cadre/apps.md#how-b-finds-an-owner-app)).

### Joining the person's cadre

On first launch with folder access (`firstLaunch` in [cadre-formation.md](cadre-formation.md#first-launch)):

1. **Read the `cadres` entries.** Usually there is one cadre; show it with its name, owner
   fingerprint, cadrons and the apps in it ("Home: Health and Notes, home server and a provider
   node").
2. **Offer "Join this cadre"** beside "New" and "Join another way".
3. **Join with the cadre's hosting invitation** when the entry has a live one, asking for the
   password when it is sealed. A cadron answers, so no other app needs to be open.
4. **Without one,** the other ways to join remain: pasting or scanning an invitation made in an owner
   app, or, where both apps support it, the join request by link
   ([Between apps on one phone](../../../docs/cadre/apps.md#between-apps-on-one-phone)).

A first launch that asks before founding has no strands, so a machine invitation is enough. An app
that already founded a cadre with strands needs an owner grant to move them
([Which credential the app joins with](../../../docs/cadre/apps.md#which-credential-the-app-joins-with)),
which the folder does not hold.

### Hosting the person's other apps

In the app where the person set up their cadre, a setting: **"Let my other Sereus apps join this
cadre"**, with two choices.

- **Any app in the folder.** The app writes the invitation open (`text`). Any app the person let into
  the folder can join without asking anything.
- **Only with a password.** The person chooses a password; the app writes the invitation sealed
  (`locked`). Another app that finds it asks for the password, and joins only when the person enters
  it there. A rogue app can read the sealed invitation and cannot use it without the password.

**The invitation.** A cadre invitation, untargeted, 20 uses, 30 days
([Cadre invitations](../../../docs/cadre/membership.md#cadre-invitations)). It admits machines and
grants nothing else; it never makes an owner.

**The seal** is the scheme of a locked owner-key export (scrypt over the password, XChaCha20-Poly1305;
[Exporting and importing an owner key](../../../docs/cadre/owner-keys.md#exporting-and-importing-an-owner-key)),
with the same refusal of a wrong password and of excessive scrypt cost. The password has at least 8
characters: a rogue app can copy the file and guess offline, and scrypt makes each guess slow, not
impossible.

**Renewal.** When fewer than 7 days or 5 uses remain, any owner app in the cadre with the setting on
mints a new invitation, writes it, and only then withdraws the old one, so a live invitation is
always there. To seal the new one without asking, the owner app keeps the password in its secure
store; an owner app that does not have it asks the person, or leaves renewal to one that does.

**Turning it off** withdraws the invitation (`withdrawCadreInvitation`) and deletes the entry.
**Changing the password** mints a new invitation and withdraws the old one, so the old password
opens nothing live.

**Seeing who joined.** Every app admitted appears as a machine of the cadre (`cadreStore`), and the
owner app shows the invitation's redemptions (`listCadreInvitations`). An app the person does not
recognise is removed like any machine (`removeMachine`), which also replaces the strand keys it
held.

**What joining gives an app.** A machine of the cadre receives the cadre's control database, which
holds every strand's membership key and every extension's rows. An app in the cadre can therefore
open the strands of the person's other apps. That is true of every join; the hosting invitation
removes only the confirmation in an owner app. The open choice leaves the folder grant as the only
check; the password puts the person's confirmation back, in the joining app.

### A cadron added in one app

When any app adds a cadron, by claim, by address or by renting one, it updates the cadre's entry.
What another app does with it depends on where that app stands:

- **In the same cadre:** nothing to do. A cadron is a machine of the cadre and serves every app in
  it; the app sees it in its own `cadreStore` once the control database replicates.
- **In its own cadre, or none:** offer to join the person's cadre ([above](#joining-the-persons-cadre)).
  This is the way to one set of cadrons for all the person's apps.
- **Keeping a separate cadre on purpose:** a cadron serves one cadre, so the app needs a node of its
  own. On cadre-host that is a second hosted node, claimed by its own code
  ([cadre-host: Join a cadre](../../../docs/hosting/cadre-host.md#join-a-cadre)); the folder names the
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
[member-backup.md](member-backup.md).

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
	/** Ask the person to pick or create the folder; keeps the access. */
	pick(): Promise<SharedFolder | null>;
	/** Release the access. */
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
- **Lost access:** the folder was deleted or moved, or the grant released; `open()` returns null and
  the app offers to pick again.

### iOS (`@serfab/cadre-rn`, a native module)

- **Pick:** `UIDocumentPickerViewController(forOpeningContentTypes: [.folder])`. Inside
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

- **Chromium on the desktop:** the File System Access API. `showDirectoryPicker({ mode: 'readwrite' })`,
  the handle kept in IndexedDB. The permission must be confirmed again in each new session
  (`requestPermission`, from a user gesture), so the app shows "Reconnect the Sereus folder" rather
  than scanning silently.
- **Web apps of different origins, and a desktop web app and a native app on the same computer,**
  share one folder this way: each holds its own handle to the same directory.
- **Not available:** Safari, Firefox and every mobile browser. The origin-private file system is per
  origin, which defeats the purpose. A web app there uses links and pasted text, as today.

### Desktop and servers

cadre-host and cadre-cli are not apps the person opens, and they join a cadre by claim or invitation
([cadre-formation.md](cadre-formation.md)). They do not use the folder. A cadron reaches it through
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
	/** The person's hosting setting, in an owner app: off, open, or sealed with a password. */
	setHosting(mode: { kind: 'off' } | { kind: 'open' } | { kind: 'password'; password: string }): Promise<CadreResult<void>>;
	/** In a joining app: the invitation from a cadre entry, unsealed when it is locked. */
	hostingInvitation(partyId: string, password?: string): Promise<CadreResult<string>>;
}
```

- `@serfab/cadre-client/sereus` builds `self` from a running client
  (`createCadreClient(host).sharedFolder(access, choices)`): the notice from the app's identity and
  party, the cadre entry from `status()`, and the hosting invitation from `cadreInvites` when the
  person turned it on.
- A scan runs on subscribe and on return to the foreground (the background runner's resume); never
  in the background.
- New error kind `folder-unavailable`, reasons `no-access`, `lost`, `reconnect`, `write-failed`.
  A wrong password is `invalid-credential` / `wrong-passphrase`, as for a locked owner key.

## Limits and accepted tradeoffs

- **Every app in the folder reads everything in it,** API keys, notifier secrets and an open hosting
  invitation included.
  That is the person's choice of apps; an app the person regrets letting in has already read what
  was there, and replacing the key with its provider is the remedy.
- **A synced folder carries the secrets off the device.** A folder in iCloud Drive or a synced Android
  folder copies published secrets and the hosting invitation to the sync service. An open one then admits
  anyone who gets the file, on any device; a sealed one still needs the password. The pick screen suggests
  a local folder; nothing prevents a synced one.
- **The person can read and edit the files** in the Files app or a file manager. An edited entry is
  read like any other.
- **Entries reveal which apps the person uses** to every app in the folder, and to anyone with the
  device unlocked. A health app's presence is itself sensitive; an app may write no `apps` entry and
  still read the folder.
- **An app in the cadre can read the whole cadre:** every strand's membership key and every
  extension's rows replicate to every machine. An open hosting invitation lets any app in the
  folder join with no confirmation; a sealed one asks for the password.
- **A password can be guessed offline** by an app that copies the sealed invitation. scrypt slows
  each guess; the minimum length, the 30-day life and the person seeing every machine that joins
  bound the rest.
- **The owner app keeps the password** in its secure store to renew without asking. Revisit if
  renewal should always ask.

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
- **Hosting invitation:** open and sealed; a wrong password refused; renewed before expiry or
  running out of uses, the old one withdrawn only after the new one is written; withdrawn when
  turned off; a password change leaves the old invitation withdrawn; a second app joins with it
  while no owner app runs.
- **Device (manual):**
  - Android: two apps pick the same folder; one survives the other's uninstall; releasing the grant
    in one leaves the other working.
  - iOS: the same on "On My iPhone", then on iCloud Drive with a placeholder file.

## Open questions

1. **Hosting apps that bring strands.** An app that founded its own cadre with strands needs an
   owner grant to move them. Should the hosting setting offer a sealed owner grant too (password
   always required), or do such apps keep asking an owner app?
2. **Formats for published settings** need a home and versioning, like the strand schemas in
   `schemas/`, since apps from any publisher read them. Which `ai` `provider` values, and who adds
   one?
3. **Should Android use the folder to find apps at all,** given the system chooser already finds every
   owner app? The cadre list and the published settings are what it adds there.

## Implementation notes

- **Repository rules:** read `AGENTS.md`. In particular: think cross-platform; no hand-rolled
  parsers (JSON only, and the platform's `URL`); small single-purpose functions.
- **Files likely to change:**
  - new `src/shared-folder/` (format, scan, merge, choices, model, stores) and its entry in
    `package.json` `exports`
  - `src/sereus/client.ts` (supplying `self`, the hosting invitation and its renewal)
  - `packages/cadre-rn` (the Android adapter over `expo-file-system`, the iOS native module, the
    config plugin's `<queries>` entries)
  - `docs/cadre/apps.md` (a section on the folder, once built), `docs/platforms/react-native.md`,
    `docs/platforms/browser.md`
  - `README.md`, `ADOPTING.md`, `examples/`
