description: The documentation tells app developers that every machine approving a write re-checks it against the schema's rules, but in practice only the machine making the write checks them; decide whether to turn re-checking on or to correct the documentation.
architecture: docs/schema-guide.md
files: docs/schema-guide.md (intro, "Mutation context", the non-determinism paragraph), docs/concepts.md ("sApps"), docs/cadre/control-schema.md ("How a row proves it belongs"), packages/cadre-core/src/control-database.ts, packages/cadre-core/src/cadre-node.ts (where strand and control libp2p nodes are built), ../optimystic/packages/quereus-plugin-optimystic/src/transaction/quereus-validator.ts (read-only), ../optimystic/packages/db-p2p/src/libp2p-node-base.ts (`NodeOptions.validator`, read-only)
----
# Decide: should cluster members re-check writes?

**Blocked, category (a): the specification and the code disagree on a security property.** It unblocks when the maintainer picks one of the options below.

## What the docs say

- docs/schema-guide.md, opening: on a strand "every member's nodes re-execute and store every write". "Mutation context" says context values are "part of the transaction that every validating node re-executes".
- docs/concepts.md, "sApps": "The writing node and the nodes that approve its commit check them."
- docs/cadre/control-schema.md, "How a row proves it belongs": "A check runs … on the writing node and on the cluster members that validate its transaction."

## What the code does

Only the writing machine runs a schema's checks. Optimystic re-checks a transaction at a cluster member only when the node is built with a transaction validator (`NodeOptions.validator`, made by `createQuereusValidator`). Nothing in cadre-core supplies one, for strands or for the control network. Optimystic's own note on the option says it has no production caller and that every deployed cluster member "re-validates nothing at all", tracked upstream as `feat-no-deployment-validates-transactions-at-pend`. Found by reading code on 2026-12-08, not by running an attack.

## Why it matters

- **Strands:** an app developer who writes authorization into the schema, as the guide teaches, is protected only against honest clients. A member party running modified software can commit rows that break the schema's checks, and the other members store them. The control database is less exposed: its rows carry their proofs, and readers re-verify those proofs against their own trusted-owner anchor before trusting them.
- **Extensions** (`control-database-extensions`): if re-checking is turned on, a machine without an extension's schema could no longer approve that extension's writes, which the extension design relies on.

## Proposal (recommended default)

1. **Correct the docs now.** State that checks bind the writing node, and that rows needing cross-machine trust must carry a signature a reader verifies. Add a limit in each owning doc citing this ticket.
2. **Then turn on re-checking for strands** in a planned ticket, once these are settled:
   - storage replicas have no `App` schema and could not re-execute App statements, so they would accept or refuse those writes by a rule of their own;
   - re-executing every write on every cluster member costs CPU on phones;
   - every member must run an identical schema, which the same-version rule already requires.

## Alternatives

- **Re-check everywhere now, control network included.** This is the strongest property, but it breaks storage replicas and extensions unless they get the schema.
- **Docs only, permanently.** This is honest, but it gives up the security model the schema guide teaches.
- **Do nothing.** App developers keep relying on a guarantee that does not exist.

Reversibility: correcting the docs is free. Turning the validator on changes what a cluster accepts, so machines on mixed releases would disagree. It needs a release note, and probably a step in which every machine runs it before any refuses.

## Added 2026-12-24: a narrower check that avoids the storage-replica problem

An analysis of an insert-only design ([research/scoped-coordination.md](../../research/scoped-coordination.md)) suggests a third place to check, besides the writer and the machines that approve a commit: **the machine that reads the row**. It bears on this decision in two ways.

- **Do now, whichever option is chosen:** store a row's signature in the row, so that any reader can verify it. Filed as `feat-chat-schema-stores-its-signatures`. This supports step 1 of the proposal, whose corrected text tells authors to do that.
- **Later, for insert-only tables only:** Optimystic has a backlog ticket, `feat-set-rows-are-checked-on-arrival`, in which each machine checks arriving rows itself. A storage replica with no `App` schema then does no harm, because it only stores the row and vouches for nothing. This does not cover tables that update or delete, or rules that depend on a row being absent. Those still need the decision above.

The recommendation does not change: correct the docs now, then plan re-checking for strands.
