description: A phone app in the background could wake briefly, ask the party's own always-on machine whether anything happened in its shared databases, and show a "something new" notification, without paying to start those databases. Today there is no cheap way to ask.
architecture: docs/strands/hibernation.md
files: packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/strand-instance-manager.ts (`StrandInstance.lastActivity`), packages/cadre-client/src (the background runner), docs/strands/hibernation.md, docs/platforms/react-native.md
tradeoffs: Mobile operating systems give a background task about 30 seconds at most and run it unreliably, so this is a best-effort hint; it only helps a party with an always-on machine, and a party of phones only gets nothing cheaper than resuming a strand.
----

# Background check-in: ask one's own cadre "what changed?"

Proposed in [gotchoices/sereus#66](https://github.com/gotchoices/sereus/issues/66) (kjeib). The maintainer agreed it was planned, with the caveat above.

## Use case

A phone app goes to the tray and stops running. An OS-scheduled background task wakes it briefly. It asks its party's always-on node "for strands A, B, C, has anything changed since X?" over the control network, without starting any strand node, and posts a local notification ("something is happening in <strand>"). Tapping it opens the app on that strand, and only then is a full sync paid for.

Why starting strands is not an option: in sereus-chat on a Galaxy S7, starting 7–11 strands at once blocked the JavaScript thread for about a minute. A check-in inside a 30-second window cannot start any.

## What exists (reporter's reading of 1.23, to confirm)

- The background runner (now in `@serfab/cadre-client`) handles foreground and background; the periodic task, notifications and tap routing are the app's.
- `serviceWake` and check-ins rebuild the strand node and database for their window.
- `PushFanoutService` targets only the party's own phones, needs FCM/APNs, and runs only when something calls `recordStrandActivity`; a cadre-host replica with no app never fans out.
- No control-network request returns per-strand activity, and `StrandInstance.lastActivity` is in memory only.
- Related tickets: `feat-cadre-host-and-provider-nodes-carry-strand-reactivity` (backlog), The reporter also named `hibernation-control-network-pending-precheck` and `passive-strand-activity-fanout-detector`; neither is on this board or in its git history, so they are probably source comments or another repository's tickets. Find them before designing.

## Sketch (reporter's)

1. An activity record on every node that runs a strand, cadre-host included: when a commit was last applied there, and a counter or revision. Fed by strand reactivity's announcements or an Optimystic commit hook.
2. A members-only control protocol beside the wake protocol: "for strands A, B, C, anything since X?"
3. A supported control-only start for headless use (`strandFilter: { mode: 'none' }` through `configure` comes close).

The app owns the background task, the notification and the tap.

## Open for planning

- Whether the record survives a restart (a node that restarted must not answer "nothing changed").
- What "since X" is: a per-strand revision the phone remembers is more robust than a clock time across machines.
- Whether the reporter's team builds it (they offered a PR once the design is agreed).
