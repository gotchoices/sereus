description: Adding an always-on machine now waits for that machine to take a copy of the network's settings, and that wait is supposed to give up after a minute — but if the machine goes quiet half way through the copy, the wait can run for several minutes instead, and the app may then report a failure for a machine that was in fact added.
architecture: docs/cadre/membership.md#claiming-a-node
files: packages/cadre-core/src/peer-join-backfill.ts (`forceCatchUpPeer`, `runCatchUp`'s chunk loop and its `maxChunkBlocks` NOTE, `peerUnreachable`), packages/cadre-core/src/cadre-node.ts (`pushControlDatabaseToClaimedNode`), packages/cadre-core/src/control-cohort.ts (`CLAIM_CATCH_UP_BUDGET_MS`), packages/cadre-client/src/sereus/client.ts (`claimTimeoutMs`), docs/cadre/membership.md
repro: static
severity: edge-case
likelihood: unusual
tradeoffs: The overrun only happens when a machine stops answering part-way through a copy it had started, the claim has already succeeded by then, and repeating the claim is safe — so a maintainer may reasonably prefer the documented limit over a deadline threaded through a push path that strand joins and invitation redemptions also use.
----

# A claim's wait for the control database can run several times its budget

## Background, for a reader with no context

When someone adds an always-on machine to their network by scanning its code, the add now waits for that machine to take a copy of the network's own settings database before it reports success, and gives up after a stated minute (`docs/cadre/membership.md` → "Reconnecting after the restart", landed by `ticket(implement): a-claimed-node-holds-the-partys-control-database-before-the-claim-returns`).

The copy crosses as a series of pushes — batches of 16 blocks, each with its own deadline derived from the declared link speed. The minute is checked **between** attempts at the copy, never during one. So a copy already under way runs to its own deadlines however long they add up to.

## What goes wrong

A push whose first batch is delivered and whose later batches go unanswered is not abandoned: the sender keeps offering the remaining batches, spending one dial-plus-response deadline on each (`peer-join-backfill.ts` already records this in the `maxChunkBlocks` NOTE, which judged it "invisible to a join" — a claim that awaits the push is what makes it visible).

Numbers, derived from this repository's own constants rather than measured on a run: a founder's control store is about 105 blocks, which is 7 batches at 16 blocks each; each batch's deadline is the per-block transfer allowance on top of a 30-second floor plus link time, about 40 seconds at the default declared link. A machine that takes the first batch and then stops answering therefore leaves 6 batches × ~40 s ≈ 4 minutes inside a single attempt, against a stated budget of 60 seconds.

Two consequences:

- `CadreNode.claimNode` blocks for that whole time, and every document that says the wait is bounded at a minute is wrong in this case (recorded as a limit in `docs/cadre/membership.md` → "Limits and accepted tradeoffs" until this is fixed).
- `@serfab/cadre-client`'s claim has a 210-second bound of its own, chosen to cover the dialling plus the minute. An overrun can push past it, so the app is told `claim-failed` for a claim that succeeded — the outcome the bound exists to prevent. The claim is idempotent, so a user who retries is not harmed, but they are told the wrong thing.

## What "done" would look like

One mechanism, not several. Both candidates are named in the `maxChunkBlocks` NOTE:

- **A deadline the forced run honours.** `forceCatchUpPeer` takes the time it may spend and stops offering batches past it, so the claim's budget bounds the wait rather than its retries. Also serves the other caller that awaits a push, the cadre-invitation redemption.
- **End a run after a few consecutive batch failures.** Cheaper and not claim-specific: a machine that has stopped answering is not worth one deadline per remaining batch. Does not bound a run whose batches all answer slowly.

Whichever is chosen, the documented minute should then be true, the limit item in `docs/cadre/membership.md` removed, and the two source comments that now carry the caveat (`CLAIM_CATCH_UP_BUDGET_MS`, the `maxChunkBlocks` NOTE) brought back in line.

## Where this came from

The review of `a-claimed-node-holds-the-partys-control-database-before-the-claim-returns` (2026-12-07). Read from the code and the link-budget constants; no run reproduced it, which would mean claiming a node that stops answering after its first batch — a hosted node killed mid-push would do it.
