description: A machine that forwards traffic for a party's other machines offers room for 128 of them but can stay connected to only 16, so once sixteen are using it the next one is turned away and has no address at all.
architecture: docs/network/relay.md#what-a-party-run-relay-forwards
files: packages/cadre-core/src/relay-server.ts, packages/cadre-core/src/link-budget.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/strand-instance-manager.ts, docs/network/relay.md
repro: static
severity: wrong-result
likelihood: unusual
tradeoffs: Nothing has been measured holding more than a handful of peers on a party-run relay, so a maintainer may reasonably wait for a deployment that actually runs out of room; and the fix states a number cadre currently leaves to its network library, which means owning a value that has to be revisited whenever the relay's sizing changes.
----

# A party-run relay grants more reservation slots than it can hold connections

## Two numbers that disagree

A machine that cannot accept incoming connections gets an address by **reserving a slot** on a relay. Holding that slot requires an open connection from the reserving machine to the relay: the slot and the connection are two halves of one arrangement, and the relay needs both.

Cadre sizes the two halves in different places, and they do not agree.

- **Slots.** Every party-run relay grants up to `PARTY_RELAY_MAX_RESERVATIONS` (128) reservations, chosen deliberately in `relay-server.ts` and documented in [What a party-run relay forwards](../../docs/network/relay.md#what-a-party-run-relay-forwards) as "NAT'd machines × (1 + strands each) for one party" — the comment's own worked example is ten machines serving eleven strands each.
- **Connections.** Cadre states no connection count at all. `optimysticDialLimits` in `link-budget.ts` fills only `addressDialTimeout` and `dialTimeout` of the same settings bag, so the node takes Optimystic's default of 16 connections — a number Optimystic picked for "a leaf machine — often a phone — that talks to its cohort and a relay and nothing else".

Sixteen connections cannot carry 110 reservations, or even the 17 that two phones on eight strands each would ask for. The reservation store's headroom is unreachable.

## What a user sees

Past sixteen connections the network library refuses the inbound connection outright, before any relay logic runs, and logs `connection from … refused - maxConnections exceeded`. The seventeenth machine therefore never reserves, never obtains a circuit address, and is unreachable by the rest of the party — while the relay reports plenty of free slots. Nothing in cadre reports the cause.

This is not new behaviour: the ceiling was hard-coded upstream before Optimystic 1.32.0 and is only now settable. It was found by reading the code during the review of `adopt-optimystic-1-32-0`; it has not been observed on a wire, and nothing here measures how many peers a deployed party relay actually holds.

Both relay-running node kinds are affected, each with its own connection budget: the control node, and every strand node of a `server`-class machine (`strand-instance-manager.ts`). A strand node's peers come from other parties by design, so its sixteen fill from outside the party.

The dedicated relay container and the test harness's relay are **not** affected — both build their node with the network library directly rather than through Optimystic, so they keep its own far larger default.

## Why this is a representation problem, not a number to raise

The useful outcome is not one more literal beside the other. It is that a node which grants N reservation slots cannot be configured to hold fewer than N connections — the two are one decision and should be resolved in one place, so that an embedder who raises `maxReservations` through `network.relayServerInit` cannot leave the connection count behind. `relay-server.ts` already resolves the reservation settings once for the control node and every strand node, and already holds a sibling rule of exactly this kind: the cap for unknown peers has to stay below the store size, and [Limits and accepted tradeoffs](../../docs/network/relay.md#limits-and-accepted-tradeoffs) records that it is "kept apart by hand". This is the second such pairing on the same store, which is the argument for deriving rather than restating.

Questions the work should answer:

- What a relay-running node's connection count should be: the reservation count plus its own outbound connections (its cohort, its own relays), or the reservation count alone with the slots sized down to match.
- Whether a non-relay cadre node should keep Optimystic's leaf-machine default, which looks right for a phone and is what the number was chosen for.
- Whether the derived count belongs beside the reservation settings in `relay-server.ts` or beside the other stated limits in `link-budget.ts`. The settings reach the node through the same bag, so either can state it; `relay-server.ts` is where the slot count it depends on already lives.
- What the node should do when an embedder states a count below its own slot count — refuse at start, as Optimystic refuses a count below 1, or raise it and say so.
