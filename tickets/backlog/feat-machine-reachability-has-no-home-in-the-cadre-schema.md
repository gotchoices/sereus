description: A party's machines have no way to tell each other how reachable they are from the outside world, so nothing in the party can say which of its machines a stranger could actually join through, and an operator cannot see that their server is unreachable until a join fails.
architecture: docs/cadre/control-schema.md
files: schemas/control.qsql, packages/cadre-host/src/nat/types.ts (`NodeReachability`, the verdict cadre-host already computes), packages/cadre-core/src/cadre-node.ts (`createOpenInvitation`, `siblingInvitationAddrs`), docs/cadre/control-schema.md, docs/strands/formation.md
tradeoffs: cadre-host already shows its own machine's verdict in its local interface, so this mostly helps a party whose machines differ in reachability, and a replicated self-assessment is a claim rather than a fact — a machine behind a firewall believes it is reachable.
----

# A machine's reachability is known only to itself

Raised by kjeib in [gotchoices/sereus#71](https://github.com/gotchoices/sereus/issues/71). Parked here because the fix for that bug does not cover it.

## What is missing

cadre-host works out, per hosted node, whether that node is reachable from the internet and how — directly at a public address, through a port the router maps, through a port the user forwarded by hand, or not at all — and shows it in its own local interface. That verdict goes no further. The party's control database records a machine's addresses and nothing about whether they work, so:

- an invitation names up to four of the party's machines without any notion of which of them a stranger could actually reach, and a phone that mints one cannot prefer the always-on machine that is genuinely dialable;
- a party with one reachable server and three machines behind carrier-grade NAT looks, from inside the control network, exactly like a party where all four are reachable;
- an operator learns their server is unreachable when a join fails, not when the server starts.

## What a party would want to see

For each of its machines: how that machine believes it is reached from outside (a public address, a mapped port, a relay reservation, nothing), when it last had reason to believe it, and which of those its own operator asserted rather than detected. Enough for an invitation to name the machines worth naming, and for a party's own interface to say "nobody outside your home network can reach any of your machines" before a join proves it.

Two questions have to be settled before this is built. A self-assessment is a claim, not a fact — a machine behind a firewall that drops inbound traffic still sees a public address on its interface — so whether anything should be allowed to act on the claim, or only display it, is the real design question. And reachability changes on a timescale much shorter than control rows are meant to change on, so whether this belongs in the replicated schema at all, or stays a node-local fact that machines ask each other for the way they already ask for strand addresses, is open.
