# Notifiers: telling a person something has arrived

Design, not built.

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

A device registers itself, if and when its user chooses to. A record per registration lives in the
party's control database, so every machine of the party can see it:

| Field | Meaning |
|---|---|
| `Id` | the registration |
| `DeviceId` | the machine (peer id) that registered, and whose visits clear it |
| `SAppId` | the app that registered (its text and link come with it) |
| `Provider` | the service: `ntfy` and `webhook` first; `pushover`, `gotify` and others as descriptors are added |
| `Config` | that provider's settings, as one string: an [Apprise](https://github.com/caronc/apprise)-style URL (`ntfys://ntfy.sh/<topic>`, `pover://<user>@<token>`, `gotify://<host>/<token>`, or a webhook URL). Holds secrets: party-private, never logged |
| `Title`, `Text`, `Link` | what the app asked to be sent |
| `SeenAt` | the last time this device was in the app |
| `NotifiedAt` | the last time a notice was sent for this registration |

Two registrations with the same `Config` are one notice: the person subscribed one address on
two devices. The sender notifies once per endpoint, and a visit on any of the devices that share it
clears it.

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

A machine that holds the party's strands sends a notice for a registration when:

1. a commit **by another party** lands in a strand the party is a member of, with the registration's
   app (`SAppId`),
2. after the device was last in the app (`commit time > SeenAt`), and
3. no notice has gone since (`NotifiedAt <= SeenAt`).

Then it records the notice (`NotifiedAt := now`) and sends it. Nothing more is sent for that
registration until the device visits again (`SeenAt` moves past `NotifiedAt`). A device that is in
the app keeps `SeenAt` current, so nothing is sent while the person is looking.

`SeenAt` is written by the app, through cadre-client: on coming to the foreground, while in the
foreground (at most every few minutes), and on leaving.

## Exactly one sender

A party may have one cadron or a hundred; the person gets one notice.

- **The claim is the control write.** The sender updates `NotifiedAt` conditionally
  (`where NotifiedAt is <the value it read>`). Concurrent claims conflict in the control database; one
  wins. A machine that loses re-reads and finds the notice already claimed.
- **To keep claims from colliding,** the machines that see the commit are ordered (for example by
  peer id). The first sends at once, and each later one waits a further grace period before trying,
  so a second claim happens only if the earlier machines are down.
- **A claimed notice that was not delivered** (the service unreachable) is retried by the claimant a
  few times, then recorded as failed on the registration, where the app can show it.

## Where it runs

- **cadre-core:** the control table (a schema version, with migration); the watcher that sees
  foreign commits on hosted strands, the claim, and the sending interface `Notifier` with an `ntfy`
  implementation (one HTTP POST).
- **cadre-host / cadre-cli:** nothing to configure; a node sends what its party registered. Outbound
  HTTPS must be allowed.
- **cadre-client:** the per-device model and store, as for relays:
  - `notifier.status()`: registered or not, endpoint (masked), last sent, last failure, and whether
    any machine of the party is up to send;
  - `notifier.providers()`: the known descriptors (fields, how the secret is made, subscribe link);
  - `notifier.set(provider, config)`, `notifier.clear()`; for topic-style providers,
    `notifier.generateTopic()` and the subscribe link;
  - `notifier.test()`: sends a test notice through a machine of the party, proving the whole path;
  - presence: `setForeground(boolean)` from the app, which maintains `SeenAt`;
  - link helpers: build and parse the app's `https` link.
- **The app:** its title, text and link; routing the link when it is opened; the settings screen
  (cadre-ui can provide one beside the relay picker).

## Not in scope

- **Waking the app.** On Android a UnifiedPush distributor (ntfy is one) could later wake the app
  silently, so it syncs and posts its own notification with real content. That is push wake without
  a publisher credential, and a separate step.
- **Content in notices.** A per-registration opt-in for richer text (who wrote) could come later; it is
  off by design.
- **Choosing a service for the person.** Nothing ships with a default endpoint.

## Open questions

- Schema: a control table in cadre-core (versioned) or a cadre-client-owned schema in the control
  database. The watcher and claim need cadre-core either way.
- The grace period and retry budget.
- iOS: the ntfy app on iOS delivers notices from ntfy.sh (which forwards through its own APNs). A
  self-hosted ntfy server must be configured to forward through ntfy.sh for iOS.
- Whether `SeenAt` writes from a busy app need batching (they are control writes).
- A test from the device itself (no machine involved) as a first check of the address, before the
  end-to-end test.
