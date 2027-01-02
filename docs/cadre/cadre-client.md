# The cadre client

`@serfab/cadre-client` is cadre management for an app, without UI: the machines of the person's
cadre (their devices and their cadrons, the headless nodes), claiming a cadron by its code, removing one,
joining the cadre, owner keys and grants, renting a node, relays, whether anybody can reach this
device, and which cadrons an invitation names. Usage is in the
[adopter guide](../../packages/cadre-client/docs/adopting.md); this page is the model behind it.

## Entry points

- **`@serfab/cadre-client`** loads no cadre-core code: types, results, stores, node-code text and
  address judgement. A screen or a mock imports it freely.
- **`@serfab/cadre-client/sereus`** works over a running node. The app builds and owns the node and
  hands the client a small host (`CadreHost`); `edgeNodeHost` adapts an edge node.
- **`@serfab/cadre-client/app-link`**: apps on one device handing a join request and its answer to
  each other by link, and recommending an app ([Between apps on one phone](apps.md#between-apps-on-one-phone)).
- **`@serfab/cadre-client/lifecycle`**: the background runner ([Strand hibernation and wake](../strands/hibernation.md)).

## Where it sits

cadre-client and the platform kits each build on cadre-core; neither builds on the other. The app
joins them: a kit builds the node (`createPhoneNode` on React Native, cadre-core's `createEdgeNode`
on the web and NativeScript), and the client manages it through an `EdgeNode` or a `CadreHost`.

- **cadre-client** holds the logic every platform shares: cadre management, invitation planning,
  app links, the background runner. A platform's own pieces are passed in (`canOpenURL`, app-state
  events, storage slots).
- **A platform kit** holds only what needs the platform: native crypto, storage, the secure store,
  polyfills, bundler setup, URL scheme registration, and the adapters that pass these in.

New platform-neutral logic belongs here, not in a kit.

Every operation returns a result with a stable error `kind` rather than throwing, and each piece of
screen state comes as a store that any UI framework binds to.

## Which machine is which

A person matches a machine in the list to the computer it runs on by what both sides show. The
client gives an app three things to show: the machine's host name (`suggestedName`: the first DNS host it is reached
at directly, `server.example.com`; a relayed address names the relay, so it is skipped), its short peer id
(`shortPeerId`: an ellipsis and the last 8 characters), and the network id and owner fingerprint,
which match across the person's devices. Each machine's addresses come from its member row, or its
address record when the row has none. A machine carries `trusted`: whether it passes this device's
membership check, so a row that does not is shown as such.

## Adding a cadron

Three ways, for three kinds of node ([Adding and removing machines](membership.md)):

- **By its node code** (`inspectNodeCode`, then `claimNode`): a node waiting to be claimed (cadre-host,
  a provider container, `cadre init`). The preview names the peer, whether it can be reached from
  anywhere, this device's network id and owner fingerprint, so the person checks it joins the
  right cadre before approving. A code can come from anyone, so nothing is claimed without approval.
- **By its address** (`connectNode`): a node started to listen for seeds. The client authorizes it
  (an owner-signed record) and delivers the seed; when the node does not take the seed over the
  network, the result carries it for delivery another way.
- **By a seed alone** (`createSeed`): for a node not created yet. A seed carries addresses and
  authorizes nothing, so the node is added by address or claim once it exists.

The first two return an `actionId`. `actionProgressStore(view, actionId)` then shows whether the
node has connected and when it holds this cadre's settings ([Adding a machine](action-progress.md#adding-a-machine)),
which for a node code can be after the call has returned.

A code arriving while the screen is not ready, or while a claim runs, waits in a `nodeCodeInbox`:
one slot, the latest arrival kept. Listening for the links is the platform's.

## Joining a cadre

