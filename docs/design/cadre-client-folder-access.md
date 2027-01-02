# Getting access to the Sereus folder

Design, not built. Nothing here is implemented yet; when a part is built, its description moves to
the package's documentation and leaves this file.

How a Sereus app gets access to the [Sereus folder](cadre-client-shared-folder.md) on each
platform, what its screens say while the person picks it, and why each choice was made. It is for
whoever implements the folder in `@serfab/cadre-client` and `@serfab/cadre-rn`, and for app
builders, whose screens should match so that the person learns the steps once.

## The folder's name and place

Every app must be given the same folder, and no app can see another app's grant. So cadre-client
names one default folder and one default place on each platform, and every app's screens lead the
person there. An expert may use a different folder for all their apps; the apps recognise it by its
marker ([Checking the pick](#checking-the-pick)), so nothing depends on the name.

**The name is `org-sereus`** (`SEREUS_FOLDER_NAME`), on every platform:

- **No dot.** iOS treats what follows the last dot as a file extension. Creating a folder named
  `org.sereus` in the Files picker asks "add the extension .sereus?", and after the answer leaves
  the person inside the picker without having chosen anything.
- **Reverse-DNS in form,** so no other software is likely to use it.
- **Pasted, not typed.** On an iPhone 11 (iOS 18.6), typing `org-sereus` in the picker's New Folder box was autocorrected to `org-series`. The guide puts the copy button first and says to paste the name. A mistyped name still works out: the pick ends in `confirm-name`, whose question suggests renaming the folder.

| Platform | Default place | Who creates it |
|---|---|---|
| Android | `Documents/org-sereus` in the device's shared storage | The first app, without asking (Android 10 and later); else the person, in the picker |
| iOS, iPadOS | `On My iPhone/org-sereus` (`On My iPad/…`) | The person, in the picker |
| Web (desktop Chromium) | `Documents/org-sereus` | The person, in the picker |
| A desktop app (no picker needed) | `~/Documents/org-sereus` | The app, directly |

The default place is local on purpose: it keeps published secrets on the device
([Limits](cadre-client-shared-folder.md#limits-and-accepted-tradeoffs)). An expert who wants it
synced picks a folder in iCloud Drive or another provider instead.

## Android

1. **Ask in the app's own words:** "Sereus apps share your cadre and settings in Documents ›
   org-sereus. Set it up?"
2. **Create the folder if it is absent,** with no permission: a MediaStore insert of the marker with
   relative path `Documents/org-sereus` creates both. An app can tell whether the folder exists
   (`File.isDirectory`) without seeing what is in it.
3. **Open the tree picker inside it** (`ACTION_OPEN_DOCUMENT_TREE` with `EXTRA_INITIAL_URI`). The
   person taps **Use this folder**, then **Allow**. The second is Android's own consent dialog,
   which no app can skip, so the app asks nothing further.

**Why the picker cannot be skipped.** Without the folder grant an app sees no file in the folder,
through the file API or MediaStore, not even one it wrote through the grant. Reading storage no
longer covers ordinary files since Android 13, and "All files access" (`MANAGE_EXTERNAL_STORAGE`) is
allowed on Google Play only for file managers, backup and antivirus apps.

**Android 9 and earlier** cannot create the folder first: the picker opens at `Documents`, and the
screen says "Create a folder named org-sereus and choose it".

## iOS

What iOS allows, and what follows from it:

- **The picker cannot be pointed at "On My iPhone" on the first pick.** `directoryURL` takes a URL
  the app already knows, and the path behind On My iPhone holds an id unique to each device.
- **An app cannot create the folder.** It can write outside its own container only after the
  grant. A folder in its own container, shown as `On My iPhone/<App>`, would be deleted with the
  app, taking every app's entries with it.
- **The app controls nothing inside the picker,** which the system draws.

So the app's screens carry the guidance, in four parts:

1. **A guide screen before the picker:** two sentences on what the folder is for, the numbered
   steps, **Copy the name org-sereus**, and **Choose the folder**.
2. **The picker as a part-height sheet.** `sheetPresentationController` with a custom detent at
   about 60% of the height, `largestUndimmedDetentIdentifier` set to it, and the grabber shown. The
   app's own screen above the sheet stays visible, undimmed and usable, and the person can still
   drag the picker to full height. iOS 15 uses the `.medium` detent.
3. **While the picker is up, a compact panel in that top area:** the three steps (**Browse**, then
   On My iPhone; **org-sereus**, or create it; **Open**), then the copy button and fuller help, all
   scrollable. The person follows the steps one at a time instead of remembering them.
4. **On a later pick** (access lost, folder moved), `directoryURL` opens the picker at the folder the
   app remembers.

**Wording.** Say what to do, then where the control is on the iOS versions checked: "Create a New
Folder named org-sereus (⋯ › New Folder)". If a later iOS moves the control, the sentence still makes
sense. After creating the folder, the person taps it to go in and then taps **Open**; the guide
says so, because Open on the parent only enters the folder.

**Declined.** An overlay window above the picker (a window at alert level) draws over the picker's
own controls and cannot be placed relative to the sheet. Instructions shown only before the picker
leave the person to remember them while it is open.

## Web

`showDirectoryPicker({ id: 'org-sereus', startIn: 'documents', mode: 'readwrite' })` after the same
guide as iOS, in a dialog the picker does not cover. The permission must be confirmed again in each
new session (`requestPermission`, from a user gesture), so the app shows "Reconnect the Sereus
folder" rather than scanning silently.

## Checking the pick

| What the person picked | What the app does |
|---|---|
| A folder with a marker | Uses it. |
| An empty folder named `org-sereus` | Writes the marker and uses it: the first app here. |
| An empty folder of another name | Asks "Your other Sereus apps must use this same folder. Use it?", then writes the marker. The expert's path. |
| A folder holding other files and no marker | Refuses: every Sereus app could read those files. Asks for an empty folder or the Sereus folder. |
| A folder whose child `org-sereus` has a marker (the parent was picked) | Asks the person to pick the child instead, so the grant covers only the Sereus folder. |

The marker holds `{ "format": "sereus-folder", "version": 1, "createdAt": … }`. An app that finds a
marker of a version it does not know reads nothing and says the folder needs a newer version.

**Only a marked folder is used.** The platform keeps access to whatever the person picked, before the
app has judged it. So the model uses a folder only once it carries the marker: one awaiting the
name question is not written to, and after a restart, access kept to an unmarked folder is released
and the guide shows again.

## Platform code

Each platform supplies `SharedFolderAccess`; everything else is cadre-client's and the same
everywhere. On React Native, `@serfab/cadre-rn` supplies it
([The interface the client needs](cadre-client-shared-folder.md#the-interface-the-client-needs)) with
one small native module, Kotlin and Swift, as it does for Noise crypto.

**Android:**
- **Pick:** the tree picker as above, then `takePersistableUriPermission` with read and write; the
  tree URI kept in the node-local store.
- **List:** one query on `DocumentsContract.buildChildDocumentsUriUsingTree`, not
  `DocumentFile.listFiles()`, which queries once per file.
- **Create:** `DocumentsContract.createDocument`, then read back the display name. A provider that
  renamed the file is reported as an existing name, so the client moves to the next `seq`.
- **Lost access:** the folder deleted or moved, or the grant released: `open()` returns null and the
  app offers to pick again.

**iOS:**
- **Pick:** `UIDocumentPickerViewController(forOpeningContentTypes: [.folder])` as the sheet above.
  Inside `startAccessingSecurityScopedResource()`, make a bookmark with `bookmarkData(options: [])`
  and keep it. `.withSecurityScope` is macOS only; the picker's URL already carries its scope.
- **Open:** resolve the bookmark; when `bookmarkDataIsStale` is true, make and keep a new one. Every
  read and write runs between `startAccessingSecurityScopedResource()` and its stop, under
  `NSFileCoordinator`; a create writes `.withoutOverwriting`, so an existing name fails.
- **iCloud Drive:** a file another device wrote may be a placeholder not yet downloaded. The module
  starts the download (`startDownloadingUbiquitousItem`) and reports the file as absent until it is
  there.
- **The podspec's iOS version must not exceed the app's deployment target,** or Expo's autolinking
  skips the pod as unsupported without an error.

**NativeScript:** not built. NativeScript calls iOS and Android APIs from TypeScript, so the
adapter is the same calls as the Swift and Kotlin above, written in TypeScript, with no compiled
module. Platform-neutral code stays in cadre-client, and a kit holds only what one platform must
break out; this adapter is NativeScript-only, so it goes in a NativeScript kit (`cadre-ns`), created
for it if nothing else needs one first. The picker's result arrives through an
activity result (Android) and a picker delegate (iOS), both of which NativeScript exposes.

**Web:** not built. It belongs in a web kit (`cadre-web`), the browser counterpart of `cadre-rn`,
which would also take the platform code the web apps now each carry. The handle kept in IndexedDB. Web apps of different origins, and a desktop web app and a
native app on one computer, share one folder this way, each holding its own handle. Safari, Firefox
and mobile browsers have no such API, and the origin-private file system is per origin; a web app
there uses links and pasted text.

## What has been checked

Checked with two apps under different bundle ids, on the iOS 18.5 simulator and an Android 17 (API
37) emulator:

- each app keeps its access across a quit and relaunch, and reads the other's files;
- Android creates the folder and marker without a prompt, the picker opens inside it, the other app
  reads the marker the first created through MediaStore, and no file is renamed;
- without the grant, an Android app sees nothing in the folder;
- iOS shows the picker as a part-height sheet with the app's screen above it usable and scrolling;
- a dotted name brings up the extension prompt on iOS.

cadre-rn's native module, through `createNativeFolderAccess` and the cadre-client model, was checked
with two apps in a bare React Native 0.82 app on the Android emulator: the default folder created, the
picker inside it, the grant kept across a reinstall and a force-stop, each app reading the other's
entries and published settings, and "Stop using" deleting only the leaving app's files. On iOS it
builds and starts in the reference app (React Native 0.79).

The same two apps on a Samsung Galaxy S20 FE (Android 13): Samsung's folder picker opened inside
Documents › org-sereus with the marker already created, asked "Allow … to access files in
org-sereus?", and the second app read the first's entry and published setting and added its own.

Two build constraints came out of it. A native call named `create` clashes with the generated C++
base class, which React Native 0.82 builds with `-Werror`, so the calls end in `File`. And React Native
0.83 or earlier with `react-native-nitro-modules` 0.37 needs glog's headers made textual
(margelo/nitro#1573), which cadre-rn's config plugin does for an Expo app.

The two apps shared nothing that only one developer's apps share: no App Group or Keychain group,
each its own grant and bookmark, and the iOS builds unsigned. The simulator does not enforce the app
sandbox as a phone does, though, so it shows the picker and bookmark work, not that an app without a
grant is refused.

**Not yet checked,** on real phones: the iOS sandbox refusing an app with no grant; apps from
different developers (a shipping app that opens folders the same way, such as Working Copy, reading
what a Sereus app wrote, and the reverse); iCloud Drive placeholders; provider apps; access after a
reboot and after an app update; iPad layout; iOS 15's `.medium` sheet; and Android pickers from
manufacturers other than Samsung.

## Example screen

cadre-client ships the guide as an example screen for each framework in `examples/`, built from the
probe's: the guide screen, the panel shown while the picker is up, and the copy button. The words
in it are the ones this document gives, so that every Sereus app says the same thing.
