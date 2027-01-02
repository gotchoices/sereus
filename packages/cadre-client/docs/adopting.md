# Adopting @serfab/cadre-client in an app

For whoever wires cadre management into a Sereus app (a person or an agent). The model behind it
is [The cadre client](https://github.com/gotchoices/sereus/blob/master/docs/cadre/cadre-client.md);
the API summary is the [README](../README.md); screens to copy are in [examples/](../examples/README.md).

An app builds its Sereus network page from the sections below, taking those its own stories need.
Each section starts with when an app needs it. An app that uses every section offers everything the
client has; one that leaves a section out should know what it leaves out.

Sereus apps come from different publishers, and a person moves between them. Using the actions,
states and wording in these tables, rather than an app's own, lets the person recognise the same
features in every Sereus app.

| Section | An app needs it when |
|---|---|
| [First launch and joining](joining-and-owners.md#first-launch-and-joining) | always: a fresh install asks before it starts, and joins the person's cadre with any code |
| [3. The cadre screen](#3-the-cadre-screen) | always: the person's machines, adding and removing cadrons, relays, reachability |
| [Adding a server or a provider node](joining-and-owners.md#adding-a-server-or-a-provider-node) | it lets the person add an always-on machine by invitation |
| [Answering another app's request](joining-and-owners.md#answering-another-apps-request) | it can hold the person's cadre for other apps |
| [Owner keys and grants](joining-and-owners.md#owner-keys-and-grants) | it lets the person manage the cadre |
| [Renting a node](joining-and-owners.md#renting-a-node) | it offers a hosting provider |
| [Backup and restore](joining-and-owners.md#backup-and-restore) | it lets the person get back in after losing the device |
| [4. Invitations](#4-invitations) | it lets the person invite another party into a strand |
| [5. Notices](#5-notices) | the person should hear of new data while the app is closed |
| [6. Other Sereus apps on this phone](#6-other-sereus-apps-on-this-phone) | it can share a cadre with other Sereus apps on the same phone |
| [7. The Sereus folder](#7-the-sereus-folder) | it should find the person's other Sereus apps, cadre and settings on this device, or offer its own |
| [8. In the background](#8-in-the-background) | it runs on a phone (React Native) |

## 1. Install

**After a sereus release that includes the package:** `yarn add @serfab/cadre-client`, at the
same version as the app's `@serfab/cadre-core`. Nothing below applies any more.

**Until then**, the package exists only in the sereus repository (`packages/cadre-client`, on
`master`). It is a peer of cadre-core, so the one rule is: **the app's cadre-core and
cadre-client's cadre-core must be the same copy.** Which way satisfies it depends on where the
app takes the rest of the stack from.

| The app takes cadre-core, Optimystic, Quereus… from | Take cadre-client from | Spec |
|---|---|---|
| **Local clones** (a "local stack" mode: `portal:` or `link:` to `ser/sereus/packages/cadre-core` and the rest) | the same sereus clone, linked like the others | `"@serfab/cadre-client": "portal:../sereus/packages/cadre-client"` |
| **npmjs.org** (published versions) | a tarball packed from a sereus clone | `"@serfab/cadre-client": "file:.local-packages/serfab-cadre-client.tgz"` |
| — | or wait for the release | — |

**Never mix them**: cadre-client linked from the clone while cadre-core comes from npm. Through
a link, cadre-client's own `import '@serfab/cadre-core'` resolves from where its files really are,
the clone's workspace, so the app ends up with two copies: TypeScript sees two `CadreNode` types,
and at run time `instanceof` fails across them (a refused claim is no longer recognised as one).

### Linked, with a local stack

- Keep the sereus clone pulled and **built**: the link points at its `dist`
  (`yarn workspace @serfab/cadre-client build` in the clone, or the whole repo's `yarn build`).
- Link it the way the app links cadre-core. In a React Native app that means whatever its Metro
  config already does for the local stack (watch folders, source aliases): add cadre-client to the
  same lists.
- A change in the clone shows up after a rebuild there; no reinstall.

### A tarball, with the stack from npm

```sh
(cd ../sereus/packages/cadre-client && yarn build && yarn pack --out "$OLDPWD/.local-packages/serfab-cadre-client.tgz")
```

- In `package.json`: `"@serfab/cadre-client": "file:.local-packages/serfab-cadre-client.tgz"`,
  then `yarn install`. Add `.local-packages/` to `.gitignore`.
- Installed by copy, its peer resolves from the app's own `node_modules`: one cadre-core. React
  Native needs no Metro changes.
- `yarn pack` rewrites the `workspace:^` peer range to the released one (`^1.25.0`).
- After a change to the package: repack, then `yarn install` again.

## 2. Create the client

**On cadre-core's edge node** (React Native with `@serfab/cadre-rn`'s `createPhoneNode`, or
`createEdgeNode` on the web and NativeScript):

```ts
import { createCadreClient, edgeNodeHost } from '@serfab/cadre-client/sereus';

const client = createCadreClient(edgeNodeHost(phone, {
	ownerKeyStore,                       // the kit's SecureStoreKeyStore: lets the person back up the owner key
	preferences: {                       // where cadron preferences live; AsyncStorage on React Native
		load: async () => (await AsyncStorage.getItem('cadronPreferences')) ?? undefined,
		save: text => AsyncStorage.setItem('cadronPreferences', text),
	},
}));
```

**With a node service of the app's own** (a hand-built `CadreNode`), implement `CadreHost`. A
reference, over a service that builds the node and can rebuild it (`service.node`,
`service.restart(options)`):

```ts
import type { CadreHost } from '@serfab/cadre-client/sereus';

// Relays are read when a node is BUILT (`network.relayAddrs`), so the service keeps them and a new
// set rebuilds the node. Persist them where the service keeps its start options.
const relaySlot = { load: () => AsyncStorage.getItem('relays'), save: (t: string) => AsyncStorage.setItem('relays', t) };
const readRelays = async (): Promise<string[]> => JSON.parse((await relaySlot.load()) ?? '[]');

const host: CadreHost = {
	ownerKeyStore,                                   // or exportOwnerKey, below
	preferences,                                     // as above
	node: {
		get node() { return service.node; },          // the running node, or null
		on: (event, handler) => service.on(event, handler), // must re-attach to each node the service builds
		getRelayAddrs: readRelays,
		async applyRelays(addrs) {
			const current = await readRelays();
			if (addrs.length === current.length && addrs.every((a, i) => a === current[i])) return;
			await relaySlot.save(JSON.stringify(addrs));
			await service.restart({ relayAddrs: addrs }); // stop, build with the new relays, start
		},
		partyId: () => service.partyId,
		ownerEnrolled: () => service.ownerEnrolled,     // owner genesis ran: this device can sign
		relayStatus: () => service.node?.getRelayReservationState().status ?? null,
		onReachabilityChange(onChange) {
			// The control node's own addresses changing (`self:peer:update`), and each rebuild.
			const watch = () => {
				const control = service.node?.getControlNode();
				control?.addEventListener('self:peer:update', onChange);
				return () => control?.removeEventListener('self:peer:update', onChange);
			};
			let unwatch = watch();
			const offRestart = service.onRestart(() => { unwatch(); unwatch = watch(); onChange(); });
			return () => { offRestart(); unwatch(); };
		},
	},
};
```

- **No relays?** An app whose service cannot rebuild its node can make `applyRelays` throw; the
  client reports the failure and leaves the relays as they were. Reachability then counts only an
  always-on cadron with a public address.
- **The owner key kept its own way** (derived from the node's identity, say): give
  `exportOwnerKey: async () => privateKeyOrNull` instead of `ownerKeyStore`.
- **Notices:** pass `notice` (the app's name, a fixed line with no content, an `https` link that opens
  the app) and `notifierSAppId` (the app's sApp id) to `createCadreClient`, and `notifierState` (a
  text slot) in the host: `{ ...edgeNodeHost(edge, opts), notifierState }`, since `edgeNodeHost`
  does not take it. Without `notifierSAppId` a registration stays on this device and only a test
  is ever sent ([5. Notices](#5-notices)).
- Create the client once, for the app's lifetime.

### Binding a store

A store follows the Svelte store contract plus `get()`, and is reference-counted: it reads,
subscribes and polls only while something is subscribed.

- **Svelte:** `$machines`.
- **React / React Native:** `useSyncExternalStore(store.subscribe, store.get)`
  ([`useStore.ts`](../examples/react-native/useStore.ts)).
- **NativeScript:** copy each value into an `Observable` from `subscribe`.

## 3. The cadre screen

| Show or do | Call | Store |
|---|---|---|
| This device and the person's other machines (devices and cadrons), with a status dot each | `client.cadre.status()` | `cadreStore(client)`; `machinePresence(machine)` per row |
| Add a cadron from its code (scanned or pasted) | `cadre.inspectNodeCode(text)`, then after the person approves `cadre.claimNode(text)` | `nodeCodeInbox()` holds a code that arrives early |
| Add a node listening for seeds, by its address | `cadre.connectNode(address)` (returns a seed to hand over when not delivered) | |
| Whether an added cadron has received the cadre's settings yet | `actionId` from `claimNode` or `connectNode` | `actionProgressStore(client, actionId)`: `reached` is `held` |
| A seed for a node not created yet | `cadre.createSeed()` (authorizes nothing) | |
| Remove a machine | `cadre.planRemoval(peerId)` for the confirmation, then `cadre.removeMachine(peerId)` | `client.changes.removed(peerId => …)` |
| Back up the owner key (behind a confirmed, private reveal) | `owners.exportKey({ label?, passphrase? })`: the kit's export text, locked with a passphrase when given | |
| Show one machine in full (a detail view, loaded when opened) | `cadre.detail(peerId)`: its addresses and their reach, how it came in, live connections, what it announced (software, whether it relays), the strands it serves | re-read on `client.changes.cadre` while open |
| Relays | `client.relays.get()` / `set(addrs)` | |
| Whether anybody can reach this device | `client.reachability.get()` | `reachabilityStore(client)` |
| Whether settings, a new strand, or anything at all has yet to reach another machine | `client.actions.list({ unfinished: true })` | `settingsSavedStore(client, extensionId)`, `actionProgressStore(client, actionId)`, `unfinishedActionsStore(client)`; see [Showing progress](https://github.com/gotchoices/sereus/blob/master/docs/cadre/cadre-client.md#showing-progress) |
| Preferred cadrons, their names, addresses per invitation | `client.invitations.preferences()` / `setPreferences(changes)` | re-read on `client.changes.invitations` |

Rules for the screen:

- **Say which machine is which.** Title a row with the person's name for it, else its host name
  (`suggestedName(machine)`, e.g. `server.example.com`), and under it the host and the short id
  (`shortPeerId`) they can match against the machine's own host. Name a new cadron after its host
  right after the claim. Mark a machine whose `trusted` is false as not verified.
- **Never claim on a code alone.** A link or QR code can come from anyone: show what
  `inspectNodeCode` says (the cadron's short id, whether it is reachable from anywhere, and this
  cadre's network id and owner fingerprint, which the node shows once it joins) and claim only
  after the person approves.
- **An honest removal:** confirm with what `planRemoval` says (the invitations it closes, the
  closed strands re-keyed). Keep per-machine state (saved addresses) in step with `changes.removed`.
- **A store kept subscribed app-wide** (a status badge): `cadreStore(client, { pollMs })` can poll
  less often; [What re-reads a store](https://github.com/gotchoices/sereus/blob/master/docs/cadre/cadre-client.md#what-re-reads-a-store)
  says what the poll is for.
- **Never log a node code or an invitation link**; they carry secrets. Log peer ids.
- **The status dot:** connected (green) means this device holds a connection to the machine now;
  recent (amber) that it was seen within the last 15 minutes (label it "Seen recently", not
  "Running": it stays recent for a while after the machine stops). Another phone usually shows
  recent, not connected.
- **Cadron preferences** (`CadronPreferences`): `preferred` (peer ids, in order), `names`,
  `maxAddrs` (1–8, default 4), `thisDevice` (`'fallback'` default, `'always'`, `'never'`),
  `allowPrivate` (default false).
- **Relays:** `relays.set` returns at once and the node rebuilds behind it; a failure shows as
  `Reachability.relayError`, with a reachability change.

## 4. Invitations

Wherever the app mints a strand invitation, route it through the client, and show its readiness
and details beside it:

```ts
const who = await client.invitable();                      // somebody must be able to answer
if (!who.ok) return explainUnreachable(who.error);          // kind 'unreachable': suggest a relay or a cadron

const invitation = await node.createOpenInvitation(sAppId, validForMs);
await node.publishFormationInvite(invitation.token, sAppId, { expiresAtMs, strandId, totalUses: 1 });
const token = node.encodeInvitation(await client.invitations.withBootstrap(invitation));
// the link the app shares carries `token`

const ready = invitationReadinessStore(client, token);  // bind it beside the QR code
```

- **`withBootstrap`** replaces cadre-core's address list with the person's cadrons that reach from
  anywhere (preferred first, at most their `maxAddrs`). It never fails: on any problem it returns
  the invitation as it came.
- **Readiness:** `invitationReadinessStore(client, token)` takes the encoded invitation and reports
  whether another machine of the party can answer a join through it. The invitation must be published
  on this device. The answer is stored, so it is there at once when the app is opened again.
- **Showing readiness:** say "ready to hand out" only on `ready`. On `waiting`, show `missing` as
  the steps still outstanding ("being told about the conversation"), not a bare spinner; it is the
  union over every machine the invitation names, so phrase it without naming one machine, and an
  empty `missing` there means no machine has answered. On `no-cadron` say only this device can
  answer, and on `spent` that the invitation is expired or used up and the remedy is a new one.
- **The readable invitation:** `client.invitations.describe(token, link)`, behind a "What's in this
  invitation" control. Show `cadrons`: each machine as the cadre screen shows it (its label, its
  `presence` dot, "your machine" or, when `yours` is false, "not one of your machines"), with its
  addresses under it. Say how many it names against `maxAddrs`, and when `cadronAddrsLeftOut` is 0
  that the person's machines have no other usable address, so a short list does not look like a
  fault.
- **Changing one invitation's addresses:** each address can be a checkbox, the ones it names
  (`included`) checked and the others it could name unchecked. A change calls
  `client.invitations.rebootstrap(token, addrs)` and the app rebuilds its link and QR code from the
  returned token and keeps it with the invitation. The token and terms do not change, so a link
  already handed out still works with its old addresses. Keep at least one checked.
- **The QR code:** let a tap open it full screen, dark on white.

## 5. Notices

**When:** the person should learn that something arrived (a message, a shared record) while the app
is closed. The person's always-on cadrons send the notice, through a service the person chooses; this
device registers with it ([Notifiers](https://github.com/gotchoices/sereus/blob/master/docs/cadre/notifier.md)).

| Show or do | Call |
|---|---|
| The services to choose from | `client.notifier.providers()` |
| Settings from what the person entered | `notifier.prepare(provider, input)` |
| Hand a generated secret to the service's own app | `notifier.handover(settings)`: a subscribe link, or text to copy |
| Test before saving | `notifier.test(settings)` |
| Turn notices on, change, turn off | `notifier.save(settings)`, `notifier.clear()` |
| What is registered, when the last notice went, whether a cadron is awake to send | `notifier.status()`, re-read on `client.changes.notifier` |
| Offer notices at the right moment, once | `notifier.shouldOffer('machine-added' \| 'messages-waited')`, then `notifier.offered(…)` |
| The person is looking (no notice now), or left | `notifier.present(true \| false)` on every foreground and background |

Rules:

- **Offer, do not nag.** Offer when a cadron is added or when messages waited unannounced, and only
  when `shouldOffer` says so.
- **Show `saving` and `saveFailed`** from the status: until the cadrons hold the change they act on
  the one before, and a refused change has to be made again.
- **Say when nobody can send:** `machineAwake` false means no always-on cadron is up; offer to add one.
- **The settings hold the service's secret.** Never log them.

Copy the screen from [`NoticeSettings.tsx`](../examples/react-native/NoticeSettings.tsx); its words,
including the two offers, are in `examples/shared/notice-words.ts`.

## 6. Other Sereus apps on this phone

**When:** another Sereus app on the same phone may already hold the person's cadre, or this app may
hold it for others. Two apps hand a join request and its answer to each other by link, and an owner
app can recommend another app ([Between apps on one phone](https://github.com/gotchoices/sereus/blob/master/docs/cadre/apps.md#between-apps-on-one-phone)).
The calls are in `@serfab/cadre-client/app-link`; the URL schemes are registered by the platform (on
React Native, `@serfab/cadre-rn`'s config plugin, `appLinks`).

| Show or do | Side | Call |
|---|---|---|
| Route an incoming link | both | `parseCadreLink(url)`: `join-request`, `join-response`, `recommended-by`, or null for the app's own links |
| The owner apps to choose from (iOS) | joining | `installedSereusApps([...KNOWN_SEREUS_APPS, ...extras], ownScheme, canOpenURL)` |
| Ask an owner app | joining | `new LinkRequestStore(edge.linkRequestSlot())`, `begin(ownerAppName)`, then `client.joinRequests.create({ appName, reply: { scheme: ownScheme, nonce } })`, opened with `joinRequestLink(text, ownerApp)` |
| Take the answer | joining | `linkRequests.take(responseText)`: a `grant` (or an older owner app's `invitation`), or a refusal (`denied`, `no-cadre`, `not-owner`, `already-member`); join with `client.join.join(response.grant)` |
| Answer a request | owner | `client.joinRequests.read(text)` (its `reply` says where to answer), confirm with the person, `joinRequests.answer(text)`, then `joinResponseLink(reply, { v: 1, nonce: reply.nonce, appName, grant })` ([Answering another app's request](joining-and-owners.md#answering-another-apps-request)) |
| Recommend an app | owner | `new AppRecommendationStore(edge.recommendationSlot())`, `approve({ scheme, appName, partyId })`, then `storePageLink(app, platform, ownScheme)` or `recommendedByLink(app, ownScheme)` |
| Recognise a recommendation | joining | `recommendedBySchemeFromReferrer(referrer)` (Play install referrer) or a `recommended-by` link |

Rules:

- **Save the request before opening the owner app** (`begin` does): the OS may kill this app while the
  owner app is in front, and the answer must still be taken on a cold start.
- **Ignore your own request** when the Android chooser hands it back to you: compare its peer id with
  your own.
- **Trust a recommendation only from your own list:** name the recommending app from
  `KNOWN_SEREUS_APPS` and your extras, never from the link.
- **A response link that is too long** (`CadreLinkTooLongError`): show the invitation for copying.
- **An unsolicited answer** (`UnsolicitedJoinResponseError`) is refused; say so and do nothing.

Copy both sides from [`AppLinks.tsx`](../examples/react-native/AppLinks.tsx).

## 7. The Sereus folder

**When:** the app should find the other Sereus apps on this device, the person's cadre and its
cadrons, and the settings the person published from another app, or offer its own. The folder,
`org-sereus`, is shared by every Sereus app the person lets in; each app asks once
([design](https://github.com/gotchoices/sereus/blob/master/docs/design/cadre-client-shared-folder.md)). The calls are in `@serfab/cadre-client/shared-folder`
and `@serfab/cadre-client/sereus`; the platform half comes from the kit (on React Native,
`@serfab/cadre-rn/shared-folder`). On React Native:

```ts
import { createClientSharedFolder } from '@serfab/cadre-client/sereus';
import { createNativeFolderAccess } from '@serfab/cadre-rn/shared-folder';

export const sereusFolder = createClientSharedFolder(client, {
	access: createNativeFolderAccess(),
	app: { id: 'org.example.health', name: 'Health', scheme: 'health', platform: Platform.OS },
	choices: { load: () => store.get('sereus-folder-choices'), save: text => store.set('sereus-folder-choices', text) },
});
client.changes.cadre(() => { void sereusFolder.refresh(); });
```

| Show or do | Call |
|---|---|
| Which screen to show | `state`: `none` (the guide), `granted` (the folder), `lost` (moved or deleted: the guide, saying so), `reconnect` (web: one button) |
| The guide, then the picker | `pick()`, from the guide's **Choose the folder** button |
| What the pick ended in | `ready` or `first`: in; `confirm-name`: ask, then `confirmFolder()`; `parent`: "Choose org-sereus inside it"; `not-empty`: "Choose an empty folder or org-sereus"; `cancelled`: nothing |
| The other Sereus apps here | `apps` (loader): name, platform, role, cadre |
| The person's cadres and their cadrons | `cadres` (loader), merged across the apps that describe each |
| This app's own entries | `refresh()` on start, on return to the foreground and on `client.changes.cadre`; a "write now" button shows its outcome (`written`, `unchanged`, `no-self`) |
| Publish a setting, stop publishing | `publishSetting(kind, entryId, label, body)`, `unpublishSetting(kind, entryId)` |
| Settings other apps published | `settings(kind)` (loader); `mine` marks this app's own, from an earlier install |
| Offer once, remember the answer | `choice(kind, id)` (the answer and `changedSince`), `remember(kind, id, answer)` |
| Stop using the folder | `leave()`: deletes this app's files, releases the access, forgets the answers |

**Platform setup.** Everything above is the same on every platform; only `access` differs, and the
guide's steps follow the operating system, not the UI framework:

- **React Native:** `createNativeFolderAccess()` from `@serfab/cadre-rn/shared-folder` (native
  module, autolinked; no permission or plist entry).
- **NativeScript:** planned, in a NativeScript kit. No adapter yet; NativeScript calls the same iOS and Android APIs from
  TypeScript, so it needs no compiled module ([Platform code](https://github.com/gotchoices/sereus/blob/master/docs/design/cadre-client-folder-access.md#platform-code)).
- **Web:** planned, in a web kit. No adapter yet; desktop Chromium only (File System Access), and the person
  reconnects the folder in each new session (`state` `reconnect`).

**The guide screen.** Show it whenever `state` is not `granted`, with the words in
[Getting access to the Sereus folder](https://github.com/gotchoices/sereus/blob/master/docs/design/cadre-client-folder-access.md), so the person learns the
steps once for every app:

- **Android:** "Sereus apps share your cadre and settings in Documents › org-sereus. Set it up?",
  then `pick()`. The app creates the folder; the person taps **Use this folder**, then **Allow**.
- **iOS:** the numbered steps, **Copy the name org-sereus**, then **Choose the folder**. The picker
  opens as a part-height sheet; while it is up (from the tap until `pick()` settles), show the
  three short steps at the top of the screen, scrollable: **Browse › On My iPhone**; **org-sereus**,
  or "Create a New Folder named org-sereus (⋯ › New Folder)"; **Open**. After creating the folder
  the person taps it, then **Open**.

Copy the screen from [examples/](../examples/README.md) and change the styles, not the steps. The
words are in `examples/shared/sereus-folder-words.ts`, for every framework. Which setting to offer,
and in what order, is `settingOffer` and `offerOrder`, so every app asks the same question.

Rules:

- **Ask once,** on first launch and from the app's settings; never on every start.
- **Offer, do not act.** A cadre, a cadron or a setting found in the folder is offered to the person
  ("Use 'My Anthropic key' from Notes?"); an answer is remembered, and the entry offered again only
  when `changedSince`.
- **Reload first.** A setting marked `mine` comes from this app's earlier install: offer "Reload the
  settings this app published before?" before offering other apps' settings.
- **Publish only on the person's choice:** "Publish to all my Sereus apps" beside each setting the
  app has. Every app in the folder can read a published setting, an AI key included; say so.
- **Always offer "Stop using the Sereus folder"** in the app's settings: neither platform has a
  system screen that revokes the access.
- **After `leave()`,** show the guide (`state` is `none`); the loaders keep their last values.
- **The folder is not a backup.** Owner keys and member backups never go there by default.

**Joining through the folder,** "Join this cadre" and "Let other apps join", is in
[Joining through the Sereus folder](joining-and-owners.md#joining-through-the-sereus-folder).

Not built yet: the NativeScript and web access adapters.

## 8. In the background

**When:** the app runs on a phone. The background runner hibernates the node's strands a while after
the app leaves the foreground and resumes them on return
([Strand hibernation and wake](https://github.com/gotchoices/sereus/blob/master/docs/strands/hibernation.md)).

```ts
import { createBackgroundRunner } from '@serfab/cadre-client/lifecycle';

const runner = createBackgroundRunner({ getNode: () => phone.node, appState: AppState, ensureNode });
runner.start();
runner.onStateChange(() => render({ resuming: runner.resuming, degraded: runner.degraded }));
```

- **`resuming`:** reconnecting after a return; show it quietly, not as a blocking spinner.
- **`degraded`:** the resume settled without reaching the cadre (15 s by default); show an offline
  hint.
- **`ensureNode`** starts the node again when a return finds it stopped; `hibernateDelayMs` (30 s by
  default) keeps short trips away (the camera, a picker) from tearing strands down.
- **Push wakes** are the app's, not the runner's.

## 9. Errors

Every operation returns `CadreResult<T>`; render `error.kind` (and `reason` where given) through
the app's own strings, and fall back to `error.message`. `CADRE_ERROR_KINDS` lists every kind for a
catalog; `retryable` says whether trying again can help.

| Kind | `reason` |
|---|---|
| `unreachable` | |
| `unavailable` | `owner-not-ready` (owner genesis has not finished; try again shortly) |
| `invalid-node-code` | `not-node-code`, `newer-version`, `damaged`; for a good code of a known machine, `this-device`, `already-a-cadron` |
| `node-unreachable` | `anywhere`, `home-network` (the node's reach) |
| `claim-refused` | the node's refusal code, when it sent one (e.g. `claim-rate-limited`) |
| `claim-failed` | `busy` (a claim is already running) |
| `removal-refused` | `not-an-owner`, `self` |
| `invalid-address` | `unparsable`, `no-peer-id` |
| `not-supported`, `unexpected` | |

Joining, owner keys and renting add their own kinds ([Errors](joining-and-owners.md#errors)).

## 10. Checklist

- [ ] One `@serfab/cadre-core` in the app (the package is a peer, not a second copy).
- [ ] The client created once, with `ownerKeyStore` and `preferences`.
- [ ] The cadre screen: status dots, add with approval, remove after `planRemoval`, owner key backup, relays.
- [ ] Incoming node-code links handed to a `nodeCodeInbox`; the screen takes them when it can prompt.
- [ ] Invitations minted through `withBootstrap`; readiness shown from the encoded token, with what
      the machines are missing while it is `waiting`.
- [ ] Error kinds in the app's string catalog.
- [ ] Notices, if the app's stories need them: offered once at the right moment, `present` on every
      foreground and background, `saving` and `saveFailed` shown.
- [ ] Other apps on the phone, if the app shares a cadre: links routed by `parseCadreLink`, requests
      saved before opening the owner app, recommendations trusted only from the app's own list.
- [ ] The Sereus folder, if the app shares with other apps: the guide's words and steps, asked
      once, found entries offered and the answers remembered, settings published only on the
      person's choice, "Stop using the Sereus folder" in the settings.
- [ ] On a phone: the background runner started, `degraded` shown.
- [ ] Joining, owners and renting: [their checklist](joining-and-owners.md#checklist).
- [ ] No node code, invitation link, notifier setting or join response in logs.

## Not covered yet

Planned, each with a spec that says what this guide gains when it is built:

- **Restoring into a new cadre** when no machine of the old one survives ([cadre-client-member-backup.md](https://github.com/gotchoices/sereus/blob/master/docs/design/cadre-client-member-backup.md)); backup and restore through a surviving machine are in [Backup and restore](joining-and-owners.md#backup-and-restore).
- **The Sereus folder, the rest:** the NativeScript and web access
  ([cadre-client-shared-folder.md](https://github.com/gotchoices/sereus/blob/master/docs/design/cadre-client-shared-folder.md)).
- **Join approvals** (validation keys) and strand formation's redeeming side: no spec yet.