cadre-core does the join itself (`EdgeNode.joinCadre`: stop, start in the other party, redeem,
wire the owner key, move the app's strands, roll back on failure; [An app joins an existing
cadre](apps.md#an-app-joins-an-existing-cadre)). The client adds what a screen needs around it:

- **Checks before anything stops.** The credential's kind, expiry, and for a targeted invitation
  the device it names, are checked first, so a wrong code never stops the running node.
- **One field for every code.** Each Sereus credential starts `sereus-<name>:<version>.`, so the
  client names any pasted or scanned text before anything acts on it (`inspectCredential`).
- **Refusals by kind and reason.** cadre-core's errors become stable kinds (`join-refused` with the
  member's code, `needs-owner-grant`, `former-not-empty`); a retryable refusal keeps the join
  waiting, and the wait ending at the credential's expiry reads as expired.
- **An app's join request is answered with an owner grant,** not a machine invitation, because an
  app's key must be an owner key to record its strands in the cadre
  ([Owners, managers and hosting](../design/cadre-client-formation.md#owners-managers-and-hosting)).
  A machine invitation is for servers and provider containers.

Renting a node from a hosting provider goes through the same client (`rentals`): cadre-core's
`rentNode` chooses claim or invitation, and the client records each container on this device the
moment the provider creates it, so a rental interrupted by the app being killed is offered again.

## Removing a machine

`removeMachine` is cadre-core's complete removal ([Removing a machine](removing-machines.md)): the
machine's record, the invitations it could come back through, and the party's key in each closed
strand, so it reads nothing new there. It is refused for this device itself and on a device with no
owner key. `planRemoval` says beforehand what it will do, for an honest confirmation.

`changes.removed` reports a machine leaving: removed through this client, or found gone when the
machine list is read again (a removal on another device). Comparing needs two complete reads, so a
read that timed out reports nothing.

## Reachability

A phone cannot accept connections, so on its own it can be reached only through a relay
reservation. A device also counts as reachable when one of its always-on cadrons has an address
that reaches from anywhere, because an invitation names that cadron and it answers a join for the
party. A relay is then not needed to invite anybody.

## Whether a machine is alive

Each machine in the status carries `connected` and `lastSeenAt`, and `machinePresence` reads them
as one state for a status dot:

- **Connected:** this device holds a control-network connection to the machine now. Every machine
  dials the always-on machines, so for a cadron this is the answer.
- **Recent:** not connected, but its address record was published within 15 minutes, the record's
  freshness window; a running machine re-publishes every 7.5. A screen says "seen recently", not
  "running": a machine stays recent for up to 15 minutes after it stops. Two phones rarely connect
  to each other even while both run, so a phone usually reads this way.
- **Quiet:** heard from, longer ago. **Unknown:** its record has not reached this device.

This device counts as connected while its own node runs. The machine list re-reads when a machine
connects or drops: cadre-core emits no per-peer event, so the client listens to the control
node's libp2p connection events.

## Which cadrons an invitation names

An open strand invitation carries a bootstrap list, the addresses a joiner dials to reach one of
the inviter's cadrons ([Which machines an invitation names](../strands/formation.md#which-machines-an-invitation-names)).
The client builds that list itself and the app puts it in the invitation before encoding it. The
list is not signed: the responder checks only the token.

### The order

- **Cadrons:** the ones the person marked preferred, in their order; then other always-on cadrons;
  then the rest, each group newest address record first.
- **Each cadron's addresses:** a public DNS name or IP over a WebSocket first, then a relayed
  address whose hop to the relay is a WebSocket, then WebRTC. Of two in the same group, one dialed
  over TLS goes first, even ahead of one this device is connected on: any app can dial it, and a
  page served over HTTPS can dial no other WebSocket. Private addresses only when the person
  allows them. Never loopback, plain TCP, or a relay reached over plain TCP: no phone can dial those.
- **The cap:** one address per cadron before any cadron gets a second, at most the person's
  `maxAddrs` (four by default). Fewer addresses make a shorter link and a sparser QR code.
- **This device's own addresses** (a phone's relayed address) go in only when no cadron reaches from
  anywhere, unless the person chose always or never.

### The evidence for a cadron's addresses

- **Its address record**, all of it (`resolvePeerAddrs`).
- **A connection this device opened to it** with no relay hop, which shows the address answers.
- **Its claim**: the addresses its node code carried, kept in the bootstrap peer store until its
  first address record reaches this device.

### Ready to hand out

A new strand's first sync comes from its founder, so a phone that mints an invitation and goes to the background at once can leave its cadrons unable ever to let the guest in. cadre-core follows each published invitation as an action until another machine could ([Invitations](action-progress.md#invitations)). `readiness` takes the **encoded invitation** and puts that action in the invitation screen's terms:

| The action | `state` | What to tell the person |
|---|---|---|
| reached `answerable` | `ready` | They may close the app. |
| `expired`, because it is used up or past its time | `spent` | Make a new invitation. |
| waits on `no-other-machine` | `no-cadron` | Only this device can let the guest in: stay open, or add a cadron. |
| anything else | `waiting` | Not yet. `missing` holds what the cadrons lack, each once. |

`missing` holds any of the [seven gaps](../strands/formation.md#whether-a-named-machine-can-answer-yet). It is empty while no machine has answered: one may be offline.

- **It asks nothing.** The read is synchronous. cadre-core asks the machines whether or not a screen is open, and the answer survives a restart. `changes.invitations` fires when it may have changed.
- **`ready` is never taken back**, not even once the invitation is used up.
- **An invitation published on another of the person's devices** has no action here, so it reads `waiting` with nothing missing for as long as it lasts.
- **The addresses matter.** `withBootstrap` and `rebootstrap` tell cadre-core the list they made, so `readiness` waits for the machines on that list. An app that edits a list itself calls `setInvitationBootstrap` on the node.

### Preferences

The person's preferred cadrons, their own names for them, the cap, and the choices about this
device and private addresses are kept on the device, in the host's `preferences` slot. The app
keeps the text opaque: it carries its own format version, and a later format is migrated inside
the package.

They order and cap the machines every credential the client mints names: strand invitations,
cadre invitations and owner grants. A credential's machine list is an unsigned dial hint, so
replacing it changes nothing a member checks.

### The readable invitation

`describe` turns an encoded invitation into words: each address with its cadron's name (the
person's name for it, else its host name, else its short peer id), kind, host and port; the same
grouped by machine, each machine as the cadre screen shows it (presence, always on, whether it is
one of the person's); the expiry, the link's length and the smallest QR version that holds it.

It also lists the usable addresses the invitation leaves out (past the cap, or this device's when
it was not needed), so a screen can offer them. `rebootstrap` re-encodes the same invitation with
the list the person chose; the token and its terms do not change, so a link already handed out
keeps working with the addresses it had.

## Notices

`CadreClient.notifier` is this device's side of [the notifier](notifier.md): the services, setting
one up and testing it, registering, and the person's presence (`present`). `changes.notifier`
reports a change. Two `createCadreClient` options turn it on: `notice`, the app's name, fixed line
and `https` link; and `notifierSAppId`, the app's sApp id. With `notifierSAppId` the registration
goes into the party's `notifier` extension, where cadrons send for it; without, it stays on this
device and only a test is ever sent.

## Showing progress

`CadreClient.actions` holds cadre-core's [action records](action-progress.md) as a screen reads them: one for each thing this device was asked to do that has to reach the person's other machines, whatever its kind. Reads are synchronous, and `changes.actions` reports a change. Three stores cover what a screen shows:

- **`settingsSavedStore(view, extensionId)`**: a "saved" mark for one feature whose settings are in an extension. Without an id it covers everything this device wrote to its cadre, extensions included.
- **`actionProgressStore(view, id)`**: one action's record, for example a new strand's or a new cadron's, by the `actionId` that `foundStrand`, `claimNode` or `connectNode` returns.
- **`unfinishedActionsStore(view)`**: everything still on its way, for one "do not close yet" indicator. `subjectsOf(actions, 'strand-founding')` picks out the strands, so a strand list can mark each one founded here that no other machine holds yet.

While the node is stopped or restarting they show what was last known. The records are read again when a node comes up, and dropped when an owner removes this device from its cadre.

What a screen has to allow for:

- **Not known is not saved.** Before the node first starts there are no records, an extension never opened on this device has none, and an uninstalled extension's has ended. The saved mark is false for all three. The unfinished list is empty for all three, so it means nothing until the node has run.
- **A refused write needs its own message.** A write that an extension's queue gave up is a `write-failed` gap on that extension's record and on `control-writes`. Neither reads saved again until the app has told the person and called `handle.offline.acknowledge(transactionId)`.
- **`pursuing` belongs to one record.** Whether a feature's settings are being worked on now is in its extension's own record. `control-writes` can be `pursuing` for other blocks while that extension's queue waits for a machine.
- **A store is current only while something is subscribed to it.** For a single check, such as one before closing, read `client.actions` instead: `writesHeld(client.actions.forSubject('control-writes', 'control'))`.
- **A cadre of one machine does not read saved** once this device has written anything. The gap is `no-other-machine`, so the screen offers to add a cadron instead of showing a wait.
- **The node writes for itself too.** Its address record and the notifier's presence mark, each renewed every few minutes, can turn the cadre-wide mark and the unfinished list for a moment. A screen showing either waits a few seconds before it reacts.

## What re-reads a store

`cadreStore` re-reads on every change that has an event: this node starting or stopping, a machine
connecting or dropping, the cadron preferences. Two changes have none, and a poll (30 s by default,
`pollMs`) catches them: a machine added or removed on another device, which arrives by control
replication, and a machine's record ageing, which turns its presence from recent to quiet.
`reachabilityStore` re-reads when this device's addresses change and polls for a machine of the
party coming up or going quiet.

## Limits and accepted tradeoffs

Each item is a workaround for something cadre-core does not yet do. The source marks each site
with `WORKAROUND(sereus: …)` naming the same feature.

- **The client replaces cadre-core's bootstrap list.** cadre-core names up to four addresses of each
  sibling, private, loopback and plain TCP ones included when places are left, and does not know the
  person's preferred cadrons or cap. Revisit when `createOpenInvitation` takes a policy for its list.
- **A just-claimed cadron is named by its claim's addresses.** cadre-core leaves a sibling with no
  address record out of an invitation altogether. Revisit when a claim publishes the first record.
- **Preferences are per device.** Each of the person's devices keeps its own preferred cadrons and
  cap. Revisit when the control schema holds a party-level bootstrap policy.
- **The list is rewritten after minting.** `createOpenInvitation` takes no list or policy. Revisit
  when it does.

These are accepted for joining and ownership:

- **A join request's answer names no device.** The owner grant that answers it seats whoever
  redeems it first. Accepted because it is single-use, lasts 15 minutes and is minted only after the
  person confirms with the requester's peer code in view. Revisit when Sereus apps can use links
  bound to their signing identity ([Several apps in one cadre](apps.md#limits-and-accepted-tradeoffs)).
- **Every app's key is a full owner key.** cadre-core has one level of owner. Revisit if it adds a
  narrower key for an app's own strands (gotchoices/sereus#106).
