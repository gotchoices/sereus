description: The guide to inviting and joining a shared workspace has all but reached the size limit the project enforces, so almost nothing more can be added to it. Move the part about what a joining machine waits for into its own guide, which is where several queued changes need to write.
architecture: docs/strands/formation.md
files: docs/strands/formation.md, docs/strands/first-sync.md (new), docs/README.md, docs/api.md, docs/concepts.md, docs/getting-started.md, docs/cadre/control-replication.md, docs/cadre/node.md, docs/network/deadlines.md, docs/platforms/react-native.md, docs/strands/hibernation.md, docs/strands/lifecycle.md, docs/strands/membership.md, docs/strands/writes.md, packages/cadre-core/src/strand-instance-manager.ts, packages/integration-tests/src/scenarios/strand-membership-closed-strand-e2e.integration.ts, .release-notes.pending.md, tickets/backlog/debt-first-sync-gate-leaves-index-trees-unfetched.md, tickets/backlog/debt-joiner-database-build-retries-on-a-blind-timer.md, tickets/backlog/feat-strand-tables-added-by-a-later-schema-get-their-collection.md
difficulty: easy
----

# The first-sync rule moves out of `docs/strands/formation.md`

## Why now

`yarn check:docs` caps a document at 6,000 words. `docs/strands/formation.md` counts **5,946** (prose, list items and tables; fenced code is exempt — `scripts/check-docs.mjs`, `BUDGET.document` and `proseLines`). That leaves 54 words. Five of the tickets filed beside this one have to document in that file, each needing 50 to 150 words, so the split has to land first. It is a prerequisite, not a cleanup: `prereq:` on this slug is how the others are ordered behind it.

Measure before and after with the same rule the gate uses, and quote both numbers in the handoff.

## What moves

The whole `## Joining: no writes before the first sync` section — 1,067 words, its invariant, `### Why`, `### What the node does`, `### What the app sees` and `### What the gate does not cover` — becomes a new document.

- **New file:** `docs/strands/first-sync.md`, titled `# A joining machine's first sync`, with the standard opening paragraph (what the document covers and who it is for) and a `Related:` line in the same shape as the other strand documents.
- **Headings promote one level**, so the four `###` subsections become `##`. GitHub's heading slug does not encode the level (`headingSlug` in the check script), so `#what-the-app-sees`, `#why`, `#what-the-node-does` and `#what-the-gate-does-not-cover` keep working — only the file part of each link changes.
- **The invariant line stays with the section**, directly under the title.
- **Two limit items move** from formation.md's `## Limits and accepted tradeoffs` into a `## Limits and accepted tradeoffs` of the new file, because they are about the gate and nothing else: "The first-sync gate cannot tell 'no peer' from 'slow peer'" and "The pushed blocks and the probe race each other". Leave every other limit item where it is — they are about invitations, the protocol, the bootstrap list or pending joins.
- **formation.md keeps one sentence**, not a stub section: an item in `### What the joiner does with an approval` (where `addStrand` is already named) saying that a joining machine writes nothing until its first sync and linking to the new document. One claim, one link, per the docs rules — do not summarise the moved section.

## What must be repointed

Every link to the moved headings. The gate resolves links and heading anchors, so a missed documentation link fails `yarn lint`; it does **not** check source comments or ticket headers, so those have to be found by grep.

Documentation links to `formation.md#joining-no-writes-before-the-first-sync`: `docs/api.md`, `docs/concepts.md` (the glossary's **First sync** term), `docs/getting-started.md`, `docs/cadre/control-replication.md`, `docs/cadre/node.md`, `docs/network/deadlines.md`, `docs/platforms/react-native.md`, `docs/strands/hibernation.md`, `docs/strands/lifecycle.md` (three), `docs/strands/membership.md` (two), `docs/strands/writes.md` (two). `docs/strands/membership.md` also links `formation.md#what-the-app-sees`.

Source comments citing `docs/strands/formation.md → "Joining: no writes before the first sync"`: `packages/cadre-core/src/strand-instance-manager.ts` (two sites) and `packages/integration-tests/src/scenarios/strand-membership-closed-strand-e2e.integration.ts`. The comments citing `→ "Joining while the inviter is offline"` stay as they are: that section does not move. Leave `packages/cadre-core/test/fixtures/control-schema/v5.qsql` alone — it is a frozen schema fixture, not live source.

`.release-notes.pending.md` carries one absolute GitHub link to the moved anchor; repoint it so the published note lands on a heading that exists.

Three open tickets name the moved anchor in `architecture:`: `debt-first-sync-gate-leaves-index-trees-unfetched`, `debt-joiner-database-build-retries-on-a-blind-timer` and `feat-strand-tables-added-by-a-later-schema-get-their-collection`. Repoint all three — the same housekeeping `closed-strand-refusal-leaves-no-trace` did when it split `admission.md` out of `membership.md`.

`docs/README.md` lists every document under `### strands/`; add the new one with a one-line description and trim formation.md's line, which currently claims "the first-sync rule".

## Edge cases & interactions

- **The sibling tickets' anchors.** The tickets filed beside this one are written against `docs/strands/first-sync.md` and the heading names above. Changing either name makes their `architecture:` fields unresolvable, so if a better title suggests itself, rename those tickets' headers in the same pass. Verified by inspection.
- **A paragraph that gains words crossing the 120-word block limit.** Writing the new document's opening paragraph and the `Related:` line is the only new prose; the gate checks it. Verified by `yarn check:docs`.
- **formation.md's own narrative.** The moved section sits between `## Formation rejection codes` and `## Joining while the inviter is offline`, and both neighbours read on without it. Check the reading order after the move rather than assuming it. Verified by inspection.
- **Nothing executable changes**, so no test needs adding or changing. The documentation gate is the whole verification, plus the greps above for the two kinds of citation it cannot see.

## TODO

- Measure `docs/strands/formation.md` with the gate's own rule and record the number.
- Create `docs/strands/first-sync.md`: title, opening paragraph, `Related:` line, the moved section with its headings promoted, and the two moved limit items under `## Limits and accepted tradeoffs`.
- Remove the section and the two limit items from `docs/strands/formation.md` and add the one-sentence item with the link in `### What the joiner does with an approval`.
- Repoint every documentation link listed above, and add the new document to `docs/README.md`.
- Repoint the three source comments and the one release-note link.
- Repoint the `architecture:` field of the three open backlog tickets that name the moved anchor.
- Run `yarn lint` (it runs `yarn check:docs`) and report both word counts.
