description: Nothing checks that a shared workspace created by one release still opens and accepts changes after every machine takes a release that changed the workspace's built-in table definitions — the equivalent check exists for a party's own control database but not for workspaces.
architecture: docs/strands/app-schema.md
files: packages/quereus-plugin-sereus/src/compose-strand.ts (step 6, the `Strand` schema apply), packages/quereus-plugin-sereus/src/strand-schema.ts, schemas/strand.qsql, packages/quereus-plugin-sereus/test/e2e/networked.e2e.spec.ts, test-harness/control-schema-releases.ts
tradeoffs: The behaviour was measured working on the first attempt, so the scenario is a guard against a regression nothing has yet caused — and a release that changes the Strand schema is rare.
----

Found while investigating [gotchoices/sereus#73](https://github.com/gotchoices/sereus/issues/73); see `fix/closed-strand-founded-on-1-25-fails-every-commit-after-upgrade` for that report.

## The gap

A release can change the `Strand` tables — the membership and invitation tables every strand carries. 2.0.0 did: it added a clause to `Strand.MemberPeer`'s `Authorized` check. When a machine on the new release opens a strand whose catalog was written by the old one, `composeStrand` step 6's `apply schema Strand` has a real migration to commit, and that commit goes through the strand's cohort like any other write. Step 6 is deliberately not deferred for the cohort, and its own NOTE says a machine alone "fails its connect until a peer is reachable".

The `NoReplace` rules (`bug-strand-schema-refuses-insert-or-replace`) are a second such change: they add a check to seven tables, so every strand opened before them commits a catalog change on its first connect after the update.

Nothing exercises that. The party's own control database has the matching scenario — `packages/integration-tests/src/scenarios/control-schema-migration-mixed-releases.integration.ts`, with its two "releases" built by `test-harness/control-schema-releases.ts` from one fixture — but a strand has no counterpart, and the strand case is the harder one: a control database migrates alone on each machine, while a strand's catalog is shared and every machine wants to commit the same change at once.

Measured during that investigation, with three real libp2p peers on file storage through `connectToStrand`: the forward migration applies in both directions, needs no destructive option, preserves the rows of the table it alters, and three machines relaunching together over kept stores all commit it and all go on reading and committing. A machine alone commits it through the solo path rather than failing. So the claim to pin is "this works", not "this is broken".

## What would be covered

- A strand whose catalog holds the previous release's `Strand` table definitions opens on this build, on one machine and on several at once, and stays readable and writable.
- The rows of a table whose constraints changed survive the migration.
- The same for an app schema version rising on every machine at once, which has the same shape and is also unscenarioed (`strand-app-schema-change-while-partner-offline` covers only the case where the other machine is away).

## Building it

The previous release's schema text is the only input needed, and it does not require published packages. Two ways to get it, and the second is the better shape:

- Derive it from the current body by removing the one clause a release added. Cheap, but the anchor rots with the next schema change.
- Give the strand schema the release-pair treatment the control schema already has: a fixture plus variant helpers beside `test-harness/control-schema-releases.ts`, so a scenario can name "previous" and "next" without either being a literal past release.

The store is put into the previous release's shape by applying that body over a strand this build composed — `declare schema Strand { <previous body> } apply schema Strand;` migrates the catalog backward and commits it, which is exactly what a store written by that release holds. No 1.25 packages, no second install.

Note that `STRAND_SCHEMA` is not exported from `@serfab/quereus-plugin-sereus`, so a scenario outside that package reads `schemas/strand.qsql` through `extractDeclareSchemaBody` in `test-harness/qsql-body.ts` instead.
