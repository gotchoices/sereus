description: When the always-on machine a joiner talks to goes down for a minute or more, the joiner keeps retrying less and less often, so after the machine comes back the joiner can take another minute or so to notice and reconnect. Reconnecting soon after the machine returns would make an outage cost about its own length.
architecture: docs/network/deadlines.md
files: packages/cadre-core/src/strand-peer-redial.ts (`STRAND_REDIAL_MAX_BACKOFF_MS`, `nextBackoff`, `resetBackoff`), docs/network/deadlines.md
tradeoffs: A machine cannot tell that a peer is back without dialling it, so shortening the wait means more dials during every outage, and on a phone each failed relayed dial costs battery and relay capacity. The measured cost is a minute or so after a long outage, with nothing lost.
----

**From [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75)** (sereus-chat, a cadre-host 2.1.0 node restarted mid-conversation; every run passed).

## What was seen

The joiner sent again only some time after the cadron was back:
- **21 s** after a 22 s outage;
- **67–87 s** after a reboot or a 96 s outage.

## Why

When no member of a strand is connected, `StrandPeerRedial` dials the strand's known members in rounds. After each failed round it waits a backoff that doubles from one per-address budget up to `STRAND_REDIAL_MAX_BACKOFF_MS` (5 minutes). A long outage therefore leaves the joiner in a long wait at the moment the peer returns. Nothing tells the joiner the peer is back except its next round.

Stable strand listen ports have since landed (ticket `a-strand-node-rebinds-the-listen-port-it-last-used`, proved end to end by `write-after-always-on-restart.integration.ts`), so a returning machine is now at the address the joiner already holds and the write is no longer lost; this wait is the whole of what remains of the reported symptom.

## Options to weigh

- **A lower cap**, for example 30–60 s. This is simple and bounds the delay after any outage, but costs a dial round per cap interval for as long as the peer is down. That is cheap on a server and not free on a phone.
- **Reset the backoff on a signal that the peer may be back.** Candidates are a relay reconnect, a network change on the phone, or a connection from any other member that names the peer. This is cheaper, but each signal needs checking that it actually indicates the peer returned, and none covers every case.
- **Different caps by node class**: shorter on a server, longer on a phone.

Measure the dial count during a long outage before and after, as well as the reconnect delay.
