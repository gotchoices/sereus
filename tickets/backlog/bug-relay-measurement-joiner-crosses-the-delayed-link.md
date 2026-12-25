description: The tool that times one save between two people over a slow link actually puts twice the intended delay between them, so the published "round trips per save" are about double the true number.
architecture: docs/contributing/gates.md#opt-in-measurements
files: packages/integration-tests/src/scenarios/relay-round-trip-measure.integration.ts (B's `controlNodeConfig`, `expectNoBypass`, the header), packages/integration-tests/src/harness/counting-proxy.ts (`denyDirectPortGate`), packages/integration-tests/src/scenarios/strand-concurrent-writers-measure.integration.ts (`denyAllPorts`, `expectOwnLinksOnly`, `sayDistances`: the same shape done right)
repro: verified
severity: wrong-result
likelihood: normal-use
tradeoffs: The newer `strand-concurrent-writers-measure` already gives the two-party cost at the intended distance, so this tool could be retired instead of repaired; repairing it makes its older delayed figures incomparable.
----

# `relay-round-trip-measure`: party B reaches the relay through party A's delayed proxy

## What is wrong

The scenario puts a delaying, counting proxy in front of the relay for party A only. Its header says B "always talks to the relay directly", that exchanges are "A's link only", and that `delayed` has 150 ms each way, a 300 ms round trip.

A advertises relayed addresses that name the relay as A reaches it, which is the proxy's port. B dials one of them and so opens its own connection to the relay through A's proxy. Only A carries a gate against dialing around its link; B has none against dialing into A's. Every message between the two then crosses the delay twice in each direction.

## How it was seen (2026-12-25, Optimystic `2d75fd2d`)

- With `DEBUG=optimystic:*`, one request on an already open strand stream took 624 to 671 ms in `delayed`. In `strand-concurrent-writers-measure`, changed for one run to put the whole 150 ms on A's link and with B forbidden to dial A's proxy, it took 319 to 359 ms.
- The proxy reports 3 sockets in all twelve logs of `debt-strand-commit-cost-not-remeasured-since-optimystic-1-8`. A has two nodes, control and strand, so one socket is not A's.
- An uncontended insert took 1.95 to 2.1 s in `delayed` and 1.05 to 1.1 s in the changed scenario, on the same builds.

## What it affects

- Every delayed time from this scenario divided by 300 ms. The "at most 6.8 round trips" this scenario gave for a two-party insert is about 3.4 at the true 600 ms. `COMMIT_ROUND_TRIPS` in `packages/cadre-core/src/link-budget.ts` no longer rests on it (`commit-round-trips-set-from-the-four-party-cost`), and its comment warns against these times: remove that warning when this is fixed. The older 17.2 and 20.3 were not checked, but came from the same shape.
- Exchange and byte counts in every configuration with the proxy, `config1` included: they hold part of B's traffic.
- Stream counts are not affected.

## Expected

The two parties are exactly one configured delay apart, the counts are A's alone, and a run in which either is untrue fails. The existing check looks only at A's connections, so it cannot see this.
