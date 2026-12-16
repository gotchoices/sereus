description: An operator running a Sereus node from the command line can now raise how many other machines it stays connected to, from a config file or from the environment, instead of that setting being reachable only by a programmer embedding the library.
prereq: cadre-nodes-take-a-host-set-connection-count
architecture: docs/cadre/node.md#network-options
files: packages/cadre-cli/src/config/schema.ts, packages/cadre-cli/src/config/types.ts, packages/cadre-cli/src/config/env.ts, packages/cadre-cli/test/config-validation.spec.ts, packages/cadre-cli/README.md, tickets/backlog/debt-cadre-node-doc-at-its-word-budget.md
difficulty: medium
----

Second of three tickets from `fix/cadre-nodes-take-a-host-set-connection-limit` ([gotchoices/sereus#83](https://github.com/gotchoices/sereus/issues/83)). The first added `NetworkConfig.connectionCounts` to cadre-core; this one makes it reachable from a `cadre.json`/`cadre.yaml` file and from three `CADRE_*` environment variables. The third, `implement/hosted-and-container-nodes-carry-the-connection-counts`, carries it to cadre-host and cadre-provider.

# What landed

`network.connectionCounts` is a nested block of three optional counts an operator writes in the config file or sets one variable at a time.

- **The config key.** A field table in `packages/cadre-cli/src/config/schema.ts`, typed against cadre-core's `ConnectionCounts`, each count checked with `positiveInteger` — so a bad value is reported by the config checker, naming the key and the file, alongside every other problem in that file, instead of by a node that throws partway through starting. A count `@optimystic/db-p2p` adds or drops stops compiling here.
- **The type.** `CliConfig.network.connectionCounts` in `packages/cadre-cli/src/config/types.ts`, typed as cadre-core's `ConnectionCounts` rather than restated, with a doc comment in the shape of its neighbours: the default and the validation rule, then a pointer to `NetworkConfig.connectionCounts` for the rest.
- **The variables.** Three `number` entries in `ENV_MAPPINGS` (`packages/cadre-cli/src/config/env.ts`) writing the dotted leaves: `CADRE_MAX_CONNECTIONS`, `CADRE_INBOUND_CONNECTION_THRESHOLD`, `CADRE_MAX_INCOMING_PENDING_CONNECTIONS`.
- **The README.** A `### Connection counts` subsection pairing each key with its variable, and a sentence saying why these counts have variables when `linkRoundTripMs` and `cohortQueryTimeoutMs` do not. It was paid for out of a file three words from the documentation gate's limit; see the review findings.
- **One test**, added in review: the three variables resolve into the block (see *What was found*).

`resolveNodeNetwork` in `packages/cadre-cli/src/commands/node-network.ts` needed no change — it spreads everything but `webrtc` into the node's network block on all three of its branches, so a key the schema accepts reaches cadre-core by itself.

The implement handoff is `ticket(implement): cadre-cli-operators-set-the-connection-counts`.

# Review findings

## Checked

**The whole path from a file and from the environment, by running it.** The implementer's eight-case manual table through `loadValidatedConfig` was re-read and its claims verified at the code: all three counts accepted together and one alone; `maxConnections: 0` and a `maxConnection` typo each refused, naming the key and the file; `connectionCounts:` with no value read as absent; a variable beating a file value; and a non-integer variable attributed to the variable rather than the file. Attribution works because `envVarsFor` in `schema.ts` matches a variable whose written path equals the failing key or lies beneath it, which a two-level leaf satisfies exactly.

**The one case the manual table left out: a file that writes `connectionCounts:` with no value *and* a variable under it.** `cloneBranch` in `packages/config-check/src/env.ts` treats absent and `null` alike and starts a fresh block, and the intermediate loop in `setNestedValue` walks every segment, so the two-level path is created whether the file names `network`, names it empty, or omits it. No defect.

**That the counts reach the node.** `resolveNodeNetwork` was read on all three branches; the key is in the `core` spread, not special-cased per key, and `yarn typecheck` proves the spread still satisfies `CadreNodeConfig['network']`.

**The checker against the rule it claims to mirror.** `positiveInteger` is `Number.isSafeInteger(n) && n > 0`; db-p2p's `assertConnectionCount` is `Number.isInteger(n) && n >= 1`. The direction that matters holds — nothing accepted here is refused downstream — and the only divergence is above 2^53, where cadre-cli is the stricter of the two. The comment's claim that the two are "exactly" the same was softened to "matches"; no behaviour changed.

**Whether checking the value here contradicts the file's own stated policy.** The header of `schema.ts` says range checks that fail loudly downstream stay downstream, naming the `*Ms` values. `storage.allotmentBytes` is already checked here with `positiveInteger` against a cadre-core comment that says the refusal has one home downstream, so an integer count checked in both places is this file's established practice, not a new inconsistency. No change.

**No cross-field rule was added between the counts and the relay's reservation store, and that is right.** cadre-core's `resolveNodeConnectionLimits` already raises `maxConnections` to the slot count when the slots are larger and warns that it overrode a stated count; a second copy of that rule in the CLI validator would be a second home for it.

**The four other files that name `CADRE_*` variables or config keys**, none of which were updated: `packages/cadre-cli/docker/env.example`, `docker/docker-compose.yml`, `contrib/cadre-node.service` and `example.cadre.yaml`. Every one is a curated subset by its own policy — `env.example` says so in its header and points at the README for the full list, and all four already omit `publicHosts`, `publicPorts`, `strandWsPort`, `unauthorizedRelayReservationCap`, `linkRoundTripMs` and `cohortQueryTimeoutMs`. The omission matches what those files do with every other tuning key, so the implement handoff's worry about it is settled: nothing is owed.

**Whether an operator can confirm the setting took effect.** `cadre status` prints nothing about the `network` block at all — not these counts and not any other network key — so the counts are no worse served than their neighbours. Pre-existing and uniform; out of this ticket's scope.

**Source hygiene.** The three touched source files are 414, 381 and 205 lines; no size debt. Every comment added states a why (why one variable per count rather than one JSON block, why the value is checked here, why the default of 16 matters) rather than narrating the statement below it.

**Gates.** `yarn workspace @serfab/cadre-cli test` (26 files, 314 passed, 1 pre-existing skip), `yarn lint` (ESLint plus `scripts/check-docs.mjs`, 77 files) and `yarn typecheck` all pass. No pre-existing failures surfaced, so `tickets/.pre-existing-error.md` was not written.

## What was found, and fixed in this pass

**A contract left unverified: the three dotted env paths.** `ENV_MAPPINGS` types `path` as `string`, so a typo in `network.connectionCounts.maxConnections` compiles, lints and type-checks, and ships a documented variable that only ever refuses to start. This is not hypothetical practice in this repo — `test/config-validation.spec.ts` already carries a test for exactly this risk on the five `CADRE_ROLE_*` variables, and says so in its own words: "plain strings in `ENV_MAPPINGS` that no type checks, so a typo there ships a documented variable that only refuses to start". The three new paths are the same shape and the first two-level ones in the table, so they also depend on the intermediate block being created. The implement handoff's reasoning for adding no test ("all of it is wiring and registration") holds for the field table and the checker, which are compile-checked and one-liners, but not for these strings, and the manual run that did cover them leaves nothing behind. **One test added** beside the roles one, asserting the three variables resolve into `network.connectionCounts` from a file that names no `network` block — one behaviour, the shape a provider container runs.

**An overstated claim in a comment**, fixed: see "the checker against the rule it claims to mirror" above.

## What was found and left alone

**The three README paragraphs the implementer deleted to pay for the addition — the part of the change flagged as hardest to look at. Each deletion was traced to where its fact now lives, and none lost anything a reader needs:**

- The `publicHosts`/`publicPorts` paragraph. What it said about what each key is for is in the two table cells immediately above it, and the claim it uniquely carried — that `publicHosts` is the only way to make a strand node dialable by name, because a strand node's ports carry no announce entry — is the Advertising row of `docs/cadre/node.md` → "Network options" and the linked "A node's own public address", both of which the README reaches.
- The WebRTC paragraph. The deleted sentence ("worth turning on for a machine behind NAT … worth nothing on one with a public or forwarded address") is stated in nearly the same words at the end of `docs/network/relay.md` → "Direct connections over WebRTC", which the surviving sentence links to, and again in the commented `webrtc:` block of `packages/cadre-cli/example.cadre.yaml`. After the deletion that fact still has two homes, which is one more than "link instead of restating" asks for.
- The **Strand nodes** bullet. The phrase removed is verbatim in the `strandWsPort` table row a few lines above.

**The forward reference in the README sentence and in the `env.ts` comment** — that these counts have variables because a provider-hosted node is configured through the environment alone. `packages/cadre-provider/src/service/container-env.ts` opens by calling itself "the entire contract between the provider and the node it spawns", so the claim is true of the provider today and is a rationale for the design, not an assertion that a provider sets these three. If `implement/hosted-and-container-nodes-carry-the-connection-counts` never lands, the sentence is still accurate; it just explains a variable nothing upstream uses yet.

**The word budget on `packages/cadre-cli/README.md`.** Measured at **5,997** of the 6,000-word limit with `scripts/check-docs.mjs`'s own counting rule (prose lines only, fenced blocks dropped), confirming the handoff's figure: three words of headroom. This is the fourth file of a tracked class, and the arm recording this measurement and the three deletions was appended to `tickets/backlog/debt-cadre-node-doc-at-its-word-budget.md` during implement; it was read and is accurate. No new ticket, and the structural split was again not attempted here, for the reason that ticket itself gives — the decision does not belong in a connection-count change.

## Tripwires

None parked, and none were owed: nothing in this change is fine now and becomes work on a condition. The one thing that will keep costing — the next editor of this README meeting a three-word budget — is a defect in the document's structure today, not a conditional one, and it is already the subject of the backlog ticket named above.

## Major findings

None. Nothing reached the filing bar, because nothing reached the bar below it either: no defect, latent or reachable, was found in the config key, the three variables, the type, or the path to cadre-core.
