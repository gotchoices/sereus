description: Creating a shared space, accepting an invitation, adding a machine and redeeming an owner grant each save to the network one or more times while a person waits. The measuring scenario now counts those saves for each action and says which could be combined.
architecture: docs/strands/formation.md
files: packages/integration-tests/src/scenarios/message-cost-accounting.integration.ts, packages/integration-tests/src/harness/commit-tally.ts, packages/integration-tests/src/harness/block-read-tally.ts, docs/contributing/gates.md, docs/contributing/topology-coverage.md, tickets/backlog/debt-owner-grant-join-makes-three-commits.md, tickets/backlog/debt-seeded-machine-row-revouched-before-it-publishes.md, tickets/blocked/report-control-genesis-commits-one-collection-at-a-time.md
difficulty: medium
----
# Commits behind each action a user waits for: counted

No product code changed. The results are in the header of `message-cost-accounting.integration.ts` under "Commits per action": one table of counts, then the reason each run of commits can or cannot be one.

## What was built

- `Accounting` installs `tallyCommits()` before its own replacement of `NetworkTransactor.prototype.get` and restores the two in reverse order. Each phase prints the writes it began: offset, duration, node, group, attempts, collections, caller. The summary has a `commits` column, last. Writes still running when their phase ended are printed again under the summary, as they ended.
- `commit-tally.ts` records the caller of a write's first call, and `alone`: whether nobody but the writer took part. `alone` comes from Optimystic's `quorum: 'local'`. The group size will not do, because it includes known machines that could not be reached.
- `block-read-tally.ts`: `readCaller()` skips the frames of every `*-tally.ts`, not only its own.
- A `grant` case: A and an always-on member M, then H (no machine) redeems a grant through M, H leaves, and N joins with a second grant. It throws if either grant did not seat a new owner. `cadreCase` and `grantCase` share `bringUpOwnerAndMember`; the `cadre` phases kept their names and order.

## Results

| Action | Commits waited for | Could be fewer |
| --- | --- | --- |
| Found a party | 38, all alone | 37 are empty collections: known, waits for Optimystic |
| Found a closed strand | 11, all alone | 6 are empty collections: count added to the same blocked ticket |
| Accept an invitation, until writable | 4 (3 alone) | No: three different databases, then the redemption |
| Add a machine by seed | 1 alone, then 3 in the background | Background: added to `debt-seeded-machine-row-revouched-before-it-publishes` |
| Redeem a machine invitation | 1 | No |
| Redeem an owner grant without a machine | 1 | No |
| Join with an owner grant | 3 | Yes, 1: new `debt-owner-grant-join-makes-three-commits` |

Two differences from what the ticket expected:

- **Closed-strand join.** The schema does accept `Member`, `ConsumedInvite` and `MemberPeer` in one transaction. No ticket was filed, because the reconciler carries an accepted-tradeoff `NOTE:` for keeping the two commits apart and neither of its revisit conditions holds. The binding also began only after the joiner's first insert was saved, so nobody waits for it.
- **`joinWithOwnerGrant`** makes three commits, not two: the member also stores the self-invitation.

## How it was checked

- All four cases ran three times with `MESSAGE_COST_IDLE_S=5`, as four processes side by side; all passed. The saved writes (node, alone or group size, attempts, collections) were the same in all three rounds of each case. Only the phase a background write began in moved.
- The third round ran on the final code of the harness and the case bodies. After it only the header comment was edited.
- `yarn lint` and the integration package's typecheck pass.
- The several-collection lines were checked by eye and are named correctly, for example `cadrecontrol/Strand+2, cadrecontrol/StrandPartyKey+1`.
- What the schema accepts in one transaction was tried with a throwaway cadre-core spec against the real schemas, on a single node, and the spec was deleted. The claims "3 could be 1" and "the schema accepts the three rows" rest on that and on nothing kept in the tree.

To repeat: `MESSAGE_COST_MEASURE=1 MESSAGE_COST_IDLE_S=5 MESSAGE_COST_CASE=grant yarn workspace @serfab/integration-tests exec vitest run message-cost-accounting`. Without `MESSAGE_COST_MEASURE` the scenario is skipped.

## Tests added

None, as the ticket asked. The `grant` case is part of the opt-in measurement.

## Known gaps

- **Times are not usable.** The cases ran side by side, and in the first two rounds the CPU load was 82-95% before and 25-28% after. The header gives counts only.
- **Every party in the `strand` case has one machine**, so the control commits of founding and forming are `alone` there. With an always-on machine in the party they would cost round trips. The header says so; it was not measured.
- **Not run:** `bindSiblings` (no party here has two machines in one strand) and founding an extension. The header states the first from the code and does not mention the second.
- **No fallback occurred**, so how the tally groups one is unchecked. Every saved write took one attempt. The one refused write per `cadre` and `grant` run was repeated by Sereus as a new write, and is listed as `NOT SAVED` and left out of the column.
- **Callers of control writes are partial.** The write queue cuts the async stack, so many show only a line number in `control-database.ts` and some only `ControlDatabase.runWriteBody`. An insert made by the scenario itself shows a frame of the test runner.
- **The owner's two re-sends as one transaction** (the arm added to the seeded-machine ticket) is read from the code, not tried.
