description: Creating a shared space, accepting an invitation, adding a machine and redeeming an owner grant each save to the network one or more times while a person waits. The measuring scenario now counts those saves for each action and says which could be combined, and it has been reviewed.
architecture: docs/strands/formation.md
files: packages/integration-tests/src/scenarios/message-cost-accounting.integration.ts, packages/integration-tests/src/harness/commit-tally.ts, packages/integration-tests/src/harness/block-read-tally.ts, docs/contributing/gates.md, docs/contributing/topology-coverage.md, tickets/backlog/debt-owner-grant-join-makes-three-commits.md, tickets/backlog/debt-seeded-machine-row-revouched-before-it-publishes.md, tickets/blocked/report-control-genesis-commits-one-collection-at-a-time.md
difficulty: medium
----
# Commits behind each action a user waits for: counted

No product code changed. `message-cost-accounting` (opt-in) lists the commits each phase began, with node, group, attempts, tables and caller, and has a `commits` column in its summary. A fourth case, `grant`, covers owner grants. The results are in the scenario's header under "Commits per action", with the reason each run of commits can or cannot be one.

| Action | Commits waited for | Could be fewer |
| --- | --- | --- |
| Found a party | 38, all by a machine alone | 37 are empty collections: `report-control-genesis-commits-one-collection-at-a-time`, waits for Optimystic |
| Found a closed strand | 11, all alone | 6 are empty collections: same ticket |
| Accept an invitation, until writable | 4 (3 alone) | No: three databases, then the redemption |
| Add a machine by seed | 1 alone, then 2 or 3 in the background | Background only: `debt-seeded-machine-row-revouched-before-it-publishes` |
| Redeem a machine invitation | 1 | No |
| Redeem an owner grant without a machine | 1 | No |
| Join with an owner grant | 3 | Yes, 1: `debt-owner-grant-join-makes-three-commits` |

To repeat: `MESSAGE_COST_MEASURE=1 MESSAGE_COST_IDLE_S=5 MESSAGE_COST_CASE=grant yarn workspace @serfab/integration-tests exec vitest run message-cost-accounting`.

## Review findings

**Checked.** The implement diff, both tally files and the whole scenario were read, with the two documentation rows. The claims in the header and tickets were compared with the code they rest on: `joinWithOwnerGrant`, the re-send of membership rows, the owner-grant request check, the `CadrePeer` and `CadreInvite` rules in `schemas/control.qsql`, the accepted-tradeoff note in the strand membership reconciler, and Optimystic's durability report. The cases were run again: `invite` once, `strand` twice, `cadre` three times, `grant` four times; all passed. The last `strand` and `grant` runs were made after the harness change below. `yarn lint` and the integration package's typecheck pass.

**Fixed here (minor).**

- **The background commits of adding a machine by seed were stated as fixed, and depend on timing.** The header and the seeded-machine ticket said the new machine's first write was refused in every run. In the seven bring-ups of this review it was refused in 2, the owner's re-send was refused instead in 1 (not repeated, so 2 background commits and not 3), and nothing was refused in 4. The founding machine's own first record is also not always written alone. Header table, header text and ticket now give the figures over all 13 bring-ups. That one run also supports the ticket: the new machine's record arrived without the owner's re-send.
- **`alone` could be wrong for a write that ran on several groups.** Optimystic's `quorum` describes only the weakest of them, so a write shared with another machine in one group could have been labelled as costing no round trip. `commit-tally.ts` now asks all groups. No count changed.
- The header said Sereus always repeats a refused write. It does not, as the run above shows. Corrected, and one badly wrapped paragraph of the header was set again.

**Major findings: none**, so no new ticket. The instrument is opt-in and changes no product code. The two tickets the implementer filed or extended hold against the code: the owner-grant request check ignores fields it does not know, and the rule on `CadrePeer` reads the live `OwnerKey` table, so a key inserted in the same transaction is seen.

**Tripwires: none.** Nothing here runs in the product or in the default test run.

**Tests: none added, none cut.** The ticket asked for none, and the implementer added none.

**Accepted tradeoffs respected.** The two commits of joining a closed strand stay two, by the note at `StrandMembershipReconciler.attempt`; neither of its revisit conditions holds.

**Not verified.** What the schema accepts in one transaction was tried by the implementer in a spec that was not kept. It was checked here by reading the rules, not by running it again. Times from these runs are not usable, since the cases ran side by side. No write fell back to one request per collection, so how the tally groups such a write is still unseen on a real run. Binding sibling machines and founding an extension were not run.
