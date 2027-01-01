# Cadre formation

Design, not built. Nothing here is implemented yet; when a part is built, its description moves to
the package's documentation and leaves this file.

An implementation spec for `@serfab/cadre-client`: every way sereus puts a machine into a cadre,
both the side that adds and the side that joins, in the client's terms. It is written for whoever
implements it. Each cadre-core call it names is public in `@serfab/cadre-core` as of sereus
`ae3de952` unless this document says otherwise.

The protocols themselves are described in [Adding and removing machines](../cadre/membership.md),
[Owner keys](../cadre/owner-keys.md) and [Several apps in one cadre](../cadre/apps.md).
This spec does not restate them; it says which of them the client wraps, how, and what it adds.

## Scope

**In scope:** founding a cadre on first launch, and every way a machine joins one:

- claim by node code;
- seed by address, and seed alone;
- cadre invitation, open or targeted;
- join request, across devices or between apps on one device;
- recommendation;
- owner grant;
- adding an owner key;
- renting a provider node.

In each case, the after-effects on the joining app (moving its strands, dissolving the party it left)
and the states a screen must show (joining, joined, removed, unfinished).

**Out of scope here:**

- **Recovery from a backup file.** That is [cadre-client-member-backup.md](cadre-client-member-backup.md), which builds on the
  join and owner-grant calls defined here.
- **Strand formation** (open invitations, `formStrand`, `requestJoin`, approval keys). A strand joins
  parties, not machines; it is a separate spec.
- **A node that holds no strand blocks** (`roles.strandCohortMember: false`). A build-time role, set
  where the app builds its node, not a client call.
- **The Sereus folder** ([cadre-client-shared-folder.md](cadre-client-shared-folder.md)): where a new app finds the person's
  cadre, its cadrons and a hosting invitation. It feeds the flows here and changes none of them.

## Background and decisions

