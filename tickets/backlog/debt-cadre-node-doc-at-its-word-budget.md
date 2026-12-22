----
description: One of the reference documents about a machine has grown to the size limit the documentation check enforces, so the next person who adds a sentence to it has their build fail on a rule that has nothing to do with what they were writing.
architecture: docs/cadre/node.md
files: docs/cadre/node.md, docs/network/strand-addressing.md, docs/api.md, packages/cadre-cli/README.md, scripts/check-docs.mjs
difficulty: medium
tradeoffs: Splitting a document people already know the shape of costs every inbound link and heading anchor a rewrite, and a maintainer may prefer to keep one place to read about a machine and trim prose instead — which buys headroom once and leaves the same wall a few edits later.
----

# `docs/cadre/node.md` is at its word budget

`yarn lint` runs `scripts/check-docs.mjs`, which limits a document to 6,000 words. `docs/cadre/node.md` is now within a dozen words of that limit: measured during the review of `client-strand-waits-for-a-serving-machine`, a 19-word correction to one paragraph took it to 6,015 words and failed the gate, and the correction only landed because it was rewritten shorter than the sentence it replaced.

Measure it with `node scripts/check-docs.mjs`. The count it reports is not quite `wc -w`: it drops fenced code blocks and counts whitespace-separated runs on every other line, link targets included. The gate only prints a number when a document is over, so to read the current count, append throwaway words until it fails and subtract.

The effect is on whoever edits next, not on anyone reading today. The document is correct and the gate is doing its job. But the next person to add a sentence anywhere in it — documenting a new role, a new platform contract, a new storage option — gets a failure naming a size rule instead of their own change, and has to choose between trimming someone else's prose and doing an unplanned split under time pressure. Doing the split deliberately, once, is cheaper than making every future editor decide.

## Measured again after the `blobHold` role landed

`strand-blob-hold-is-a-node-role` added a role row and a paragraph to the document and left it at **5,891** words of the 6,000; its review rewrote that paragraph shorter, leaving **5,864**. So the headroom is now about 136 words rather than the dozen this ticket was filed with — bought by trimming prose, twice, which is the choice this ticket exists to stop future editors having to make. Measure with `node scripts/check-docs.mjs`.

## What the document covers

It is the reference for one party's machine: node classes and what each turns on, the five roles and their presets, what `alwaysOn` changes, the machine that stores no workspace blocks, workspace filtering, storage and what the platform supplies, and the machine's own address record. Those are separable topics with separable readers — an app author choosing a node class, a platform author implementing the storage contract, and an operator reading the address record are three different people.

## What the split should preserve

- **Every inbound link and heading anchor.** The gate resolves links and anchors across the whole documentation set, and source comments cite headings by title (`docs/<path>.md → "Heading"`). Grep for each heading's title and update citations in the same change; the gate catches the links but not the source comments.
- **One home per fact.** A split that leaves the same mechanism described in two documents is worse than the long document. Each topic moves whole, with a one-sentence item linking to it from wherever it was.
- **The glossary's terms.** The split must not coin new names for things `docs/concepts.md` already names.


## Third arm: `docs/network/strand-addressing.md` is now the same shape

`a-strand-node-rebinds-the-listen-port-it-last-used` added a mechanism section and three limits items to `docs/network/strand-addressing.md`, taking it from 5,264 to 5,820 words of the 6,000, and its review widened one of those limits items to **5,850** — about 150 words of headroom. The same ticket added a table row, a list item and five words of prose to `docs/cadre/node.md`, taking it from 5,864 to **5,915**, so the headroom this ticket last measured at 136 words is now about 85. All were measured the way this ticket says to measure.

The strand-addressing document splits along the same kind of seam the two arms above did: relay delegate grants (`## Delegate grants` and its four subsections) are a different subject with a different reader from how a node finds and redials its peers, and nothing outside that block depends on it.
## Second arm, landed: `docs/strands/membership.md` was split

That arm is done and is kept here only as the worked example. `docs/strands/membership.md` had reached 5,993 of 6,000 words, and the ticket `closed-strand-refusal-leaves-no-trace` had a new mechanism to document in it, so it made the cut this ticket had proposed: `## Who the strand's machines will talk to` and its `### What removal does to the network`, plus the seven admission items of the limits list, moved whole into a new `docs/strands/admission.md`. Both headings kept their text, so every citation changed only in its file part. Measured after: membership.md 5,018 words, admission.md 1,394.

