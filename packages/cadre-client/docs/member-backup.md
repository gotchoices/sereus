# Member backup

An implementation spec for `@serfab/cadre-client`: one file a person keeps off the device, from
which an app whose data was lost gets back into its cadre and its strands as the **same member**.
It is written for whoever implements it. Every call it relies on is named, and each is public in
`@serfab/cadre-core` as of sereus `ae3de952` unless this document says otherwise.

## Scope

**Restores the same member when one of the party's other machines (a cadron or another device)
survives.** The file re-enters the cadre through that machine; the control database syncs back,
and with it every strand's membership key, so every strand comes back under the same `Member` key.

**Does not restore the same member when no other machine of the party survives.** A strand admits a
party by its membership key (`docs/strands/admission.md`), and today no public cadre-core call
lets a fresh cadre adopt a membership key it did not found or join with (see
[Forward compatibility](#forward-compatibility)). Without a surviving machine, the person starts
again as a new member: a new cadre, re-invited to shared strands, and the app's own data export
for anything only their machines held.

The file still records each strand's membership key and addresses, so that a later cadre-core
change can restore without a surviving machine from files made now.

Out of scope: the app's own data export (ERP's catalog file, health's backup), and any cadre-core
change.

## Background and decisions

What the design rests on, so the scope is not re-litigated:

- **A strand knows a party only by its membership key.**
  - A closed strand serves a peer that holds a binding (`MemberPeer` under a live `Member` row) or
    offers an admission proof signed by the party's membership key or by a live invitation's key
    (`docs/strands/admission.md`).
  - No strand table records the party id or any owner key (`docs/strands/membership.md`), so an
    owner key alone can never prove membership.
- **The membership key lives only in the party's control database.**
  - It is minted at random per strand (`generateStrandMemberKey`), stored as `StrandPartyKey`, and
    never sent to other parties (`docs/strands/keys.md`).
  - Another party holds the strand's data and the key's public half, never its private half.
  - So a party whose every machine is lost cannot return as the same member today, and an
    invitation from another party brings it back as a new one.
- **The control database replicates to every machine of the party.** A surviving cadron therefore
  still holds every membership key. Re-entering the cadre through it (a backup grant,
  `docs/cadre/owner-keys.md` → "Backup grants") restores the same member in every strand.
- **Existing app practice is the same mechanism.**
  - ERP's CLI recovery is the cadre path: `wyatt owner-grant --backup` mints a backup grant, and
    `wyatt init join … --owner-grant` redeems it through a surviving machine. It restores the same
    member as long as one machine of the party survives.
  - Health found the same thing (`ser/health/tmp/recovery-after-lost-app-data.md`), and two gaps
    this spec closes:
    - the `exportOwnerKey` format bug
    - a recovered app not finding its own strand, since a `Strand` row has no app id (hence
      `strands[].sAppId`)
- **Decided by the project owner (Kyle), 2026-12:**
  - Build this in cadre-client only.
  - Same-member restore needs a surviving machine; with none, a new member is acceptable for now.
  - No cadre-core change is part of this work.
  - The strand layer is still recorded, so a later cadre-core change can use files made now.
  - cadre-client changes are made in this repository by the owner's own contexts; cadre-core
    changes, if pursued later, go upstream as issues.

## Terms

| Term | Meaning here |
|---|---|
| Party | One cadre: its control network `control-<partyId>` and the machines in it. |
| Machine | A node of the party: a phone, a browser, a cadron. Identified by its peer id. |
| Owner key | Ed25519 key that signs the party's control records. Several may exist. |
| Membership key | The party's own signing key for **one** strand (`StrandPartyKey.PrivateKey`). Its public half is the party's `Member` row in that strand. Replaced when a machine is removed from the party. |
| Read secret | A closed strand's shared key (`Strand.MemberPrivateKey` / `JoinedStrand.MemberPrivateKey`). Encrypts and gates nothing today; kept as part of the strand record. |
| Backup grant | `createOwnerGrant({ expiresInMs: null })`: whoever redeems it seats an owner key of their own through a member machine. Single-use by default. |

## What the file restores

| Situation at restore | Path | Result |
|---|---|---|
| A machine of the party answers at an address the grant names | [Restore through the cadre](#restore-through-the-cadre) | Same party, same member in every strand; the device is a new machine and an owner. |
| No machine of the party answers | [No surviving machine](#no-surviving-machine) | Nothing restored by this file today. The app falls back to a new cadre plus its own data export. |
| No machine answers, and a future cadre-core adds "adopt a membership" | [Forward compatibility](#forward-compatibility) | Same member in each strand, inside a new cadre. Not implemented. |

## The file

### Text form

```
sereus-member-backup:1.<base64url(canonicalJson(envelope))>
```

- `canonicalJson` is exported by `@serfab/cadre-core`.
- The prefix `sereus-member-backup:1.` is new. cadre-core's other decoders (owner key, grant,
  invitation, claim code) refuse texts by prefix; they will not recognise this one, so cadre-client
  must check for it before handing pasted text to any of them.
- The file is always sealed. It holds private keys, so there is no plain form.
- It is usually too large for one QR code once strands are included. A file is the primary carrier
  (download, share sheet, app-chosen storage). A QR is offered only when the payload fits.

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
  `randomBytes` from `@noble/hashes`. Add both as dependencies of cadre-client (they are already in
  the tree through cadre-core).
- Key: 32 bytes from scrypt over the UTF-8 passphrase.
- The decoder refuses an envelope whose scrypt cost exceeds a ceiling before deriving anything, as
  cadre-core's does (`cost-too-high`), so a hostile file cannot keep a device busy.
- A wrong passphrase and a tampered file fail the same authentication check and are reported the
  same way (`wrong-passphrase`), so a damaged payload is never parsed.

### Payload (version 1)

```jsonc
{
  "format": "sereus-member-backup",
  "version": 1,
  "createdAt": 1766700000000,            // ms since epoch
  "createdBy": {
    "peerId": "12D3KooW…",               // the machine that made it: the one to remove after a restore
    "app": { "id": "…", "name": "…" }    // optional, from the app
  },

  // Layer A: the cadre. Restores through a surviving machine.
  "party": {
    "partyId": "…",
    "ownerKeys": ["<public key b64url>", "…"],
    "machines": [
      { "peerId": "12D3KooW…", "addrs": ["/dns4/libra.example/tcp/10003/ws/p2p/…"], "alwaysOn": true, "name": "home server" }
    ],
    "relays": ["/dns4/relay.example/tcp/4011/ws/p2p/…"]
  },
  "credentials": {
    "ownerGrant": "sereus-owner-grant:1.…",   // required for restore through the cadre
    "ownerGrantKey": "<grant public key>",    // to withdraw it when the next backup replaces it
    "ownerKey": "sereus-owner-key:1.…"        // optional, plain kit format (the whole file is sealed)
  },

  // Layer B: strands. Not used by any restore path today; see Forward compatibility.
  "strands": [
    {
      "strandId": "…",
      "type": "c",                            // 'o' | 'c'
      "sAppId": "…",                          // so the app reopens its strand instead of founding another
      "founded": true,                        // this party founded it (Strand row) or joined it (JoinedStrand row)
      "readSecret": "<b64 protobuf>",         // closed strands
      "membershipKey": "<b64 protobuf>",
      "membershipKeyStamp": "…",              // changes when the key is replaced
      "pendingMembershipKey": true,           // a key replacement was in progress when this was made
      "addrs": {
        "self": ["…"],                        // this device's strand node, at the time
        "peers": [{ "peerId": "…", "addrs": ["…"] }]
      }
    }
  ],

  // Layer C: optional.
  "device": { "identityKey": "<b64 protobuf>" },   // opt-in only; see Security
  "preferences": { "cadronNames": { "12D3KooW…": "home server" }, "preferred": ["12D3KooW…"] }
}
```

Every field not marked required may be absent. A decoder ignores unknown fields, so later
versions can add some without breaking version-1 readers; a change to the meaning of an existing
field bumps `version`.

### Where each field comes from

All reads run on the live node (`host.node.node`, a `CadreNode`) and its control database
(`node.getControlDatabase()`).

| Field | Source |
|---|---|
| `createdBy.peerId` | `node.peerId.toString()` |
| `party.partyId` | `host.node.partyId()` |
| `party.ownerKeys` | `controlDb.getOwnerKeys()` |
| `party.machines[].peerId`, `.addrs` | `controlDb.queryCadrePeers()`: `peerId`; `multiaddr` is comma-joined, split as `client.ts` already does. Add `controlDb.queryPeerRecord(peerId)?.addrs` when present. Prefer `/dns4/` addresses and list them first. Exclude this device. |
| `party.machines[].alwaysOn` | The same source cadre-client's `status()` uses today (`listMachines()` records) |
| `party.relays` | `host.node.getRelayAddrs()` |
| `credentials.ownerGrant`, `.ownerGrantKey` | New host call `createOwnerGrant({ label, expiresInMs: null, uses: 1 })` → `{ encoded, grant }`; the grant's public key is in `grant`. |
| `credentials.ownerKey` | New host call `exportOwnerKeyText({ label })` (plain kit format; the file is sealed). |
| `strands[]` | `controlDb.queryStrands()` (`founded: true`) and `controlDb.queryJoinedStrands()` (`founded: false`); `Id`, `Type`, `MemberPrivateKey` (→ `readSecret`). |
| `strands[].membershipKey` | `controlDb.queryStrandPartyKey(strandId)` |
| `strands[].membershipKeyStamp` | `controlDb.queryStrandPartyKeyStampId(strandId)` |
| `strands[].pendingMembershipKey` | `controlDb.queryPendingStrandPartyKeys()` has the strand id |
| `strands[].sAppId` | `node.getStrand(strandId)?.sAppInfo?.id`; if the strand is not running, or `sAppInfo` is absent, run `select sAppId from Strand.Header` on `getStrand(id).database.getDatabase()` when there is a database; otherwise leave it absent. |
| `strands[].addrs.self` | `node.getStrand(strandId)?.libp2pNode?.getMultiaddrs()` |
| `strands[].addrs.peers` | From the strand node's peer store (`libp2pNode.peerStore.all()`), the peers it has addresses for. Best effort; cap at 16 peers. |
| `device.identityKey` | New optional host call `exportIdentityKey()`; only when the person opts in. |
| `preferences` | cadre-client's own `CadronPreferences` (`invitations.preferences()`). |

### Freshness

A backup goes stale. The client records, in its preferences value, a summary of the last backup
this device made:

```jsonc
{ "lastBackup": {
    "createdAt": 1766700000000,
    "partyId": "…",
    "strandIds": ["…"],
    "keyStamps": { "<strandId>": "<stamp>" },
    "machines": { "<peerId>": "<sorted addrs joined>" },
    "ownerKeys": ["…"],
    "ownerGrantKey": "…"
} }
```

`status()` compares that summary with the live node and reports the reasons the backup is out of
date, each as a code an app can word:

| Code | When |
|---|---|
| `none` | No backup made on this device. |
| `strand-added` | A strand id now present is not in `strandIds`. |
| `strand-removed` | Informational; the backup still works. |
| `key-replaced` | A strand's `queryStrandPartyKeyStampId` differs from `keyStamps`, or a pending key exists. Blocks only the future strand-layer path; noted, not urgent. |
| `machines-changed` | A machine was added or removed, or its addresses changed. **Urgent:** the grant's member list was fixed when it was minted. |
| `grant-spent` | `listOwnerGrants()` shows the backup's grant withdrawn or used up. **Urgent.** |
| `owner-keys-changed` | The owner key set differs. |
| `party-changed` | The device is now in another party (a `joinCadre` moved it). |

Re-evaluate on `changes.cadre` and on strand start and stop. Expose the result as a store
(`backupStatus`) like the others, so an app can show "Your backup is out of date: a machine was added."

## API

### New `CadreHost` members (all optional)

`edgeNodeHost` provides all of them from the `EdgeNode`; an app with its own host provides what it can.

```ts
interface CadreHost {
	// …existing members…
	/** EdgeNode.createOwnerGrant. */
	createOwnerGrant?(opts: { label?: string; expiresInMs?: number | null; uses?: number }): Promise<{ encoded: string; grant: OwnerGrantBundle }>;
	/** CadreNode.withdrawOwnerGrant / listOwnerGrants, for replacing the previous backup's grant. */
	withdrawOwnerGrant?(key: string): Promise<boolean>;
	listOwnerGrants?(): Promise<OwnerGrantStatus[]>;
	/** EdgeNode.exportOwnerKey: the kit's text form, plain or locked. */
	exportOwnerKeyText?(opts: { label?: string; passphrase?: string }): Promise<string>;
	/** EdgeNode.joinCadre, with a decoded grant (decodeOwnerGrant). */
	joinCadre?(credential: OwnerGrantBundle, opts?: { relayAddrs?: string[]; signal?: AbortSignal; onProgress?: (p: unknown) => void }): Promise<JoinCadreResult>;
	/** Optional: the machine's identity key (protobuf, base64), for the opt-in device layer. Never log. */
	exportIdentityKey?(): Promise<string | null>;
}
```

`listOwnerGrants` and `withdrawOwnerGrant` are `CadreNode` methods; `edgeNodeHost` can call them on
`edge.node`. The rest are `EdgeNode` methods.

### New model: `client.backup`

```ts
interface MemberBackupModel {
	/** Make a backup. Mints a fresh backup grant, and withdraws the previous backup's grant after the new one is minted. */
	create(opts: {
		passphrase: string;
		label?: string;                  // goes on the grant, and so on the owner key a restore seats
		include?: { ownerKey?: boolean; strands?: boolean; deviceIdentity?: boolean; preferences?: boolean };
	}): Promise<CadreResult<{ text: string; summary: MemberBackupSummary; fitsQr: boolean }>>;

	/** Unseal and describe a backup without acting on it: for the restore confirmation. */
	inspect(text: string, passphrase: string): Promise<CadreResult<MemberBackupSummary>>;

	/** Restore through the cadre. See Restore through the cadre. */
	restore(text: string, passphrase: string, opts?: { signal?: AbortSignal; onProgress?: (p: RestoreProgress) => void }): Promise<CadreResult<RestoreOutcome>>;

	/** Freshness of this device's last backup, as above. */
	status(): Promise<CadreResult<MemberBackupStatus>>;
}

type MemberBackupSummary = {
	createdAt: number; createdBy: string; partyId: string;
	machines: { peerId: string; name?: string; addrs: string[] }[];
	strands: { strandId: string; sAppId?: string; type: 'o' | 'c' }[];
	hasOwnerKey: boolean; hasDeviceIdentity: boolean;
};
type MemberBackupStatus = { upToDate: boolean; reasons: { code: string; detail?: string }[]; lastCreatedAt: number | null };
type RestoreOutcome = {
	path: 'cadre';                           // the only path implemented
	partyId: string;
	asOwner: boolean;
	answeredBy: string;                      // the member machine that admitted the device
	strands: { strandId: string; sAppId?: string; present: boolean }[];
	lostMachine: string;                     // createdBy.peerId: offer to remove it
};
```

New `CadreErrorKind` values (or reasons under existing kinds, matching `result.ts`):
- `backup-invalid`, with reasons `not-a-backup`, `wrong-passphrase`, `cost-too-high`, `version-unsupported`, `damaged`;
- `restore-unreachable`: no machine the grant names answered;
- `restore-refused`, with the grant's rejection code (`grant-spent`, `party-mismatch`, …);
- `not-supported`: the host lacks `createOwnerGrant` or `joinCadre`.

### Fix: `cadre.exportOwnerKey()` returns the kit's format

Today it returns the raw private key from the owner slot (`readOwnerPrivateKey` in `client.ts`),
which cadre-core's `importOwnerKey` and cadre-cli's `owner-key import` do not read. Change it to
return `host.exportOwnerKeyText()` (the `sereus-owner-key:1.` / `sereus-owner-key-locked:1.` text)
when the host has it, accepting `{ label?, passphrase? }`. Keep the raw value only behind the
existing `host.exportOwnerKey` override, for apps that keep the key their own way. (Health hit this
and switched to the kit's export; draft `ser/health/tmp/issue-cadre-client-owner-key-export-format.md`.)

## Creating a backup

1. Refuse with `not-supported` unless `host.createOwnerGrant` exists and the device is an owner (`host.node.ownerEnrolled()`).
2. Read every field per [Where each field comes from](#where-each-field-comes-from), with the same timeouts `client.ts` uses for control reads. A read that times out leaves its layer partial and the summary says so; it never fails the backup.
3. Warn, but still create, when `party.machines` has no `alwaysOn` machine other than this device: the backup cannot restore anything until the party has one ("Add a machine that stays on, or this backup cannot bring you back").
4. Mint the grant: `createOwnerGrant({ label, expiresInMs: null, uses: 1 })`.
5. Seal and encode the payload.
6. Only after the text exists, withdraw the previous backup's grant (`lastBackup.ownerGrantKey`), so a failure midway never leaves the person without a live grant. Then write the new `lastBackup` summary.
7. Return the text. The app saves it: download, share sheet, or storage it chooses.

**Automatic refresh.** When `status()` reports an urgent reason (`machines-changed`, `grant-spent`),
the app prompts for a new backup. An app that has somewhere to keep files (a user-chosen folder,
the platform's document storage) may re-create the backup itself under a passphrase it already
holds. cadre-client never stores the passphrase.

## Restore through the cadre

On a fresh install, before the app founds anything, or from a recovery screen:

1. `inspect` the text: unseal, check `format` and `version`, and show the summary (which party,
   which machines it will try, which strands it expects, and when it was made).
2. Refuse with `not-supported` unless `host.joinCadre` exists, and with `backup-invalid` /
   `no-grant` when `credentials.ownerGrant` is absent.
3. If the node already runs in `party.partyId` and is a member there, return the outcome with
   nothing done. If it is an owner there, also nothing; the device was never lost.
4. Decode the grant with `decodeOwnerGrant` (cadre-core).
5. Call `host.joinCadre(bundle, { relayAddrs: party.relays, signal, onProgress })`. This is
   `EdgeNode.joinCadre`: it moves the device from whatever party it founded on first start into the
   backup's party, redeems the grant and the self-invitation, and wires the owner key
   (`JoinCadreResult.asOwner`). Map its errors to `restore-unreachable` and `restore-refused`.
6. Wait for the control database to hold the backup's strands: poll `queryStrands()` and
   `queryJoinedStrands()` for the ids in `strands[]`, every 2 s for up to 120 s. Report each as
   `present` or not. A strand not present after the wait is reported, not treated as a failure.
7. Return the outcome. The app reopens its strand by `sAppId` from the outcome instead of founding a
   new one, then offers:
   - **Remove the lost machine** (`cadre.removeMachine(outcome.lostMachine)`), unless the person
     says the old device still exists.
   - **Make a new backup.** The grant just used is spent (one use), so the file that restored the
     device can no longer restore anything.

**Addresses come from the grant.** `joinCadre` dials the member addresses inside the grant bundle
(fixed when it was minted), not `party.machines`. That is why a new backup mints a new grant, and
why `machines-changed` is urgent. `party.machines` is shown to the person so they know which
machine has to be on.

**Device identity (opt-in).** When the file holds `device.identityKey` and the person chooses it,
the app writes that key into the key store's identity slot (`DEFAULT_IDENTITY_KEY_ID`) **before the
node first starts**, so the device comes back with the lost machine's peer id and its existing
bindings. This happens in the host or app, before `createCadreClient` has a node; cadre-client
only returns the key from `inspect` when asked. When used, skip "remove the lost machine": it is
this device.

## No surviving machine

When `restore` fails with `restore-unreachable`, the app tells the person that no machine of their
cadre answered, names the machines it tried, and offers:

1. **Try again later** (a cadron may be off or moving), or with a relay.
2. **Start over:** a new cadre, the app's own data export where it has one, and asking the other
   parties of shared strands for new invitations. The person then returns to those strands as a new
   member; the old member stays in each strand until a manager removes it.

The file is not discarded: its strand layer is what a future cadre-core path would use.

## Forward compatibility

Restoring the same member with no surviving machine needs cadre-core changes, which this spec does
not make or depend on:

- **Adopt a membership into a fresh cadre as a returning member**, not as founder. Today the
  nearest public calls are `publishStrand(id, type, readSecret)` and
  `ensureStrandPartyKey(id, key)`, but `publishStrand` records the publishing machine as the
  strand's founder (`Strand.FounderPeerId`), which is wrong for a joined strand and doubtful for a
  founded one.
- **Seed a strand node with addresses** from outside formation (the `strands[].addrs` above), since
  a fresh member has no sibling, formation result or saved network state to find the cohort with.
- **Confirm the joiner's first-sync gate holds a blank returning member back from writing** until it
  has synced.

With those, a restore could create a new cadre, adopt each strand from `strands[]`, seed its
addresses, and let admission by the membership key (an existing path) and replication do the rest.
`key-replaced` would then matter: a key replaced after the backup no longer matches the strand's
`Member` row.

## Security

- **The file makes its holder an owner** (through the grant) and holds every strand's membership
  key. Say so in the UI, require a passphrase, and enforce a minimum length.
- **One live backup grant at a time.** Each new backup withdraws the previous one's grant.
- **After a restore,** the grant is spent and the lost machine should be removed. Removing it also
  replaces the party's membership keys (cadre-core does this on `removeMachine`), which retires the
  keys in any older backup file.
- **A suspected stolen file or device:** remove the machine, make a new backup (withdrawing the old
  grant), and remove any owner key the thief could have seated (`listOwnerGrants()` shows
  redemptions).
- **Device identity is opt-in, with a warning.** If the "lost" device still exists, two devices
  share a peer id and collide.
- **Never log** the payload, the passphrase, the grant, or any key. Zero passphrase buffers after
  use where the platform allows.

## UI guidance

- **Backup:** one action, "Back up my membership". Ask for the passphrase twice, show what is
  included, warn when there is no always-on machine, then save the file.
- **Status:** the `backupStatus` store's reasons, worded for people: "A machine was added since your
  last backup".
- **Restore:** on first start, beside "Start new" and "Join", offer "Restore from a backup". Show the
  summary from `inspect`, then progress from `onProgress`, then the outcome with "Remove the lost
  machine" and "Make a new backup".

## Tests

- **Codec:**
  - round trip
  - wrong passphrase and a tampered byte both give `wrong-passphrase`
  - `cost-too-high` is refused before any derivation
  - an unknown `version`
  - unknown fields ignored
  - cadre-core's decoders refuse the new prefix, and cadre-client refuses theirs
- **Create:**
  - with a fake host: fields filled from the named sources
  - the previous grant withdrawn only after the new text exists
  - a partial read gives a partial summary
- **Status:** each reason code from a constructed `lastBackup` and live state.
- **Restore (fake host):**
  - already a member
  - `joinCadre` throws each error
  - strands present or absent after the wait
- **Integration (`packages/integration-tests`, real nodes):** a phone node plus a cadron in one
  party, with a closed strand formed with a second party.
  1. Make a backup.
  2. Wipe the phone's storage and key store.
  3. Restore on a fresh phone node.
  4. Assert:
     - `queryStrandPartyKey(strandId)` equals the value before the wipe
     - the strand's `Member` rows are unchanged
     - the restored phone reads rows written before the wipe, and a write from it reaches the second party
- **Integration, no surviving machine:** stop the cadron as well. `restore` fails with
  `restore-unreachable` naming its address.

## Open questions

1. Should a backup made on a device that is not an owner (a member only) be allowed, holding the
   strand layer and no grant? It could not restore through the cadre.
2. Should cadre-core's text decoders learn the `sereus-member-backup:1.` prefix, so a backup pasted
   into an owner-key or invitation field is refused by name? (That would be a small upstream change.)
3. Should `restore` also accept a bare `sereus-owner-grant:1.` text (no file), since that is what ERP's
   CLI produces today?

## Implementation notes

- **Where:** worktree `ser/sereus-cadre-client`, branch `docs/cadre-client-member-backup`, based on
  `origin/master` `ae3de952`. Rebase onto current master before starting. The cadre-core calls
  named here were checked at that commit.
- **Repository rules:** read the repository's `AGENTS.md` first. Among them:
  - yarn
  - tabs
  - lowercase SQL keywords (as in `select sAppId from Strand.Header`)
  - no backwards compatibility yet
  - small single-purpose functions
  - no hand-rolled parsers
  - update existing docs rather than adding summaries
- **Files likely to change:**
  - `src/sereus/host.ts` (host members)
  - `src/sereus/edge-host.ts` (supplying them)
  - `src/sereus/client.ts` (the `exportOwnerKey` fix, wiring)
  - a new `src/sereus/member-backup.ts` (codec, create, restore, status)
  - `src/model.ts` and `src/result.ts` (types, error kinds)
  - `src/index.ts`
  - `ADOPTING.md` (a checklist line), `README.md` (replace "Planned, not built" once built)
  - `docs/cadre/cadre-client.md` (the repository-level description)
- **Dependencies:** add `@noble/ciphers` and `@noble/hashes` to cadre-client, at the ranges
  cadre-core uses.
- **Sibling repositories** (`../optimystic`, `../quereus`) are linked through the root
  `resolutions`. They are read-only: never build or install into them. If the stale-build guard
  blocks tests, follow `docs/testing.md`.
- **Related draft, not filed:** `ser/health/tmp/issue-cadre-client-owner-key-export-format.md`
  (the `exportOwnerKey` fix above supersedes it).

## References

- `docs/cadre/owner-keys.md`: owner key export and import, owner grants, backup grants, joining with a grant
- `docs/cadre/apps.md`: `EdgeNode.joinCadre`, moving an app's node into another party
- `docs/strands/keys.md`: read secret and membership key, where each is stored, key replacement
- `docs/strands/admission.md`: what a closed strand's machines serve
- `docs/strands/membership.md`: the membership tables
- `docs/cadre/cadre-client.md`: the client's model
