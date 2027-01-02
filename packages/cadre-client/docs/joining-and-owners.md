# Joining, owners and renting

The part of the [adopter guide](adopting.md) about how a device gets into the person's cadre and who
may change it: the first launch, joining with any code, adding a server, answering another app's
request, owner keys and grants, and renting a node. The conventions are the guide's: each section
says when an app needs it, then what to show or do and which call does it, then rules. The design
and its reasons are [cadre-client-formation.md](https://github.com/gotchoices/sereus/blob/master/docs/design/cadre-client-formation.md).

Every call here is on the client from `createCadreClient(edgeNodeHost(edge, …))`, which supplies
the edge-node calls these need. A host of the app's own answers `not-supported` for any it leaves
out ([2. Create the client](adopting.md#2-create-the-client)).

| Section | An app needs it when |
|---|---|
| [First launch and joining](#first-launch-and-joining) | always |
| [Adding a server or a provider node](#adding-a-server-or-a-provider-node) | it lets the person add an always-on machine |
| [Answering another app's request](#answering-another-apps-request) | it can hold the person's cadre for other apps |
| [Joining through the Sereus folder](#joining-through-the-sereus-folder) | it uses the [Sereus folder](adopting.md#7-the-sereus-folder) |
| [Owner keys and grants](#owner-keys-and-grants) | it lets the person manage the cadre |
| [Renting a node](#renting-a-node) | it offers a hosting provider |
| [Backup and restore](#backup-and-restore) | it lets the person get back in after losing the device |

## First launch and joining

**When:** always. A fresh install must ask before it starts a node, because a node started first and
moved into the person's cadre afterwards leaves an empty cadre behind to delete.

| Show or do | Call | Store |
|---|---|---|
| On a fresh install, before anything starts: "Start a new cadre" or "Join my cadre" | `client.join.firstLaunch()`: ask when `needsChoice` | |
| "Start a new cadre" | the app's own `edge.start(...)` with a new party id | |
| "Join my cadre": the request to show as a QR code and text, for an owner device to answer | `client.joinRequests.create({ appName })`: `text`, `peerCode` | |
| One field for any code, pasted or scanned: what it is, before anything acts on it | `client.inspectCredential(text)` | |
| Join with an invitation or an owner grant | `client.join.join(text, { signal })` | `client.join.progress` |
| Cancel | abort `signal` (allowed while `starting`, `redeeming`, `waiting`) | |
| The steps a join leaves | the outcome's `next`, in order (below) | |
| Where this device stands | `client.join.membership()` | re-read on `client.changes.membership` |

**Routing the one field by `preview.kind`:** `cadre-invitation` and `owner-grant` go to `join`;
`node-code` to the cadre screen's claim; `owner-key` to the owner-key import; `join-request` to
[Answering another app's request](#answering-another-apps-request); `join-response` to app-link's
`LinkRequestStore.take`; `member-backup` to [Backup and restore](#backup-and-restore). Say what the code is ("an owner grant for
your cadre, from home-server") before the person taps Join.

**Progress in words:**

| `progress.state` | Say |
|---|---|
| `starting` | Connecting to your cadre. |
| `redeeming` | Asking one of your machines. |
| `waiting`, `no-member-answered` | Waiting for one of your machines that stays on; trying again at `retryAtMs`. Name each of `machines` by its `label`. |
| `waiting`, `member-not-ready` | One of your machines answered and is not ready yet. |
| `admitted` | Joined. With `asOwner` false: this app can show your cadre and cannot add conversations to it yet. |
| `moving` | Adding this app's data to your cadre. Nothing is copied. |

**After the join,** offer each `next` step:

- `finish-move`: `join.pendingMove()` for the counts, `join.finishMove()` to retry. Every start
  retries by itself too.
- `dissolve-former`: `join.dissolveFormer()`. On `former-not-empty`, list what the old cadre holds
  (the error's `cause`) and ask whether to discard it (`{ discard: ids }`) or keep the old cadre.
- `wire-owner-later`: "This device is a member for now; it becomes an owner on its next start."
- `needs-ownership`: ask for an owner grant from an owner device.

Rules:

- **Nothing stops until the checks pass.** A code for another device, an expired one, or one of the
  wrong kind fails with `invalid-credential` and the node keeps running.
- **`needs-owner-grant` is a step, not a failure:** this app's own cadre holds data, and bringing it
  needs an owner grant instead of an invitation. Say so and show how to make one.
- **A removed device says so.** On `membership.state` `removed`, tell the person this device was
  removed from their cadre, and offer to go back to `formerPartyId` or to start again.
- **Never log a code**; each kind but a join request carries a secret.

## Adding a server or a provider node

**When:** the person adds an always-on machine that is not an app: `cadre-host join --invitation`,
`cadre start --invitation`, a provider container. An app joining gets an owner grant instead.

| Show or do | Call |
|---|---|
| Before minting: where it can be redeemed | `client.cadreInvites.reach()` |
| Mint one (open, one use, 24 hours) | `cadreInvites.create()`; `{ peerId }` for one known machine |
| What it names, in words | `cadreInvites.describe(text)` |
| Outstanding invitations and their state | `cadreInvites.list()`: `live`, `used`, `expired`, `withdrawn`, `issuer-gone` |
| Withdraw one | `cadreInvites.withdraw(key)` |

Rules:

- **`issuer-only` is the warning that matters:** the machine can join only while this device is
  reachable, which for a phone means while the app is open. Offer to add a cadron first.
- **Say what it grants:** any machine holding the text joins the cadre, once, until it expires.
- **The new machine shows in the machine list** when its row arrives; watch `cadreStore` for it.

## Answering another app's request

**When:** this app holds the person's cadre, and another app (on this device or another) asks to
join it. The answer is an owner grant, because an app's key must be an owner key to add its
conversations to the cadre.

| Show or do | Call |
|---|---|
| What the request says | `client.joinRequests.read(text)`: `appName`, `peerCode`, `alreadyMember`, `thisDevice` |
| After the person confirms: the answer | `joinRequests.answer(text)`: a single-use, 15-minute grant |
| Across devices | show the grant's `text` as a QR code for the other device to scan |
| On this phone | `joinResponseLink(reply, { v: 1, nonce, appName, grant: text })` ([6. Other Sereus apps on this phone](adopting.md#6-other-sereus-apps-on-this-phone)) |

Rules:

- **Show the name as a claim:** "calls itself Chat", with the peer code, and ask the person to
  compare the code with the one the other app shows. The name is not verified.
- **The grant names no device:** whoever redeems it first becomes an owner. Mint it only after the
  person confirms, and show its countdown.
- `already-member` and `this-device` refuse with nothing minted; say which.

## Joining through the Sereus folder

**When:** the app uses the [Sereus folder](adopting.md#7-the-sereus-folder). An owner app lets the
person's other apps join for a while; an app launched in that time finds the grant in the folder and
joins with one tap. The calls are on the folder from `createClientSharedFolder`.

**In an owner app, "Let other apps join":**

| Show or do | Call |
|---|---|
| The action, on the cadre screen | `folder.offerJoin({ forMs, password? })`; `forMs` one of `JOIN_OFFER_TIMES_MS` (`quarterHour`, `hour` the default, `day`) |
| While it is on: the time left, sealed or open, how many apps joined | `folder.joinOffer` (store): `expiresAt`, `locked`, `usesRecorded`; null when off |
| **Stop** | `folder.cancelJoin()` |
| Who joined | the machine list and `client.owners.list()`; the grant is `joinOffer.key` in `owners.listGrants()` |

**In the app being set up, on first launch or from "Join my cadre":**

| Show or do | Call |
|---|---|
| The cadres found: name, fingerprint, cadrons, the apps in each | `folder.cadres` (loader): `FolderCadre` |
| **Join this cadre**, beside "Start a new cadre" and "Join another way" | when the cadre has a `grant`: `folder.joinGrant(partyId, password?)`, then `client.join.join(text)` |
| The password, when the grant is sealed | `grant.locked` is set; `joinGrant` answers `passphrase-required` without one |
| No grant | "Open *Health* and choose **Let other apps join**, then come back", naming an app from `describedBy`; or, where that app `answers` `join-request-link`, one button that asks it ([Answering another app's request](#answering-another-apps-request)) |

Rules:

- **Ask for how long, and offer a password.** One hour is the default; a password makes the person
  confirm in each app, and without one any app in the folder may join while it lasts. Say so.
- **Nothing renews it.** When it expires or twenty apps have joined, the grant leaves the folder on
  the next `refresh()`; apps launched later get a new one the same way.
- **Stop is always shown** while it is on, and an app found in the machine list that the person does
  not recognise is removed like any machine and owner key.
- **Rescan on return to the foreground,** so an app left waiting on "come back" finds the grant
  without a restart.
- **Only an owner app offers it:** `offerJoin` refuses with `not-supported` / `not-an-owner`.
- **Native scrypt on a phone.** Sealing and opening with a password runs scrypt; on React Native
  load `@serfab/cadre-rn/polyfills/native-crypto` at boot, or each takes about half a minute.
- **Never log the grant or the password.**

## Owner keys and grants

**When:** the app lets the person manage the cadre. An owner key is the person's authority over it;
a grant is a text that makes whoever redeems it an owner.

| Show or do | Call |
|---|---|
| The owner keys, with a fingerprint to compare across devices | `client.owners.list()`: `label`, `fingerprint`, `heldHere`, `trusted` |
| Add a key the person brings (a hardware key's, another device's) | `owners.add(publicKey, { label })` |
| Back up this device's key (behind a confirmed, private reveal) | `owners.exportKey({ label, passphrase })` |
| Import a key | `inspectCredential` first: when `locked`, ask for the passphrase; then `owners.importKey(text, passphrase)` |
| Remove a key | `owners.planRemoval(key)` for the confirmation, then `owners.remove(key, { revouch })` |
| A grant for a second device | `owners.createGrant({ label })` (15 minutes, one use) |
| Outstanding grants | `owners.listGrants()`: each with its state and redemptions |
| Withdraw one | `owners.withdrawGrant(key)` |
| Become an owner on a device already in the cadre | the join field handles a grant for this cadre; or `owners.redeemGrant(text)` |

Rules:

- **Say what a grant grants:** "Whoever holds this code becomes an owner of your cadre." Show its
  expiry with a countdown.
- **A grant that never expires is a backup** and is refused without `backup: true`; only a backup
  screen passes it.
- **An unexpected redemption** in `listGrants` is the person's signal to remove the key it seated.
- **The removal plan in words:** the keys and machines it vouched (re-vouch them, or they drop out),
  and `grantsStopping`: "the backup made with this key stops working".
- `owner-refused` / `alone`: connect to another of the cadre's machines and try again.

## Renting a node

**When:** the app offers a hosting provider that speaks cadre-provider's API.

| Show or do | Call | Store |
|---|---|---|
| Sign in to the provider | `signInWithProvider({ descriptor, clientId, redirectUri, openAuthSession })`, tokens kept in the platform's slot (on React Native, `providerTokensSlot`) | |
| Rent | `client.rentals.rent({ client, id, name })`, with the app's `createProviderClient(...)` | `client.rentals.progress` |
| On each start: rentals left unfinished | `rentals.list()`, those not `finished`, each offering `rentals.finish(provider, containerId)` | |
| Drop a record | `rentals.forget(containerId)` | |
| The rented node's settings reaching it (claim path) | the `done` progress's `actionId` | `actionProgressStore(client, actionId)` |

Progress words: `inviting` "Making an invitation for the node…", `creating` "Asking the provider for
a node…", `waiting-for-code` "Waiting for the node to start…", `claiming` "Reaching the node and adding
it to your cadre…".

Rules:

- `rent-refused` / `node-not-ready`: the node is still starting; offer Finish. Other codes:
  `container-gone` and `claimed-by-another` (cancel and rent again), `not-an-owner`, `failed`.
- `provider-error` / `sign-in`: sign in again. Other reasons are the provider's codes.
- **Never log tokens or the invitation a rental makes.**

## Backup and restore

**When:** the person should be able to get this app back into their cadre, as the same member, after
losing the device or the app's data. A backup is one file sealed under a passphrase, kept where the
person chooses ([design](https://github.com/gotchoices/sereus/blob/master/docs/design/cadre-client-member-backup.md)).

| Show or do | Call |
|---|---|
| "Back up my membership", on an owner device | `client.backup.create({ passphrase })`: `text` to save, `summary`, `fitsQr`, `warnings` |
| What is included (the modes as advanced options) | `modes`: `backup-owner-key`, `strand-layer`, `preferences` by default; `owner-grant`, `device-identity` |
| Whether the backup is up to date | `client.backup.status()`: `upToDate`, and `reasons` to word |
| "Restore from a backup", on first launch beside "Start a new cadre" and "Join my cadre" | `client.backup.inspect(text, passphrase)` for the summary, then `client.backup.restore(text, passphrase, { signal })`; progress is `client.join.progress` |
| After a restore | `outcome.strands` (`present`, `missing`), then offer each of `outcome.next` |

**Reasons in words:** `none`: "You have no backup yet." `strand-added`: "You started a conversation
since your last backup." `key-replaced`: "A conversation's keys changed since your last backup."
`backup-key-removed`, `grant-spent`: "Your backup no longer works." `machines-changed`: "None of the
machines your backup names is still in your cadre." `party-changed`: "This app is in another cadre
now." Offer a new backup for every urgent one; `strand-removed` needs nothing.

**After a restore,** offer `retire-lost-machine` (remove `outcome.lostMachine` from the machine list,
unless the old device is still in use) and `new-backup` (the backup still works, but the person may
want one that names this device).

Rules:

- **Ask for the passphrase twice** when making one, and say that nothing can open the file without it.
- **Save the file where the person picks** (the share sheet, a download, a folder), not in the Sereus
  folder unless they choose it: the file holds keys to the whole cadre.
- **Warn on `no-way-back`:** no machine that stays on and no strand layer, so nothing could restore
  it. Offer to add a cadron.
- **Restoring needs a machine of the cadre that answers.** Restoring into a new cadre, when none
  survives, is not built; `restore` with `path: 'new-cadre'` answers `not-supported`.
- **Native scrypt on a phone,** as for a sealed folder grant, or opening a backup takes half a minute.
- **Never log the file or the passphrase.**

## Errors

The kinds these calls add, for the app's string catalog ([9. Errors](adopting.md#9-errors) has the
rest):

| Kind | `reason` |
|---|---|
| `invalid-credential` | `not-a-credential`, `wrong-kind`, `newer-version`, `damaged`, `expired`, `other-device`, `this-device`, `already-member`, `wrong-passphrase`, `passphrase-required`, `cost-too-high` |
| `join-refused` | the machine's final code: `invite-spent`, `grant-spent`, `invite-invalid`, `grant-invalid`, `party-mismatch`; or `reply-invalid` |
| `join-unreachable`, `join-cancelled`, `needs-owner-grant`, `move-pending`, `former-not-empty` | |
| `owner-refused` | `alone`, `not-an-owner`, `unknown`, `last-owner`, `self`, `slot-occupied` |
| `rent-refused` | `not-an-owner`, `node-not-ready`, `container-gone`, `claimed-by-another`, `not-a-rental`, `failed` |
| `provider-error` | `sign-in`, or the provider's code |
| `not-found` | from `joinGrant`: no app is letting other apps join that cadre now |
| `backup-invalid` | `not-a-backup`, `wrong-passphrase`, `cost-too-high`, `version-unsupported`, `damaged`, `no-way-in` |
| `restore-not-empty` | this device holds strands of a cadre of its own |

## Checklist

- [ ] A fresh install asks before it starts a node.
- [ ] One field takes any code, says what it is, and routes it by kind.
- [ ] The join screen bound to `join.progress`, with cancel and each `next` step offered.
- [ ] `removed` membership said, with the way back.
- [ ] Join requests answered only after the person compares the peer code.
- [ ] With the Sereus folder: "Let other apps join" with a time, a password and Stop; "Join this
      cadre" on first launch, asking for the password when the grant is sealed.
- [ ] Owner keys listed with fingerprints; grants shown with what they grant and a countdown.
- [ ] Renting, if offered: unfinished rentals offered on each start.
- [ ] Backups: made with a passphrase asked twice, saved where the person picks, status worded; "Restore from a backup" on first launch, with the outcome's next steps.