Two things that split proved, and that the `docs/cadre/node.md` cut should copy. **Moving a section whole, heading text unchanged, is what makes the citations mechanical** — the gate resolves the document links, and a grep per heading title finds the source comments. **The gate does not see the ticket board.** Four open tickets carried `architecture:` anchors and `files:` entries naming the document the sections left, one of them an anchor that stopped resolving; they had to be repointed by hand in the same change. Grep `tickets/` for the document's path, not only the repository's code and documents.

## Third arm, measured again: `docs/network/strand-addressing.md` has four words left

Measured during the review of `strand-nodes-take-their-listen-ports-from-a-configured-block` (2026-12-07) with `node scripts/check-docs.mjs`: **5,996** of the 6,000 words. That ticket documented where a strand node's listen port now comes from — a new `#### Where the port comes from` section and two limits items — and to fit them its implementer compressed the surrounding port section and **dropped two bullets whose mechanism it then relied on the source comment in `strand-listen-ports.ts` to carry** (the protocol-stack keying rule, and the pointer to where each platform keeps the listen-port store). That is the gate's budget being paid for in deleted documentation rather than in a split.

The remaining four words mean the next addition to this document is not possible at all. Several tickets of the same plan are queued behind it — as of 2026-12-07 those are `strand-nodes-publish-one-shared-websocket-port`, `trim-the-strand-port-block`, `strand-port-report-names-the-shared-websocket-port`, `cadre-host-makes-strand-ports-reachable-from-outside` and `provider-publishes-one-strand-websocket-port-per-container` — and the first two of them change where a strand node's listen port comes from, which is this document's subject. Whoever picks one up has to do the split first, under a deadline, which is what this ticket exists to prevent.

The seam this arm proposed earlier still holds and is now clearer: address *sources and resolution* (through `## Delegate grants`) versus *restart and redial* (`### The saved network state` onward). Counted during the same review: **43** files outside `dist/` and `node_modules/` name `strand-addressing`, carrying **24** anchored references across **8** distinct anchors, so the citation sweep is the bulk of the work. Measure with `grep -rl strand-addressing --include='*.ts' --include='*.md' --include='*.mjs' .` and `grep -rho 'strand-addressing\.md#[a-z0-9-]*' --include='*.ts' --include='*.md' .`, and grep `tickets/` separately — the gate does not see the board.

## Third arm, one owed item (2026-12-07, from the research of `strand-nodes-share-one-websocket-port`)

The first addition this arm predicted has arrived and could not be written. That research settled why a strand node takes a port of its own rather than sharing one WebSocket port with the machine's other strand nodes — a declined alternative with a stated revisit condition, which by this project's documentation rules belongs in `docs/network/strand-addressing.md`'s "Limits and accepted tradeoffs". There is no room for it: the document was at 5,996 of 6,000 words before the research began and the item is about sixty.

**Superseded the same day.** The maintainer then decided to build the shared port after all, so that declined-alternative item is not owed: the mechanism is being built by `implement/strand-nodes-publish-one-shared-websocket-port` and `implement/trim-the-strand-port-block`, which between them rewrite the port section and delete `strand-port-block.ts` along with the `NOTE:` that stood in for the item.

What is owed instead is one limits item of about the same size, and it is a real limit rather than a declined option: **a passive observer can read each strand node's peer id out of the plaintext HTTP path** in the shared-port address. Those two tickets are instructed to pay for it inside the port section they are already rewriting — the shared-port ticket by net-neutral rewriting, the trim ticket by deleting the range's four paragraphs — so this arm should need no deadline work. If either hands off saying it could not fit, that is the signal that the split in the arm above has to happen before `cadre-host-makes-strand-ports-reachable-from-outside` and `provider-publishes-one-strand-websocket-port-per-container` reach the same document.

## Third arm, measured again (2026-12-07, review of `strand-nodes-publish-one-shared-websocket-port`)

