description: Build the first real extra package for an always-on Sereus machine: one that tells a person, through a notification service they chose, that something new arrived in one of their apps.
architecture: docs/cadre/extensions.md
files: packages/cadre-core/src/node-extension.ts (the host interface it is written against), packages/cadre-core/src/strand-activity-detector.ts (the signal it reacts to)
tradeoffs: A phone already gets woken through FCM or APNs by the same arrival, so this only earns its place for a person who wants a channel of their own — their desktop, a chat room, a service like ntfy — and a maintainer may reasonably wait for someone to ask for one before building and supporting an outbound HTTP integration.
----

# A notifier package for an always-on node

The chain `extension-database-composition` through `cadre-host-enables-extension-packages` builds the mechanism: a party's own private tables, a signal when another machine's data lands on a strand this machine stores, and a way for an operator to load a package that uses both. This is the first package meant to be used, and the thing the mechanism was designed for.

## The use case

A person runs an always-on machine for their cadre — a home server, or one managed by cadre-host. An app they use writes to a strand: a message arrives in a chat, someone posts to a shared list. They want to be told, through a channel they picked rather than a phone push: a notification service such as ntfy, a webhook, an email.

Today nothing can do this. A push wake reaches a sleeping phone app and nothing else, and the person cannot choose where it goes.

## What it should do

- Watch for data arriving on the strands the machine stores, and send one notification per arrival, coalesced so a burst of writes is one message rather than twenty.
- Be configured per cadre, not per machine: which strands to notify about, where to send, how quiet to be. Those settings are the party's, so they belong in the extension's own private tables, written from the person's app — which is what makes this package the worked example for the whole mechanism rather than a special case.
- Say, in its own tables, when it last sent and what it last sent, so a person can see on their phone that the machine is doing its job and so two always-on machines of one party do not both send the same notification.
- Carry the operator's part — the service's address and any credential it needs — in the `options` of the machine's own config, because a credential for an outbound service is the operator's, not the party's.

## What it cannot do, and what the design must face

**It cannot say who wrote what arrived.** The arrival signal carries no writer identity (`blocked/report-change-event-carries-no-writer-identity`), so "Alice posted" is not available from the signal. A notification can name the strand and the app; naming the person means reading the arriving rows, which means an app schema the package does not have. Decide, when this is planned, whether the notification stays coarse ("something new in your chat") or the package is given a way to read the app's rows.

**Two always-on machines of one party would both notify.** Writing the last-sent record to the extension's tables is the obvious coordination, but an extension's writes are always queued and two machines that cannot reach each other both think they are first. State the duplicate as accepted, or give each machine a claim with one writer per row (the guidance in `docs/cadre/extensions.md`).

**A notification leaves the party.** Whatever is sent reaches a third-party service, so what the message may contain is a decision about the person's privacy, not a formatting choice. The default should be the least that is useful.

## Out of scope for the first pass

Any app UI for configuring it. The first pass can be configured by a person writing rows with the SQL tooling; a reference-app screen is its own ticket once the shape is known.
