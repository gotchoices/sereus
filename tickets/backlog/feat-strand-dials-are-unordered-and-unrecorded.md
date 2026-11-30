description: When a machine joins a shared workspace it tries every address it was given with no sense of which is likely to work, and keeps no record of which one did, so diagnosing a machine that cannot connect means capturing network traffic.
architecture: docs/network/strand-addressing.md
files: packages/cadre-core/src/cadre-node.ts (`resolveCohortSeed`, `orderRelayedFirst`), packages/cadre-core/src/strand-peer-redial.ts, docs/network/strand-addressing.md
tradeoffs: Nothing is functionally broken — a joiner does eventually reach a reachable address — so this buys diagnosis and a faster first connection rather than a capability, and per-address outcome records are state that has to be bounded and aged out.
----

# Nothing records which strand address worked, and nothing prefers the likely one

Raised by kjeib in [gotchoices/sereus#71](https://github.com/gotchoices/sereus/issues/71), alongside the bug fixed by `strand-nodes-advertise-the-machine-public-address`. Parked here because the fix for that bug does not cover either half.

## Two halves, one site

A joining machine receives a list of addresses for the other party's node — from the formation result, from its own party's machines, or from the saved network state — and dials them. Today the only ordering is `orderRelayedFirst`, which puts relayed addresses first and WebRTC last. Within the direct addresses there is no preference, so a machine on the same network as the responder tries addresses in whatever order they arrived rather than trying the one on its own network first.

Nothing records the outcome either. When the reporter's VPS could not be joined, the only way to establish which address the joiner had tried and how each failed was a packet capture plus a hand-written probe. A node that kept, per strand peer, which address last opened a connection and when each address last failed would have answered that in one log line, and would also give the redial something better than "try everything at once".

Both halves live at the same place — the strand bootstrap dial and the member redial — which is why they are one ticket.

## What a reader would want

- Which address a connection to a strand peer actually opened on, visible without a packet capture.
- Why each other address was not used: not tried, refused, timed out.
- Direct addresses ordered so one on the dialer's own network is tried before one that needs the internet.

Where that record should live is open: per-peer in memory is enough for diagnosis, while surviving a restart would need somewhere to put it and a rule for ageing it out.