The owed plaintext-peer-id limits item did land, so that part of the arm is paid. But it was paid the way the arm warned about: fitting the shared-port mechanism *and* that item meant compressing `network.strandPortRange`'s refusal conditions out of the prose and leaving a pointer to the source module for them. Measured after, by appending throwaway words until the gate failed: **5,999** of 6,000. One word of headroom.

`trim-the-strand-port-block` is a net removal from this document and will free the range's four paragraphs, so the two tickets after it have room again — but the range's rules go away with the range rather than coming back as prose, and nothing before that ticket lands can add a word to this document.

## Third arm, measured again (2026-12-07, review of `trim-the-strand-port-block`)

The relief that arm expected did not arrive. `trim-the-strand-port-block` removed the configured port range from `docs/network/strand-addressing.md`, and the arm above predicted it would "free the range's four paragraphs". Measured after it landed, with `node scripts/check-docs.mjs` and the append-until-it-fails method this ticket describes: **5,977** of 6,000. Twenty-two words were freed, not four paragraphs — the prose that replaced the range (where the per-strand TCP port now comes from, and why nothing maps it) is almost exactly as long as the prose it replaced, because the mechanism still has to be explained even once the setting is gone. A deletion ticket is not a source of headroom when the thing deleted was being explained rather than merely configured.

The cost landed in the same review. The accepted tradeoff that ticket settled — the per-strand TCP port is never taken from a range and never mapped on a router, revisit if a deployment needs cross-party TCP reachability — belongs by this project's rules in this document's "Limits and accepted tradeoffs". Its implementer wrote it, measured the document at 6,019 words, and removed it again; it lives only as a `NOTE:` in `packages/cadre-core/src/strand-shared-ws-port.ts`. That is the second accepted-tradeoff item this document now owes, by the same mechanism the arm above recorded.

Two tickets still queued behind this document as of 2026-12-07: `implement/strand-port-report-names-the-shared-websocket-port` (which has to correct one sentence in the port section) and `implement/cadre-host-makes-strand-ports-reachable-from-outside`, plus `plan/cadre-host-tells-each-node-which-strand-ports-are-reachable`. Twenty-two words does not cover them. For contrast, `docs/hosting/cadre-host.md`, measured the same way in the same review, is at **5,838** — 162 words of headroom, so the hosting document is not part of this problem yet.

## Fourth arm: a package README has joined the problem (2026-12-07, review of `strand-port-report-names-the-shared-websocket-port`)

Until now every arm of this ticket has been a document under `docs/`. `packages/cadre-cli/README.md` is now at **5,999** of the 6,000 words, measured by replicating `scripts/check-docs.mjs`'s own counter (the gate checks package READMEs along with everything else `git ls-files` reports outside `tickets/` and `tess/`). It was at 5,998 before that ticket, and the one clause it needed to add — naming which strand port a manager opens — was paid for by deleting half of the same sentence, the half that said `/status` also carries the node's addresses and party. That fact survives because line 73 of the same README states it independently, but the pattern is the one this ticket has recorded four times now in `docs/`: a document at its budget is edited by deleting documentation rather than by splitting.

A README splits differently from a document under `docs/`. By this project's rules a package README owns install, run, and the command/flag/option reference for that package, and concepts live in `docs/` and are linked by GitHub URL — so the cut is not by topic but by *kind*: the per-command reference (the bulk of this file) away from the getting-started and endpoint material, or the HTTP-endpoint section into `docs/` with the README linking it. Which of those is right is the decision this arm needs; the second is the smaller change and would also give `/status`'s field list somewhere to grow, which is what keeps running out.

Measured in the same review, for whoever picks this up:

- `packages/cadre-cli/README.md` — **5,999**. No headroom.
- `docs/network/strand-addressing.md` — **5,993**. The 22 words `trim-the-strand-port-block` freed were spent by `strand-port-report-names-the-shared-websocket-port` in full (it reached 5,999); this review's rewrite of the sentence that ticket added returned six. Seven words of headroom.
- `packages/cadre-host/README.md` — 3,960. `packages/cadre-provider/README.md` — 4,696. `docs/hosting/cadre-host.md` — 5,838. None of these is at the wall yet.

