# Adopting @serfab/cadre-client in an app

For whoever wires cadre management into a Sereus app (a person or an agent). The model behind it
is [The cadre client](https://github.com/gotchoices/sereus/blob/master/docs/cadre/cadre-client.md);
the API summary is the [README](README.md); screens to copy are in [examples/](examples/README.md).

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
- Create the client once, for the app's lifetime.

## 3. The cadre screen

| Show or do | Call | Store |
|---|---|---|
| This device and its cadrons, with a status dot each | `client.cadre.status()` | `cadreStore(client)`; `cadronPresence(machine)` per row |
| Add a cadron from its code (scanned or pasted) | `cadre.inspectNodeCode(text)`, then after the person approves `cadre.claimNode(text)` | `nodeCodeInbox()` holds a code that arrives early |
| Add a node listening for seeds, by its address | `cadre.connectNode(address)` (returns a seed to hand over when not delivered) | |
| A seed for a node not created yet | `cadre.createSeed()` (authorizes nothing) | |
| Remove a cadron | `cadre.planRemoval(peerId)` for the confirmation, then `cadre.removeMachine(peerId)` | `client.changes.removed(peerId => …)` |
| Back up the owner key (behind a confirmed, private reveal) | `cadre.exportOwnerKey()` | |
| Relays | `client.relays.get()` / `set(addrs)` | |
| Whether anybody can reach this device | `client.reachability.get()` | `reachabilityStore(client)` |
| Preferred cadrons, their names, addresses per invitation | `client.invitations.preferences()` / `setPreferences(changes)` | re-read on `client.changes.invitations` |

Rules for the screen:

- **Say which machine a cadron is.** Title a row with the person's name for it, else its host name
  (`suggestedName(machine)`, e.g. `server.example.com`), and under it the host and the short id
  (`shortPeerId`) they can match against the machine's own host. Name a new cadron after its host
  right after the claim. Mark a cadron whose `trusted` is false as not verified.
- **Never claim on a code alone.** A link or QR code can come from anyone: show what
  `inspectNodeCode` says (the cadron's short id, whether it is reachable from anywhere, and this
  cadre's network id and owner fingerprint, which the node shows once it joins) and claim only
  after the person approves.
- **An honest removal:** confirm with what `planRemoval` says (the invitations it closes, the
  closed strands re-keyed). Keep per-cadron state (saved addresses) in step with `changes.removed`.
- **A store kept subscribed app-wide** (a status badge): `cadreStore(client, { pollMs })` can poll
  less often; [What re-reads a store](https://github.com/gotchoices/sereus/blob/master/docs/cadre/cadre-client.md#what-re-reads-a-store)
  says what the poll is for.
- **Never log a node code or an invitation link**; they carry secrets. Log peer ids.
- **The status dot:** connected (green) means this device holds a connection to the cadron now;
  recent (amber) that it was seen within the last 15 minutes (label it "Seen recently", not
  "Running": it stays recent for a while after the machine stops). Another phone usually shows
  recent, not connected.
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
  whether another machine of the party can answer a join through it now, from cadre-core's probe of
  the machines the invitation names. Show "ready to hand out" only on `ready`. On `waiting`, show
  `missing` as the steps still outstanding ("being told about the conversation"), not a bare
  spinner; it is the union over every machine the invitation names, so phrase it without naming one
  machine, and an empty `missing` there means no machine answered at all. On `no-cadron` say only
  this device can answer, and on `spent` that the invitation is expired or used up and the remedy is
  a new one.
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

### Joining a closed strand: an explicit workaround for #72

On sereus 2.0.0 (fixed on master after it, by a 1 s retry ladder in the admission presenter; drop
this with the release that carries it) a joiner of a closed strand can wait 15 minutes to be admitted
([gotchoices/sereus#72](https://github.com/gotchoices/sereus/issues/72)): a machine of the inviter's
that cannot judge the joiner's admission proof yet refuses it, and the joiner presents it again only
at the presenter's 15-minute sweep, after `attachStrandWhenWritable` has given up. An app that wants
the join done in seconds calls, right after `formStrand` returns a member key (a closed strand):

```ts
import { retryStrandAdmission } from '@serfab/cadre-client/sereus';

const { memberPrivateKey, strandId } = await node.formStrand(invitation, opts);
if (memberPrivateKey) void retryStrandAdmission(node, strandId).done; // 'writable' | 'gave-up' | 'stopped'
```

While the strand has no database it restarts it (sleep and wake) at 5 s, 15 s, then 30 s, 60 s, …
for up to 10 minutes; each restart presents the proof again. Nothing in cadre-client calls it: an
app opts in, so tests and other apps still see #72. Each restart re-dials the strand's peers, and on
a slow link restarts a first sync in progress. Remove the call when #72 is fixed.

## 5. Errors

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

## 6. Checklist

- [ ] One `@serfab/cadre-core` in the app (the package is a peer, not a second copy).
- [ ] The client created once, with `ownerKeyStore` and `preferences`.
- [ ] The cadre screen: status dots, add with approval, remove after `planRemoval`, owner key backup, relays.
- [ ] Incoming node-code links handed to a `nodeCodeInbox`; the screen takes them when it can prompt.
- [ ] Invitations minted through `withBootstrap`; readiness shown from the encoded token, with what
      the machines are missing while it is `waiting`.
- [ ] Error kinds in the app's string catalog.
- [ ] No node code or invitation link in logs.

## Not covered yet

Joining an existing cadre from a second app (`EdgeNode.joinCadre`, strand move, dissolving the
former party), cadre invitations and join approvals, and owner keys beyond backup. Each is cadre-core API the package does not wrap yet; see
[Several apps in one cadre](https://github.com/gotchoices/sereus/blob/master/docs/cadre/apps.md).
