# @serfab/cadre-host

`cadre-host` runs always-on Sereus nodes on a machine you own, for cadres that live on people's phones: your own, and a friend's or family member's if you show them a code. It installs as a per-user service with a web UI on localhost, starts each node as a child process, and makes the nodes reachable through your router.

The phone stays the authority for its cadre. cadre-host holds no owner key and never runs a cadre of its own. [cadre-host design](https://github.com/gotchoices/sereus/blob/master/docs/hosting/cadre-host.md) explains how it works; this README covers installing, running and configuring it.

## Prerequisites

- **Node.js 20.19 or later**, with npm.
- **A machine that stays on**, running Linux with systemd user services, macOS, or Windows with [NSSM](https://nssm.cc/download) (`nssm.exe` on `PATH`).
- **A phone with a Sereus app** whose cadre the node will join. The app scans the code cadre-host shows.
- **Optional: an OS keychain.** cadre-host stores DDNS tokens and push keys through `keytar`. On Debian or Ubuntu that needs `libsecret-1-0` and a running secret service. Without a keychain it stores them in a file ([Files it writes](#files-it-writes)).

## Install

Install globally:

```bash
npm install -g @serfab/cadre-host
cadre-host install
```

Or keep everything in one folder:

```bash
mkdir -p ~/cadre && cd ~/cadre
npm install @serfab/cadre-host
npx cadre-host install --data-dir ~/cadre/data
```

With a folder install, run commands as `npx cadre-host <command>` from inside `~/cadre`. Outside that folder `npx` does not find the local copy and downloads a new one from the registry, so either `cd ~/cadre` first or link the binary onto your `PATH`:

```bash
ln -s ~/cadre/node_modules/.bin/cadre-host ~/.local/bin/cadre-host
```

A folder install also uses a data directory that is not the default, so every command needs `--data-dir ~/cadre/data` — the ones that read its files (`start`, `push`, `uninstall`) and the ones that look there for the running host (`join`, `node`, `nat`, `status`, `ui`, `update`). All but `uninstall` also accept `CADRE_HOST_DATA_DIR`.

`cadre-host install` does the following:

1. Asks for the data directory and the UI port, skipping any you gave as a flag. On a machine behind a router it asks whether to use UPnP. On a machine that holds a public IP address it says the nodes are reached directly and does not ask. Last it asks whether to install new releases automatically; the answer defaults to no ([Updates](#updates)).
2. Creates the data directory, private to your account, and writes `host.config.json` and `nat.json` into it.
3. Registers and starts a per-user service: a `systemctl --user` unit on Linux, a LaunchAgent on macOS, the NSSM service `CadreHost` on Windows.
4. Prints how to open the UI. On a desktop it also opens the browser. Over SSH or on a machine with no display it prints the `ssh -L` command to run from your own computer.

`cadre-host install --non-interactive --data-dir <path>` installs without prompts. `--no-service` writes the data directory and registers no service; run the host yourself with `cadre-host start --data-dir <path>`.

### Permissions

On Linux and macOS no step needs root, and the installer writes only inside your home directory. The data directory must be a folder used only by cadre-host: on Linux and macOS the installer sets it to mode 0700.

On Linux, a `systemctl --user` service stops when your last session ends unless lingering is enabled. The installer tries `loginctl enable-linger` and continues if that fails. To enable it yourself, before or after installing:

```bash
sudo loginctl enable-linger "$USER"
```

On Windows, creating a service requires an Administrator PowerShell. [`service/README.md`](./service/README.md) describes the service on each platform.

## Join your first cadre

After `install` the service is running and hosts no nodes. A node starts when you join a cadre.

### 1. Check that the service is running

```bash
cadre-host status
```

It prints `Service installed: yes`, `Service running: yes`, and a `Host:` line with the address the host is listening on, its process id, its version and how long it has been up. After `install --no-service` the first two say `no` and the `Host:` line is the one to read: nothing is registered with the service manager, and you start the host yourself. If the `Host:` line says the host is not running, read the log:

| Platform | Service state | Log |
|---|---|---|
| Linux | `systemctl --user status cadre-host` | `journalctl --user -u cadre-host -f` |
| macOS | `launchctl print gui/$(id -u)/com.serfab.cadre-host` | `<dataDir>/logs/out.log`, `err.log` |
| Windows | `nssm.exe status CadreHost` | `<dataDir>\logs\out.log`, `err.log` |

`cadre-host node list` confirms that the management API answers. With no nodes it prints ``Hosted nodes: none. Run `cadre-host join` to start one.``

### 2. Open the local UI

The UI is at `http://127.0.0.1:8765/` (or the port you chose) on the host machine. `cadre-host ui` prints the URL and opens it.

The UI listens on loopback only and has no login, so from another computer you reach it through an SSH forward. The local port can be any free one, so you can have several hosts open at once:

```bash
ssh -L 8765:127.0.0.1:8765 user@my-host
# then open http://127.0.0.1:8765 on your own computer
ssh -L 8766:127.0.0.1:8765 user@other-host   # a second host, at http://127.0.0.1:8766
```

### 3. Join with a QR code

Open **Add node** in the UI and click **Create a node for a phone to claim**, or run:

```bash
cadre-host join
```

Either one starts a node and shows a QR code with the same content as text. Scan the code with the Sereus app on the phone that owns the cadre, or paste the text into the app. The command waits and then prints:

```
✓ Claimed by owner 1a2b3c4d into cadre <partyId>
```

Check the result:

```bash
cadre-host node list
```

The node's line reads `joined`, names the cadre and the owner's key fingerprint, and ends with `connected` once the node holds a connection to the cadre.

- **Whose cadre.** The node joins the cadre of whoever scans the code. To host a node for a friend, join again and let the friend scan the new code.
- **Keep the code private.** Anyone who scans it claims the node. If the wrong person did, `cadre-host node reset <id>` replaces the node with a fresh one and a new code.
- **Reachability warning.** If the page or the command warns that the node cannot be reached from outside your network, a phone on your home network can still claim it. See [Reachability](#reachability) before relying on it away from home.

### 4. Or join with an invitation

When the cadre already has a member this machine can reach, such as another always-on node, the owner's app can copy a cadre invitation instead. Paste it under **Or paste a cadre invitation** on the Join page, or run:

```bash
cadre-host join --invitation "<the invitation text>"
```

The command prints `✓ Joined cadre <partyId> at member <peerId>` when a member admits the node.

This cannot add a cadre's first always-on node: its only members are phones, which nothing can dial, so the join fails with no member reachable. Use the QR code for that node. If the join failed because the member was offline, run `cadre-host node retry <id>` once it is back. If the cadre refused the invitation (expired, used up, or made for another device), remove the node and join with a new invitation.

### 5. Manage the nodes

```bash
cadre-host node list          # id, status, cadre, owner fingerprint, connected
cadre-host node remove <id>   # stop the node and delete its data on this machine
cadre-host node reset <id>    # remove it and start a fresh one with a new code
```

`<id>` is the `hn_…` id that the list and the UI show. Removing a node deletes its identity key and its copy of the cadre's data from this machine. The cadre keeps its entry for the node until the owner removes it in their app. There is no stop command: cadre-host restarts a node that crashes or dies in a reboot, with the same identity and ports, so a code already shown stays valid.

## Reachability

A phone away from home reaches a node through two ports: the node's TCP port and its WebSocket port. cadre-host works out where the machine sits and acts accordingly.

- **Behind a router.** cadre-host asks the router to map both ports over UPnP when a node starts. If that does not work, forward them yourself.
- **On a public IP address** (a VPS). Nothing needs mapping; the status shows the nodes as `direct`. Allow the two ports through the machine's firewall and your hosting provider's. The status prints a `ufw` command for them. Allow the [strand port range](#forward-the-strand-port-range) too (`sudo ufw allow 21000:21255/tcp`), which that command leaves out.

Check the result after installing and whenever your network changes:

```bash
cadre-host nat status   # network mode, router, external IP, and a verdict per node
cadre-host nat test     # run the probes again now
```

Each node reads `mapped` (UPnP), `manual` (forwarded by you, or reached only through your [TLS proxy](#reach-a-node-from-a-web-page-over-https)), `direct` (public IP) or `unreachable`. An `unreachable` node says why and what to do. The **Connectivity** page shows the same.

The verdict is worked out on this machine: nothing dials the node from outside ([Limits](https://github.com/gotchoices/sereus/blob/master/docs/hosting/cadre-host-nat.md#limits-and-accepted-tradeoffs)). To confirm a firewall or forward, test a port from another network, for example `nc -vz <public name> <port>`.

Three cases need a setting made by hand:

- **A cloud machine with a private interface address** whose provider forwards a public IP to it (AWS, GCP): `cadre-host nat settings --network public`.
- **A machine behind a router that also has a public address** on a second network card or a tunnel: `cadre-host nat settings --network lan`.
- **Carrier-grade NAT.** If your ISP shares one public address among customers, neither UPnP nor a port forward works, and the status says so. cadre-host cannot make such a node reachable from outside your network by itself; a [TLS proxy](#reach-a-node-from-a-web-page-over-https) on a machine outside it, joined to this one by a VPN or tunnel, can.

The verdicts above cover the two ports a phone dials. **Joining a strand shared by another party uses one more port per node:** every strand a node serves answers behind one shared WebSocket port, which cadre-host takes from 21000–21255 — one port per node, whatever strands come and go. cadre-host maps it over UPnP with the other two; where UPnP is not available, forward the range once ([Forward the strand port range](#forward-the-strand-port-range)). Behind carrier-grade NAT the router cannot open it, and without a TLS proxy outside that network such a strand stays stuck syncing — see [What each network mode makes joinable](https://github.com/gotchoices/sereus/blob/master/docs/hosting/cadre-host-nat.md#what-each-network-mode-makes-joinable).

### Forward ports by hand

1. Run `cadre-host nat status`. Under the unreachable node, **To fix** lists the ports to forward and the address of this machine to forward them to.
2. In your router's settings, forward each of those ports (TCP) to that address, on the same internal port number. Choose any external port; the same number is simplest.
3. Tell cadre-host the external ports you chose:

   ```bash
   cadre-host nat forward hn_abc123 --tcp 10003 --ws 10004
   ```
4. cadre-host tells the running node its new address, within a minute, and `nat status` shows the port as `manual`.

`cadre-host nat forward <id> --clear-tcp --clear-ws` forgets the forwards. cadre-host does not test the forward: it trusts the ports you give it. A node keeps its ports when it restarts, so the router rule stays valid until you remove the node. [Manual port forwarding](https://github.com/gotchoices/sereus/blob/master/docs/hosting/cadre-host-nat.md#manual-port-forwarding) has the details.

### Forward the strand port range

The ports above are each node's own two. The port a node's **strands** answer on is one out of a single host-wide range, so you forward the range once rather than a port per node — a node you add later takes another port out of the same range and needs no new router rule.

1. Run `cadre-host nat status`. **Strand ports** names the range (21000–21255 by default), which of it is in use, and the address of this machine to forward it to.
2. In your router's settings, forward that whole TCP range to that address, on the same port numbers. (Forwarding only the ports listed as in use also works, as long as you forward each new one when you add a node.)
3. Tell cadre-host:

   ```bash
   cadre-host nat settings --strand-range-forwarded
   ```

`--no-strand-range-forwarded` takes it back. As with the per-node forwards, cadre-host cannot test the rule from inside your network and trusts what you tell it; with the range declared forwarded it stops asking the router over UPnP for those ports.

### Reach a node from a web page over HTTPS

A browser refuses a plain `ws://` connection from a page served over HTTPS, so such a page can reach a node only through a proxy that answers `wss://`. cadre-host does not run that proxy or hold certificates; you run one and tell cadre-host where it answers.

1. Run `cadre-host nat status` and note the internal port on the node's **WebSocket** line and on its **Strands** line.
2. Set up a reverse proxy that holds the certificate for a DNS name, passes WebSocket upgrades on with the path unchanged, and sends the path `/` to the WebSocket port and every other path to the strand port. With [Caddy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy), on the same machine as the node:

   ```
   node.example.org {
     @control path /
     reverse_proxy @control 127.0.0.1:10004
     reverse_proxy 127.0.0.1:21000
   }
   ```

   Caddy obtains the certificate itself, provided the name's DNS record points at it and ports 80 and 443 reach it. On another machine, replace `127.0.0.1` with an address at which it reaches this one, over the LAN, a VPN or a tunnel.
3. Tell cadre-host the name and port, the same for both flags:

   ```bash
   cadre-host nat forward hn_abc123 --ws-tls node.example.org:443 --strand-tls node.example.org:443
   ```

   Or enter them under **A TLS proxy answers for this node** on the **Connectivity** page.

The node announces the `wss` address within a minute, beside its other addresses, and the next claim code carries it. cadre-host does not test the proxy. `--clear-ws-tls` and `--clear-strand-tls` forget it.

- **Give each further node its own name or port.** Every node's control connection uses the path `/`, so a proxy cannot tell two nodes apart at one name and port, and cadre-host refuses the second.
- **Never put the proxy in front of a node's health port.** Forwarded requests would look local there, which defeats a check that the caller is on the same machine ([cadre-cli README](https://github.com/gotchoices/sereus/blob/master/packages/cadre-cli/README.md#ports)).

[Ports reached through a TLS front](https://github.com/gotchoices/sereus/blob/master/docs/hosting/cadre-host-nat.md#ports-reached-through-a-tls-front) has the details.

### Set up dynamic DNS

A home connection's IP address changes, and a device that holds only the old address cannot find the node. A dynamic DNS name avoids that. To have cadre-host keep a DuckDNS name current:

1. Sign in at <https://www.duckdns.org/>, register a subdomain and copy your token.
2. Configure it. Omit `--token` to be prompted for it without echo.

   ```bash
   cadre-host nat ddns set duckdns --hostname mybox.duckdns.org --token <token>
   ```
3. Run `cadre-host nat status`. The `DDNS` lines show the hostname and the result of the last update. cadre-host updates the record when the IP changes, checking every 5 minutes.

If your router or another tool already updates a DNS name, tell cadre-host to use the name without updating it:

```bash
cadre-host nat ddns external --hostname mybox.example.com
```

### Choose the addresses in the claim code

A phone tries each address in the code in turn, so the code carries only addresses a phone can use: the public address (the DDNS name when set, otherwise the public IP) and one LAN address for phones at home. To change that, use **Settings → Claim code addresses** in the UI or set `claimAddresses` in `host.config.json`:

| Value | Effect |
|---|---|
| `{ "lan": "auto" }` | Default. This machine's address on the router's network; none on a public IP. |
| `{ "lan": "192.168.1.20" }` | Use this LAN address. |
| `{ "lan": "none" }` | No LAN address; phones use the public address only. |
| `{ "addrs": ["/dns4/node.example.org/tcp/443/wss"] }` | Use exactly these addresses and no others. |

The next code shown uses the change. Exact `addrs` apply to every node on this host and each code appends that node's own peer id, so leave `/p2p/…` off and use them only on a host with one node. A TLS proxy does not need them: [declare it for the node](#reach-a-node-from-a-web-page-over-https) and the code carries its address beside the others.

## Push credentials

An always-on node can wake a suspended phone app through Firebase Cloud Messaging (Android) or APNs (iOS) ([Push wake](https://github.com/gotchoices/sereus/blob/master/docs/strands/hibernation.md#push-wake)). This needs the push credentials of the app's publisher, so it applies when you publish the app your hosted nodes serve. Every node on the host receives the same credentials.

Storing the credentials is all that is needed. A node given them sends a wake by itself whenever another machine writes to a strand it stores. The steps here put the credentials in place.

1. **FCM.** In the [Firebase console](https://console.firebase.google.com), open the app's project, then **Project settings → Service accounts → Generate new private key**. The downloaded JSON contains `project_id`, `client_email` and `private_key`. Save the private key to a file.
2. **APNs.** In the [Apple Developer portal](https://developer.apple.com/account), under **Certificates, Identifiers & Profiles → Keys**, create a key with Apple Push Notifications service enabled and download the `.p8` file. Note the key id, your team id and the app's bundle id.
3. **Store them.**

   ```bash
   cadre-host push fcm  --project-id <id> --client-email <email> --private-key-file ./fcm-key.pem
   cadre-host push apns --key-id <id> --team-id <id> --bundle-id <id> --private-key-file ./AuthKey.p8
   cadre-host push status
   ```

`push apns` targets Apple's sandbox host, which development and TestFlight builds use. Add `--production` for an App Store build; a device token from one is rejected by the other. A node picks up new credentials the next time it is spawned. The `push` commands need no running service.

## CLI reference

`install`, `uninstall`, `start` and the `push` group work on files and the OS service directly. The `join`, `node`, `nat`, `status`, `ui` and `update` commands find the running host's management API, and accept three more options:

- `--port <port>`: the management API port.
- `--host <host>`: the management API host, default `127.0.0.1`. The API accepts only loopback names.
- `--data-dir <path>`: which install to look in, default `CADRE_HOST_DATA_DIR` or the platform data directory.

Without `--port` they use the port the running host recorded when it bound, which is not always the `uiPort` you installed with: if that port was taken, `start` moves to the next free one. The order is `--port`, then `CADRE_HOST_PORT`, then the record a running host left in its data directory, then `uiPort` from `host.config.json`, then 8765. `cadre-host status` prints which of those it used.

Every cadre-host response carries an `x-cadre-host` header, and these commands check for it before reading a reply. A reply without it means another program holds that port: they say so, say where cadre-host is listening instead, and exit 2. They also exit 2 when nothing answers at all, and 1 when cadre-host itself refuses the request.

### `cadre-host install [--non-interactive] [--data-dir <path>] [--ui-port <port>] [--no-upnp] [--auto-update] [--no-browser] [--no-service] [--node-path <path>]`

Set up the data directory and register the service ([Install](#install)). `--no-upnp` turns UPnP off from the start. `--auto-update` turns on [automatic updates](#updates); without it the installer asks, and a `--non-interactive` install leaves them off. `--no-browser` skips opening the UI. `--node-path` sets the Node.js binary the service runs; the default is the one running the installer. `--system` is accepted and fails: only per-user installs are supported.

### `cadre-host uninstall [--remove-data] [--yes] [--data-dir <path>]`

Stop and deregister the service. The data directory is kept unless you pass `--remove-data`, which deletes node identities, records and settings after a confirmation; `--yes` skips the confirmation and is required when stdin is not a terminal. `--data-dir` names the directory to delete when it is not the default.

### `cadre-host status [--data-dir <path>]`

Print whether the OS service is registered and running, then what is answering for this data directory: the host's address, process id, version and uptime, and how many nodes it runs in each state. The service lines alone do not say whether cadre-host is up — after `install --no-service` nothing is registered and you run `cadre-host start` yourself. It exits 0 whether or not a host is running; a host that is not running is a result, not an error.

### `cadre-host start [--data-dir <path>] [--no-tui]`

Run cadre-host in the foreground. The service runs this command; after `install --no-service` you run it yourself. The data directory comes from `--data-dir`, then `CADRE_HOST_DATA_DIR`, then the platform default. `--no-tui` has no effect. Do not run `start` beside a running service on the same data directory.

### `cadre-host ui [--no-browser] [--data-dir <path>]`

Print the UI's URL and open it in the default browser. Over SSH or with no display it prints the `ssh -L` command instead. The address is the running host's recorded one, falling back to `uiPort` from `host.config.json` (see the options above); `ui` does not call the API, so it does not check that the host is running. With no install to read it says so and exits 1 rather than guessing 8765.

### `cadre-host join [--invitation <encoded>] [--no-qr] [--no-wait] [--data-dir <path>]`

Start a hosted node. Without `--invitation`, show the code the owner's phone scans, wait for the claim and print `✓ Claimed by owner <fingerprint> into cadre <partyId>`. The text of the code goes to stdout alone and everything else to stderr, so `--no-qr`, which omits the QR code, can be piped. With `--invitation`, redeem a cadre invitation and print `✓ Joined cadre <partyId> at member <peerId>`, or `✗ Could not join: <reason>` and exit 1. `--no-wait` exits once the code is shown or the node started. Ctrl-C while waiting leaves the node as it is.

### `cadre-host node list [--data-dir <path>]`

Print every hosted node: id, status (`spawning`, `unclaimed`, `joining`, `joined` or `error`), cadre, the first 8 characters of the owner key, whether a joined node is connected, and the error of a failed one.

### `cadre-host node remove <id> [--data-dir <path>]`

Stop a hosted node and delete its record, its process and its working directory.

### `cadre-host node reset <id> [--no-qr] [--no-wait] [--data-dir <path>]`

Remove a hosted node and start a fresh one waiting to be claimed, then show its code and wait as `join` does. Use it for a node the wrong person claimed or one that failed. A node that joined by invitation is also replaced by one waiting to be claimed.

### `cadre-host node retry <id> [--no-wait] [--data-dir <path>]`

Start an invitation node again with the same invitation and identity, after no member could be reached, and wait as `join --invitation` does. The service refuses it for any other node, including one whose invitation the cadre refused.

### `cadre-host nat status [--json] [--data-dir <path>]`

Print the network mode, UPnP and router state, the external IP, whether carrier-grade NAT was detected, the overall reachability, the strand port range with the forward to make for it, and the DDNS state. Then, for each node: its verdict, its TCP, WebSocket and strand ports as internal → external with the source of the route, the TLS proxy declared for a port, its public addresses, and for an unreachable node the reason and the fix. `--json` prints the raw API response.

### `cadre-host nat test [--json] [--data-dir <path>]`

Run router discovery and the external IP probes again, then print the status.

### `cadre-host nat settings [--network <auto|lan|public>] [--upnp] [--no-upnp] [--strand-range-forwarded] [--no-strand-range-forwarded] [--data-dir <path>]`

Set the network mode, turn UPnP on or off, or declare the strand port range forwarded on your router. `auto` (the default) picks `public` when an interface holds a public IPv4 address. Turning UPnP off releases the router's mappings and keeps the ports you forwarded by hand. `--strand-range-forwarded` stops UPnP being asked for the strand ports and treats each as reached at its own number ([Forward the strand port range](#forward-the-strand-port-range)).

### `cadre-host nat forward <nodeId> [--tcp <port>] [--ws <port>] [--ws-tls <name:port>] [--strand-tls <name:port>] [--clear-tcp] [--clear-ws] [--clear-ws-tls] [--clear-strand-tls] [--clear] [--data-dir <path>]`

Record what you set up to reach one node, or forget it. `--tcp` and `--ws` are the external ports your router forwards to the node's TCP and WebSocket ports, whole numbers from 1 to 65535. `--ws-tls` and `--strand-tls` are the DNS name and port, such as `node.example.org:443`, where a [TLS proxy](#reach-a-node-from-a-web-page-over-https) answers for its WebSocket and strand ports. Each flag changes only its own value; `--clear` forgets all four. If that changes where the node is reachable, the running node is told within a minute; it is not restarted.

### `cadre-host nat ddns set <provider> --hostname <hostname> [--token <token>] [--data-dir <path>]`

Have cadre-host keep a dynamic DNS record current. The only `<provider>` is `duckdns`. Without `--token` the command prompts for it; when stdin is not a terminal the flag is required.

### `cadre-host nat ddns external --hostname <hostname> [--data-dir <path>]`

Use a hostname that something else keeps current. cadre-host puts it in the nodes' addresses and never updates it.

### `cadre-host push fcm --project-id <id> --client-email <email> [--private-key-file <path>] [--private-key <pem>] [--data-dir <path>]`

Store Firebase Cloud Messaging service-account credentials. Give the key as a file (preferred) or inline; one of the two is required.

### `cadre-host push apns --key-id <id> --team-id <id> --bundle-id <id> [--private-key-file <path>] [--private-key <pem>] [--production] [--data-dir <path>]`

Store an APNs auth key. `--bundle-id` is the app's bundle id. `--production` selects Apple's production host instead of the sandbox.

### `cadre-host push options [--cooldown-ms <ms>] [--debounce-ms <ms>] [--data-dir <path>]`

Set push timing. `--cooldown-ms` is the minimum time between two wakes of the same peer for the same strand. `--debounce-ms` is how long a strand's changes are collected into one wake.

### `cadre-host push clear <target> [--data-dir <path>]`

Remove stored push credentials. `<target>` is `fcm`, `apns` or `all`.

### `cadre-host push status [--data-dir <path>]`

Print which push platforms are configured, the APNs bundle id and host, and the timing options. It prints no key material.

### `cadre-host update [--check] [--auto <on|off>] [--data-dir <path>]`

Look up the latest release on npm and, when it is newer, install it the way this cadre-host was installed and wait until the restarted host reports it ([Updates](#updates)). `--check` only says whether a newer release exists. `--auto on` or `--auto off` turns automatic updates on or off and exits. It exits 1 when the install cannot update itself, and says why.

## Configuration

| Environment variable | Read by | Meaning |
|---|---|---|
| `CADRE_HOST_PORT` | `join`, `node`, `nat`, `status`, `ui` | Overrides the port the running host recorded |
| `CADRE_HOST_DATA_DIR` | every command that takes `--data-dir` | Default for `--data-dir` |
| `CADRE_HOST_UPDATE_MANIFEST_URL` | `start` | Where to fetch the update manifest; overrides `updates.manifestUrl` |
| `CADRE_HOST_UPDATE_DEV_KEY` | `start` | Development only: a different key for verifying update manifests |

`host.config.json` holds these settings. The UI's Settings page edits `updates` and `claimAddresses`. To change `uiPort`, edit the file and restart the service.

| Key | Default | Meaning |
|---|---|---|
| `uiPort` | 8765 | Port of the UI and management API |
| `dataDir` | per platform | The data directory, fixed at install |
| `updates.autoApply` | `false` | Install updates without asking |
| `updates.manifestUrl` | unset | Another update manifest URL |
| `claimAddresses` | `{ "lan": "auto" }` | [Addresses in the claim code](#choose-the-addresses-in-the-claim-code) |
| `extensions` | unset | [Extension packages](#extension-packages) the nodes load |
| `connectionCounts` | unset | [Connection counts](#connection-counts) every node on this machine shares |

The file also holds `push`, the settings of `cadre-host push` that are not secret (APNs bundle id and host, timing), and a record of the install. Network mode, UPnP, forwarded ports and DDNS are kept in `nat.json` and set with `cadre-host nat` or the Connectivity page; the `upnpEnabled` value in `host.config.json` records the install-time answer and is not read afterwards.

### Connection counts

How many other machines a node on this host stays connected to, and how fast inbound connections may arrive at it, are this machine's capacity, so one setting covers every node it runs:

```json
"connectionCounts": {
  "maxConnections": 64,
  "inboundConnectionThreshold": 20,
  "maxIncomingPendingConnections": 30
}
```

Each count is optional and each is a whole number of 1 or more. A count you leave out keeps its default, and the default for connections held is 16 — low enough that several nodes on this machine reconnecting together after a relay restart can turn each other away. What each count bounds is in [Network options](https://github.com/gotchoices/sereus/blob/master/docs/cadre/node.md#network-options).

There is no page and no command for this one: edit `host.config.json`, and like the extension list below it applies the next time a node starts.

### Extension packages

A node this host runs can load extra packages — a notifier, a service that answers the cadre's phones — that you choose and that work on the cadre's data with no app open ([Packages an operator loads on a machine](https://github.com/gotchoices/sereus/blob/master/docs/cadre/extensions.md#packages-an-operator-loads-on-a-machine)).

**Notices come with cadre-host.** With no `extensions` key in `host.config.json`, every node loads the notifier (`@serfab/cadre-notifier`, installed with cadre-host), which tells a cadre's people through a notification service they chose, such as ntfy, that something arrived while they were away. It does nothing for a cadre until someone turns notices on in their app, and it needs outbound HTTPS. To turn it off, set `"extensions": []`. A list of your own replaces it: include `{ "module": "@serfab/cadre-notifier/node" }` to keep it.

Install the package where cadre-host runs, in the same Node environment as the `cadre-cli` it spawns, then name it in `host.config.json`:

```json
"extensions": [
  { "module": "@example/sereus-notifier", "options": { "topic": "home-5f2a" } }
]
```

Every node on this host loads that list. `PUT /api/settings` writes the same key, and `PUT /api/hosted-nodes/<id>/extensions` with `{ "extensions": [...] }` gives one node a different list — which **replaces** the host-wide one for that node rather than adding to it; `{ "extensions": null }` puts it back on the host-wide list. There is no page for either yet and no `cadre-host` command.

A `module` is a package name or an **absolute** path to the module's entry file. A relative path is resolved against the config file the node itself reads, which is the one cadre-host generates for it — not `host.config.json`.

A package only does something for a cadre once an owner installs that extension from their app; until then it is loaded and idle, which `GET /status` on the node's health port reports. A package you name that is not installed on this machine stops the node from starting, and the node's log and status say which one.

**A change applies the next time a node starts.** Nothing asks a running node to restart: `cadre-host node reset` makes a *new* node that has to be claimed again, and restarting the service re-attaches to the children rather than respawning them. Set the list before you add nodes, or wait for the machine's next reboot.

## Updates

cadre-host asks npm for the latest release when it starts and every 24 hours, through the machine's own npm configuration. By default it only tells you: the UI shows a banner, and you update with **Apply** there or with `cadre-host update`. To take each release as it comes out, turn on automatic updates: at install (`--auto-update`, or the installer's question), on the Settings page, or with `cadre-host update --auto on`.

An update installs the release the way this cadre-host was installed, then restarts the service:

- **A global install** (`npm install -g`) is updated with `npm install -g`. npm's global folder must be writable by the account the service runs as; when it is not, the update is refused before anything is installed.
- **A folder install** (`npm install` in a folder, as under [Install](#install)) is updated in that folder.
- **Anything else**, such as a linked source checkout, is not updated; `cadre-host update` says where it is running from.

If the install fails, the previous version is reinstalled and the error is shown. [Updates](https://github.com/gotchoices/sereus/blob/master/docs/hosting/cadre-host.md#updates) has the details, including the optional signed manifest. Scripts for updating several machines over SSH, and for opening a remote UI, are in [`contrib/`](https://github.com/gotchoices/sereus/blob/master/packages/cadre-host/contrib/README.md).

## Local UI

The UI has five pages.

- **Home.** Service version, update notice, and how many nodes are joined, waiting and reachable.
- **Connectivity.** Network mode, UPnP, DDNS, a reachability test, and each node's ports and public addresses with a form for ports you forwarded.
- **Nodes.** Each node's status, cadre and owner fingerprint; a node's page adds its log, its code while it waits, and Reset, Retry and Remove.
- **Add node.** **Create a node for a phone to claim**, **Create a node and join with it** (for a pasted invitation), and the nodes still waiting, each with its claim code.
- **Settings.** Updates, claim code addresses and install details.

## Files it writes

The default data directory is `~/.local/share/cadre-host` on Linux (or `$XDG_DATA_HOME/cadre-host`), `~/Library/Application Support/CadreHost` on macOS and `%LocalAppData%\CadreHost` on Windows.

| Path | Contents |
|---|---|
| `<dataDir>/host.config.json` | Install settings |
| `<dataDir>/host.runtime.json` | The running host: bound port, pid, version, start time. Written when it binds, removed on a clean stop |
| `<dataDir>/nat.json` | Network mode, UPnP, forwarded ports, DDNS hostname |
| `<dataDir>/hosted-nodes.json` | One record per node, including claim secrets and invitations |
| `<dataDir>/update-state.json` | Last update check and its result |
| `<dataDir>/nat-secrets.json` | DDNS token and push keys, only when no OS keychain is available |
| `<dataDir>/orchestrator/state.json` | Running processes and their ports |
| `<dataDir>/orchestrator/<id>/` | One node: `identity.key`, `cadre.json`, `storage/`, `node.log`, and the node's own state files |
| `<dataDir>/logs/` | Service output on macOS and Windows |
| `~/.config/systemd/user/cadre-host.service` | Linux service unit |
| `~/Library/LaunchAgents/com.serfab.cadre-host.plist` | macOS LaunchAgent |

With a keychain, secrets are stored there under the service name `sereus-cadre-host`. Without one, cadre-host prints a warning and uses `nat-secrets.json` with mode 0600. Windows has no file modes, so that file is readable by other accounts that can reach the folder. When push credentials are configured, each node's `cadre.json` also contains them.

A node whose `identity.key` is lost cannot be restored; the owner removes it from the cadre and claims a new one.

## Limits

- **Per-user install only.** `cadre-host install --system` fails. There is no install under a dedicated system user.
- **No login.** Any account on the machine can call the management API. Do not run cadre-host on a machine with users you do not trust.
- **Carrier-grade NAT.** A node behind it cannot be reached from outside the home network, because hosted nodes do not use relays. No forward and no UPnP mapping helps, the strand range included. A [TLS proxy](#reach-a-node-from-a-web-page-over-https) on a machine outside that network is the one way in.
- **UPnP only.** NAT-PMP is not supported. UPnP 1.0 and 2.0 routers are both found; forward ports by hand for a router with UPnP turned off.
- **Updates use `npm install -g`.** They update a global install whose npm prefix your account can write. A folder install is not updated by **Apply**: run `npm install @serfab/cadre-host@latest` in its folder and restart the service.
- **No storage limit.** A node stores all the shared data of its cadre's strands.
- **Hosted nodes send no push wake.** [Push credentials](#push-credentials) says why.
- **No way to restart one node.** Push credentials and [extension packages](#extension-packages) are read as a node starts, and there is no Restart action, so a change to either waits for the node's next start.
- **NSSM is not bundled.** On Windows you install it yourself.

## Development

`yarn workspace @serfab/cadre-host build` compiles the server and builds the UI into `dist/ui/`. Without the UI build the server still answers the API and serves a placeholder page. `yarn workspace @serfab/cadre-host dev:ui` runs the UI on port 5173 and proxies API calls to `127.0.0.1:8765` (or `CADRE_HOST_PORT`).

Every command needs a `###` heading under [CLI reference](#cli-reference) in this file; `src/bin/__tests__/cli-reference.test.ts` checks both directions.

## More

- [cadre-host design](https://github.com/gotchoices/sereus/blob/master/docs/hosting/cadre-host.md): deployment model, joining, respawn, updates.
- [cadre-host NAT, DDNS and reachability](https://github.com/gotchoices/sereus/blob/master/docs/hosting/cadre-host-nat.md): router mappings, forwards, and what each deployment makes joinable.
- [cadre-host management API](https://github.com/gotchoices/sereus/blob/master/docs/hosting/cadre-host-api.md): routes, events and writable settings.
- [Adding and removing machines](https://github.com/gotchoices/sereus/blob/master/docs/cadre/membership.md): claims and cadre invitations.
- [Concepts](https://github.com/gotchoices/sereus/blob/master/docs/concepts.md): cadres, parties, strands.