Both of the documents without headroom are in the path of the tickets still queued behind this one. `implement/cadre-host-makes-strand-ports-reachable-from-outside` names `docs/network/strand-addressing.md` in its `files:` and has seven words to work in. `plan/cadre-host-tells-each-node-which-strand-ports-are-reachable` names both that document and `packages/cadre-cli/src/server/health.ts`, and a change to `/status`'s shape is normally a change to the cadre-cli README's `/status` paragraph, which has nothing left at all.

## Fourth arm, measured again (2026-12-07, implementing `cadre-cli-takes-its-reachable-ports-from-a-manager`)

The arm above predicted this exactly: it named `cadre-host-tells-each-node-which-strand-ports-are-reachable` (then in `plan/`) as the ticket that would reach `packages/cadre-cli/README.md` with "nothing left at all". Its cadre-cli half, `cadre-cli-takes-its-reachable-ports-from-a-manager`, landed a new config key, a new `/status` field and a new HTTP route, whose documentation the ticket asked for in four places. Measured by replicating `scripts/check-docs.mjs`'s counter: the additions came to **251 words** against **1** of headroom.

They were paid for, and the payment is worth recording because it is the first arm where the deletions were not in the paragraph being changed:

- The `network.publicHosts` paragraph had restated the whole router-forward/strandWsPort story that the `**Strand nodes.**` bullet six lines below already tells; the duplicate half went (−45), and that bullet was compressed too (−19).
- `### Direct connections over WebRTC` restated the mechanism of `docs/network/relay.md#direct-connections-over-webrtc`, which it links, across three paragraphs (−68).
- The `blobHold` and `strandCohortMember` role bullets each restated the mechanism of the document each then links (−40).
- `storage.allotmentBytes`'s paragraph restated what the linked storage document says about a filling store (−28).
- The route's own answers (the status codes and what each means) were left to the `handlePublicReachRequest` comment in `packages/cadre-cli/src/server/health.ts`, with the README giving only the route's existence condition, its caller, a worked `curl` and a pointer — which is what this README already does for the admin channel's routes. That is about **50 words** of reference the README would otherwise carry.

Measured after: **5,995** of 6,000. Five words.

Two things for whoever does the cut. The first four deletions were all genuine "Link instead of restating" fixes, so the README is arguably better for them — but they are also the last of that kind that this file has; a sixth arm cannot be paid the same way. And the fifth is the pattern this ticket exists to stop: a published package's README no longer documents one of its own HTTP routes end to end, because there was no room.

The sibling ticket `cadre-host-tells-each-node-which-strand-ports-are-reachable` is next and writes to `packages/cadre-host/README.md` (3,960 as of the fourth arm) and `docs/hosting/`, so it is not blocked on this. `provider-tells-its-container-which-ports-are-published` writes to `packages/cadre-provider/README.md` (4,696). Neither needs the cadre-cli README again, so the next editor of this file is whoever changes a cadre-cli flag.

## Third arm, measured again (2026-12-08, implementing `a-replica-launched-beside-a-restarting-strand-node-never-learns-its-address`)

`docs/network/strand-addressing.md` is now at **6,000** of 6,000 words — no headroom at all, measured with the counter `scripts/check-docs.mjs` uses (fenced code dropped, whitespace-separated runs on every other line). That ticket made a strand node coming up start a reconcile pass, which is a change to how often this document's own "Asked again while the strand runs" mechanism repeats, and it had two sentences to write: the new trigger, and a correction to "The first node up", whose closing sentence said the periodic refresh fills an empty seed in "later" when it now happens within seconds.

What fitting them cost, and it is the same pattern this ticket keeps recording: the trigger itself went to `docs/cadre/control-convergence.md` → "What starts a pass" (the list that owns it, and which had room), and the *reason* the trigger exists — that the launch-time ask records no schedule, so two machines launching the same strand within a second of each other can each ask inside the other's gap and neither is ever asked again — was written only into the source comment on `CadreNode.reconcileForStartedStrandNode`. By this project's documentation rules a mechanism's what and why belong in the owning document; this one's why is in the code because the document could not take a word. The correction to "The first node up" was then made net **+1** by merging a duplicated claim in the same paragraph ("its sibling list is empty and it runs the strand alone" and "the launch proceeds with an empty list" were the same sentence twice).

