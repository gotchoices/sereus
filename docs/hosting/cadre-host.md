# cadre-host design

`@serfab/cadre-host` runs always-on nodes on a home machine for cadres that live on people's phones. This document describes how it is built and why: how a node joins a cadre, how the host keeps its nodes running and reachable, how it updates itself, and how its local HTTP listener is guarded. It is for maintainers. The [package README](../../packages/cadre-host/README.md) covers installing and operating it.

Related: [NAT, DDNS and reachability](cadre-host-nat.md) · [cadre-host management API](cadre-host-api.md) · [Provider-hosted nodes](provider.md) · [Adding and removing machines](../cadre/membership.md) · [Relays](../network/relay.md) · [The cadre node](../cadre/node.md)

## Deployment model

One machine runs the `cadre-host` service. The service is a manager: a loopback HTTP API, a web UI on the same listener, and a CLI that is a client of that API. It starts cadre nodes as child processes and reads each child's `/status` endpoint. It runs no `CadreNode` itself and joins no control network.

The host runs one kind of node, the **hosted node**: a `cadre-cli` child in the `server` node class, started by one join, which becomes a member of the cadre that claims it or admits it by invitation. Each has its own working directory, identity, ports and cadre.

The host holds no owner key and never founds a cadre, because a machine that held an owner key could act as its owner without them present ([Owner keys](../cadre/owner-keys.md)). Every hosted node is a member of a cadre whose owner is a phone.

```mermaid
graph TD
    Admin["Admin's browser or shell<br/>(same machine, or an SSH forward)"] -->|"loopback HTTP"| UI
    subgraph MP["Manager process (joins no control network)"]
        UI["Local UI server + management API"]
        HNS["HostedNodeService"]
        W["Status watcher"]
        Sup["HostedNodeSupervisor"]
        Orch["HostProcessOrchestrator"]
        NAT["NatService<br/>(UPnP, manual forwards, DDNS)"]
        Upd["UpdateService"]
    end
    UI --> HNS
    UI --> NAT
    UI --> Upd
    Sup -->|"respawn, restart"| HNS
    HNS -->|"spawn, stop, remove"| Orch
    NAT -. "public addresses at spawn" .-> Orch
    NAT -. "addresses changed" .-> Sup
    Orch -->|spawns| NN["hosted nodes<br/>(cadre-cli children)"]
    W -. "GET /status" .-> NN
    NAT -. "maps TCP + WebSocket ports on the router" .-> NN
    Phone["Owner's phone"] -->|"dials, claims, syncs"| NN
```

The phones dial the nodes and never the reverse, because a phone listens on nothing. The line from `NatService` to the nodes is a router mapping: the NAT layer never talks to a node.

### Control-plane separation

cadre-host has two planes.

- **Management plane.** The loopback API, the UI and the CLI: same-machine admin access. It carries no owner key and admits no one to a cadre.
- **Cadre control network.** Each hosted node joins the control network of the cadre that claimed or admitted it. A hosted node writes only what a member without an owner key may write: its own addresses, and rows that an owner-signed invitation or a joiner's consent authorizes.

The NAT layer exposes each hosted node's libp2p ports to the internet and never the manager's port.

### Relation to cadre-provider

cadre-host imports from `@serfab/cadre-provider` only the `Orchestrator` interface and its request, result, status and resource types. `HostProcessOrchestrator` is a second implementation of that interface, which is why a hosted node's process handle is called `dockerId` and its id `containerId` although no Docker is involved.

## Join a cadre

