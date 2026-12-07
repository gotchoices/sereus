description: When someone adds a machine to their network by handing it a setup code rather than scanning it, nothing ever establishes that the new machine received the network's own settings database — so the person can close the app while the new machine still cannot save anything of its own.
architecture: docs/cadre/membership.md#adding-a-machine-by-seed
files: packages/cadre-core/src/cadre-node.ts (`addDrone`, and `claimNode` for the wait it will have), packages/cadre-core/src/seed-bootstrap.ts (`addDrone`, `addPhoneWithRelay`), packages/cadre-core/src/peer-join-backfill.ts (`forceCatchUpPeer`, `scheduleConnectedPeers`), packages/cadre-client/src/sereus/client.ts (its "add a machine" flow), packages/cadre-cli/src/server/admin-server.ts, docs/cadre/membership.md, docs/cadre/control-replication.md
tradeoffs: There is no moment the adding machine can wait on — it hands over a setup code and the new machine applies it minutes or hours later — so a fix means either a durable "these machines owe a copy" record the app can read, which overlaps part 1 of #76, or accepting that this path is best-effort and saying so in the documentation, which may well be the right call for a flow whose two machines are usually both running.
----

# A machine added by seed is never known to have taken the network's settings database

## Background, for a reader with no context

A network's settings database is replicated between the machines of that network. Some of its parts have exactly one holder: the empty starting collections the founding machine wrote before any other machine existed. Nothing in the replication layer carries them later of its own accord — this repository's own catch-up push is what delivers them, when the two machines are connected (`docs/cadre/control-replication.md` → "Catching up a new machine").

If a machine joins the network and the founder closes before that push finishes, every part the newcomer never received is unwritable there until the founder returns: the newcomer's own writes fail on reading a collection nobody reachable holds. gotchoices/sereus#79 is that failure, reached by the claim flow, and `implement/2-a-claimed-node-holds-the-partys-control-database-before-the-claim-returns` fixes the claim by making it wait for the push and report whether it landed.

## The gap this ticket is about

The claim is one of three ways a machine is added. The other two hand over a **seed** — a setup code — and the new machine applies it on its own schedule:

- `CadreNode.addDrone`, used by `cadre-cli`'s admin server and by `@serfab/cadre-client`'s "add a machine" flow.
- `CadreNode.addPhoneWithRelay`, for two machines that can each only be reached through a relay.

Both return a seed and finish. The new machine may apply it a second later or an hour later. So there is no moment the adding machine could wait on, which is what the claim's fix relies on. The catch-up push still runs — on the newcomer's first connection, and again on every committed membership change — but nothing establishes that it finished, and nobody is told when it did not.

The consequence is the same as #79's: the person closes the app, and the machine they just added cannot record anything into the network until they open it again. Unlike the claim case there is no wait to lengthen and no result to report, so the shape of a fix is genuinely open.

## What "done" would look like

Any one of these would close it; planning should pick one, not build several:

- **A durable record of what each machine still owes which other machine,** readable by the app, so "every machine of my network holds my settings database" is a question with an answer that survives a restart. This is close to part 1 of [#76](https://github.com/gotchoices/sereus/issues/76) (`backlog/feat-control-write-and-strand-durability-reported-to-the-app`), and the two should be planned together rather than twice.
- **The seed carries the starting collections.** About 105 small fixed blocks, so a machine that applies a seed never depends on a later push for the one part with a single holder. Changes the seed's size and its delivery path, and says nothing about blocks committed between minting the seed and applying it.
- **Accept it and document it.** Say in `docs/cadre/membership.md` that adding a machine by seed is best-effort in this respect, that the two machines should both stay running until the newcomer is connected, and what goes wrong if they do not. Cheapest, and defensible for a flow where an operator is normally watching both machines.

Whatever is chosen, it should also cover the leftover from the claim's own fix: a claim whose wait timed out reports that it did, and after that nothing retries or reports again.

## Where this came from

Planning `plan/2-answerable-invitation-refused-for-a-control-block-only-the-inviter-held` (2026-12-06), which fixed the claim path and found the same exposure on the two seed paths. Related: `debt-readiness-can-report-answerable-where-a-control-write-cannot-commit`, which is where this failure reaches a user who is deciding whether to close their app.