The seam this arm has proposed twice still holds. For whoever does the cut, re-counted the same day: `#where-the-port-comes-from` carries **11** anchored references and `#a-nodes-own-public-address` **9**, which is 20 of the document's 24 — so a cut that moves "A node's own public address" and the port section (what a node publishes about *itself*, and not strand-specific: that section says so, "on the control node and every strand node alike") carries most of the citation sweep, while a cut at "The saved network state" onward carries almost none.

## First arm, measured again (2026-12-09, review of `strand-activity-detector`)

`docs/cadre/node.md` is at **5,978** of 6,000 words — 22 left — measured by appending 100 throwaway words and subtracting the number the gate then printed (`node scripts/check-docs.mjs`; the arm above records 5,915 on 2026-12-07, so about 63 words have gone in since).

That review had one item for the list under `### A node that holds no strand blocks`: a client stores none of a strand's blocks, so nothing lands in a store of its own, so it never detects an arrival and never triggers the push fan-out by itself. The list it belongs in already restates two facts the same way, each with a link to the document that owns it (`strand:commit-held` never firing, change notifications never originating). The item was 42 words and failed the gate at 6,021, so it was dropped; the fact is stated once, in `docs/strands/hibernation.md`'s "Limits and accepted tradeoffs", and a reader asking "what does a client not do" will not find it in the document that answers that question.

Worth recording because it is the first arm where nothing was deleted to pay for an addition: 22 words is below the size of any single claim, so the next editor's only options are a trim of someone else's prose or the split. The seam the ticket proposes is unchanged.

## First arm, measured again (2026-12-09, implementing `cadre-node-extensions`)

`docs/cadre/node.md` is at **5,997** of 6,000 words — three left — measured the way the arm above does (append 100 throwaway words, subtract the number the gate prints). The arm above recorded 5,978 on the same day, so the 22 words it measured are now spent.

What spent them, and what it cost. That ticket gave `CadreNode` four methods over a new subsystem — the party's installed extensions, documented in the new `docs/cadre/extensions.md` — and owed this document one paragraph on what the node does with them: opened on demand and never during the budgeted `start()`, closed at stop, never hibernated, and a first open on each machine refused while that machine can reach none of the party's others. The paragraph as written was 62 words and failed the gate at 6,042. It was cut twice and landed as a 19-word item in the duty list under `## What a node does`, carrying three of those five facts and linking the rest.

The two facts that did not fit are the two a reader of THIS document would want: that an extension is deliberately kept out of the control start's storage budget, which is a fact about how a node starts, and that a first open is refused while the machine is alone, which is a fact about what a node can do while it is alone. Both are stated in `docs/cadre/extensions.md`, so neither is lost — but a reader asking "what does a node hold open, and what can it not do while it is cut off" finds a link rather than an answer, which is the second arm in a row where the budget was paid in detail moved out of the document that answers the question.

Three words means the next editor of this document cannot add a claim of any size. The seam the ticket proposes is unchanged, and `## Storage` is now a third candidate for the cut: it already ends by handing the whole subject to `node-storage.md`, so it is a section that has mostly moved already.

## Fifth arm: `docs/api.md` has one word left (2026-12-09, review of `edge-node-extensions`)

`docs/api.md` is the app developer's reference for every call `@serfab/cadre-core` offers, and it is at **5,999** of the 6,000 words — measured the way the first arm does, by appending 100 throwaway words and subtracting the number the gate then prints (`node scripts/check-docs.mjs`).

What spent the last of it, and what the payment cost. `edge-node-extensions` put the four extension calls on the edge node, which owed this document one list item in `### The edge node` (26 words). To fit it, its implementer took the *reason* out of two items in the `### Extensions` section: `installExtension` no longer says that it gives the extension's tables their collections, and `openExtension` no longer says that a machine's first open applies the schema to that machine's own catalog, which is the whole reason that one open is refused while the machine is alone. Both items link `docs/cadre/extensions.md`, which states both facts, so nothing is lost to a reader who follows the link — but this project's documentation rules ask one list item to carry one claim *and its reason*, and these two now carry the claim alone. Restoring both clauses was measured during the same review: it takes the document to 6,015, so the trade was real and not an oversight.

