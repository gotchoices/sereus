description: Some things a person waits for, such as creating a shared space or accepting an invitation, save to the network several times in a row. Count the saves for each, and note which could be combined so the person waits less.
prereq: strand-concurrent-writers-measured
architecture: docs/strands/formation.md
files: packages/integration-tests/src/scenarios/message-cost-accounting.integration.ts, packages/integration-tests/src/harness/commit-tally.ts (from the prereq), packages/integration-tests/src/scenarios/owner-grant-without-machine.integration.ts (how a grant is redeemed), packages/integration-tests/src/harness/cadre-invite.ts (`admitMember`, `waitingForMember`), packages/cadre-core/src/strand-membership-reconciler.ts (`ensureMembershipUnderOwnKey`, `ensureBinding`), packages/cadre-core/src/strand-membership-writer.ts, packages/cadre-core/src/cadre-node.ts (`foundStrand`, `joinWithOwnerGrant`, `registerSelf`), packages/quereus-plugin-sereus/src/empty-collections.ts, docs/contributing/gates.md, docs/contributing/topology-coverage.md
difficulty: medium
----

# Count the commits behind each action a user waits for

## Why

On a slow link a commit costs seconds, so an action that makes three in a row takes three times as long as one that makes one. We know the cost of a commit and not how many each action makes.

## What to build

`message-cost-accounting` already runs three of the four actions phase by phase: founding a strand and joining by invitation (`strand`), adding a machine (`cadre`), and a machine joining by cadre invitation (`invite`). Extend it. Adding a count changes nothing it already reports, so its older figures stay comparable.

- **Commits per phase.** Install `commit-tally.ts` in `Accounting`, and print under each phase the transactions it saved, in time order: offset from the phase's start, duration, node, the cadre-core caller (`readCaller()`), the collections, and the number of attempts. Add a `commits` column to the summary, last, so the old columns keep their places. A transaction belongs to the phase in which it began. The tally as built does not record the caller; add `readCaller()` to `TransactionRecord` where the first call of a transaction begins. Its naming of a transaction that writes several collections at once has not been seen on a real run yet, because an `App.Message` insert writes one, so check the first such line by eye.
- **A `grant` case** for the fourth action, in two parts. A holder with no machine redeems an owner grant through an always-on member (`redeemOwnerGrant`, set up as in `owner-grant-without-machine`). Then a new device joins with a second grant in one step (`joinWithOwnerGrant`), which redeems the grant and then a cadre invitation it signs for itself. Extend `MESSAGE_COST_CASE`, the header and the two documentation rows.

If async stack frames do not reach the caller through a commit, `readCaller()` prints `?`. The collections and the phase then have to identify the write. Say so in the header; do not add tracing to product code.

## What to work out from it

For each action, a table in the scenario's header: commits before the action returns to the caller, commits that follow in the background, on which machine and database, and which of them wait for each other. Then for each run of commits one after another, whether they could be one. Two commits can be one only if the same machine makes them, in the same database, with nothing from another machine needed in between.

What reading the source already suggests, to be checked against the counts:

- **Joining a closed strand** makes two commits in a row in one reconciler pass: the invitation redemption (`consumeInvite`: `Member` and `ConsumedInvite`) and this machine's binding (`registerMemberPeer`: `MemberPeer`). Same machine, same database, same key. This looks combinable; the open question is whether the checks on `MemberPeer` in `schemas/strand.qsql` (`MemberExists`, `Authorized`) accept a `Member` row inserted in the same transaction. `consumeInvite`'s own two rows already depend on each other that way.
- **Binding several sibling machines** (`bindSiblings`) is one commit for each machine. Each is kept separate on purpose, so that one refusal does not hold up the others; weigh that before calling it combinable.
- **Founding a party, a strand, or an extension** commits each empty collection on its own (`syncInventedCollections`). This is known: `report-control-genesis-commits-one-collection-at-a-time`, waiting for Optimystic's `feat-batched-commit-over-a-named-set-of-collections`. Count them, and do not file it again. If a strand's founding shows the same cost, add a sentence with the count to that ticket.
- **`joinWithOwnerGrant`** makes two requests to a member one after the other, each with its own commit: seat the owner key, then admit the machine. The second is signed by the key the first seats, so check whether one transaction could satisfy the schema.
- **Strand formation** writes the usage row in the responder's control database and the membership invitation in the strand's. Those are different databases and cannot be one commit.

## Filing what is found

One `debt-` ticket in `backlog/` for each action that could make fewer commits, unless an open ticket already covers it. Give the measured count now and the count it could be. Express the saving in commits, and quote a time only from `COMMIT_ROUND_TRIPS`'s measurement. Search `tickets/` for the site first. A combination that needs a schema change says so. An action that cannot be reduced gets its reason in the header table and no ticket.

## Running it

Run each case on its own (`MESSAGE_COST_CASE=…`) with `MESSAGE_COST_IDLE_S=5`, twice, to see whether the counts repeat. The full idle minute adds nothing here. These are counts, so the cases may run side by side in one command as separate processes if the machine has room; use no time from such a run.

Runners of other repositories share this machine and at times hold the CPU at 100%, which makes timings worthless. If any time is reported, sample the total CPU load just before and just after, and record it with the result; do not use a time from a run that began or ended with the machine busy with other work. Do not stop another repository's runner. Record the Optimystic and Quereus commits the linked builds came from. If the stale-build guard refuses a sibling's build, stop and record it; do not build the sibling.

## Edge cases & interactions

- **Background writes in a foreground phase.** `registerSelf`, the revocation enforcer and the membership reconciler write on their own schedule. Attribute by collection and caller, and do not count such a write as part of an action it did not delay.
- **Where an action ends.** `formStrand` and `addStrand` return before the joiner is a member; the redemption and the binding follow. A user waits for the first write to work, so report up to `whenStrandWritable` and the first insert as well as up to the return.
- **Commits made alone.** A founder with no peers commits without the network, but through the same transactor. They cost disk and not round trips: mark a commit made while the node had no peer in that network, and keep the two apart in the table.
- **Fallbacks and retries** must not count as extra commits; the tally groups them. Check one fallback by eye if one occurs.
- **Two instruments on one prototype.** `Accounting` already replaces `NetworkTransactor.prototype.get`. The tally replaces other methods. Restore in reverse order, also when a case throws.
- **The second grant** must not reuse the first one's use, or the case measures a refusal. Make the case fail if either redemption is refused.
- **Phases that throw** lose their record today. Leave that as it is.

No test is wanted beyond the scenario.

## TODO

- Add the tally and the `commits` column to `message-cost-accounting`
- Add the `grant` case
- Run all four cases twice; write the table and the findings into the header with date and commits
- Update the rows for this scenario in `docs/contributing/gates.md` and `docs/contributing/topology-coverage.md`
- File the backlog tickets, and add the strand-founding count to `report-control-genesis-commits-one-collection-at-a-time` if it applies
- Run `yarn lint` and the integration package's typecheck, together in one command
