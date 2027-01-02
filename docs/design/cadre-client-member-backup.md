# Member backup

Design, partly built. `client.backup` makes a backup (`create`), reads one (`inspect`) and says how
up to date this device's is (`status`), in `packages/cadre-client/src/sereus/member-backup/`; source
comments own the signatures. Not built: restoring, and the adopter guide's section, which comes
with it. When a part is built, its description moves to the package's documentation and leaves
this file.

An implementation spec for `@serfab/cadre-client`: one sealed file a person keeps off the device,
from which an app whose data was lost gets back into its cadre and its strands as the **same
member**. It says which backup modes the client supports, how each one uses `@serfab/cadre-core`,
and what cadre-core is asked to add or confirm. It is written for whoever implements it. Every call
it names is public in cadre-core as of sereus `ae3de952` unless this document says otherwise.

## Scope

- **The client supports every mode cadre-core makes possible:**
  - a backup owner key;
  - the strand layer;
  - a backup grant;
  - the device identity.

  The app, or the person through the app's screens, chooses which a file holds. The client
  recommends a default and forbids none.
- **Two restore paths:** through a machine of the cadre that survived, and, when none survived,
  into a new cadre that takes the old one's place in every strand.
- **A bare grant is not a backup.** A `sereus-owner-grant:1.` text kept on its own goes to `client.join`
  ([cadre-client-formation.md → Joining](cadre-client-formation.md#joining)), which performs the same join; `restore`
  takes only the backup file.
- **Out of scope:**
  - an app's own data export;
  - the app's per-strand data, which comes back from the strand's other members;
  - any cadre-core change made as part of this work. The two additions it would use, and what we
    verify ourselves, are in [cadre-core: what we verify and what we add](#cadre-core-what-we-verify-and-what-we-add).

## Background and decisions

What the design rests on:

- **A strand knows a party only by its membership key.**
  - A closed strand serves a peer that holds a binding (`MemberPeer` under a live `Member` row) or
    offers an admission proof signed by the party's membership key
    ([Strand admission](../strands/admission.md)).
  - No strand table names a party or an owner key
    ([Owners, managers and hosting](cadre-client-formation.md#owners-managers-and-hosting)).
  - So whoever holds a party's membership key for a strand can act as that member there.
- **The membership key lives in the party's control database**
  ([Party keys](../strands/keys.md)). It replicates to every machine of the party and is
  never sent to another party. A surviving machine therefore holds every key, and a device that
  re-enters the cadre gets them back.
- **cadre-core can already seat a party's strands in another party.**
  - `exportStrandBundle(node)` reads every strand's row, read secret, membership key, routing
    table and carried addresses, and the party's pending joins and live formation invitations.
  - `adoptStrandBundle(node, bundle)` writes them into the node's party under one owner approval.
  - `exportExtensionBundle` and `adoptExtensionBundle` do the same for control database extensions.

  These are the calls behind an app joining another cadre
  ([Moving the app's strands](../cadre/apps.md#moving-the-apps-strands)). A backup that
  carries the bundles can rebuild a party's place in every strand with no surviving machine.
- **An owner key can let its own device back in.** Any owner key can sign a cadre invitation
  targeted at a peer id, and a member seats that row from the invitation's bundle if it judges the
  signer a live owner (`ControlDatabase.signCadreInvite`, then `redeemCadreInvitation`;
  `CadreNode.joinWithOwnerGrant` uses this as its second step). A backup owner key therefore needs
  no grant to re-enter the cadre.
- **A backup grant is a different thing from a key.**
  - Whoever redeems it seats an owner key of their own choosing, which nobody saw before.
  - It has no expiry, so cadre-core does not let a live grant open the connection gate
    ([Why an owner grant does not open the gate](../cadre/control-security.md#why-an-owner-grant-does-not-open-the-gate)).
  - It carries the cadre's member addresses as they were when it was minted.

  The client supports grants as a mode, and does not make them the default.
- **Decisions (2026-12):**
  - Build in cadre-client, using only what cadre-core offers. Where a mode needs a cadre-core
    addition, the client composes public calls if it can, and the addition is proposed upstream.
  - The default backup is a dedicated backup owner key plus the strand layer.
  - The app does not store a backup in the [Sereus folder](cadre-client-shared-folder.md) by default, but stores
    it wherever the person directs.

## Terms

| Term | Meaning here |
|---|---|
| Party | One cadre: its control network `control-<partyId>` and the machines in it. |
| Machine | A node of the party: a phone, a browser, a cadron. Identified by its peer id. |
| Owner key | Ed25519 key that signs the party's control records. Several may exist. |
| Backup owner key | An owner key made for a backup, labelled as one, and kept only in the file. |
| Membership key | The party's own signing key for **one** strand (`StrandPartyKey`). Replaced when a machine is removed from the party. |
| Strand layer | The strand bundle and extension bundle a backup carries, and each strand's `sAppId`. |
| Backup grant | An owner grant with no expiry (`createOwnerGrant({ expiresInMs: null })`). |
| Surviving machine | A machine of the party that is still a member and answers at an address the file names. |

## Backup modes

A file holds any combination of these. `create` takes them as `modes`.

| Mode | The file holds | Restores |
|---|---|---|
| Backup owner key (default on) | A dedicated owner key, its label, the party's machines and relays | Through a surviving machine: the device signs an invitation for itself and joins as an owner. |
| Strand layer (default on) | The strand and extension bundles, each strand's `sAppId` | With no surviving machine: a new cadre adopts them and is the same member in every strand. Needs an owner key in the file. |
| Backup grant (default off) | A grant with no expiry and its public key | Through a surviving machine: the device seats a new owner key of its own. |
| Device identity (default off) | The machine's identity key | The device comes back with the lost machine's peer id. Only when the old device is certainly gone. |
| Preferences (default on) | cadre-client's cadron names and preferred cadrons | Shown again after any restore. |

**Why the owner key is the default and the grant is not:**
- **A thief learns less from a stolen key.** A stolen backup key is one known key in the owner list,
  which an owner removes. A stolen grant, once redeemed, seats a key the person has never seen.
- **Withdrawal is equivalent.** Each is retired from any owner device: `owners.remove(key)` or
  `owners.withdrawGrant(key)`.
- **A key doesn't go stale.** The grant's addresses are fixed when it is minted, while the owner-key
  mode builds its invitation from the file's machine list. The grant can still be the right choice,
  for an app that will not hold an owner key at all.

**The device's daily owner key is never the backup key.** A copy of the key the phone signs with
would be lost or stolen with the phone, and removing it would end both at once.

## What each mode uses in cadre-core

| Step | cadre-core | Status |
|---|---|---|
| Make a backup owner key | Generate an Ed25519 seed; `CadreNode.addOwner(publicKey, label)`; `encodeOwnerKeyExport` | Public. |
| Retire the previous backup key | `EdgeNode.planOwnerKeyRemoval`, `removeOwner` | Public. |
| Strand layer | `exportStrandBundle`, `exportExtensionBundle` on the running node | Public. |
| Backup grant | `createOwnerGrant({ expiresInMs: null })`, `withdrawOwnerGrant`, `listOwnerGrants` | Public. |
| Device identity | Read the key store's identity slot | Needs a host member (`exportIdentityKey`). |
| Rejoin with a backup key | `importOwnerKey`; start in the party with `origin: 'joined'`; `ControlDatabase.signCadreInvite`; `EdgeNode.joinCadre(invitation)` | Composed from public calls (verify V1); a PR replaces the composition (P1). |
| Rejoin with a grant | `EdgeNode.joinCadre(grant)` | Public. |
| New cadre in the old one's place | `importOwnerKey` before the first start; start with `origin: 'founded'`; `adoptStrandBundle`, `adoptExtensionBundle` | Public; verify V2 and V3. |
| Retire the lost machine | `removeMachine` (with a surviving machine) | Public. With none, a PR adds the call (P2). |

## The file

### Text form

```
sereus-member-backup:1.<base64url(canonicalJson(envelope))>
```

- `canonicalJson` is exported by `@serfab/cadre-core`.
- The prefix is cadre-client's. cadre-client's `inspectCredential`
  ([cadre-client-formation.md → Credential text](cadre-client-formation.md#credential-text)) recognises it before
  any text reaches a cadre-core decoder, so a backup pasted into the wrong field is named and
  refused there. cadre-core needs no change for this.
- The file is always sealed. It holds private keys, so there is no plain form.
- It is usually too large for a QR code once the strand layer is included. A file is the carrier
  (download, share sheet, a place the person picks); a QR is offered only when the payload fits.

### Envelope

The same scheme as cadre-core's locked owner-key export (`packages/cadre-core/src/owner-key-export.ts`):

```jsonc
{
  "v": 1,
  "kdf": { "name": "scrypt", "N": 65536, "r": 8, "p": 1, "salt": "<base64url 16 bytes>" },
  "nonce": "<base64url 24 bytes>",
  "sealed": "<base64url XChaCha20-Poly1305(key, nonce, canonicalJson(payload))>"
}
```

- Primitives: `xchacha20poly1305` from `@noble/ciphers/chacha.js`, `scryptAsync` and
  `randomBytes` from `@noble/hashes`.
- Key: 32 bytes from scrypt over the UTF-8 passphrase.
- The decoder refuses an envelope whose scrypt cost exceeds a ceiling before deriving anything
  (`cost-too-high`), so a hostile file cannot keep a device busy.
- A wrong passphrase and a tampered file fail the same authentication check (`wrong-passphrase`),
  so a damaged payload is never parsed.

### Payload (version 1)

```jsonc
{
  "format": "sereus-member-backup",
  "version": 1,
  "createdAt": 1766700000000,
  "createdBy": {
    "peerId": "12D3KooW…",               // the machine that made it: the one to retire after a restore
    "app": { "id": "…", "name": "…" }    // optional, from the app
  },

  "party": {
    "partyId": "…",
    "ownerKeys": ["<public key b64url>", "…"],   // the owner keys to trust on restore
    "machines": [
      { "peerId": "12D3KooW…", "addrs": ["/dns4/home.example.org/tcp/10003/ws/p2p/…"], "alwaysOn": true, "name": "home server" }
    ],
    "relays": ["/dns4/relay.example/tcp/4011/ws/p2p/…"]
  },

  "credentials": {
    "backupOwnerKey": "sereus-owner-key:1.…",    // mode: backup owner key (plain kit format; the file is sealed)
    "ownerGrant": "sereus-owner-grant:1.…",       // mode: backup grant
    "ownerGrantKey": "<grant public key>"         // to withdraw it when the next backup replaces it
  },

  "strandLayer": {                                 // mode: strand layer
    "strands": "<StrandBundle, as exportStrandBundle returns it>",
    "extensions": "<ExtensionBundle, as exportExtensionBundle returns it>",
    "apps": { "<strandId>": "<sAppId>" }           // the bundle does not record the app
  },

  "device": { "identityKey": "<b64 protobuf>" },   // mode: device identity
  "preferences": { "cadronNames": { "12D3KooW…": "home server" }, "preferred": ["12D3KooW…"] }
}
```

Every section is optional, except that a file must hold at least one way back in: a backup owner
key or a grant. The strand layer without an owner key cannot be adopted, because adoption is
owner-signed. A decoder ignores unknown fields; a change to the meaning of an existing field bumps
`version`. The bundles are cadre-core's own types, carried as they are, so a restore checks their
own `v` and refuses one it cannot read (`version-unsupported`).

### Where each field comes from

All reads run on the live node (`host.node.node`, a `CadreNode`) and its control database
(`node.getControlDatabase()`).

| Field | Source |
|---|---|
| `createdBy.peerId` | `node.peerId.toString()` |
| `party.partyId` | `host.node.partyId()` |
| `party.ownerKeys` | `controlDb.getOwnerKeys()` |
| `party.machines` | `controlDb.queryCadrePeers()` and `queryPeerRecord(peerId)?.addrs`; `alwaysOn` from the records `status()` uses. Prefer `/dns4/` addresses, list always-on machines first, exclude this device. |
| `party.relays` | `host.node.getRelayAddrs()` |
| `credentials.backupOwnerKey` | Made at backup time: [Creating a backup](#creating-a-backup) step 3. |
| `credentials.ownerGrant`, `.ownerGrantKey` | `owners.createGrant({ label, expiresInMs: null, uses: 1, backup: true })` ([cadre-client-formation.md → Owner grants](cadre-client-formation.md#owner-grants)) |
| `strandLayer.strands` | `exportStrandBundle(node)` |
| `strandLayer.extensions` | `exportExtensionBundle(node)`. Covers only extensions this process has open; the bundle reports the rest. |
| `strandLayer.apps` | `node.getStrand(id)?.sAppInfo?.id`, else `select sAppId from Strand.Header` on the strand's database; absent when neither answers. |
| `device.identityKey` | New optional host member `exportIdentityKey()`. |
| `preferences` | cadre-client's `CadronPreferences` (`invitations.preferences()`). |

### Freshness

A backup goes stale. The client records, in its preferences value, a summary of the last backup
this device made:

```jsonc
{ "lastBackup": {
    "createdAt": 1766700000000,
    "partyId": "…",
    "modes": ["backup-owner-key", "strand-layer"],
    "strandIds": ["…"],
    "keyStamps": { "<strandId>": "<StrandPartyKey stamp>" },
    "machines": { "<peerId>": "<sorted addrs joined>" },
    "backupOwnerKey": "<public key>",
    "ownerGrantKey": "…"
} }
```

`status()` compares that summary with the live node and reports each reason the backup is out of
date as a code an app can word:

| Code | When | Urgent |
|---|---|---|
| `none` | No backup made on this device. | yes |
| `backup-key-removed` | The backup owner key is no longer an owner. | yes |
| `grant-spent` | The backup's grant is withdrawn or used up. | when the grant is the only way in |
| `key-replaced` | A strand's membership key changed (`queryStrandPartyKeyStampId`), or a replacement is pending. | with the strand layer |
| `strand-added` | A strand is not in `strandIds`. | with the strand layer |
| `machines-changed` | No always-on machine in the backup is still a member, or every one's addresses changed. | yes |
| `strand-removed`, `owner-keys-changed` | Informational; the backup still works. | no |
| `party-changed` | The device is now in another party (a `joinCadre` moved it). | yes |

`machines-changed` is weaker than it was for grants. The owner-key mode builds its invitation from
the file's machine list at restore, so one machine still reachable at a listed address is enough.
Re-evaluate on `changes.cadre` and on strand start and stop. Expose the result as a store
(`backupStatus`).

## API

### `CadreHost` members

The members this spec uses are defined in [cadre-client-formation.md → Host](cadre-client-formation.md#host):
`owners.*` and `joinCadre`, plus `CadreNode` calls reached through `host.node.node`. It adds:

```ts
interface CadreHost {
	// …members from cadre-client-formation.md…
	/** Optional: the machine's identity key (protobuf, base64), for the device-identity mode. Never log. */
	exportIdentityKey?(): Promise<string | null>;
	/** Optional: write an identity key into the empty identity slot before the first start. */
	importIdentityKey?(key: string): Promise<void>;
	/** Optional: start the node in a party with a given origin, for the restore paths. */
	startIn?(partyId: string, opts: { origin: 'joined' | 'founded' }): Promise<void>;
}
```

`edgeNodeHost` supplies them from the key store and `EdgeNode.start`.

### New model: `client.backup`

```ts
type BackupMode = 'backup-owner-key' | 'strand-layer' | 'owner-grant' | 'device-identity' | 'preferences';

interface MemberBackupModel {
	/** Make a backup holding the chosen modes. Default: backup-owner-key, strand-layer, preferences. */
	create(opts: {
		passphrase: string;
		label?: string;                  // on the backup owner key or grant: "Backup, December 2026"
		modes?: readonly BackupMode[];
		retirePrevious?: boolean;        // default true: remove the previous backup key, withdraw its grant
	}): Promise<CadreResult<{ text: string; summary: MemberBackupSummary; fitsQr: boolean }>>;

	/** Unseal and describe a backup without acting on it. */
	inspect(text: string, passphrase: string): Promise<CadreResult<MemberBackupSummary>>;

	/** Restore. `path` 'auto' tries a surviving machine first and stops before a new cadre. */
	restore(text: string, passphrase: string, opts?: {
		path?: 'auto' | 'surviving-machine' | 'new-cadre';
		useDeviceIdentity?: boolean;
		signal?: AbortSignal;
		onProgress?: (p: RestoreProgress) => void;
	}): Promise<CadreResult<RestoreOutcome>>;

	/** Freshness of this device's last backup. */
	status(): Promise<CadreResult<MemberBackupStatus>>;
}

type MemberBackupSummary = {
	createdAt: number; createdBy: string; partyId: string;
	modes: BackupMode[];
	machines: { peerId: string; name?: string; addrs: string[] }[];
	strands: { strandId: string; sAppId?: string; type: 'o' | 'c' }[];
	extensions: string[];
};
type MemberBackupStatus = { upToDate: boolean; reasons: { code: string; urgent: boolean; detail?: string }[]; lastCreatedAt: number | null };
type RestoreOutcome = {
	path: 'surviving-machine' | 'new-cadre';
	partyId: string;                         // the old party, or the new one
	asOwner: boolean;
	answeredBy?: string;                     // the member that admitted the device
	strands: { strandId: string; sAppId?: string; state: 'present' | 'adopted' | 'refused' | 'failed' | 'missing' }[];
	lostMachine: string;                     // createdBy.peerId
	next: ('retire-lost-machine' | 'new-backup' | 'replace-membership-keys')[];
};
```

`RestoreProgress` reuses the join's progress states
([cadre-client-formation.md → Progress](cadre-client-formation.md#progress)) and adds `adopting` and `syncing`
for the new-cadre path.

New `CadreErrorKind` values (or reasons under existing kinds, matching `result.ts`):
- **`backup-invalid`**, with reasons `not-a-backup`, `wrong-passphrase`, `cost-too-high`,
  `version-unsupported`, `damaged`, `no-way-in` (neither a key nor a grant).
- **`join-unreachable` and `join-refused`** from [cadre-client-formation.md → Results](cadre-client-formation.md#results).
  A restore through a surviving machine is a join, and it fails the same ways. `join-unreachable`
  carries `strandLayer: true` when the file could restore into a new cadre instead.
- **`restore-not-empty`:** the device already holds a party with strands of its own.
- **`not-supported`:** the host lacks a member the chosen mode or path needs.

## Creating a backup

1. **Refuse** with `not-supported` unless `host.owners` exists and the device is an owner
   (`host.node.ownerEnrolled()`). Only an owner can add a backup key or mint a grant, and every
   mode needs one of the two.
2. **Read** every field the chosen modes need, with the timeouts `client.ts` uses for control
   reads. A read that times out leaves its section partial and the summary says so; it fails the
   backup only when it leaves no way in.
3. **Backup owner key:** generate a fresh Ed25519 seed in memory. Add its public key with
   `addOwner(publicKey, label)`, label default `"Backup"` plus the date. Encode it with
   `encodeOwnerKeyExport({ privateKeyB64, label })` into the payload. The device keeps no copy: the
   seed exists only in the sealed file.
4. **Backup grant**, when chosen: `owners.createGrant({ label, expiresInMs: null, uses: 1, backup: true })`.
5. **Warn, but still create,** when `party.machines` has no always-on machine other than this device
   and the file has no strand layer: nothing could restore it ("Add a machine that stays on, or
   include your strands").
6. **Seal and encode.**
7. **Only after the text exists**, when `retirePrevious` is on: remove the previous backup key
   (`lastBackup.backupOwnerKey`, through `planOwnerKeyRemoval` and `removeOwner`) and withdraw the
   previous grant. A failure midway never leaves the person without a live backup. Write the new
   `lastBackup`.
8. **Return the text.** The app saves it: download, share sheet, or a place the person picks.

**Automatic refresh.** When `status()` reports an urgent reason, the app prompts for a new backup.
An app that keeps files where the person directed may re-create the backup itself under a
passphrase it already holds. cadre-client never stores the passphrase. Each refresh adds a new
backup key and retires the old one, so the owner list holds one backup key at a time.

## Restore through a surviving machine

On a fresh install before the app starts its own cadre, or from a recovery screen:

1. **`inspect`:** unseal, check `format` and `version`, and show the summary.
2. **Already in that party:** when the node runs in `party.partyId` as a member, return with nothing
   done.
3. **Refuse a device that holds strands** in a cadre of its own with `restore-not-empty`. The person
   either joins that cadre to the old one later ([cadre-client-formation.md → Joining](cadre-client-formation.md#joining))
   or starts over on a clean install.
4. **Join**, using the file's backup owner key, or its grant when there is no key:
   - **Backup owner key:**
     1. Import the key into the empty owner slot (`owners.importKey`).
     2. Start the node in `party.partyId` with `origin: 'joined'` (`host.startIn`).
     3. Sign a self-invitation with the imported key: `signCadreInvite` targeted at this node's peer
        id, one use, 15 minutes.
     4. Build its `CadreInvitation` with `party.ownerKeys` and `party.machines`, always-on first.
     5. Call `host.joinCadre(invitation, { relayAddrs: party.relays, signal, onProgress })`. The
        node is already in the party, so the edge node redeems on it, and once admitted it wires
        the slot's key, because the party lists it.
   - **Grant:** `host.joinCadre(decodeOwnerGrant(text), …)`, as
     [cadre-client-formation.md → Joining](cadre-client-formation.md#joining) does. The slot key, made when the
     slot is empty, becomes the owner.
5. **Wait for the strands:** poll `queryStrands()` and `queryJoinedStrands()` for the file's strand
   ids, every 2 s for up to 120 s. Report each as `present` or `missing`; `missing` is not a failure.
6. **Return the outcome.** The app reopens each strand by `sAppId` instead of founding a new one,
   then offers:
   - **Retire the lost machine** (`removeMachine(outcome.lostMachine)`), unless the device identity
     was restored. Removing it replaces the party's membership keys, so the lost device can no
     longer act for the party in any strand.
   - **Make a new backup.** The backup key used is now this device's daily key, so the next backup
     adds a fresh backup key. A grant used is spent.

**Device identity.** With `useDeviceIdentity`, the host writes the identity key into the empty
identity slot (`importIdentityKey`) before the first start. The device comes back with the lost
machine's peer id and its existing bindings, and `retire-lost-machine` is not offered.

## Restore into a new cadre

When no machine of the old party answers, the file's strand layer can make a new cadre the same
member in every strand. `restore` with `path: 'auto'` stops at `join-unreachable` with
`strandLayer: true`. It takes this path only when the app calls again with `path: 'new-cadre'`,
after the person confirms the warning below.

1. **Warn and confirm.** "None of your machines answered. Restoring into a new cadre makes this
   device stand in for your old cadre in every strand. If one of your old machines is still running
   somewhere, both will act as you. Continue only if they are all gone." Show the machines tried.
2. **Import the backup owner key** into the empty owner slot (`owners.importKey`). Refuse with
   `no-way-in` when the file has no key: a grant needs a surviving machine.
3. **Import the device identity,** if chosen.
4. **Start a new cadre** (`host.startIn(newPartyId, { origin: 'founded' })`). Owner genesis seats
   the slot's key, the backup key, as the founding owner.
5. **Adopt** `strandLayer.strands` with `adoptStrandBundle(node, bundle)`, then
   `strandLayer.extensions` with `adoptExtensionBundle`. The bundle's party is the old one, so the
   same-party refusal does not apply. Adoption is insert-if-absent, so a crash or a transient
   failure is retried by adopting again.
6. **Wait for each strand to launch and sync.** The node presents admission proofs under the old
   membership keys, binds its own peer id under them, and receives the data from the strands' other
   members. The first-sync gate holds back the app's writes until each strand has synced
   ([A joining machine's first sync](../strands/first-sync.md)).
7. **Return the outcome** with each strand's report state (`adopted`, `refused`, `failed`). The app
   reopens its strands by `sAppId`, then offers `new-backup` and, once cadre-core offers it,
   `replace-membership-keys` (P2).

The old party id is not reused: a new party has a new control network, and nothing in a strand
names a party, so the strands do not notice the change of cadre.

**Before this path ships,** an integration test must show that V2 and V3 hold. Until then
`path: 'new-cadre'` answers `not-supported`.

## cadre-core: what we verify and what we add

The client is built on cadre-core as it is. What this spec assumes about cadre-core and cannot
read from its docs, we verify ourselves with integration tests before the dependent path ships.
What it needs that cadre-core lacks, we add by pull request when the change is small and contained,
or propose as a feature-request issue on `gotchoices/sereus` when it is not.

### Verified by us

- **V1. `signCadreInvite` before the first sync.** The composed rejoin signs its self-invitation on
  a node started in the party with an empty store. It assumes the signature needs only the party
  id, which `joinWithOwnerGrant` suggests, since it signs before redeeming.
- **V2. A founded strand adopted on an empty store.** `adoptStrandBundle` publishes a strand the old
  party founded with this device as `FounderPeerId`, so the founder launch runs. It must find the
  strand's rows through the other members and write no founding rows. A move between two cadres
  never meets this, because the moving app keeps its strand data.
- **V3. A months-old bundle.** Adoption and launch must find the strand through the other members
  when the bundle's routing table and carried addresses are stale.

A failed check becomes a bug report on `gotchoices/sereus`, with the integration test as its repro.

### Additions to cadre-core

- **P1. `joinCadre` with an owner key (pull request).** `JoinCredential` gains a third member,
  `{ partyId, ownerKeys, members }`, joined with the owner slot's key. Inside, a
  `CadreNode.joinWithOwnerKey` does steps 2–4 of `joinWithOwnerGrant`: sign a self-invitation,
  redeem it, wire the key once its row syncs. It reuses that code and needs no schema change.
  Until it lands, the client composes the same steps (V1).
- **P2. Replace the party's membership keys on demand (pull request).** A `CadreNode` call that
  writes a `PendingStrandPartyKey` row for each closed strand, sealed to every current machine,
  under one owner approval. The existing driver then finishes each replacement, as it does after
  `removeMachine` ([Replacing the party's key](../strands/keys.md#replacing-the-partys-key)).
  The row's insert check asks only for an owner signature, so no schema change is needed; the work
  is separating the key minting from `removeMachine`. It closes the stolen-device gap after a
  restore into a new cadre, and gives an app a "my device was stolen" action in general.

Neither is part of this work. Each is written and submitted when the path that needs it is built.

## Security

- **The file is the person's whole standing.** It makes its holder an owner of the cadre, and with
  the strand layer it holds every strand's membership key. Say so in the UI, require a passphrase,
  and enforce a minimum length.
- **One live backup at a time.** Each new backup retires the previous backup key and grant, unless
  the app turns `retirePrevious` off.
- **After a restore through a surviving machine,** retire the lost machine. That replaces the
  membership keys in the cadre, which also retires those in every older file.
- **After a restore into a new cadre,** an older file and the lost device still hold the old
  membership keys until P2 exists. The outcome says so.
- **A suspected stolen file:** make a new backup, which removes the old backup key and withdraws
  any old grant, then check `listOwnerGrants()` for redemptions and remove any owner key a thief
  seated.
- **Device identity is opt-in, with a warning.** If the old device still exists, two devices share
  a peer id and collide, and removing one removes both.
- **Never log** the payload, the passphrase, a key or a grant. Zero passphrase buffers after use
  where the platform allows.

## UI guidance

- **Backup:**
  - one action, "Back up my membership";
  - ask for the passphrase twice;
  - show what is included, with the modes as advanced options;
  - warn when there is no always-on machine;
  - then save the file wherever the person picks, not the Sereus folder unless they choose it.
- **Status:** the `backupStatus` store's reasons, worded for people: "A machine was added since your
  last backup".
- **Restore:**
  - on first start, beside "Start new" and "Join", offer "Restore from a backup";
  - show `inspect`'s summary, then progress;
  - on `join-unreachable` with `strandLayer`, offer "Restore into a new cadre" behind the warning;
  - end with the outcome's `next` steps.

## What the adopter guide gains

When this is built, [the adopter guide](../../packages/cadre-client/docs/adopting.md) gains a section **Backup and restore**, in the
form of its others:
- the backup action, its passphrase, and what is included;
- the `backupStatus` reasons worded for people;
- the restore offer on first launch, both paths, and the warning before a new cadre;
- the outcome's next steps.

The checklist gains its line.

## Tests

- **Codec:**
  - round trip;
  - wrong passphrase and a tampered byte both give `wrong-passphrase`;
  - `cost-too-high` refused before any derivation;
  - an unknown `version`;
  - unknown fields ignored;
  - a file with no key and no grant refused as `no-way-in`.
- **Create (fake host):**
  - each mode fills its fields from the named sources;
  - the backup key is added as an owner and kept nowhere but the file;
  - the previous key and grant are retired only after the new text exists.
- **Status:** each reason code from a constructed `lastBackup` and live state.
- **Restore (fake host):**
  - already a member;
  - a device with strands of its own;
  - `joinCadre` throws each error;
  - `auto` stops at `join-unreachable`.
- **Integration (`packages/integration-tests`, real nodes):** a phone node plus a cadron in one
  party, with a closed strand formed with a second party, and a backup made with the default modes.
  1. **Surviving machine, by backup key:** wipe the phone and restore on a fresh phone node. The
     strand's membership key equals the one before the wipe. The `Member` rows are unchanged. The
     restored phone reads earlier rows, and its write reaches the second party.
  2. **Surviving machine, by grant:** the same with a grant-only backup.
  3. **New cadre:** stop and wipe the cadron as well, then restore with `path: 'new-cadre'`. The
     second party sees the same member. The restored phone reads earlier rows from the second party,
     its write reaches it, and no founding row is written again (V2).
  4. **Stale bundle:** the same with a bundle whose saved addresses no longer answer (V3).

## Limits and accepted tradeoffs

- **A restore into a new cadre leaves the lost device able to act as the member** until cadre-core
  can replace a party's keys on demand (P2). Accepted because the path is offered only when
  every machine is believed gone, behind a warning.
- **Two cadres can act as one member** if a machine of the old cadre was alive after all. Nothing
  can detect this from the restoring device. The warning before the path is the protection.
- **The Sereus folder is not the default place for a backup.** Every app in the folder could copy
  the file and guess its passphrase at leisure. The app stores it there only when the person picks
  it, and says so when they do.
- **Extensions no process has open are not carried,** as with a move between cadres
  ([The app's extensions move as rows](../cadre/apps.md#the-apps-extensions-move-as-rows)).
  An app that wants its extensions in the backup makes it while its node runs with them open.
- **The strand layer makes the file large,** usually too large for a QR code.
- **Another party that loses everything comes back as a new member.** A backup restores only the
  party that made it. When a person the user shares a strand with loses every machine and every
  backup, a manager can only remove the old member and invite them again: the old membership key
  is gone, and the party's own key replacement needs the old key to sign. Keeping their history
  theirs is the app schema's matter. An app that records authors by an identity of its own, mapped
  to keys under a rule about who may add one ([Writing an app schema](../schema-guide.md)),
  lets a manager attach the new key to the old identity.

## Open questions

1. Should `create` refuse a file whose only way in is a grant, or allow it with a warning?
2. Should a restore through a surviving machine also adopt the file's strand layer, for strands the
   cadre no longer lists (`missing`)? That would bring back a strand the party left on purpose, so
   the default here is no.

## Implementation notes

- **Baseline:** the cadre-core calls named here were checked at sereus `ae3de952`. Confirm them
  against current master before starting, and whether P1 or P2 has landed.
- **Repository rules:** read the repository's `AGENTS.md` first. Among them:
  - yarn;
  - tabs;
  - lowercase SQL keywords (as in `select sAppId from Strand.Header`);
  - no backwards compatibility yet;
  - small single-purpose functions;
  - no hand-rolled parsers;
  - update existing docs rather than adding summaries.
- **Files likely to change:**
  - `src/sereus/host.ts` (host members) and `src/sereus/edge-host.ts` (supplying them);
  - `src/sereus/client.ts` (wiring);
  - a new `src/sereus/member-backup.ts` (codec, create, restore, status), split by step;
  - `src/model.ts`, `src/result.ts`, `src/index.ts`;
  - [the adopter guide](../../packages/cadre-client/docs/adopting.md), `README.md`, `docs/cadre/cadre-client.md`.
- **Dependencies:** add `@noble/ciphers` and `@noble/hashes` to cadre-client at the ranges
  cadre-core uses. Generate the backup seed with whatever cadre-core uses for owner keys.
- **Sibling repositories** (`../optimystic`, `../quereus`) are linked through the root
  `resolutions`. They are read-only: never build or install into them.

## References

- `docs/cadre/owner-keys.md`: owner key export and import, owner grants, backup grants, joining with a grant
- `docs/cadre/apps.md`: `EdgeNode.joinCadre`, the strand and extension bundles
- `docs/cadre/membership.md`: cadre invitations, a row seated from its bundle
- `docs/strands/keys.md`: the membership key, where it is stored, key replacement
- `docs/strands/admission.md`: what a closed strand's machines serve
- `docs/strands/first-sync.md`: the first-sync gate
- [cadre-client-formation.md](cadre-client-formation.md): the host members, `join`, owner keys and grants, results