One word means the next addition to this document is not possible at all, and this document is reached by more tickets than any other: four of the five extension tickets still open (`extension-move-between-cadres`, `node-extension-host`, `cadre-cli-loads-extensions`, `cadre-host-enables-extension-packages`) add calls or errors an app can see, and every one of them lands here.

The seam is different in kind from the arms above, because this document is organised by *audience step* rather than by subsystem: entry points and creating a node, then the cadre (owner keys, machines), then strands (founding, inviting, joining, reading and writing, leaving), then events and errors. The cut that preserves "one guide per thing an app does" is strands away from the cadre — roughly `## Strands` onward into a document of its own — leaving creating a node, the cadre and the extension calls behind with the events and errors tables. Both halves are then about 3,000 words. For whoever does it, the citation sweep is the bulk of the work and has not been counted here.

## Fifth arm, measured again (2026-12-10, implementing `node-extension-host`)

The arm above named `node-extension-host` as one of the tickets that would reach `docs/api.md` with one word of headroom, and it did. That ticket owed this document one row in the events table — a node now reports when the party installs an extension a package loaded on that machine claims — and the row cost 20 words against the 1 available.

It was paid by deleting the one-sentence definition that opened `### Extensions`: "An extension is the party's own named, versioned set of tables, kept on the control network its machines already share." That is defensible under this project's "link instead of restating" rule, because `docs/cadre/extensions.md` opens with the same definition and the section still links it — but the section now begins with a bare pointer, and a reader who arrives at the API guide not knowing what an extension is has to leave the page to find out. Measured after, by replicating the gate's counter: **5,999** of 6,000. The headroom is exactly what it was before, and it was bought with a deleted definition.