- **Every flow delivers three things** ([The cold start problem](../cadre/membership.md#the-cold-start-problem)):
  a `CadrePeer` row someone entitled wrote, an owner key the new machine trusts that arrives out of
  band, and an address at which one side reaches the other. The client's job in each flow is to say
  which of the three is missing when it fails.
- **An app's key becomes a cadre owner key; a machine invitation is for machines that write
  nothing for the party.** See [Owners, managers and hosting](#owners-managers-and-hosting). Cadre
  invitations are for cadrons, servers and client nodes; an app joins with an owner grant. `join`
  takes both, and says which the app got.
- **Which flow fits is decided by who can be dialed** ([Choosing a flow](../cadre/membership.md#choosing-a-flow)).
  A phone can be dialed by nobody, so a cadre whose only members are phones adds its first always-on
  machine by claim, and everything after that by invitation.
- **The client already covers the owner adding always-on machines:** `inspectNodeCode`, `claimNode`,
  `connectNode`, `createSeed`, `planRemoval`, `removeMachine`, `actionProgressStore`. What is missing
  is the joining side of each flow, cadre invitations and owner grants on either side, and the owner
  key list. Health and chat both call cadre-core directly for these today
  (`WORKAROUND(cadre-client: device invitations)` in health), each with its own error mapping and
  progress words, which is the duplication the client exists to remove.
- **Decisions (2026-12):**
  - Wrap only what cadre-core already does; no cadre-core change is part of this work.
  - Both sides of every flow, on every platform the edge node runs (React Native, web, NativeScript).
  - One `join` entry for every credential a joining device holds, recognised by its prefix.
  - The host interface grows by optional members, so an app with its own host adds what it can and
    the client answers `not-supported` for the rest.
  - The new host members defined here are the ones member backup uses; that spec cites this one.

## Owners, managers and hosting

Three separate things decide what happens to a strand. The client keeps them apart in its names and
in what it tells the person.

| Layer | Recorded in | Decided by | Key |
|---|---|---|---|
| Who belongs to a strand and who administers it | The strand's own database (`Member`, `Manager`, `Invite`) | The strand's **managers** | The party's membership key for that strand (`StrandPartyKey`) |
| That the party takes part in a strand | The party's control database (`Strand`, `JoinedStrand`, `StrandPartyKey`) | The cadre's **owner keys** | An owner key, held by the person |
| Which of the party's machines run it | Each node's own settings (`nodeClass`, `strandFilter`) | Each machine | None |

- **"Owner" in cadre-client always means a cadre owner key.** A strand never sees one; it sees the
  party's membership key and its machines' peer ids. A strand's administrator is a **manager**
  ([Closed-strand membership](../strands/membership.md)), and this spec does not touch that
  layer.
- **Hosting needs no key.** A cadron runs every strand its party's control database names, whichever
  app founded or joined it ([Strand filtering](../cadre/node.md#strand-filtering)). A cadron
  serves an app's strands once they are recorded in the cadron's party.
- **An app needs an owner key for its ordinary work, not for hosting.** Founding a strand, joining a
  closed strand, recording a join for the whole party, leaving a strand and minting a formation
  invitation all write owner-signed control rows
  ([What the publish writes](../strands/lifecycle.md#what-the-publish-writes),
  [Party keys](../strands/keys.md)). A machine-only member syncs and serves, and cannot do
  any of these. So every app that founds or joins strands has its key made an owner key of the
  cadre, by an owner grant.

### What joining another cadre moves

When app B joins the cadre that app A holds, no strand data moves. What moves is B's records of
taking part: its `Strand` and `JoinedStrand` rows and their membership keys, copied from B's control
database into A's, and B's extension rows
([Moving the app's strands](../cadre/apps.md#moving-the-apps-strands)). B's node keeps its
peer id and each strand keeps the same membership key, so the strands' other members see no change.
A's cadrons see the new rows and start serving those strands. B's own one-node cadre is then empty,
and the app deletes it ([Dissolving the party it left](../cadre/apps.md#dissolving-the-party-it-left)).

cadre-core calls this a strand move. Copying these rows needs an owner key in A, which is why an app
that already holds strands cannot join with a machine invitation.

## The flows

| Flow | cadre-core | Adding side (client) | Joining side (client) |
|---|---|---|---|
| Found a cadre | `EdgeNode.start` with a new party (owner genesis) | — | [First launch](#first-launch): new |
| Claim | `decodeNodeClaimPayload`, `claimNode` | **Built:** `inspectNodeCode`, `claimNode` | Not a client: cadre-host, provider container, `cadre init` |
| Seed by address | `addDrone`, `deliverSeed` | **Built:** `connectNode` | Not a client: `cadre start --listen-for-seeds` |
| Seed alone | `addDrone`, `encodeSeed` | **Built:** `createSeed` | Not a client: `cadre start --seed` |
| Open invitation | `createCadreInvitation()`, `EdgeNode.joinCadre` | [Cadre invitations](#cadre-invitations) | [Joining](#joining) |
| Join request, across devices | `encodeCadreJoinRequest`, `createOwnerGrant` | [Answering a join request](#answering-a-join-request) | [Showing a join request](#showing-a-join-request), then [Joining](#joining) |
| Join request, one device | the same, carried by link | **Built:** `app-link` transport; [answer](#answering-a-join-request) | **Built:** `LinkRequestStore`; then [Joining](#joining) |
| Recommendation | `AppRecommendationStore` | **Built:** `app-link` | **Built:** `app-link` |
| Owner grant (join as owner) | `createOwnerGrant`, `EdgeNode.joinCadre` | [Owner grants](#owner-grants) | [Joining](#joining) |
| Owner grant (member becomes owner) | `EdgeNode.redeemOwnerGrant` | [Owner grants](#owner-grants) | [Becoming an owner](#becoming-an-owner) |
| Add an owner key | `addOwner`, `importOwnerKey` | [Owner keys](#owner-keys) | [Owner keys](#owner-keys): import |
| Rent a provider node | `rentNode` | [Renting a node](#renting-a-node) | Not a client: a provider container |
| Server by invitation | `cadre-host join --invitation`, `cadre start --invitation` | [Cadre invitations](#cadre-invitations) | Not a client |

**Not exposed: a phone receiving a seed** (`addPhoneWithRelay`). The receiver must pin the owner key
by hand, and a cadre invitation does the same job with neither of those steps ([Adding a machine by seed](../cadre/membership.md#adding-a-machine-by-seed)).

## Credential text

A person pastes or scans text, and one field on a joining screen takes any credential. The client
recognises every Sereus text by its prefix and says what it is before anything acts on it.

| Prefix | Kind | Where it goes |
|---|---|---|
| `sereus-invite:1.` | `cadre-invitation` | `join` |
| `sereus-owner-grant:1.` | `owner-grant` | `join`, or `owners.redeemGrant` on a member |
| `sereus-join-request:1.` | `join-request` | `joinRequests.answer` on an owner device |
| `sereus-join:1.` | `node-code` | `cadre.claimNode` (existing) |
| `sereus-owner-key:1.`, `sereus-owner-key-locked:1.` | `owner-key` | `owners.importKey` |
| `sereus-member-backup:1.` | `member-backup` | `backup.restore` ([cadre-client-member-backup.md](cadre-client-member-backup.md)) |
| `sereus-join-response:1.` | `join-response` | `LinkRequestStore.take` (existing) |

### `inspectCredential(text)`

A client method, `client.inspectCredential(text)`, because the preview needs this device's identity,
party and machine names; it works with no node running. The decoders are cadre-core's.
Returns `CadreResult<CredentialPreview>`:

```ts
type CredentialPreview =
	| { kind: 'cadre-invitation'; partyId: string; targeted: string | null; expiresAt: number; members: MachineWords[]; thisDevice: boolean; sameParty: boolean }
	| { kind: 'owner-grant'; partyId: string; label?: string; expiresAt: number | null; members: MachineWords[]; sameParty: boolean }
	| { kind: 'join-request'; peerId: string; peerCode: string; appName?: string; hasReply: boolean }
	| { kind: 'owner-key'; locked: boolean }
	| { kind: 'node-code' | 'member-backup' | 'join-response' };   // named so a screen can send the person to the right place
```

- `targeted`: the peer id the invitation names, or null for an open one. `thisDevice`: it names this
  device's identity (`EdgeNode.identityPeerId()`), so a screen can refuse an invitation made for
  another app before anything stops.
- `members`: each named machine with the words the cadre screen uses (its name from the person's
  preferences, host name, short peer id, presence when this device is in that party).
- `sameParty`: the credential is for the party this device is in now.
- A text that is no Sereus credential fails `invalid-credential` / `not-a-credential`; one from a
  newer build, `newer-version`; a recognised prefix that does not decode, `damaged`; an expired one,
  `expired`.

**Finding a credential inside a link or a message.** The web app finds a code pasted inside an email
or a link. Every credential is a `sereus-<name>:<version>.` prefix and a base64url body, so after one
round of percent-decoding the client takes the prefix and the base64url run after it
(`findCredential`). That finds one in a link's path or query and in a sentence without parsing the
URL, which React Native's `URL` does only in part. A node code's body may also hold `.` and `~`, so
it is found by `nodeCodeFromUrl`, as today.

## First launch

A fresh install has no saved start (`EdgeNode.loadSavedStart()` is undefined) and must ask before it
starts a node: a new cadre, or join one the person already has. A node founded first and then moved
out of its party leaves a party to dissolve, which the React Native reference app avoids by asking
first ([Joining an existing cadre](../platforms/reference-apps.md#joining-an-existing-cadre)).

- **`client.join.firstLaunch()`** returns `{ needsChoice: boolean; identityPeerId: string }`.
  `needsChoice` is true when there is no saved start. An app that another app recommended reads the
  hint from app-link's `AppRecommendationStore`, as today
  ([Recommending another app](../cadre/apps.md#recommending-another-app)).
  The Sereus folder adds the person's cadre, with a hosting invitation when an owner app left
  one ([Joining the person's cadre](cadre-client-shared-folder.md#joining-the-persons-cadre)).
- **"New"** is the app's own `edge.start` with a new party id; the client does not choose party ids.
- **"Join"** shows the join request and the credential field with no node running. `joinCadre` works
  from a stopped edge node, and `identityPeerId()` needs none.

The client exposes this as a function, not a store: the answer is read once, before the app has a
client worth subscribing to. `createCadreClient` accepts a host whose `node.node` is null, so the
same client serves the join screen.

## Cadre invitations

The issuing side, on an owner device, for adding a machine that is not an app: a server joining by
`cadre-host join --invitation` or `cadre start --invitation`, a provider container, a client node.
An app joining is offered an [owner grant](#owner-grants) instead. New model `client.cadreInvites`:

```ts
interface CadreInvitesModel {
	/** Before minting: where a device could redeem one if this device were gone. */
	reach(): Promise<CadreResult<InviteReach>>;
	create(opts?: { peerId?: string; expiresInMs?: number; uses?: number }): Promise<CadreResult<IssuedInvite>>;
	list(): Promise<CadreResult<IssuedInviteStatus[]>>;
	withdraw(key: string): Promise<CadreResult<boolean>>;
	/** The same words `invitations.describe` gives a strand invitation: machines, addresses, expiry, QR size. */
	describe(text: string): Promise<CadreResult<InvitationText>>;
}
type InviteReach = 'anywhere' | 'local-network' | 'issuer-only';
type IssuedInvite = { text: string; key: string; reach: InviteReach; targeted: string | null; expiresAt: number };
type IssuedInviteStatus = { key: string; targeted: string | null; expiresAt: number; state: 'live' | 'withdrawn' | 'expired' | 'used'; usesRecorded: number; uses: number };
```

- **Open by default.** `create()` with no `peerId` mints an invitation any machine may redeem:
  one use, cadre-core's 24-hour default (`CADRE_INVITATION_DEFAULT_TTL_MS`). The screen does not ask
  for a peer id, because a new server or container usually has none to show yet. `peerId` is there
  for a caller that knows the machine; cadre-core supports it already.
- **Calls:** `CadreNode.invitationReach`, `createCadreInvitation`, `listCadreInvitations`,
  `withdrawCadreInvitation`. `state` is derived from `CadreInviteStatus` (`live`, `withdrawn`,
  `usesRecorded`) and the row's expiry and use count.
- **Refusals:** `not-supported` / `not-an-owner` without an enrolled owner key (cadre-core refuses to
  mint with an empty anchor too).
- **Reach in words.** `issuer-only` is the warning the person needs most: the new device can join
  only while this one is reachable, which for a phone means never once it is closed. The screen
  offers to add a cadron instead, as `readiness` does with `no-cadron` for strand invitations.
- **The member list is cadre-core's order for now.** The bundle's `members` are unsigned dial hints
  ([The bundle](../cadre/membership.md#the-bundle)), so the client could reorder and trim them with
  the person's cadron preferences (`planBootstrap`), as it does for strand invitations. Not built:
  cadre-core already puts the most reachable machine first. Revisit when a person's preferred
  cadron is left out of an invitation, or when `createCadreInvitation` takes a list or a policy.
- **No progress record.** cadre-core keeps no action for an invitation's redemption on the issuing
  side. The new machine appears in `cadreStore` when its row replicates, so the issuing screen
  watches the machine list for a new peer id (the targeted one when there is one).

## Join requests

A new app asks an owner app to let it in: it shows or sends a join request, and the owner app, with
the person's confirmation, answers with an owner grant for it. `app-link` already carries the request
and the answer between two apps on one phone by link; this adds the request carried between two
devices by QR code or paste, and makes the answer an owner grant in both cases.

**Why a grant, not a machine invitation.** Every request comes from an app, and an app's key must
be an owner key of the cadre (see [Owners, managers and hosting](#owners-managers-and-hosting)). A machine invitation would admit it
unable to found or join a strand. This settles ticket `decide-app-link-join-carries-ownership` for
apps that use cadre-client.

New model `client.joinRequests`.

### Showing a join request

```ts
/** On the joining device: the request text and the words to compare. Needs no running node. */
create(opts: { appName: string }): Promise<CadreResult<{ text: string; peerCode: string }>>;
```

`encodeCadreJoinRequest({ v: 1, peerId: await edge.identityPeerId(), appName })`, with no `reply`
(a reply is only for a request opened as a link, which `LinkRequestStore.begin` adds). `peerCode` is
`shortPeerId` of the peer id; both screens show it so the person checks the owner device read this
device's request.

### Answering a join request

```ts
/** On the owner device: read it, then answer with an owner grant. */
read(text: string): Promise<CadreResult<{ peerId: string; peerCode: string; appName?: string; alreadyMember: boolean }>>;
answer(text: string): Promise<CadreResult<IssuedGrant>>;
```

- `read` decodes with `decodeCadreJoinRequest`, and `alreadyMember` checks the peer id against the
  machine list, so the screen says "already one of your machines" rather than minting.
- `answer` is `owners.createGrant({ uses: 1, label: appName })` with cadre-core's 15-minute default.
  It refuses `this-device` for its own request (a device that both asks and answers,
  [How B finds an owner app](../cadre/apps.md#how-b-finds-an-owner-app)).
- **By link,** the app-link screen calls the same `answer` and builds the response link from it, so
  minting is in one place. The join response (`sereus-join-response:1.`, cadre-client's own
  `join-response.ts`) gains a `grant` variant beside `invitation` and the refusals; the joining app's
  `LinkRequestStore.take` returns it and `join` redeems it.
- **Across devices,** the owner device shows the grant's text as a QR code to scan on the new device.

**The grant names no device.** An owner grant seats whoever redeems it first, unlike the targeted
invitation it replaces. The answer is single-use and lasts 15 minutes, it is minted only after the
person confirms in the owner app, and the app sees the redemption in `listGrants`. The risk that an
app impersonating B's reply scheme takes the answer
([Limits](../cadre/apps.md#limits-and-accepted-tradeoffs)) is larger with a grant than with
a targeted invitation: such an app becomes an owner. The person's confirmation names the requesting
app and its peer code, which the person compares with what B shows.

The request is not secret and its `appName` is unverified; the screen shows the name as the request
states it ("calls itself Chat") beside the peer code.

**The join is between machines.** Each app runs its own node, so the requesting app's node is the
machine that joins. `appName` is only a label that helps the person recognise the request, and the
client keeps no record of it: the new machine appears in the machine list by its own name and peer
id, and the grant appears in `owners.listGrants` as redeemed.

## Joining

The joining side, for every credential. New model `client.join`:

```ts
interface JoinModel {
	/** Join the cadre a credential names: a cadre invitation, an owner grant, or text holding one. */
	join(credential: string, opts?: { signal?: AbortSignal; relayAddrs?: string[] }): Promise<CadreResult<JoinOutcome>>;
	/** The running join's progress, for the joining screen. */
	readonly progress: Readable<JoinProgress>;
	/** A strand or extension move this device has not finished; null when none. */
	pendingMove(): Promise<CadreResult<PendingMove | null>>;
	finishMove(): Promise<CadreResult<MoveOutcome>>;
	/** Delete the party this app founded and left, once nothing waits in it. */
	dissolveFormer(opts?: { discard?: readonly string[] }): Promise<CadreResult<void>>;
}
type JoinOutcome = {
	partyId: string; asOwner: boolean; ownerWired: boolean; answeredBy: string;
	formerPartyId?: string; move?: MoveOutcome;
	/** What the app does next, in order: finish the move, then dissolve the former party. */
	next: ('finish-move' | 'dissolve-former' | 'wire-owner-later' | 'needs-ownership')[];
};
```

### Calls

`join` decodes with `decodeCadreInvitation` or `decodeOwnerGrant` (through `inspectCredential`),
then calls `EdgeNode.joinCadre(bundle, { signal, relayAddrs, onProgress })`. The edge node does the
stop, the start in the other party, the redemption with `waitForMember`, the owner wiring, the
strand and extension move, and the rollback ([The switch and its rollback](../cadre/apps.md#the-switch-and-its-rollback)).
The client adds only the checks before, the words during, and the mapping after.

### Checks before anything stops

1. The text is a cadre invitation or an owner grant; anything else is `invalid-credential` with the
   kind named, so a node code pasted here is sent to the claim screen.
2. A targeted invitation names this device's identity; otherwise `invalid-credential` /
   `other-device`. cadre-core would refuse it at the member after stopping the app's node; this
   refuses it with nothing stopped.
3. A credential for the party this device already runs in: an owner grant goes to
   [Becoming an owner](#becoming-an-owner); an invitation returns at once with the outcome of
   being a member.
4. Expired by this device's clock: `invalid-credential` / `expired`.

### Progress

`progress` is a store (the same contract as the others), the edge node's
`EdgeJoinProgress` and status put in the screen's terms:

| State | From | What to tell the person |
|---|---|---|
| `starting` | `status.state` `joining`, before the first pass | Connecting to your cadre. |
| `redeeming` | `{ state: 'redeeming', pass }` | Asking one of your machines. |
| `waiting` | `{ state: 'waiting', reason: 'no-member-answered', retryAtMs }` | Waiting for one of your machines that stays on; trying again at a time. |
| `waiting` | `{ state: 'waiting', reason: 'member-not-ready' }` | One of your machines answered and is not ready yet. |
| `admitted` | `{ state: 'admitted', asOwner }` | Joined; this app can (or cannot yet) add strands to your cadre. |
| `moving` | `{ state: 'moving-strands' }` | Adding this app's strands to your cadre. No data is copied. |
| `done` / `failed` | the call's result | — |

Each `waiting` carries `machines`: the addresses tried and what each did (`outcomes`), named the way
the cadre screen names a machine, so "home server did not answer" can be said. Only `starting`,
`redeeming` and `waiting` can be cancelled; `signal` cancels, and the app returns to the party it
left.

### Errors

| cadre-core | `kind` / `reason` |
|---|---|
| `CadreInviteRejectedError` / `OwnerGrantRejectedError`, final code | `join-refused` / the code: `invite-spent`, `grant-spent`, `invite-invalid`, `grant-invalid`, `party-mismatch` |
| `CadreInviteUnreachableError` / `OwnerGrantUnreachableError` | `join-unreachable`, with the machines tried |
| `OwnerGrantReplyInvalidError` | `join-refused` / `reply-invalid` (the answering machine is not a member) |
| `StrandsNeedOwnerJoinError` | `needs-owner-grant`: this app's own cadre records strands, and recording them in yours needs an owner key |
| aborted by `signal` | `join-cancelled` |
| the start or stop failed | `unavailable` |

**Retryable codes never end the join.** On `issuer-unknown`, `busy`, `conflict`, `internal` and
`control-data-unreachable` (`OWNER_GRANT_REJECTION_RETRYABLE` and its invitation counterpart),
cadre-core tries the next machine, then the next pass, and the screen shows `waiting` /
`member-not-ready` with the code in that machine's outcome. The wait ends only at a final code, at
cancellation, or at the credential's expiry, which cadre-core reports as `invite-spent` or
`grant-spent`. The client maps a `*-spent` to `invalid-credential` / `expired` when the
credential's expiry has passed by this device's clock, the test cadre-core applied, so the screen
says the same thing as check 4.

**A join by machine invitation succeeds with `asOwner: false`,** and the outcome's `next` then
includes `needs-ownership`: the app can show and replicate the cadre, and cannot found or join a
strand until an owner grant makes it an owner ([Becoming an owner](#becoming-an-owner)).

`needs-owner-grant` is not a failure to hide: the screen asks the person to make an owner grant on
the owner device instead of an invitation, and says why.

### After the join

The outcome says what is left, and the screen offers each step:

- **`finish-move`**: a move that did not finish (the owner key not wired within 60 seconds, a
  strand refused). `pendingMove()` gives the counts; `finishMove()` retries
  (`EdgeNode.finishStrandMove`). Every start retries by itself too.
- **`dissolve-former`**: delete the party the app founded and left (`dissolveFormerParty`).
  `StrandMovePendingError` maps to `move-pending`. `FormerPartyNotEmptyError` maps to
  `former-not-empty` and carries the strands, pending joins and extensions the joined party lacks,
  so the screen asks whether to discard them (`opts.discard`) or keep the old party.
- **`wire-owner-later`**: joined with a grant and the key's `OwnerKey` row has not arrived; the next
  start wires it. The screen says the device is a member for now.

## Becoming an owner

A device already a member of the party, given an owner grant: `client.owners.redeemGrant(text)`,
over `EdgeNode.redeemOwnerGrant(text)` (the local path, [Redeeming](../cadre/owner-keys.md#redeeming)).
Nothing stops or moves.

- `alone` maps to `owner-refused` / `alone`: connect to another of the party's machines first.
- `grant-spent`, `conflict` (retryable), and the issuer unknown map as in [Errors](#errors).
- `alreadyOwner` is a success with nothing spent.

`join` sends an owner grant for the current party here (check 3 above), so the joining screen's one
field handles it too.

## Owner grants

The issuing side. In `client.owners`:

```ts
createGrant(opts?: { label?: string; expiresInMs?: number | null; uses?: number; backup?: boolean }): Promise<CadreResult<IssuedGrant>>;
listGrants(): Promise<CadreResult<IssuedGrantStatus[]>>;
withdrawGrant(key: string): Promise<CadreResult<boolean>>;
type IssuedGrant = { text: string; key: string; reach: InviteReach; expiresAt: number | null };
```

- **Calls:** `EdgeNode.createOwnerGrant`, `listOwnerGrants`, `withdrawOwnerGrant`.
- **Defaults are cadre-core's:** 15 minutes, one use. `expiresInMs: null` (a backup grant) is
  refused here unless `opts.backup === true`, so a screen meant for handing a grant to a second phone
  cannot mint one that never expires. Member backup mints its grant through the same call with
  `backup: true`.
- **The screen says what it grants:** whoever holds the text becomes an owner. Show the expiry with a
  countdown, and `reach` as for an invitation.
- **Redemptions are visible** in `listGrants` (cadre-core records them); an unexpected one is the
  person's signal to remove the key it seated ([Owner keys](#owner-keys)).

## Owner keys

`client.owners` also holds the owner-key list, the whole lifecycle in one place:

```ts
list(): Promise<CadreResult<OwnerKeyRow[]>>;
add(publicKey: string, opts?: { label?: string }): Promise<CadreResult<boolean>>;
exportKey(opts?: { label?: string; passphrase?: string }): Promise<CadreResult<string>>;
importKey(text: string, passphrase?: string): Promise<CadreResult<{ wired: boolean }>>;
planRemoval(key: string): Promise<CadreResult<OwnerKeyRemovalPlanWords>>;
remove(key: string, opts?: { revouch?: readonly string[] }): Promise<CadreResult<{ removed: boolean; revouched: number }>>;
type OwnerKeyRow = { key: string; fingerprint: string; label?: string; heldHere: boolean; trusted: boolean; vouchedBy?: string };
```

- **Calls:** `EdgeNode.listOwnerKeys`, `CadreNode.addOwner`, `EdgeNode.exportOwnerKey`,
  `importOwnerKey`, `planOwnerKeyRemoval`, `removeOwner`.
- **`exportKey` replaces `cadre.exportOwnerKey`,** which returns the raw slot value that no importer
  reads. The new one returns the kit's text (`sereus-owner-key:1.` or, with a passphrase,
  `sereus-owner-key-locked:1.`). The raw value stays only behind `CadreHost.exportOwnerKey`, for an
  app that keeps its key its own way. [cadre-client-member-backup.md](cadre-client-member-backup.md) depends on this change.
- **`importKey` reports a locked text** before asking for a passphrase: `inspectCredential` names it
  `owner-key` with `locked: true`, which the phone does by hand today (`isLockedOwnerKeyText`).
- **Refusals** map to `owner-refused` with cadre-core's code as `reason`:
  - `alone` (from `addOwner` and re-vouching);
  - `not-an-owner`, `unknown`, `last-owner`, `self` (from removal);
  - `slot-occupied` (`OwnerKeySlotOccupiedError` on import);
  - `wrong-passphrase`, `cost-too-high` (decoder codes) under `invalid-credential`.
- **`planRemoval` in words:** the dependents to re-vouch, and the live grants the key issued, which
  stop working ("the backup made with this key stops working").

## Renting a node

Renting asks a hosting provider to start a container node for the person and joins it to the cadre.
The provider is a server that speaks cadre-provider's container API
([Provider-hosted nodes](../hosting/provider.md)); cadre-host does not offer that API, and a future
host that does is used the same way. New model `client.rentals`, over cadre-core's `provider/`.

```ts
interface RentalsModel {
	/** Sign in to a provider; the tokens go to the slot the app's platform supplies. */
	signIn(provider: ProviderDescriptor, opts: { openAuthSession: OpenAuthSession }): Promise<CadreResult<'signed-in' | 'cancelled'>>;
	rent(client: ProviderClient, opts?: { signal?: AbortSignal }): Promise<CadreResult<Rental>>;
	/** Resume a rental the app left unfinished: killed mid-flow, or the node code was late. */
	finish(client: ProviderClient, containerId: string): Promise<CadreResult<Rental>>;
	list(): Promise<CadreResult<Rental[]>>;
	readonly progress: RentalProgressView;
}
```

- **Calls:** `rentNode` and `finishRental`, which choose claim or invitation by whether the party has
  a machine a container could dial ([Provider flow](../hosting/provider.md#provider-flow)); the
  provider sign-in (`createPkce`, `authorizationUrl`, `exchangeAuthorizationCode`).
- **Progress** is `RentNodeStep` through the same progress-store contract (`creating`,
  `waiting-for-code`, `claiming`, `inviting`, `done`). The claim path returns `claim.actionId`, so
  `actionProgressStore` follows the new cadron as for `claimNode`.
- **The rental record.** `rent` wraps the provider client so each container is recorded, per party,
  the moment the provider creates it, and marked finished when `rentNode` returns. An app killed
  in between finds the rental in `list()` unfinished and offers `finish`. The record is this device's
  bookkeeping, not control data.
- **Errors:** `RentNodeError` maps to `rent-refused` with its code (`not-an-owner`,
  `node-not-ready`, `container-gone`, `claimed-by-another`, `not-a-rental`); `node-not-ready` is
  retryable through `finish`. A failed invitation join (`RentalFailed`) carries the provider's
  error and `retryable`; the screen offers to delete the container and rent again.
  `ProviderApiError` and `ProviderAuthError` map to `provider-error` with the provider's code.
- **What the platform supplies:** the browser for sign-in (`openAuthSession`) and a secure slot for
  the tokens. Everything else is platform-neutral.
- **Where the account comes from:** the person signs in, or the app imports a `hosting` entry from
  the Sereus folder ([cadre-client-shared-folder.md](cadre-client-shared-folder.md)).
- Optional: an app that offers no provider never calls it, and the host needs nothing new.

## Membership states

`client.join.membership()`, so a screen can tell the person where this device stands; a separate call
from `cadre.status()`, which the machine list reads often, because it reads the saved start and the
pending key rotations. `changes.membership` fires on each change of the edge node's status.

```ts
type Membership =
	| { state: 'founded' }                       // this app's own cadre
	| { state: 'joined'; formerPartyId?: string }
	| { state: 'joining' }
	| { state: 'removed'; partyId: string; by?: string; formerPartyId?: string }
	| { state: 'stopped' };
```

- **From:** `EdgeNodeStatus` and the saved start's `origin`. `removed` comes from the edge node's
  status, which also carries the `CadreRemoval`. The app says so and offers to go back to
  `formerPartyId` or to start again, instead of failing quietly.
- **`unfinishedRemoval`:** `EdgeNode.unfinishedRemoval`, a removal of a former party the last start
  could not finish, for "removing X did not finish; finish it now".
- **`pendingKeyRotations`:** after this device removed a machine, `listPendingPartyKeyRotations()`
  says which closed strands still need the party's membership key replaced, and whether any waits on
  the person.

A device removed while the app was not running does not learn of it on the next start
([The removed machine learns of it](../cadre/removing-machines.md#the-removed-machine-learns-of-it)).
The client reports what cadre-core reports and adds no guess.

## Host

`CadreHost` grows by optional members. `edgeNodeHost` supplies all of them from the `EdgeNode`; an
app with its own host supplies what it can, and the client answers `not-supported` for the rest.

```ts
interface CadreHost {
	// …existing members…
	/** EdgeNode.identityPeerId: readable before any node starts. */
	identityPeerId?(): Promise<string>;
	/** EdgeNode.joinCadre, with a decoded credential. */
	joinCadre?(credential: JoinCredential, opts: JoinCadreOptions): Promise<JoinCadreResult>;
	/** Reads EdgeNode.status (a property) and subscribes with onStatus, for the membership state and the join's progress. */
	status?(): EdgeNodeStatus;
	onStatus?(listener: (s: EdgeNodeStatus) => void): () => void;
	/** EdgeNode.unfinishedRemoval, pendingStrandMove, finishStrandMove, dissolveFormerParty, loadSavedStart. */
	unfinishedRemoval?(): UnfinishedRemoval | null;
	pendingStrandMove?(): Promise<PendingStrandMove | undefined>;
	finishStrandMove?(): Promise<StrandMoveReport | undefined>;
	dissolveFormerParty?(opts?: DissolveFormerPartyOptions): Promise<void>;
	loadSavedStart?(): Promise<SavedStart | undefined>;
	/** EdgeNode's owner-key and owner-grant calls. */
	owners?: Pick<EdgeNode,
		'listOwnerKeys' | 'exportOwnerKey' | 'importOwnerKey' | 'planOwnerKeyRemoval' | 'removeOwner' |
		'createOwnerGrant' | 'listOwnerGrants' | 'withdrawOwnerGrant' | 'redeemOwnerGrant'>;
}
```

- **Cadre invitations, `addOwner`, `invitationReach`, `listPendingPartyKeyRotations`** are
  `CadreNode` methods, reached through `host.node.node` as the client reaches the others; no new
  member.
- **`owners` is one member, not nine:** an app either has the edge node's owner calls or does not.
- **Member backup uses** `owners.*` and `joinCadre` from this list, `addOwner` through
  `host.node.node`, and adds its own `exportIdentityKey`, `importIdentityKey` and `startIn`
  ([cadre-client-member-backup.md → API](cadre-client-member-backup.md#api)).

## Results

New `CadreErrorKind` values, each with stable `reason`s for an app's catalog:

| Kind | Reasons | Retryable |
|---|---|---|
| `invalid-credential` | `not-a-credential`, `wrong-kind` (with the kind found), `newer-version`, `damaged`, `expired`, `other-device`, `this-device`, `wrong-passphrase`, `cost-too-high` | no |
| `join-refused` | the member's final code, or `reply-invalid` | no |
| `join-unreachable` | — (the machines tried are in `cause`) | yes |
| `join-cancelled` | — | no |
| `needs-owner-grant` | — | no |
| `move-pending`, `former-not-empty` | — (the items are in `cause`) | no |
| `owner-refused` | `alone`, `not-an-owner`, `unknown`, `last-owner`, `self`, `slot-occupied` | `alone` only |
| `rent-refused` | `RentNodeError`'s code, or `failed` with the provider's error | `node-not-ready`, or as the provider says |
| `provider-error` | the provider's error code, or `sign-in` | as the provider says |

Existing kinds keep their meaning; `not-supported` covers a host without the member a call needs,
and `not-an-owner` as a reason of `not-supported` covers a device without an enrolled owner key.

## Model summary

| Model | New or existing | Members |
|---|---|---|
| `rentals` | new | `signIn`, `rent`, `finish`, `list` |
| `cadre` | existing | `exportOwnerKey` moves to `owners.exportKey` |
| `cadreInvites` | new | `reach`, `create`, `list`, `withdraw`, `describe` |
| `joinRequests` | new | `create`, `read`, `answer` |
| `join` | new | `join`, `progress`, `pendingMove`, `finishMove`, `dissolveFormer`, `membership`, `firstLaunch` |
| `owners` | new | key list and lifecycle, grants, `redeemGrant` |
| client | new | `inspectCredential`, `changes.membership` |

`exportOwnerKey` is removed from `cadre` rather than kept beside `owners.exportKey` (no backwards
compatibility yet).

## What the adopter guide gains

When this is built, the [adopter guide](../../packages/cadre-client/docs/adopting.md) gains these sections, in the same form as its
others (when an app needs it; a show-or-do, call and store table; rules), and its "Not covered yet"
item goes:

- **First launch and joining** (every app): the first-launch choice; one credential field with
  `inspectCredential`'s preview; the join screen bound to `join.progress` with cancel; the
  after-join steps (`next`); the join request to show, with its peer code.
- **Owners** (an app that lets the person manage the cadre): the owner-key list, export and import,
  removal behind its plan; grants made, listed and withdrawn; answering a join request.
- **The cadre screen** gains a row each for cadre invitations (adding a server) and the membership
  state, with `removed` and an unfinished removal worded.
- **Renting a node** (an app that offers a provider): sign-in, the rent button bound to the rental
  progress, unfinished rentals offered on start, each `rent-refused` code worded.
- **Errors** gains the new kinds and reasons; **the checklist** a line per section.
- **Examples:** a join screen and an owner-key screen in each framework.

Section 6 of the guide (other apps on this phone) changes to answer with `joinRequests.answer` and
join with `client.join.join`.

## Tests

- **Credential text:** every prefix recognised, each misplaced kind named, a credential found
  inside a URL's path or query and inside a sentence, a newer version, a damaged body.
- **Join, fake host:**
  - each check before stopping refuses with nothing called (`other-device`, `expired`, a wrong kind)
  - each cadre-core error maps to its kind and reason
  - progress states in order, with cancel allowed only before `admitted`
  - `next` filled from a deferred move, a pending owner wiring, a former party
- **Invitations and requests:** reach words; the member list reordered by preferences and capped;
  `answer` returns a single-use grant, refuses this device's own request and an already-member peer;
  a join response with a `grant` round-trips through `LinkRequestStore.take`.
- **Owners:** each refusal code; `createGrant` refuses `expiresInMs: null` without `backup`;
  `exportKey` returns the kit's text, plain and locked.
- **Rentals, fake provider client:** a container recorded at create and marked finished on return;
  an unfinished one listed after a restart and finished by `finish`; each `RentNodeError` code and a
  failed invitation join mapped.
- **Joining, retryable codes:** a retryable refusal shows `waiting` / `member-not-ready` and never ends
  the join; a `*-spent` after the credential's expiry maps to `expired`.
- **Integration (`packages/integration-tests`, real nodes):**
  1. Owner phone plus a cadron.
  2. A second phone shows a join request; the owner answers it with a grant; the second phone joins,
     as an owner, with the first phone closed; it appears in the owner's `cadreStore` and founds a
     strand.
  3. A third app that founded a cadre with a strand is refused with an invitation
     (`needs-owner-grant`), joins with an owner grant, its strand moves, its former party dissolves.

## Limits and accepted tradeoffs

- **A machine whose control data forked cannot answer joins.** A machine that wrote control data
  while cut off from the rest of the cadre can hold a different history of a table; after it
  reconnects its writes fail, and a redemption is a write. Its refusals are retryable, so a join
  waits for another machine, and with no other machine it waits until the credential expires.
  Accepted because the fix is fork healing in Optimystic; revisit when cadre-core's ticket
  `forked-control-collection-sync-livelocks` closes.

- **Every app's key is a full cadre owner key.** cadre-core has one level of owner, so an app that
  only needs to record its own strands can also admit and remove machines, add and remove owner keys
  and mint grants. A rogue app the person lets in can change the cadre itself, not just its own
  strands. Accepted because it is what cadre-core offers, and because letting an app in is already
  the person's decision ([cadre-client-shared-folder.md](cadre-client-shared-folder.md)). Revisit if cadre-core adds a narrower
  key scoped to an app's own strands (proposed in gotchoices/sereus#106): the grant an app redeems would then carry less, and the
  client's calls would not change.
- **A join request answered by link carries a grant that names no device.** An app that registers the
  requesting app's reply scheme can take the answer and become an owner
  ([Answering a join request](#answering-a-join-request)). Accepted because the person confirms with
  the requester's peer code in view, the grant is single-use and lasts 15 minutes, and choosing which
  apps are installed is the person's. Revisit with the impostor-app limit in
  [Several apps in one cadre](../cadre/apps.md#limits-and-accepted-tradeoffs), when Sereus
  apps can use links bound to their signing identity.

## Implementation notes

- **Also in the first cadre-client release built from these designs:**
  - **Renames for "cadron",** which the glossary now keeps for headless machines
    ([Glossary](../concepts.md#glossary)):
    - drop the `Cadron` alias of `CadreMachine`;
    - `CadronDetail`, `CadronAddress`, `CadronConnection`, `CadronIdentity` and `CadronAdmission`
      become `Machine…`, and `cadronPresence` becomes `machinePresence`;
    - the examples' `CadronList` and `cadrons-*` files become `MachineList` and `machines-*`;
    - names about headless machines or the machines an invitation names stay
      (`CadronPreferences`, `no-cadron`, `already-a-cadron`); check every other `cadron`
      identifier by the same rule;
    - update `docs/cadre/cadre-client.md` and the adopter guide where they name the renamed calls.
  - **The adopter guide:** check its sections against the reference apps' screens, and add examples
    for notices and app links, which have none.
  - **Renting moves out of cadre-rn** (`src/provider/`), which imports nothing from React Native:
    - `signInWithProvider` moves to cadre-client, taking `openAuthSession` and a tokens slot;
      cadre-rn keeps only the secure-store slot (`providerTokensSlot`);
    - `rentalStore` moves, over a `DurableSlot` per party instead of cadre-rn's key-value store;
    - the reference app's `recordingClient` and its rental words (`src/rentals.ts`) move to
      cadre-client and `examples/shared/`;
    - cadre-rn's `./provider` subpath then exports the slot alone, and the reference app and the
      web reference app (ticket `feat-reference-app-web-rents-a-provider-node`) use cadre-client's.

- **Baseline:** the calls, codes and host members named here were checked against cadre-core at
  sereus `d6e11a01`.
- **Repository rules:** read `AGENTS.md`. In particular: yarn, tabs, no backwards compatibility,
  small single-purpose functions, no hand-rolled parsers (the credential finder uses `URL`).
- **Files likely to change:**
  - `src/sereus/host.ts`, `src/sereus/edge-host.ts` (host members)
  - `src/sereus/client.ts` (wiring; `exportOwnerKey` moves)
  - new `src/sereus/credentials.ts`, `join.ts`, `cadre-invites.ts`, `join-requests.ts`, `owners.ts`
  - `src/model.ts`, `src/result.ts`
  - `src/app-link/` (the answer path calls `joinRequests.answer`; `join-response.ts` gains `grant`)
  - [the adopter guide](../../packages/cadre-client/docs/adopting.md), `README.md`, `examples/` (a join screen per platform)
  - `docs/cadre/cadre-client.md` (the model: a "Joining a cadre" section, the new limits)
- **Adopters:** health (`CadreService.inviteDevice`, `joinCadre`, `membershipWords.ts`,
  `CadreMembership.tsx`, the web's `record.ts` and `JoinScreen.svelte`) and the reference apps'
  join flow (`join-flow.ts`, `web-join.ts`) are the code this replaces; each `WORKAROUND(cadre-client: …)`
  comes out when the app adopts it.
