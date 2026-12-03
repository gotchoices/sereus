----
description: One of the reference documents about a machine has grown to the size limit the documentation check enforces, so the next person who adds a sentence to it has their build fail on a rule that has nothing to do with what they were writing.
architecture: docs/cadre/node.md
files: docs/cadre/node.md, docs/strands/membership.md, scripts/check-docs.mjs
difficulty: medium
tradeoffs: Splitting a document people already know the shape of costs every inbound link and heading anchor a rewrite, and a maintainer may prefer to keep one place to read about a machine and trim prose instead — which buys headroom once and leaves the same wall a few edits later.
----

# `docs/cadre/node.md` is at its word budget

`yarn lint` runs `scripts/check-docs.mjs`, which limits a document to 6,000 words. `docs/cadre/node.md` is now within a dozen words of that limit: measured during the review of `client-strand-waits-for-a-serving-machine`, a 19-word correction to one paragraph took it to 6,015 words and failed the gate, and the correction only landed because it was rewritten shorter than the sentence it replaced.

Measure it with `node scripts/check-docs.mjs` (the count it reports is not `wc -w`: it excludes code fences and link targets).

The effect is on whoever edits next, not on anyone reading today. The document is correct and the gate is doing its job. But the next person to add a sentence anywhere in it — documenting a new role, a new platform contract, a new storage option — gets a failure naming a size rule instead of their own change, and has to choose between trimming someone else's prose and doing an unplanned split under time pressure. Doing the split deliberately, once, is cheaper than making every future editor decide.

## What the document covers

It is the reference for one party's machine: node classes and what each turns on, the four roles and their presets, what `alwaysOn` changes, the machine that stores no workspace blocks, workspace filtering, storage and what the platform supplies, and the machine's own address record. Those are separable topics with separable readers — an app author choosing a node class, a platform author implementing the storage contract, and an operator reading the address record are three different people.

## What the split should preserve

- **Every inbound link and heading anchor.** The gate resolves links and anchors across the whole documentation set, and source comments cite headings by title (`docs/<path>.md → "Heading"`). Grep for each heading's title and update citations in the same change; the gate catches the links but not the source comments.
- **One home per fact.** A split that leaves the same mechanism described in two documents is worse than the long document. Each topic moves whole, with a one-sentence item linking to it from wherever it was.
- **The glossary's terms.** The split must not coin new names for things `docs/concepts.md` already names.

## Second arm: `docs/strands/membership.md` is at the same wall

Added while landing `strand-closed-admission-is-an-allowlist`, which had to document a new mechanism (which peers a closed strand's machines will serve) in that document. It was at 5,764 words before the change and 5,987 after, with 13 words left. Fitting the new material cost two unplanned edits that were not the ticket's subject: five unrelated paragraphs were rewritten shorter, and one sentence was folded into a code fence (fences are not counted) to buy words. No fact was dropped, but the next editor has the same choice under the same pressure.

The document covers the membership tables, the writer API, the founder bootstrap, the invite-to-join handshake, machine bindings, who a strand's machines will serve, administration and removal. The separable topic with a separable reader is the last pair: **who a closed strand's machines talk to, and what removal does on the network** is read by someone debugging a refused peer, while everything above it is read by someone writing membership code. Those two sections are adjacent already (`## Who the strand's machines will talk to` and its `### What removal does to the network`), so moving them whole into their own document is a clean cut of roughly 900 words.

It happened again, and `docs/strands/membership.md` is now the tighter of the two: measured at 5,998 words during the review of `deny-record-deleted-by-the-partys-departed-key`, two words under the limit, while `docs/cadre/node.md` measures 5,728. Correcting one claim in that document (a removed machine's binding is cleared only under the key the party's control record names) again cost about 50 words of claim-preserving rewording in four unrelated places — "Sealing a strand", "What removal still does not do", the `StrandPeer` role limit and the `unpublishStrand` limit — none of which was that ticket's subject. The next fact added to this document cannot be paid for this way.

Measured again at 5,999 words during the review of `seat-decision-publishes-the-database-before-the-bindings` — one word of headroom. That ticket had to correct four claims in the document (what `addStrand` resolving means, which keys an admission proof covers, and two items under "Limits and accepted tradeoffs") and paid for all of them by replacing words rather than adding any. The next fact added here cannot be paid for that way at all.

Measured again at 5,999 words while landing `closed-strand-admission-proof-retried-on-a-short-ladder`, which had to document two facts about the admission proof (that a machine which does not accept it is offered it again on a growing delay, and that a joiner offers its invitation first). Forty words of new text cost three claim-preserving edits elsewhere in the document, none of them that ticket's subject: the `EnrollmentService` adapters section was deleted and its one fact moved into the class comment in `packages/cadre-core/src/strand-member-registry.ts`, the "Limits and accepted tradeoffs" entry on the launch window was rewritten to state the limit rather than restate the mechanism, and one sentence under "Binding the party's machines" was shortened to lean on the bullet above it. The document is back at 5,999 words, so the next fact added here has nothing left to trade.

Preserve what the first arm lists, and in particular: `#what-removal-does-to-the-network` and `#who-the-strands-machines-will-talk-to` are both cited from `docs/strands/keys.md`, `docs/strands/lifecycle.md` and from source comments in `packages/cadre-core/src/`.