Two tickets of this plan are still open and neither is expected to reach this document: `cadre-cli-loads-extensions` writes to `packages/cadre-cli/README.md` (the fourth arm's file, measured at 5,995) and `cadre-host-enables-extension-packages` to `packages/cadre-host/README.md` (3,960). So the next editor of `docs/api.md` is whoever adds a call, an event or an error an app can see — with one word to do it in. The seam the arm above proposes is unchanged.

## Fourth arm, measured again (2026-12-10, implementing `cadre-cli-loads-extensions`)

`packages/cadre-cli/README.md` was at **5,927** of 6,000 words when this ticket's fourth arm last predicted that "the next editor of this file is whoever changes a cadre-cli flag". It was a new configuration key instead: `extensions`, the packages an operator loads on a headless machine. The ticket asked the README to own that key — a subsection with a worked example, how a module is found, what fails the start, where the status is read, and why the key has no environment variable — plus one limits item. Measured while drafting: about **175 words**, against 73 of headroom.

It was not paid by deleting anything. The key's documentation went into `docs/cadre/extensions.md` instead (which had about 1,700 words of headroom), as a new `### Naming the packages in a machine's configuration` under the section that already owns the mechanism, and the README carries a 50-word pointer plus the limits item. That is defensible under this project's rules — a document owns "config + defaults", and the key now sits beside the behaviour it configures — but it is the opposite of what the ticket specified, and it means an operator reading only the published README learns the key exists and has to follow a link to use it. Measured after: **5,998**. Two words.

Worth recording for whoever does the cut: this is the first arm on this file paid by *moving* documentation rather than deleting it, and the move was only available because the mechanism happened to have a document of its own with room. The next cadre-cli key or flag without one has nowhere to go. The seam the fourth arm proposes — the HTTP-endpoint section into `docs/`, which would also give `/status`'s field list somewhere to grow — is unchanged, and `/status` gained another field (`node.extensions`) in this ticket, documented in `docs/cadre/extensions.md` rather than in the README's `/status` paragraph for the same reason.

## First arm, measured again (2026-12-15, review of `cadre-nodes-take-a-host-set-connection-count`)

`docs/cadre/node.md` is at **5,998** of 6,000 words, measured by replicating the counter in `scripts/check-docs.mjs` (fenced code dropped, whitespace-separated runs on every other line). The arm above recorded 5,997 on 2026-12-09, so one of the three remaining words went in.

What it cost, and it is the pattern this ticket keeps recording. That ticket added `NetworkConfig.connectionCounts` — the three counts a host states to decide which inbound connections its nodes accept — and asked for a row in the Network options table *and* a sentence on what a node needs more than 16 connections for. The row alone is about 30 words against three. It was paid by deleting the Storage summary's sentence restating `storage.allotmentBytes` (whose home is `node-storage.md`, which the same section already links out to) and two words from the pointer beneath it, and by moving the behavioural half — that libp2p refuses an inbound connection past the count before any cadre code runs, closes open ones to get back under it, and reports neither — into `docs/network/relay.md` (the relay half) and the source comment on the field. The deletion is defensible under "link instead of restating"; the sentence the ticket asked for does not exist in this document.

Two things for whoever does the cut. The implementer and the reviewer both considered splitting the document inside that change and both declined, because it moves a topic four other documents link into and that decision does not belong in a connection-count change — which is exactly the position this ticket says every future editor is put in. And `## Storage`, which the arm above named as a third candidate for the cut, has now been trimmed twice to pay for additions elsewhere in the document, so the cut would be moving a section that has already lost detail rather than one that is whole.

No ticket of this chain is queued behind this document: `implement/cadre-cli-operators-set-the-connection-counts` writes to `packages/cadre-cli/README.md` (5,995 as of the fourth arm) and `implement/hosted-and-container-nodes-carry-the-connection-counts` to `docs/hosting/` and two other READMEs, all of which have room. So the next editor of this document is again whoever documents a node option — with two words to do it in.

## Fourth arm, measured again (2026-12-15, implementing `cadre-cli-operators-set-the-connection-counts`)

The arm above measured `packages/cadre-cli/README.md` at 5,998 words and the arm before the last predicted this ticket would find "room" there. It found **5,995** of 6,000 — five words — and the ticket owed the README a new configuration key, three environment variables and one sentence explaining why these counts have variables when the neighbouring tuning keys do not. The smallest honest version of that, measured while drafting, is **100 words**: a `### Connection counts` heading, a three-row `Count | Variable` table with no meaning column (the `Node roles` table's shape, so the meanings stay in `docs/cadre/node.md`), one lead sentence carrying the default and the validation rule, and the amendment sentence.

It was paid by deleting restatement from three paragraphs elsewhere in the file, each of which stated a fact the table cell directly above it or a linked document already owned, and the file ends the ticket at **5,997**, so the three deletions bought back all but two words of what the addition cost and the headroom is three words rather than five.

- The paragraph under the address table opened by saying what `network.publicHosts` is for and what `network.publicPorts` does when absent; both are in the two table cells immediately above it. The paragraph now carries only the two facts the table does not: that a machine whose interface already holds a public address needs neither key, and that a manager sends the mapping to `PUT /public-reach` instead. −37 words.
- `### Direct connections over WebRTC` opened with two paragraphs, of which "worth turning on for a machine behind NAT ... worth nothing on one with a public or forwarded address" is a sentence `docs/network/relay.md` → "Direct connections over WebRTC" states in the same words, and that document's own table points back at this README for the platform matrix, which is the half a README owns. The two paragraphs are now one, ending in the link. −22 words.
- The **Strand nodes** bullet restated the `strandWsPort` row's "with the strand's node named in the address path". −22 words.

Two things for whoever does the cut. The payment is the first on this file made by deleting rather than moving — the fourth arm's previous payment moved documentation into `docs/cadre/extensions.md`, which had room, and the counts had no such document available: `docs/cadre/node.md` is the one that owns their meaning and the first arm measured it at 5,998 words in the same chain. And the three deletions are defensible one at a time under "link instead of restating", but they are three unrelated paragraphs edited inside a connection-count change by someone with no reason to have an opinion about them, which is the cost this ticket exists to stop paying.

## All three at the limit (2026-12-22, `public-reach-names-a-tls-front`)

`docs/network/strand-addressing.md`, `docs/cadre/node.md` and `packages/cadre-cli/README.md` each measure **6,000** words by the gate's own count, or within two of it. That ticket added a sentence or a paragraph to each and paid for it by shortening text around it, so the next addition to any of the three needs an equal cut or the split.
