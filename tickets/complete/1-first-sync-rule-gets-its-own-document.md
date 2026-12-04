description: The guide to inviting and joining a shared workspace was almost at the project's size limit, so the part about what a joining machine waits for was moved into a guide of its own and every reference to it was repointed.
architecture: docs/strands/first-sync.md
files: docs/strands/first-sync.md (new), docs/strands/formation.md, docs/README.md, docs/architecture.md, docs/api.md, docs/concepts.md, docs/getting-started.md, docs/contributing/gates.md, docs/cadre/control-replication.md, docs/cadre/node.md, docs/network/deadlines.md, docs/platforms/react-native.md, docs/strands/hibernation.md, docs/strands/lifecycle.md, docs/strands/membership.md, docs/strands/writes.md, .release-notes.pending.md, 14 source files under packages/ (comment citations only), tickets/backlog/debt-first-sync-gate-leaves-index-trees-unfetched.md, tickets/backlog/debt-joiner-database-build-retries-on-a-blind-timer.md, tickets/backlog/debt-source-comments-contradict-the-code-or-cite-unresolvable-tickets.md, tickets/backlog/feat-strand-tables-added-by-a-later-schema-get-their-collection.md
----

Landed as `ticket(implement): first-sync-rule-gets-its-own-document`, reviewed and completed in this ticket. Documentation only — no executable change in the implement commit or in this pass; every source edit is a comment citation.

## What shipped

**`docs/strands/formation.md` → "Joining: no writes before the first sync" became `docs/strands/first-sync.md`, titled "A joining machine's first sync".** The invariant line sits under the title, the four `###` subsections were promoted to `##` (so `#why`, `#what-the-node-does`, `#what-the-app-sees` and `#what-the-gate-does-not-cover` still resolve, in the new file), and the two gate-specific entries of formation.md's "Limits and accepted tradeoffs" — the gate not telling "no peer" from "slow peer", and the pushed blocks racing the probe — moved with it. The new document opens with a scope paragraph and a `Related:` line in the shape the other strand documents use.

**formation.md keeps one sentence, not a stub**, at the end of "What the joiner does with an approval", where a join example has just called `addStrand`. Its own opening paragraph and `Related:` line were adjusted to match what it now owns.

**Every reference was repointed:** 19 Markdown links across 11 documents, one absolute GitHub link in `.release-notes.pending.md`, 16 source comment citations across 14 files, and the `architecture:` field of three open backlog tickets.

Measured with the gate's own rule (whitespace-split words outside fenced blocks), against a 6,000-word budget: formation.md 5,946 → 4,809, first-sync.md 1,256. The five tickets queued behind this one write into both.

## Review findings

Read the implement diff before the handoff. Checked: every moved and every kept paragraph against the section it now lives in; the reading-order seam formation.md was left with ("What the joiner's call throws" running into "Joining while the inviter is offline" — correct, the deleted section was the only thing between them); whether any moved paragraph linked a formation.md section it can no longer resolve (none — every link in the moved text is to a sibling of the new file or to `../`); the five anchors the move preserved; the link text and its capitalization at all 19 sites; `.release-notes.pending.md`, which the gate excludes, by hand; and whether the citation form the implementer chose (the file with no heading) matches the tree, which it does — about twenty such citations predate this change.

**Fixed in this pass.**

- *The new document was not in the reading list `docs/architecture.md` gives for `docs/strands/`.* It was added to `docs/README.md` and nowhere else, so the overview that tells a reader which strand documents to read in which order did not name it. Added. `docs/strands/blobs.md` was missing from the same list for the same reason; added it too rather than leaving the identical defect one line away.
- *The sentence formation.md keeps said the wrong thing for its position.* "The strand is not writable the moment `addStrand` is called" is true and uninformative — it sits under an example that awaits that call, where what a reader needs is that the call itself waits for the sync. Now: "That `addStrand` does not resolve as soon as the strand starts: a joining machine commits nothing until it has received the strand's tables from a member, so the call waits for that first sync."

**Recorded as tripwires, not tickets** — two limits of `yarn check:docs` this change ran into, both now entries under "What it cannot catch" in `docs/contributing/gates.md`, which owns that list. The gate reads Markdown only, so a source comment citing `docs/<path>.md → "Heading"` is invisible to it and a moved heading leaves it stale. And only the directories in `INDEXES` are compared both ways, so a document added without an entry in `docs/README.md` or `docs/architecture.md` is reachable by its links alone — which is how `blobs.md` came to be missing above.

**Appended an arm to an existing ticket rather than filing one.** `debt-source-comments-contradict-the-code-or-cite-unresolvable-tickets` (backlog) already owns "a new check beside `check-docs.mjs`, run by `yarn lint`" for ticket slugs cited in source that resolve nowhere. Document-heading citations are the same defect at the same site, differing only in what a citation is looked up against, so the finding is its Class C arm. The evidence is this ticket: the planning pass counted three citations of the moved heading in source and there were sixteen, across fourteen files — the thirteen it missed are the ones whose quoted title wraps onto a second comment line, where a grep for the title does not match. All sixteen were repointed, so nothing is stale now; the gap is that nothing would have said so either way. Filed as an arm at the check rung, not as a point ticket, because the check retires the class.

**Checked and left alone.** `tickets/complete/2-catch-up-push-never-runs-during-a-closed-strand-join.md` still carries the old anchor in its `architecture:` field: a completed ticket records the document as it stood when the work landed, and the board's archive is not repointed. The stale citations under `packages/*/dist/` and in the NativeScript Android bundle are untracked build output and go away on the next build. `packages/cadre-core/test/fixtures/control-schema/v5.qsql` and `schemas/control.qsql` cite "Joining while the inviter is offline", which did not move.

**No test added or changed, deliberately.** Nothing executable changed, so there is no behaviour to pin; a test here would assert the contents of a Markdown file, which `yarn check:docs` and its own unit test already cover. Nothing was cut either — the implement pass added no test.

**Nothing found** in the new document's prose (the scope paragraph and `Related:` line are the only new text, both inside the 120-word block limit), in the 16 comment rewraps, in the three backlog tickets' repointed `architecture:` fields, or in `docs/README.md`'s two entries. The whole-document link form — most sites now link `first-sync.md` with no fragment, where they previously named a section — was weighed and kept: the document is single-topic at 1,256 words, and `docs/strands/membership.md` keeps `#what-the-app-sees` where it meant that subsection specifically.

## Validation

- `yarn lint` (ESLint, then `yarn check:docs`) — clean; 74 Markdown files OK, up from 73. The gate resolves every link and heading fragment, so a missed Markdown link would have failed it.
- `yarn test:check-docs` — 8 tests, 8 passed.
- Word counts after this pass: formation.md 4,809, first-sync.md 1,256, gates.md 5,050, architecture.md 2,983 — all under 6,000.
- No test suite was run: the implement commit and this pass change only Markdown and comments. The source files touched are checked by ESLint, which `yarn lint` ran.
