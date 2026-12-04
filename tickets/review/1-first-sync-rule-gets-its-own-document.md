description: The guide to inviting and joining a shared workspace was almost at the project's size limit, so the part about what a joining machine waits for was moved into a guide of its own and every reference to it was repointed.
architecture: docs/strands/first-sync.md
files: docs/strands/first-sync.md (new), docs/strands/formation.md, docs/README.md, docs/api.md, docs/concepts.md, docs/getting-started.md, docs/cadre/control-replication.md, docs/cadre/node.md, docs/network/deadlines.md, docs/platforms/react-native.md, docs/strands/hibernation.md, docs/strands/lifecycle.md, docs/strands/membership.md, docs/strands/writes.md, .release-notes.pending.md, 14 source files under packages/ (comment citations only), tickets/backlog/debt-first-sync-gate-leaves-index-trees-unfetched.md, tickets/backlog/debt-joiner-database-build-retries-on-a-blind-timer.md, tickets/backlog/feat-strand-tables-added-by-a-later-schema-get-their-collection.md
----

# Review: the first-sync rule moved to `docs/strands/first-sync.md`

A documentation-only split. Nothing executable changed — every source edit is a comment citation.

## Word counts, measured with the gate's own rule

Counted the way `scripts/check-docs.mjs` counts (whitespace-split words on every line outside a fence, headings and list items included):

| Document | Before | After |
| --- | --- | --- |
| `docs/strands/formation.md` | 5,946 | 4,800 |
| `docs/strands/first-sync.md` | — | 1,256 |

The budget is 6,000 a document, so formation.md now has about 1,200 words of headroom for the five tickets queued behind this one, and the new document about 4,700.

## What was done

The whole `## Joining: no writes before the first sync` section became `docs/strands/first-sync.md`, titled `# A joining machine's first sync`, with a new opening paragraph and `Related:` line in the shape the other strand documents use. The invariant line sits directly under the title; the four `###` subsections promoted to `##`, so `#why`, `#what-the-node-does`, `#what-the-app-sees` and `#what-the-gate-does-not-cover` still resolve, only in a different file. The two gate-specific limit items ("cannot tell 'no peer' from 'slow peer'", "pushed blocks and the probe race each other") moved into the new document's `## Limits and accepted tradeoffs`; every other limit item stayed in formation.md.

formation.md keeps one sentence, not a stub: a line at the end of `### What the joiner does with an approval` saying the strand is not writable the moment `addStrand` is called, linking to the new document. Its opening paragraph no longer claims the first-sync rule, and its `Related:` line now names the new document. `docs/README.md` gained an entry and formation.md's entry was retrimmed.

Repointed: 19 documentation links across 11 documents, one absolute GitHub link in `.release-notes.pending.md`, the `architecture:` field of the three open backlog tickets that named the moved anchor (and one body reference inside `feat-strand-tables-added-by-a-later-schema-get-their-collection`), and every source comment citation.

## Where the ticket's inventory was wrong

The ticket listed **three** source comment sites (two in `strand-instance-manager.ts`, one in `strand-membership-closed-strand-e2e.integration.ts`). There are **16, across 14 files** — the ticket's grep missed every site whose comment wraps the quoted heading onto a second line. All 16 are repointed; the complete list:

`packages/cadre-core/src/strand-admission-protocol.ts`, `packages/cadre-core/src/strand-instance-manager.ts` (two), `packages/integration-tests/src/harness/strand-join.ts`, and under `packages/integration-tests/src/scenarios/`: `convergence-stress`, `multi-party-workflows`, `rbac-signed-write`, `strand-chat-participants-converge`, `strand-formation-e2e`, `strand-late-cadre-join`, `strand-membership-closed-strand-e2e`, `strand-read-cost-over-relay`, `strand-stranger-is-refused`, `websocket-chat`, plus `packages/reference-app-ns/src/chat-vm.ts` and `packages/reference-app-rn/src/use-chat.ts`.

Each cited `docs/strands/formation.md` paired with the quoted heading. Since the whole new document is that one topic, each citation became `docs/strands/first-sync.md` with no heading — the form `docs/strands/app-schema.md` and `docs/strands/blobs.md` citations already use elsewhere in the tree. **This is the one judgment call worth a second opinion:** the alternative was `docs/strands/first-sync.md → "A joining machine's first sync"`, which repeats the file name in prose for no gain.

Dropping the quoted heading shortened lines, so the affected comment paragraphs were rewrapped. Those rewraps are the only reason any source diff spans more than one line.

## What to check

- **Reading order in formation.md.** `### What the joiner's call throws` (closing `## Formation rejection codes`) now runs straight into `## Joining while the inviter is offline`. Read the seam; it looked right by inspection.
- **The new one-sentence item in formation.md** says one thing and links once. Confirm it does not restate the moved section.
- **Link text.** The link text changed from "Joining: no writes before the first sync" to "a joining machine's first sync" at every site, capitalized where it starts a sentence (`docs/api.md`, `docs/concepts.md`, `docs/getting-started.md`). Check each reads as a sentence.
- **The new document's opening paragraph and `Related:` line** are the only new prose. Both are under the 120-word block limit.
- **`membership.md:262`** links the subsection rather than the document (`first-sync.md#what-the-app-sees`), which is what it meant before the move.
- **Left deliberately alone:** `packages/cadre-core/test/fixtures/control-schema/v5.qsql` (frozen schema fixture) and `schemas/control.qsql` both cite `formation.md → "Joining while the inviter is offline"`, a section that did not move.

## Validation

`yarn lint` (eslint, then `yarn check:docs`) passes: **74 Markdown files OK**, up from 73. The documentation gate resolves every link and heading anchor, so a missed documentation link would have failed it; the source comments and ticket headers it cannot see were found by grep for the heading title and for `formation.md`.

No test added or changed. Nothing executable changed, so there is no behaviour to pin — a test here would test wiring.
