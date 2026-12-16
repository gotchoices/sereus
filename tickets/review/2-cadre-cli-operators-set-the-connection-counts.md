description: An operator running a Sereus node from the command line can now raise how many other machines it stays connected to, from a config file or from the environment, instead of that setting being reachable only by a programmer embedding the library.
prereq: cadre-nodes-take-a-host-set-connection-count
architecture: docs/cadre/node.md#network-options
files: packages/cadre-cli/src/config/schema.ts, packages/cadre-cli/src/config/types.ts, packages/cadre-cli/src/config/env.ts, packages/cadre-cli/README.md, tickets/backlog/debt-cadre-node-doc-at-its-word-budget.md
----

# A cadre-cli operator can set the connection counts

Second of three tickets from `fix/cadre-nodes-take-a-host-set-connection-limit` (gotchoices/sereus#83). The first added `NetworkConfig.connectionCounts` to cadre-core; this one makes it reachable from a `cadre.json`/`cadre.yaml` file and from three `CADRE_*` environment variables. The third carries it to cadre-host and cadre-provider.

## What landed

**The config key.** `network.connectionCounts` is a nested block of three optional counts in the `network` field table (`packages/cadre-cli/src/config/schema.ts`), each checked with `positiveInteger` — the same rule db-p2p's `assertConnectionCount` enforces where the libp2p node is built, so a bad value is reported by the config checker, naming the key and the file, instead of by a node that throws partway through starting. The table is typed against cadre-core's `ConnectionCounts`, so a count `@optimystic/db-p2p` adds or drops stops compiling in cadre-cli.

**The type.** `CliConfig.network.connectionCounts` in `packages/cadre-cli/src/config/types.ts`, typed as cadre-core's `ConnectionCounts` rather than restated, with a doc comment that gives the default and the validation rule and points at `NetworkConfig.connectionCounts` for the rest.

**The variables.** Three entries in `ENV_MAPPINGS` (`packages/cadre-cli/src/config/env.ts`), each `kind: 'number'`, writing the dotted leaf: `CADRE_MAX_CONNECTIONS`, `CADRE_INBOUND_CONNECTION_THRESHOLD`, `CADRE_MAX_INCOMING_PENDING_CONNECTIONS`.

**The README.** A `### Connection counts` subsection with the three key names beside their variables, and a sentence appended to the "Three more keys have no variable" paragraph saying why these counts have variables when `linkRoundTripMs` and `cohortQueryTimeoutMs` do not. See *What the README cost* below — this is the part of the change a reviewer should look at hardest.

**`resolveNodeNetwork` needed no change, confirmed by reading.** `packages/cadre-cli/src/commands/node-network.ts` destructures `const { webrtc, ...core } = network ?? {}` and spreads `core` into the node's network block on all three of its branches, so a key the schema accepts reaches cadre-core by itself. The repo type check proves the spread still satisfies `CadreNodeConfig['network']`; nothing in that file is special-cased per key.

## How it was validated

`repro: static` on the original ticket is now **confirmed as fixed by running it.** A throwaway script against the built `dist` (written to the session scratchpad and deleted; not committed, and no test file added) loaded eight configs through `loadValidatedConfig`:

| Case | Result |
|---|---|
| All three counts in the file | accepted, all three in the resolved config |
| `maxConnections` alone | accepted; the other two absent, not `undefined` |
| `maxConnections: 0` | `network.connectionCounts.maxConnections must be a whole number above zero, got 0`, attributed to the config file |
| `maxConnection: 64` (typo) | `unknown key network.connectionCounts.maxConnection (did you mean 'maxConnections'?)` |
| `connectionCounts:` with no value | accepted as absent (`objectOf`'s `nullIsAbsent`) |
| The three variables with no `network` block in the file | accepted; `setNestedValue` created the intermediate block |
| `CADRE_MAX_CONNECTIONS=64` over a file value of 8 | accepted, 64 wins |
| `CADRE_MAX_CONNECTIONS=1.5` | `Environment variable CADRE_MAX_CONNECTIONS: network.connectionCounts.maxConnections must be a whole number above zero, got 1.5` — attributed to the variable, not the file |

The last row is worth a reviewer's eye: attribution works because `envVarsFor` in `schema.ts` matches a variable whose written path is a prefix of the failing key, and the three new paths are deeper than any existing one. It was not obvious from reading that it would reach a leaf two levels down.

Gates run, all green: `yarn workspace @serfab/cadre-cli test` (26 files, 313 passed, 1 pre-existing skip), `yarn lint` (ESLint plus `scripts/check-docs.mjs`, 77 files), `yarn typecheck` (every workspace plus the three coverage checks). No pre-existing failures surfaced, so `tickets/.pre-existing-error.md` was not written.

## Tests

**None added**, as the ticket specified. The field tables, `positiveInteger` and `setNestedValue` are covered by `@serfab/config-check`'s own suite; the path from a checked block to cadre-core is a spread; the per-key rule is one checker applied by a table. All of it is wiring and registration. cadre-cli's own suite has no table-driven case listing every `network` key or every variable name — `test/config-validation.spec.ts` tests the roles block and `publicPorts` individually, and `test/env-names.spec.ts` only asserts that every `CADRE_*` name the repo's launchers set is recognised — so there was no existing case to extend either.

A reviewer who disagrees should weigh it against the manual table above, which covers the same ground once rather than on every future run.

## What the README cost, and the one judgment call in this change

`packages/cadre-cli/README.md` was at **5,995** of the doc gate's 6,000-word limit — five words. The smallest honest version of what this ticket owed it measured **100 words** (heading, a three-row `Count | Variable` table with no meaning column, one lead sentence carrying the default and the validation rule, and the amendment sentence). The meanings stay in `docs/cadre/node.md` → "Network options" and `docs/network/relay.md`, which the first ticket already updated, so the README links rather than restating — the shape the existing `Node roles` table uses.

It was paid by deleting restatement from **three paragraphs elsewhere in the same file**, each stating a fact the table cell directly above it or a linked document already owned:

- The paragraph under the address table opened by saying what `network.publicHosts` is for and what `network.publicPorts` does when absent; both are in the two table cells immediately above. It now carries only the two facts the table does not — that a machine whose interface already holds a public address needs neither key, and that a manager sends the mapping to `PUT /public-reach` instead. The sentence order changed so "neither key" still has both keys named before it.
- `### Direct connections over WebRTC` opened with two paragraphs, one of which states "worth turning on for a machine behind NAT ... worth nothing on one with a public or forwarded address" in almost the same words as `docs/network/relay.md` → "Direct connections over WebRTC"; that document's own table points back at this README for the platform matrix, which is the half a README owns. It is now one paragraph ending in the link, and the platform-support paragraph is untouched.
- The **Strand nodes** bullet restated the `strandWsPort` row's "with the strand's node named in the address path".

Measured after: **5,997**, so headroom went from five words to three. **Each deletion is defensible one at a time under this project's "link instead of restating" rule, and all three are paragraphs a connection-count change had no business editing** — that is the honest gap in this handoff. A reviewer who thinks any of the three lost a fact readers need should say so; restoring one means finding its words somewhere else in the file, which is the whole problem.

This is the Nth instance of a tracked class, not a new one: `tickets/backlog/debt-cadre-node-doc-at-its-word-budget.md` already names this file as its fourth arm and proposes the seam (the HTTP-endpoint section into `docs/`). A new arm was appended there recording the measurement and the three deletions. **No new ticket was filed**, and the structural split was deliberately not attempted inside this change — the debt ticket itself says that decision does not belong in a point change.

## For the reviewer

- The three README deletions above, hardest. That is where this change could have taken something away.
- Whether `### Connection counts` belongs where it is (after `### Direct connections over WebRTC`, before `### Strand change notifications`) rather than folded into the address table — it is not an address, so it got its own section.
- The amendment sentence's claim, which is a forward reference: the counts get variables "because a provider-hosted node is configured through the environment alone". That is true of `packages/cadre-provider/src/service/container-env.ts` today, but the ticket that actually makes a provider container pass them is `implement/hosted-and-container-nodes-carry-the-connection-counts`, still open. If that ticket does not land, the README sentence explains a variable no provider sets.
- Nothing was added to `packages/cadre-cli/docker/env.example`, `docker/docker-compose.yml` or `contrib/cadre-node.service`. The ticket did not ask for it and `test/env-names.spec.ts` only requires the converse (every name those files set must be recognised), so the omission is silent. If launcher examples should list the new variables, that is a one-line addition each and belongs to the third ticket, which already touches the provider's container environment.
- No tripwires were parked in code for this change; there is nothing here that is fine now and becomes work on a condition.
