# Notifiers: telling a person something has arrived

Built as `@serfab/cadre-notifier` (shared parts and the cadron side) and cadre-client (the app
side), on the sereus 2.3 extension mechanism ([extensions](extensions.md)).

A party's always-on machines (cadrons) hold its strands while its phones sleep. The notifier lets
them tell the person, once, that something new has arrived, through a notification service the
person chose (for example [ntfy](https://ntfy.sh)), with a link that opens the app. It needs no
push credential: the person owns the address the notice is sent to.

It complements, and does not replace, the two other channels:

- **Push wake** ([hibernation](../strands/hibernation.md#push-wake), [push network](../design/push-network.md)):
  a data-only wake of the app through APNs/FCM. It needs the app publisher's credential.
- **Reminders** (an app feature): a local reminder to look, on a timer, knowing nothing of arrivals.

A notifier sends a **visible notice**, not a wake. The notification service's own app shows it, and
the app is opened only when the person taps the link.

## What a notice carries

The app's name, a fixed line of text, and a link. **Never** who wrote, what they wrote, or which
strand: the notification service can read everything it carries. For example:

```
Title: Sereus Chat
Body:  New messages in Sereus Chat
Click: https://sereus.org/chat/open
```

The link is `https` so that it opens the installed app (Android App Links, iOS universal links,
served from `sereus.org/.well-known/`) and otherwise falls back to a web page that says how to get
the app. Each app supplies its own text and link; a link names no strand or person.

## Registration: per device, at the person's option

A device registers itself, if and when its user chooses to. The records live in the party's
`notifier` **extension** ([extensions](extensions.md); the tables are declared in
`@serfab/cadre-notifier`'s `extension.ts`): tables in the control database that every machine of
the party reads. The first device to turn notices on installs the extension, which is the party's
consent and needs an owner key. Each row has one writer, so nothing conflicts:

| Table | Written by | Columns |
|---|---|---|
| `Registration` | the device | `Device` (its peer id), `SAppId`, `Provider`, `Config`, `Title`, `Body`, `Link`, `At` |
| `Seen` | the device | `Device`, `SAppId`, `At` (last in the app), `Present` (in the app now) |
| the [task](tasks.md#tables) tables | the party's machines | each notice as a task: who sent it, when, and whether it went |

`Config` is the provider's settings as one [Apprise](https://github.com/caronc/apprise)-style string
(`ntfys://[token@]host/<topic>`, `jsons://host/path` for a webhook). It holds secrets (a topic, a
token, a webhook URL), which are never logged. They are not private to the device: the row
replicates to every machine of the party, including an always-on node a third party hosts for it,
which keeps a copy on its disk.

A change to the registration is a queued write, and a cadron acts on the registration it already has
until the change arrives. The status that cadre-client reports says so. `saving` is true until another
machine of the party holds the change, read from the extension's
[`extension-writes` record](action-progress.md#extension-writes); a presence mark counts toward the same
record, so one written meanwhile can prolong it, and one written alone does not show. `saveFailed` is
true when the change was refused on its way and has to be made again. cadre-client acknowledges each
refused write of this extension itself, because only it holds the handle, and one left unacknowledged
would keep the party's settings from ever reading saved.

Two registrations with the same `Config` get one notice: the person subscribed one address on two
devices.

## Providers

A provider is a small descriptor plus a sending adapter, so services can be added without changing
the record. Two are built:

- **ntfy** is *topic-style*: the app generates the secret (a random topic of about 128 bits) on
  ntfy.sh or the person's own https server, and hands it to the ntfy app: on Android by a subscribe
  link (`ntfy://<host>/<topic>?display=<app name>`), elsewhere by copying it. A notice is
  `POST https://{server}/{topic}` with `Title` and `Click` headers, and a bearer token when the
  server needs one.
- **A web address** (webhook) is *account-style*: the service makes the secret and the person
  pastes the URL it gives. A notice is a JSON `POST` of `title`, `message` and `click`.

Each is one HTTPS request built from the notice. A further provider (Pushover, Gotify and the like)
is a descriptor and an adapter; one without a link field would carry the link in the text.

## Where a notice may go

Any member of the party can name the address a cadron sends to, in a `Registration` row or a test
request, and the cadron sends from inside its own network. An address on that network would let a
member use the cadron against it: cadre-host's management API listens on plain-http loopback with
no login ([No login](../hosting/cadre-host.md#no-login)), and a LAN or a cloud metadata service
answers the same way. So a notice goes only where any machine on the internet could send it:

- **https only.** `ntfy://` and `json://` (plain http) are refused when settings are made and again
  when a notice is sent.
- **No private host.** `localhost`, `*.localhost`, and an IP literal that is loopback, private
  (10/8, 172.16/12, 192.168/16), link-local, CGNAT (100.64/10), unique-local (fc00::/7),
  unspecified, or one of these inside an IPv4-mapped, -compatible or NAT64 IPv6 address are
  refused. This check is platform-neutral, so a device applies it too.
- **Resolved names are checked on the cadron.** Before sending, the cadron resolves the host name
  and refuses it if any address it resolves to is in those ranges.
- **No redirects.** A redirect could lead anywhere, so it fails the send.
- **Ten seconds.** A send that has not finished by then fails, and a stopping package ends the sends
  it has under way.
- **A remote test learns only "sent" or "not accepted".** The status, error text or refusal reason
  would tell the asking member what answers at an address the cadron can reach; the cadron logs
  them instead.

## When a notice is sent

The cadron side is a package an always-on machine loads (`@serfab/cadre-notifier/node`): cadre-host
loads it on every node it runs unless its settings say otherwise, and cadre-cli loads it when its
`extensions` name it. It starts once the party has installed the extension, listens to the node's
strand arrivals and applies `planNotices`:

1. Arrivals within `debounceMs` (2 s) on strands of one app are one evaluation.
2. **Nobody is told while any of the person's devices is in that app.** An arrival carries no
   writer identity, so this stands in for "not your own write". Presence comes from two places,
   and the newer counts:
   - **A message.** When the app comes to the front or leaves it, the device tells each cadron it
     is connected to, over the notifier's protocol (`/sereus/ext/notifier/notifier/1.0.0`). That
     is one round trip, which fits in the few seconds a phone has after leaving the app; a durable
     write does not (it is queued, and the system suspends the app before it goes out). The
     cadron holds it in memory. It carries the device's own time, the one its `Seen` row carries,
     so a visit heard this way and one read from `Seen` compare by one clock.
   - **The `Seen` row**, written every 2 minutes while in the app and on leaving, which every
     cadron reads, including one the device was not connected to. A `Present` mark counts for 5
     minutes. What is held back by a mark is planned again when it goes stale, so a person whose
     device could not say it left is told at most about 5 minutes later.
3. An arrival within 15 s after a device's last mark is taken as that device's own write (a write
   made just before leaving reaches the machine after the leave mark).
4. A device is told only if the arrival is newer than its last visit, and only once for that
   visit: **once, then not again until it has been back** ([exactly one sender](#exactly-one-sender)).

The app reports presence through cadre-client's notifier model (`present(true|false)`), which
sends the messages and writes `Seen`.

A device can also ask a cadron, over the same protocol, to send a **test notice** to settings not
yet saved. That proves the cadron, not only the phone, can reach the service. With no cadron
connected or none running the package, the device sends the test itself.

## Exactly one sender

A party may have one cadron or a hundred; the person should get one notice. Each notice is a
[cadre task](tasks.md) that every machine derives with the same key, so one machine sends it and the
others see that it has:

- **The key** is a hash of the notification address, the app, and a round: one past the latest
  notice task to that address that is settled. Only cadrons write the task results that count, and
  a cadron counts those another cadron told it of before their rows arrive, so cadrons that reach
  each other compute the same key. The device's visits are not in the key: a cadron's copy of
  `Seen` can lag another's for as long as the device is away
  (sereus#95).
- **Once per visit is decided at the turn.** The machine whose turn it is plans again, since the
  person may have come back in the meantime, and sends only if the device has visited since the
  visit the last notice went for. A sent notice records that visit in its row.
- **A notice no longer needed** by the turn is recorded as done, with the reason. That does not
  count as telling the device: the next arrival starts a new round.
- **A cadron that sees no visit since the last notice** derives nothing. If another cadron does see
  one, it derives the notice and sends it, a slot later at most.
- **A failed notice** is tried by the next machine at once. Once every machine that is up has failed
  it, it is given up, and the next arrival starts a new round with a new key, so it is tried again
  then.
- **The device reads the outcome** from the task rows under its address's key prefix: when a notice
  last went, and the last failure (`noticeDelivery`).

Two machines that cannot see each other's task rows in time can both send. That duplicate is
accepted ([what "once" means](tasks.md#what-once-means)).

The extension's version 1 recorded sends in a `Sent` table. Version 2 no longer writes it, and keeps
it declared, because a later version of a schema cannot drop a table
([what a new version may change](control-schema.md#what-a-new-version-may-change)).

## Where it runs

- **`@serfab/cadre-notifier`**, what both sides share and the cadron's side:
  - the shared entry point, which loads nothing of the stack: the services, their settings and
    sending (`service.ts`); where a notice may go (`address.ts`); the extension's tables
    (`extension.ts`); the protocol (`protocol.ts`);
  - `@serfab/cadre-notifier/node`, the package a cadron loads: the rule (`plan.ts`), presence held
    in memory, name resolution for the address check, and the notice task, run by a
    `@serfab/cadre-task` runner, that sends.
- **cadre-client**, the app's side, depending on cadre-notifier's shared entry and re-exporting it:
  the per-device model (`notifier-model.ts`), its backend over the extension and the protocol
  (`sereus/notifier-backend.ts`), and calls to the package on a cadron
  (`sereus/extension-call.ts`, over cadre-core's `callExtensionProtocol`). An app turns it on by passing `notice` and `notifierSAppId` to
  `createCadreClient` ([the cadre client](cadre-client.md#notices)).
- **cadre-core:** nothing notifier-specific; the 2.3 extension mechanism and node packages.
- **cadre-host:** depends on cadre-notifier and loads it on every node by default
  (`"extensions": []` in `host.config.json` turns it off). **cadre-cli** on its own: name it in
  `extensions` (`{ "module": "@serfab/cadre-notifier/node" }`). The machine needs outbound HTTPS.
- **The app:** its title, text and link; routing the link when opened; the settings screen.

## Limits and accepted tradeoffs

- **https to a public host only.** A self-hosted ntfy on a LAN, or any plain-http service, cannot
  be used: sending there is what would let a party member reach the cadron's own network. Revisit
  if a machine's operator can name hosts it trusts, outside the party's reach.
- **A name is checked when resolved, not when connected.** `fetch` resolves the name again, so a
  name whose records change in between (DNS rebinding) can still land on a private address. Pinning
  the request to the checked address needs a lower-level HTTP client than `fetch`. Revisit if
  notices move off `fetch`.
- **Every party machine can read every device's service secret.** `Config` replicates with the
  rest of the extension, to a third-party host's disk too, and anyone holding a topic can read and
  send to it. Revisit when the control database can hold a value only some machines decrypt.
- **`Registration.Device` is not checked against the writer.** Any machine of the party can write
  or delete another device's row; the extension's trust boundary is the party
  ([the trust boundary](extensions.md#the-trust-boundary)).
- **An idle default costs a control read a minute.** cadre-host loads the package on every node, and
  until the party installs the extension the host re-checks it every
  `EXTENSION_ACTIVATION_RETRY_MS` (60 s). `"extensions": []` removes it.
- **A test asks every connected cadron,** so the service may receive one test notice per cadron.
  (ticket `debt-notifier-follow-ups`)
- **Smaller costs and races** (presence written every 2 minutes, a second install on retry, a slow
  send sent twice from one machine, the model's timers never disposed) are listed in ticket
  `debt-notifier-follow-ups`.
- **A cadron that reaches no other machine of the party reads its own view.** An extension's
  database is always in offline mode, and its gate is closed while this machine reaches none of the
  party's other machines, so a read then is served from this machine's view without a refresh:
  with the device away, a cadron whose sibling cadrons are down. A registration
  the device wrote is seen only once a read has refreshed after it landed: the package reads on
  every presence message, which arrives only while the device is reachable. A cadron that starts,
  or restarts, in that state, and has not refreshed since the registration, sends nothing until the
  device is back (sereus#95).
- **Visits are compared by the device's clock.** A device whose clock is set back gets no notice
  until its clock passes the visit the last notice went for. Comparing by one clock avoids the skew
  between devices and cadrons. Revisit if a device counts its visits instead.
- **A visit no cadron heard of is not a visit.** A cadron learns of one from the device's message,
  which only cadrons connected to the device receive, or from `Seen`, which may not reach it while
  the device is away (sereus#95). If neither reached any cadron, the device is taken as not back
  and is not told again until a cadron learns of a later visit.
- **No writer identity on an arrival.** Without it, "not your own write" is approximated by
  presence, and an arrival while the person is in the app on another device tells nobody.
- **No atomic claim.** A notice is a task done at least once, not at most once, so partitioned
  machines can both send ([cadre tasks](tasks.md#limits-and-accepted-tradeoffs)).
- **Notice records grow.** Each notice adds task rows that every machine of the party stores and
  nothing removes ([cadre tasks](tasks.md#limits-and-accepted-tradeoffs)). Finding the ones for an
  address reads the whole `TaskDone` table. Revisit when old task rows can be removed.
- **A device that disconnects is not taken as having left.** The package context reports the party's
  machines joining and leaving reach ([the party's other machines](extensions.md#the-partys-other-machines)),
  devices included, and the notifier does not use it yet. Using it would cover a phone killed before
  it could say it left.
- **Provider-hosted nodes cannot load packages,** so a person whose only always-on machine is a
  provider's gets no notices.
- **A party of servers alone cannot install** (installing needs an owner key, which only devices
  hold), which is as intended.

## Not in scope

- **Waking the app.** On Android a UnifiedPush distributor (ntfy is one) could later wake the app
  silently, so it syncs and posts its own notification with real content. That is push wake without
  a publisher credential, and a separate step.
- **Content in notices.** A per-registration opt-in for richer text (who wrote) could come later; it is
  off by design.
- **Choosing a service for the person.** ntfy.sh is only the default server once the person picks
  ntfy; nothing is sent until they set a service up.

## Open questions

- The slot (4 s) and debounce (2 s) defaults.
- iOS: the ntfy app on iOS delivers notices from ntfy.sh (which forwards through its own APNs). A
  self-hosted ntfy server must be configured to forward through ntfy.sh for iOS.
- Whether presence writes from a busy app need batching (they are queued extension writes).
