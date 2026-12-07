description: A machine that hosts shared workspaces can now be told a block of network ports to hand out, one per workspace, instead of letting the operating system pick numbers nobody could open in advance. Review the assignment rules, the bookkeeping that stops two workspaces being given the same port, and the new numbers reported on the health endpoint.
architecture: docs/network/strand-addressing.md#where-the-port-comes-from
files: packages/cadre-core/src/strand-port-block.ts, packages/cadre-core/test/strand-port-block.spec.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/strand-listen-ports.ts, packages/cadre-core/src/strand-listen-port-store.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/types.ts, packages/cadre-core/src/index.ts, packages/cadre-cli/src/config/schema.ts, packages/cadre-cli/src/config/env.ts, packages/cadre-cli/src/config/types.ts, packages/cadre-cli/src/server/health.ts, packages/integration-tests/src/scenarios/write-after-always-on-restart.integration.ts, packages/integration-tests/src/harness/node-fixtures.ts, docs/network/strand-addressing.md, packages/cadre-cli/README.md
difficulty: hard
----

# Review: a strand node takes its direct listen port from a configured block

Implemented from the plan of `hosted-strand-nodes-reachable-at-a-stable-external-address` (issue #80), ticket 1 of 4. `@serfab/cadre-core` and `@serfab/cadre-cli` only; the two managers (cadre-host, cadre-provider) are separate tickets and nothing here waits on them.

## What landed

**`network.strandPortRange` (`{ start, end }`, inclusive).** Omitted, behaviour is exactly as before: every direct listen entry of a strand node is zeroed and the operating system picks. Present, each direct listen entry of each strand gets one port out of the range and keeps it across restart, hibernation wake and process restart.

**`packages/cadre-core/src/strand-port-block.ts`** — new, pure, no node needed:

- `resolveStrandPortRange(network)` — validates and returns the range, or `undefined`. Throws naming `network.strandPortRange` on an inverted range, an end outside 1..65535, or a range containing a fixed port `network.listenAddrs` names.
- `assignStrandPorts({ strandId, zeroedListenAddrs, remembered, claimed, range })` — the four-rule precedence (persisted-in-range reused → lowest free in range → persisted out-of-range kept → left zeroed). Rule 1 runs over every entry before rule 2 runs over any, so one entry's fresh assignment cannot take a port a later entry of the same strand has persisted.
- `StrandPortLedger` — the in-process claim: `claim` / `release` / `claimedByOthers` / `claims`.
- `directListenEntries` / `portsInRange` — the two small helpers the manager shares with the assignment.

**`strand-listen-ports.ts`** gained `localListenPort` (the one definition of "the port this address names as a bind of ours"; cadre-cli's validator uses it too, so a `/p2p-circuit` entry's relay port is not mistaken for a local one) and `boundDirectPorts` (the unattributed set of ports a node bound, for the report).

**`StrandListenPortStore.entries()`** on the interface and both implementations, so the assignment can see every port persisted for another strand.

**Wiring in `StrandInstanceManager`.** `resolveStrandListenPorts` resolves the range, builds the claim set from `store.entries()` plus `ledger.claimedByOthers`, assigns, claims, records the out-of-range shortfall, and merges the assignment over the persisted map before `applyRememberedListenPorts`. All synchronous, in a window with no `await`. `recordBoundListenPorts` (was `rememberBoundListenPorts`) now also caches the bound direct ports; `releaseRuntime` drops that cache but deliberately NOT the claim.

**`CadreNode.strandPortReport()`** → `{ bound, claimed, outOfRange }`. `CadreNode.buildControlNodeOptions` resolves the range beside `publicHosts`, so a bad range refuses node start. `forgetStrandPeers` releases the ledger claim beside the two store forgets (that is the one helper behind all three of `unpublishStrand`, `forgetJoinedStrand` and self-revocation — the ticket's "three call sites").

**cadre-cli.** `CADRE_STRAND_PORT_START` / `CADRE_STRAND_PORT_END` in `ENV_MAPPINGS`; a `strandPortRange` field table plus cross-field checks in `schema.ts` (the existing inline `network` refinement is now the named `networkCrossFields`, calling `refuseHandWrittenWebrtc` and `checkStrandPortRange`, so both problems appear in one report); `HealthStatus.node.strandPorts`; `cadre_strand_ports_bound` and `cadre_strand_ports_out_of_range` on `/metrics`.

## Two judgment calls that differ from the ticket's text

**`claimed` is the union of the persisted store and the ledger, not the ledger alone.** The ticket described it as the ledger's in-range ports. Ledger-only under-reports a strand whose record survived a previous process and which has not been launched yet in this one — a manager polling `/status` right after start would be told to keep fewer ports open than the node will actually ask for. So `strandPortReport` takes the store as a second argument and unions. `outOfRange` still covers only strands this process has assigned ports for, because nothing has yet decided how many entries the range can fit for one that has not been built; that is stated on the field.

**Rule 1 also requires the port to be unclaimed.** The ticket's rule 1 was unqualified ("a persisted port inside the range — ask for it again"). Handing out a port another strand holds would defeat the ledger, so rule 1 skips a claimed port and the entry falls to rule 2. The only way two strands persist one port is a range change plus a bind-failure fallback; there is a test for it.

## Validation and usage

**Config and environment, verified by hand against the built CLI** (not committed as a test — the dotted-path writer is `@serfab/config-check`'s and already covered there; this was to confirm the first three-level env path in the repo works):

```
CADRE_STRAND_PORT_START=23000 CADRE_STRAND_PORT_END=23099   → network.strandPortRange = { start: 23000, end: 23099 }
start=4001 end=4010 with listenAddrs /ip4/0.0.0.0/tcp/4001  → refused, naming the range, the port and the entry
start=23100 end=23000                                        → "network.strandPortRange.end (23000) must be at or above …start (23100)"
start=0                                                      → refused, attributed to CADRE_STRAND_PORT_START
start only, no end                                           → "network.strandPortRange.end is required (or set CADRE_STRAND_PORT_END)"
```

**To see it work end to end:** `cd packages/integration-tests && yarn vitest run src/scenarios/write-after-always-on-restart.integration.ts`. The public-mode arm logs `strand node direct port 23870 → 23870` — `23870` is `STRAND_PORT_RANGE.start`, so the strand node took the first port of the block and rebound it across the restart. Both arms pass.

**Suggested manual check a reviewer may want** (not automated): a node with two strands and a two-port range, to watch the second strand take `start + 1` and a third strand fall out of the range with `outOfRange: 1` on `/status`. Nothing in the repo currently stands up two strands on one node with a range.

### Tests added

| Test | What it verifies |
| --- | --- |
| `strand-port-block.spec.ts` → `assignStrandPorts` (9 cases) | the four rules, the two-pass ordering, a claimed port skipped, a range with room for one of two entries, an out-of-range port healed once the range has room, a circuit-only node assigning nothing |
| `strand-port-block.spec.ts` → `StrandPortLedger` (2 cases) | a claim is visible to another strand at once and never to the claimant; `release` drops it and a re-claim replaces rather than accumulates |
| `strand-port-block.spec.ts` → `resolveStrandPortRange` (5 cases) | the overlap refusal names the range and the entry; a relay's port inside a `/p2p-circuit` entry is not an overlap; an inverted, out-of-bounds or fractional range is refused naming the field |
| `write-after-always-on-restart.integration.ts` (existing scenario, extended) | the rebound port lies inside the configured range — the manager-visible property, on the restart path that already existed |

No test for the config-field wiring, the `/status` field or the env mapping: the types and `config-check` enforce those, as the ticket says. Two existing specs needed a field added to a fixture (`status.spec.ts`'s `HealthStatus` literal, `health-server.spec.ts`'s `MockNode`) — the second one failed loudly first, which is the type system doing its job at the only seam that is structurally typed.

### Commands run

- `yarn lint` — clean (includes `yarn check:docs`).
- `yarn workspaces foreach -A run typecheck` — clean.
- `yarn workspace @serfab/cadre-core test` — 210 files, 2834 passed, 1 skipped.
- `yarn workspace @serfab/cadre-cli test` — 25 files, 298 passed, 1 skipped.
- The one integration scenario above — 2 passed.

No pre-existing failures to report. (An intermediate run of the cadre-core suite showed three timeouts in `control-database-solo-warm-start.spec.ts`; that run was racing a second full suite on the same machine and those assertions have 30–60 s control-op budgets. Both clean runs of the suite passed every file.)

## Known gaps and things to look at

**The doc budget is spent.** `docs/network/strand-addressing.md` is now at roughly 5,995 words against the hard 6,000-word gate in `yarn check:docs` — it was at 5,850 before this change. Getting the required section rewrite plus two limits bullets in meant compressing the port section and dropping two bullets whose mechanism lives in `strand-listen-ports.ts`'s module doc (the protocol-stack keying rule; the per-platform listen-port store pointer). **The next ticket that needs to add anything to this document cannot**, and the gate's own prescription is to split by topic. The document has a clean seam — address sources and resolution (through "Delegate grants") versus restart and redial ("Saved network state and redial") — but 75 references to the path exist across the repo, 11 of them anchored, so a split is its own piece of work. Worth a `debt-` ticket if review agrees; it is not filed, because the call on whether to split this document belongs with whoever owns the next addition to it.

**Two tripwires parked at their sites, both `NOTE:`-tagged:**

- `strand-instance-manager.ts` → `createStrandNode`'s fallback branch: a range port this build could not bind stays claimed while the node runs on an operating-system port. That is useful (something outside the process holds the port, so no sibling strand should try it either) but it leaves `strandPortReport().claimed` naming a port nothing of ours is listening on, with `bound` showing the truth. The note says what to change if a manager ever acts on `claimed` alone.
- `strand-instance-manager.ts` → `releaseStrandPortClaim`'s doc: a self-revocation forgets while the strand's node is still listening for the rest of the session, so a sibling strand built in that window can be handed a port still in use. It fails its bind and takes an operating-system port — the same recovery any lost port gets, and the persisted record is dropped in that window on identical terms.

**Two limitations carried into the docs rather than fixed, both pre-existing shapes:** a strand whose two direct listen entries share a protocol stack gets no stable port with a range as without one, and a `/wss` entry takes a range port but does not keep it. Both are in the document's "Limits and accepted tradeoffs"; the `/wss` one is also folded into the existing `NOTE:` at `strand-listen-ports.ts` → `localPortStack` rather than written as a second note.

**The integration scenario's range is a fixed block (23870–23873), picked below both platforms' ephemeral ranges** so the node's own control listener (an OS-assigned port on its first start, re-used verbatim on the restart) cannot land inside it and refuse node start. If another process on the test host holds 23870 the strand node's bind fails, it falls back to an operating-system port, and the new assertion fails. The pre-existing exact-port assertion beside it has the same exposure; the harness option's doc says so.

**`outOfRange` survives `stopStrand`**, aligned with the ledger claim and the persisted record, which all three keep. So a stopped strand whose entries the range could not fit keeps contributing to the count. Judged the right trade (the record is still there and the strand can be re-added) and stated on the field's doc, but a reviewer may read the ticket's "a strand this node serves" more strictly.

**Not touched, deliberately:** `cadre status`'s own formatter (`status-query.ts`) does not print the new `/status` numbers. The ticket scoped the reporting to `HealthStatus` and `MetricsData`, which is what cadre-host reads; the README points at `/status` rather than claiming the CLI shows it.
