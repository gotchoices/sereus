# Notifiers: telling a person something has arrived

Built in cadre-client (`@serfab/cadre-client`) on the sereus 2.3 extension mechanism.

A party's always-on machines (cadrons) hold its strands while its phones sleep. This design lets
them tell the person, once, that something new has arrived, through a notification service the
person chose (for example [ntfy](https://ntfy.sh)), with a link that opens the app. It needs no
push credential: the person owns the address the notice is sent to.

It complements, and does not replace, the two existing channels:

- **Push wake** ([hibernation](../strands/hibernation.md#push-wake), [push network](push-network.md)):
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
`notifier` **extension** (`docs/cadre/extensions.md`; cadre-client `src/notifier-extension.ts`):
tables in the control database that every machine of the party reads. The first device to turn
notices on installs the extension, which is the party's consent and needs an owner key. Each row has
one writer, so nothing conflicts:

| Table | Written by | Columns |
|---|---|---|
| `Registration` | the device | `Device` (its peer id), `SAppId`, `Provider`, `Config`, `Title`, `Body`, `Link`, `At` |
| `Seen` | the device | `Device`, `SAppId`, `At` (last in the app), `Present` (in the app now) |
| `Sent` | each sending machine | `Sender`, `Device`, `SAppId`, `At`, `Ok`, `Error` |

`Config` is the provider's settings as one [Apprise](https://github.com/caronc/apprise)-style string
(`ntfys://ntfy.sh/<topic>`, `jsons://host/path` for a webhook). It holds secrets: party-private and
never logged.

Two registrations with the same `Config` get one notice: the person subscribed one address on two
devices.

## Providers

A provider is a small descriptor plus a sending adapter, so services can be added without changing
the record:

- **Sending (on the cadron):** one HTTPS request built from the notice (title, text, link), per
  provider: ntfy `POST {server}/{topic}` with `Title` and `Click` headers; Pushover
  `POST api.pushover.net/1/messages.json` (`token`, `user`, `url`); Gotify `POST {server}/message`
  (`X-Gotify-Key`, click URL in `extras`); a generic webhook POSTs JSON. A provider without a link
  field gets the link in the text.
- **Setup (in cadre-client):** what the user must supply, and how the secret is made:
  - *Topic-style* (ntfy, self-hosted ntfy): the app generates the secret (a random topic of about
    128 bits) and hands it to the service's app: on Android by a subscribe link
    (`ntfy://<host>/<topic>?display=<app name>`), elsewhere by copying it.
  - *Account-style* (Pushover, Gotify, Telegram, Echobell, Pocket Alert, a webhook): the service
    makes the secret; the user copies in what it gives (a user key, a server URL and token, a
    webhook URL).

ntfy and the generic webhook come first; each further provider is a descriptor and an adapter.

## When a notice is sent

The cadron side is a package an operator loads on an always-on machine
(`@serfab/cadre-client/notifier-node`, named in cadre-cli's or cadre-host's `extensions`). It starts
once the party has installed the extension, listens to the node's strand arrivals and applies
`planNotices`:

1. Arrivals within `debounceMs` (2 s) on strands of one app are one evaluation.
2. **Nobody is told while any of the person's devices is in that app** (a `Seen` row with `Present`
   fresher than 5 minutes; a device in the app marks every 2). An arrival carries no writer
   identity, so this stands in for "not your own write". What is held back this way is planned
   again when that presence goes stale: a device's "left" mark is a queued write, and on a phone it
   usually waits for the app's next start, because the system suspends the app first. So a person
   who just left is told at most about 5 minutes later.
3. An arrival within 15 s after a device's last mark is taken as that device's own write (a write
   made just before leaving reaches the machine after the leave mark).
4. A device is told only if the arrival is newer than its last visit and nothing was sent to it
   since that visit: **once, then not again until it has been back.**

The app writes `Seen` through cadre-client: on coming to the foreground, every 2 minutes while
there, and on leaving.

## Exactly one sender

A party may have one cadron or a hundred; the person should get one notice. Each machine waits its
own delay before sending to a device (a stable hash of machine and device, up to `graceMs`, 8 s),
then re-reads `Sent`. If another machine has recorded the notice, it does not send. The sender
records `Sent` for every registration sharing the address, and records failures there too, where
the app shows them; a failed notice is tried again on the next arrival.

Two machines that cannot see each other's `Sent` rows in time can both send. That duplicate is
accepted, since the extension database has no atomic claim (below).

## Where it runs

- **cadre-client:** everything:
  - the provider descriptors, settings, the setup handover and sending (`notifier.ts`);
  - the per-device model (`notifier-model.ts`) and its backend over the extension
    (`sereus/notifier-backend.ts`);
  - the tables and the rule (`notifier-extension.ts`);
  - the cadron package (`notifier-node/`).

  An app turns it on by passing `notice` and `notifierSAppId` to `createCadreClient`.
- **cadre-core:** nothing notifier-specific; the 2.3 extension mechanism and node packages.
- **cadre-host / cadre-cli:** the operator lists the package for a node:
  `{ "module": "@serfab/cadre-client/notifier-node" }`. The machine needs outbound HTTPS.
- **The app:** its title, text and link; routing the link when opened; the settings screen.

## What the 2.3 extension mechanism does not give us yet

- **No writer identity on an arrival.** Without it, "not your own write" is approximated by
  presence, and an arrival while the person is in the app on another device tells nobody.
- **No atomic claim.** The extension database has no conditional write, so "exactly one sender"
  is a staggered delay plus a re-read, and partitioned machines can both send.
- **No client-side call to a package's protocol.** `extensionProtocolId` is exported, but there is
  no helper for an app to ask a cadron to send a test notice, so "test" is sent from the device
  itself.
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
- **Choosing a service for the person.** Nothing ships with a default endpoint.

## Open questions

- The grace period and debounce defaults.
- iOS: the ntfy app on iOS delivers notices from ntfy.sh (which forwards through its own APNs). A
  self-hosted ntfy server must be configured to forward through ntfy.sh for iOS.
- Whether presence writes from a busy app need batching (they are queued extension writes).