Joining is the host's one action: the local UI's **Add node** page, `cadre-host join`, or `POST /api/hosted-nodes`. There are two ways in, and they differ in which machine dials ([Which side dials](../cadre/membership.md#which-side-dials)).

- **By QR code (claim).** The phone that owns the cadre dials the new node and claims it. This works for any cadre, including one whose only member is that phone.
- **By invitation.** The new node dials a member of the cadre and redeems a cadre invitation. This needs a member reachable from the host, so it cannot add a cadre's first always-on node.

### Join by QR code

1. **Start.** The host writes a record with status `spawning`, generates a one-time claim secret, and spawns the child with the secret in `CADRE_CLAIM_SECRET`. The child's config names the placeholder party `unclaimed`, and it joins nothing until claimed. The record becomes `unclaimed`.
2. **Show the code.** `GET /api/hosted-nodes/:id/claim` reads the child's `/status` and returns cadre-core's `encodeNodeClaimPayload` of the peer id, the addresses a phone may dial and the secret.
3. **Scan and claim.** The owner's phone dials an address from the code and presents the secret with `CadreNode.claimNode`. The node records the claimant's party and owner key and restarts in-process into that party ([Claiming a node](../cadre/membership.md#claiming-a-node)).
4. **Joined.** The host polls each unclaimed node's `/status` every 2 seconds and sets the record to `joined`, with the claimed party and owner key, when the node reports a finished claim. It polls a joined node every 15 seconds for whether it holds a control connection.

The claim response also carries the node's [reachability verdict](cadre-host-nat.md#reachability-verdict). A phone on the host's own network can still claim an `unreachable` node, because the code carries a LAN address.

A respawn keeps the code valid ([Respawn](#respawn-keeping-a-hosted-node-up)). The host keeps passing the secret after the claim, because with it set `cadre-cli` answers a rival claimant `already-claimed`.

### Which addresses the code carries

A phone dials each address in the code in turn, each on its own timeout, so an address it cannot reach delays the claim. cadre-core's `selectNodeClaimAddresses` therefore keeps WebSocket and relay addresses only (a phone has no TCP transport), puts public names first, and keeps one LAN address, leaving out Docker bridges and VPN interfaces. It drops raw public IPs when some name is reached without TLS, because both then reach the same machine. A name reached over TLS may belong to a proxy that is down while the machine still answers, so with only such names the code carries the public IP too.

The `claimAddresses` setting, read on every claim request, chooses the LAN address or replaces the whole list; the package README lists its values.

### Join by invitation

The owner's app mints a cadre invitation and the admin pastes it ([Cadre invitations](../cadre/membership.md#cadre-invitations)). The host refuses one that `decodeCadreInvitation` cannot decode, before writing anything. Otherwise it writes the record under the invitation's party with status `joining` and spawns the child with the invitation in `CADRE_INVITATION`. `cadre-cli` redeems it once the node is up and reports the outcome on `/status`, which the host polls every 2 seconds.

- **Accepted.** The record becomes `joined`, with the member that admitted the node and the invitation's issuer key as `ownerKey`.
- **Refused.** The record becomes `error` with `retryable: false` and the member's reason, for example `invite-spent` or `invite-invalid`. The child is stopped and its working directory kept.
- **No member reachable.** The record becomes `error` with `retryable: true`. This is the outcome for a cadre whose only members are phones.
- **Retry.** `POST /api/hosted-nodes/:id/retry` takes a retryable `error` record back to `joining` and respawns it with its invitation, without spending a respawn attempt.

A `joining` node is respawned with its invitation, and a member answers a node it already admitted as accepted. A `joined` node is respawned without it, so that an expired invitation cannot turn a member's restart into a refusal.

### Claimed by someone else

The secret is the only check, so anyone who scans the code claims the node. The record then shows `joined` with an owner key the admin does not recognise, and the intended owner's phone is refused `already-claimed`. Reset replaces the node with a fresh one and a new code.

### Remove, reset and a lost host

- **Remove** deletes the record, then stops the child and deletes its working directory, including the identity key. The record goes first because stopping the child raises an exit event, and the supervisor must not find a record that still expects a running node. The cadre keeps the node's row until its owner removes it there.
- **Reset** removes the node and starts a fresh one waiting to be claimed, with a new id, identity and code. An invitation node is replaced the same way, because its invitation may be spent.
- **Removed by an owner.** When a node learns that an owner removed it from its cadre, `cadre-cli` stops the node, writes a removal marker in the working directory and stays up to report the removal on `/status`. The host then sets the record to `error` with `removedByOwner` and stops the child. The marker survives a respawn.
- **A host lost for good.** The nodes' identity keys are lost with the disk, and no other machine can come back as those peers. The owner removes the old node from the cadre ([Removing a machine](../cadre/removing-machines.md)) and claims a new node on the replacement machine.

### Where the credentials go

The claim secret exists in four places: the record in `hosted-nodes.json`, which every respawn replays; the child's environment; the claim route's response; and the `cadre-host join` output that prints it. A cadre invitation carries a private key and is handled the same way, except that the host sends it nowhere. Neither is passed as a process argument or written to the orchestrator's `state.json`. The wire form of a record (`HostedNodeView` in `src/hosted/types.ts`) carries only the kind of join, so the node list and the event stream contain no secret.

## Hosted nodes

A hosted node keeps a storage replica of every strand its party takes part in ([Strand filtering](../cadre/node.md#strand-filtering)).

### Records and statuses

Records live in `<dataDir>/hosted-nodes.json`. A record's id (`hn_` followed by random characters) is also the orchestrator's container id and the name of the node's working directory.

| Status | Meaning |
|---|---|
| `spawning` | The record is written and the child is not yet spawned. |
| `unclaimed` | The child is up with a claim secret and waits, with no time limit. |
| `joining` | The child is up with an invitation whose redemption has not settled. |
| `joined` | The node is in its cadre, by claim or by invitation. |
| `error` | The supervisor gave up, the stuck-`spawning` reap found it, the invitation failed (`retryable` says how), or an owner removed the node (`removedByOwner`). |

Removal deletes the record, so there is no "removed" status. An `error` record keeps its working directory, and so its identity key, until the admin removes or resets it.

### Identity and node-local state

Each node has a working directory, `<dataDir>/orchestrator/<id>/`, that holds its `identity.key`, its `cadre.json`, its storage and its log. The orchestrator generates the key on first spawn and reuses it afterwards. `cadre-cli` keeps its node-local state beside its config file, so the claim record, the trusted-owner anchor and the saved peer addresses are there too ([Node-local state](../cadre/node.md#node-local-state)).

The directory must persist: the owner's cadre admitted one specific peer id, and a node that lost its claim record would have to be claimed again.

### Child configuration

The storage limit an admin sets for a hosted node (`resources.storageQuotaBytes` in the create request) becomes that node's `storage.allotmentBytes`, which bounds **each** network the node serves rather than the node's total: a hosted node running several strands can hold more than the figure in total ([The storage allotment](../cadre/node-storage.md#the-storage-allotment)). The node's working directory is on the host's own filesystem, whose free space bounds it too.

A child takes its configuration only from its own `cadre.json` and the variables the orchestrator sets for it. `cadre-cli` lets `CADRE_*` environment variables override the config file, and a child inherits the manager's environment, so one `CADRE_PARTY_ID` set on the manager would reconfigure every node. `HostProcessOrchestrator` therefore removes every `CADRE_`-prefixed variable from the inherited environment before adding the per-child ones.

Among those per-child variables are the ports the child binds and where it is reachable from outside: its listen addresses, its shared strand port, and the hosts plus port map every node inside it vouches for itself with ([What each node is told it is reachable at](cadre-host-nat.md#what-each-node-is-told-it-is-reachable-at)). The reach is the only one a manager can replace on a running child; the rest are read once, at start.

An admin also states what the machine can carry: `connectionCounts` in `host.config.json` sets how many other machines each node stays connected to and how fast inbound connections may arrive at it ([Network options](../cadre/node.md#network-options)). It is host-wide rather than per node, because the figures describe the machine and every node on it draws on the same capacity.

The counts reach a child as `network.connectionCounts` in the `cadre.json` the orchestrator writes rather than as a variable, so an admin reading that file can see them, and they are read at every spawn, as the extension list below is. A count the admin left out is written nowhere and the node takes its own default for it; the default for connections held is 16, which several nodes reconnecting together can exhaust.

### Ports

Every node holds four ports from the orchestrator's range (10000–20000): health, metrics, libp2p TCP and libp2p WebSocket. The libp2p ports listen on all IPv4 interfaces. The NAT layer maps only the TCP and WebSocket ports; the WebSocket port is the one a phone dials.

Each child also gets **one** port from a second range (21000–21255): the shared WebSocket port it publishes every strand it serves on, routed by each strand node's peer id in the request path ([Where the port comes from](../network/strand-addressing.md#where-the-port-comes-from)). The NAT layer maps it like the other two, under rules of its own ([The strand port has two rules of its own](cadre-host-nat.md#the-strand-port-has-two-rules-of-its-own)).

- **The two ranges must not overlap.** The orchestrator refuses to start when they do: a node's control port and its own strand port can never be the same number.
- **The port survives a respawn.** It is persisted on the node's handle and reserved again at startup, so a node that comes back keeps the addresses its strands published, and its router entry with them.
- **The range bounds nodes, not strands.** 256 ports is 256 nodes this host can make strands reachable for, whatever number of strands each serves, and a node past that gets none ([Limits](#limits-and-accepted-tradeoffs)). It is enlargeable, and no deployment needs it to be.

### Push credentials

A storage node can wake a suspended phone app through FCM or APNs when its config carries a `push` block ([Push wake](../strands/hibernation.md#push-wake)). At every spawn the orchestrator reads the credentials from the secret store and the non-secret settings from `host.config.json`, and writes the merged block into the child's `cadre.json`. A rotated key therefore takes effect on a node's next spawn.

The host rejects an incomplete set, such as an APNs key with no bundle id: it logs the error and spawns the node without push, so that a credential mistake does not take the node offline.

### Extension packages

A hosted node can load **extension packages**: modules the admin of this machine chooses, which work on the cadre's extension tables with no application open ([Packages an operator loads on a machine](../cadre/extensions.md#packages-an-operator-loads-on-a-machine)). The host-wide list is `extensions` in `host.config.json`; a node whose own record names a list runs that instead. Either way it reaches the child as `extensions` in the `cadre.json` the orchestrator writes, and nowhere else — the key has no environment variable.

- **The notifier is loaded by default.** With no `extensions` key in `host.config.json`, every hosted node loads `@serfab/cadre-notifier/node`, a dependency of cadre-host, by the absolute path cadre-host resolves for it; it does nothing for a cadre until one of its owner devices turns notices on ([the notifier](../cadre/notifier.md)). `"extensions": []` turns it off; a list of your own replaces it, so add the notifier to that list to keep it. A cadre-host installed without the notifier logs a warning once and runs its nodes with no default package.
- **Read at every spawn.** The host-wide list is read as the spawn is assembled, as the push credentials are, so an admin's edit applies at a node's next spawn without restarting cadre-host. A list that will not parse is the one case that does not arrive: the read throws, the host logs it, and that child starts with no packages rather than every hosted node going offline for one bad file.
- **A node's own list replaces the host-wide one.** It does not merge with it: two lists of module entries give no answer to whose settings win for a module both name, and an admin who wants the host-wide set plus one more writes the whole set. An empty list of its own is how one node is held out. The list belongs to the record, so a node that is reset — a new record — takes the host-wide list again.
- **Enabling is the host's decision; acting for the cadre is the cadre's.** Loading a package says only that this machine may run that code. It does nothing for a cadre until that cadre holds a live `Extension` row for it, which an owner installs from their app. A host serving nodes in several cadres can therefore load one list, and each node activates only what its own cadre installed.
- **The package has to be installed where cadre-host runs,** in the same Node environment as the `cadre-cli` it spawns. A node whose list names a package that is not there fails to start and lands `error` with the loader's message.
- **A package's `options` are not a secret store.** Unlike the push credentials, whose private keys are kept out of `host.config.json` on purpose, an entry's settings are stored in the clear in that file and in each child's generated `cadre.json`, and are returned by `GET /api/settings` and `GET /api/hosted-nodes`. A package needing a credential should read it from its own file or the environment rather than take it as an option.

### Strand formation on a hosted node

Every hosted node answers strand formation for its party ([Who answers formation](../strands/formation.md#who-answers-formation)), so another party can redeem a formation invitation there while the owner's phone is offline. The node needs no owner key for this.

### Respawn (keeping a hosted node up)

A hosted node can crash or die in a reboot, and nothing else restarts it. `HostedNodeSupervisor` keeps one rule: a node whose record is `unclaimed`, `joining` or `joined` is expected to be running. It leaves a `spawning` record to the join that owns it and never respawns an `error` record. There is no Stop action, because the supervisor would start a stopped node again.

Three triggers run the same pass: host startup, a child's exit event, and a 1-minute sweep. Every pass runs on one queue, shared with Retry and with the deliberate restart below, so two respawns of one node never overlap.

- **A respawn changes nothing but the process.** It replays the record's party and claim secret, or its invitation while `joining`, and leaves the status as it was.
- **A respawned node keeps its addresses.** The identity key is in the working directory, and the new process gets the ports the previous one held. The phone knows the node by the addresses in the code it scanned, so a cadre whose only other device is that phone could not find a node whose port moved.
- **Attempts are limited.** Waits double from 10 seconds, and the supervisor gives up after 5 consecutive attempts. An attempt counts whether the spawn failed or the node started and died. A node that stays up for 10 minutes gets its budget back.
- **The attempt budget measures one host process.** A count recorded before this cadre-host started describes a crash loop the previous host process was watching, so the first pass that finds such a node down clears it and treats the node as one that has never crashed.
- **A host restart is not a failed respawn.** Every child dies with the machine, so counting the restart against the node would push an always-on node to `error` after a few quick reboots, with nothing but a Retry to bring it back.
- **A backoff is not carried across a host restart.** A node whose record holds a partly spent budget starts in the startup pass, rather than waiting out a delay measured from an attempt the previous host process made.
- **Giving up keeps the identity.** The record becomes `error` and the child is stopped but not removed, so the admin chooses between Remove and Reset.
- **A spawn never replaces a live child.** A node takes seconds to become ready, and one judged dead in that time would be spawned again over itself.
- **A deliberate restart is not a crash.** `HostedNodeSupervisor.restart`, which the NAT layer uses for the one child it cannot tell where it is reachable ([The one node that is restarted](cadre-host-nat.md#the-one-node-that-is-restarted)), does not spend the attempt budget. It acts on a `joined` record only, narrower than the statuses a pass supervises, and answers whether it restarted the node so its caller can ask again once a join settles.

A handle that no record names is logged at startup and left running, since it may be serving its cadre. `cadre-host node remove <id>` reclaims it.

### The stuck-`spawning` reap

A host that dies between writing a record and finishing the spawn leaves a `spawning` record that nothing will advance. `HostedNodeService.reapStuckSpawning` runs at startup and every 5 minutes. It sets a record that has been `spawning` for more than 5 minutes to `error` and reclaims the child, or the working directory when there is no handle.

### An ending that lands mid-operation wins

Spawning a child takes seconds, and a Remove can arrive inside that time. `hosted-nodes.json` is written a whole record at a time, so an operation that wrote back a copy it read before the wait would bring a removed node back. Every long operation (a join, a respawn, the reap) therefore reads the record again after its wait, decides against what is stored, and writes only the fields it produced.

An operation that finds its record removed stops and reclaims the child it just started, because the removal's cleanup ran before that child existed. One that finds the record in `error` stops the child and keeps the directory, because `error` preserves the identity key. The rule for each operation is in the comments of `HostedNodeService` (`src/hosted/hosted-node-service.ts`).

## Security posture

cadre-host is built for a household machine, not for mutually distrusting users.

1. **Anyone who can run code as the cadre-host user controls cadre-host.** Disk encryption, OS accounts and physical security are the admin's responsibility.
2. **The cadre's nodes decide admission, never the host.** The node checks a claim secret, and a member checks an owner-signed invitation. The host authenticates no one.
3. **Other local accounts cannot read the data directory.** It holds claim secrets, invitations and each node's copy of its cadre's data. On POSIX, `install` and `start` set it to mode 0700 and stop if they cannot. Windows has no mode bits; the default directory is under the installing user's `%LocalAppData%`.

### No login

The management API has no login. The origin policy blocks web pages ([Binding and origin policy](#binding-and-origin-policy)), and a password would not stop a process that already runs as the cadre-host user. Other accounts on the machine can call the API, because a loopback listener cannot tell one local account from another ([management API limits](cadre-host-api.md#limits-and-accepted-tradeoffs)).

This holds only while nothing on the machine sends requests to addresses someone else chooses. The notifier package every hosted node loads does, for any member of the cadres it serves, so it refuses loopback and private addresses ([Where a notice may go](../cadre/notifier.md#where-a-notice-may-go)); a package added to the list must do the same.

### Secret storage

DDNS tokens and push credentials go to the OS keychain through the optional `keytar` module. When `keytar` cannot be loaded or fails a probe write, cadre-host falls back to `<dataDir>/nat-secrets.json` with mode 0600 and prints a warning. Secrets are never written to `host.config.json`, `nat.json` or `state.json`. Push credentials also reach each node's `cadre.json` ([Push credentials](#push-credentials)).

## NAT and DDNS

Making the nodes it runs reachable from outside the home network is cadre-host's largest concern and has its own document: [cadre-host NAT, DDNS and reachability](cadre-host-nat.md) — the network mode, the router mappings for each node's two control ports and its one shared strand port, external-IP detection and the carrier-grade-NAT flag, dynamic DNS, the per-node forward, the strand-range forward and the TLS fronts, the reachability verdict, and the addresses each node publishes.

## Updates

cadre-host looks up the latest release at start and every 24 hours. The source is npm: `npm view @serfab/cadre-host@latest version cadreHost --json`, run with the npm beside the running Node, so the machine's own registry, proxy and credentials apply. When a manifest URL is set (`updates.manifestUrl`, or `CADRE_HOST_UPDATE_MANIFEST_URL`), the source is instead a signed manifest, an envelope `{ manifest, sig }` whose inner object is `UpdateManifest` in `src/update/types.ts` ([Release signing](#release-signing)).

- **Manual by default.** A newer release is recorded in `<dataDir>/update-state.json` and shown in the UI; the operator applies it there or with `cadre-host update`. Automatic apply is opt-in (`updates.autoApply`), chosen at install or later, because an unattended install takes whatever is published.
- **Stepping stones.** A release whose `package.json` carries `cadreHost.minPreviousVersion` (or whose manifest carries `minPreviousVersion`) is refused to older installs, which must update to an intermediate release first.
- **Failures.** A manifest signature failure is recorded as `lastError` so the UI can warn. An unreachable registry or manifest host is not recorded; `cadre-host update` reports it.

### How an update installs

The running package's own location decides how it is installed (`src/update/install-location.ts`). The installer points the service at that package, so the location is always current; a record written at install time would go stale when someone reinstalls globally, moves the folder or switches Node versions.

| The package sits in | Installed with |
| --- | --- |
| npm's global `node_modules` (`npm root -g`) | `npm install -g @serfab/cadre-host@<version>` |
| `<folder>/node_modules/@serfab/cadre-host` | `npm install --prefix <folder> @serfab/cadre-host@<version>` |
| anywhere else, such as a linked source checkout | nothing: refused as `unsupported_install`, naming the path |

- **Writable first.** The target is checked before the install starts, so an unwritable global folder is refused as `not_writable` rather than failing mid-install and then failing the rollback the same way.
- **This Node's npm.** npm runs from the running Node's directory with that directory first on its `PATH`, so an nvm install, or a service manager whose `PATH` lacks Node, updates with the npm that belongs to it.
- **Apply.** The service looks up the latest release again, installs it with a 5-minute timeout, and asks the platform's service manager to restart the service. If the install fails it reinstalls the previous version the same way and reports the error, and the running process continues to serve. A failed restart is not an error, because the new version is already installed.

### Release signing

The release-signing key is an Ed25519 key made once, offline, by the release operator. Its public half is `PROD_KEY_BASE64` in `src/update/release-key.ts`, compiled into every build. It is unrelated to the node identity keys, which are made per node and never leave the machine.

**What a signed manifest adds.** npm guarantees the bytes of a named package and version; a manifest decides which package and version an install moves to. With npm as the source, whoever can publish the package decides that instead. A signed manifest moves the decision to the holder of the offline release key, which matters most for installs that apply updates automatically. It is optional: it works only while someone signs and publishes a manifest for every release. The key is compiled in because the running build is the one thing an install already trusts.

The private half is kept offline and is never committed; `.gitignore` excludes `*.key`. The procedure:

1. **Generate the key pair, once.** `node packages/cadre-host/scripts/release-keygen.mjs --write-source` writes the private key to `./cadre-host-release.key` and embeds the public key in `PROD_KEY_BASE64`. Commit the source change and move the private key offline.
2. **Sign a manifest, per release,** with the package built. The script verifies its own signature before writing.

   ```sh
   node packages/cadre-host/scripts/sign-manifest.mjs \
     --key ./cadre-host-release.key \
     --version <version> --package @serfab/cadre-host --tag latest \
     --published-at <ISO timestamp> \
     --out latest.json
   ```
3. **Publish `latest.json`** at the manifest URL the installs are configured with.
4. **Publish the package.** `scripts/publish-package.mjs cadre-host` reads `PROD_KEY_BASE64` from source and aborts if it is the all-zeros placeholder. `CADRE_HOST_ALLOW_PLACEHOLDER_KEY=1` bypasses the check for internal test publishes.

**Rotation** repeats the procedure. Installs that trust the old key reject manifests signed with the new one, so ship the new public key in a release before signing manifests with the new private key.

`CADRE_HOST_UPDATE_DEV_KEY` replaces the embedded key with a base64 raw public key, for development and CI only.

## Local UI server

`cadre-host start` binds one HTTP listener. It serves the management API, which the CLI and the UI both use, and the Svelte single-page UI from the package's `dist/ui/`. Where the UI has not been built, `/` serves a page with build instructions and the API works as usual.

[cadre-host management API](cadre-host-api.md) is the API's reference: every route with its response shape and error codes, the Server-Sent Events stream, and the keys `PUT /api/settings` accepts.

### Binding and origin policy

- **Loopback only.** The listener binds `127.0.0.1` and never `0.0.0.0`.
- **Origin guard.** A request is refused with `403 forbidden_origin` unless its `Host` header is `127.0.0.1`, `localhost` or `[::1]`, alone or with any port, and its `Origin` header, when present, names the same host and port. This stops a web page that resolves its own hostname to `127.0.0.1` from calling the API, and a page served on another local port. The port is not matched to the bound one, because a rebinding page cannot set `Host`, so an SSH forward may use any free local port.
- **Port in use.** If `uiPort` is taken, the server tries the next nine ports and logs the one it bound. If all ten are taken it exits and names them. The bound port is written to `<dataDir>/host.runtime.json` with the process's pid, version and start time, and removed on a clean shutdown by the host that wrote it; the commands that call the API read it, so they follow a host that had to move. A record left behind by a host that was killed is ignored: it counts only while its pid is alive and it was written since this machine last booted.

## Limits and accepted tradeoffs

The limits of making nodes reachable — relays, UPnP, the verdict's accuracy, what a forward is trusted to be — are in [cadre-host NAT, DDNS and reachability](cadre-host-nat.md#limits-and-accepted-tradeoffs).

- **A crash-looping host restarts its nodes once per host start.** The respawn budget measures one host process, so a host that keeps dying keeps spawning children, bounded only by how often it restarts. Accepted against the alternative of stranding an always-on node on `error` after a few reboots.
- **A lost `state.json` loses the ports.** A respawn with no surviving handle gets fresh ports, and a cadre whose only other device is a phone then cannot find its node.
- **A full strand port range costs reachability, not the node.** A spawn that finds no free port starts the child without one, and each of its strand nodes binds a WebSocket port the operating system picks, which nothing outside the child can open in advance — so that node's strands are not joinable from another party, and its NAT status says so. Refusing to start an always-on node over a full port range would be the worse failure.
- **The runtime record is a hint, not state the host depends on.** A host that cannot write `host.runtime.json` — a user running `cadre-host start` beside the Windows service owns neither that file nor the right to replace it — says so and serves anyway, leaving the commands to fall back on `uiPort`. Refusing to run over an unwritable hint file would be the worse failure.
- **On Windows the service does not run as the installing user.** `service/install-service.ps1` sets no service account, so NSSM's default, LocalSystem, applies. "The cadre-host user" is then LocalSystem, and a keychain entry written by a command run as the user is in a different vault from the one the service reads.
- **An owner's removal is heard only if it arrives.** A node that the cadre stops talking to before the removal reaches it stays `joined` with `connected` false until the admin removes it.
- **`claimAddresses.addrs` is host-wide.** Every node's code carries the same addresses, which suits a host with one node. Several nodes behind a TLS proxy declare a [front per node](cadre-host-nat.md#ports-reached-through-a-tls-front) instead, and each code carries its own.
- **Push credentials are shared.** An FCM service account or APNs key belongs to one app's publisher, and every hosted node receives the same set, whichever app its cadre uses.
- **A per-spawn setting cannot be applied on demand.** The push credentials and the extension packages are read as a node is spawned, and nothing asks a running node to restart: Reset makes a new node that has to be claimed again, and a cadre-host restart re-attaches to the children rather than respawning them. An admin who changes one waits for the node's next start. (ticket `feat-cadre-host-restart-a-hosted-node`)
- **No storage quota per node.** A hosted node replicates every strand of its party without a limit.
- **Hosted nodes cannot enable strand change notifications.** A node's config is written before its party is known, and the setting is the party's choice. (ticket `feat-cadre-host-and-provider-nodes-carry-strand-reactivity`)
