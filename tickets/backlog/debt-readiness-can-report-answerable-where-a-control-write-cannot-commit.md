description: The library can tell an app "your always-on machine is ready to let a guest in, you may close the app" about a machine that will in fact turn every guest away, because the check only asks what the machine can read and not what it can save.
architecture: docs/strands/formation.md#whether-a-named-machine-can-answer-yet
files: packages/cadre-core/src/formation-readiness-protocol.ts (`decideFormationReadiness`, `FormationReadinessReads`), packages/cadre-core/src/formation-hold.ts (the same walk, used to hold an early redemption), packages/cadre-core/src/types.ts (`FormationReadinessGap`), packages/cadre-core/src/control-formation-recorder.ts (`readToken`, `countFormationUsage` — the reads the walk makes), docs/strands/formation.md
tradeoffs: After the claim waits for its node to take the party's control database, the only way left into this state is a catch-up that failed and said so, or a machine added by handing out a seed — so this is a backstop for a reported failure rather than a live defect, and a correct check needs either a local-only read mode or a block-level inventory of what a write would touch, neither of which exists yet.
----

# Readiness asks what a machine can read, never what it can save

## Background, for a reader with no context

An app usually hands out an invitation and then closes, expecting an always-on machine of the same network to let the guest in. `readInvitationReadiness` asks each machine named in the invitation whether it could answer a guest right now, and `whenInvitationAnswerable` waits until one says yes. An app shows that as "safe to close".

The check is a dry run of the reads a real admission makes: is the invitation's record here, the shared workspace's record, the approval key, this network's key for the workspace, and is the workspace running. All five are reads. The documentation already states the limit plainly — "Readiness reports only what is readable on the machine asked" — and lists the two writes an admission also needs as things no local read can predict.

What was not appreciated until gotchoices/sereus#79 is how far apart "readable" and "writable" can be. A read on one of these machines can be answered by **another** machine of the network, and nothing is thereby stored on the machine that answered the probe. So a machine can read everything the walk asks for, pass, be reported ready, and then be unable to record the guest's consent at all — because recording it reads a part of the network's settings database that machine has never held, and the machine that does hold it has gone.

That is exactly what #79 was: the inviting phone was the only holder of an empty starting collection written before any other machine existed, the probe passed on reads the phone served, the phone closed, and every guest was refused for a minute.

## Why this is filed as a backstop and not as the fix

`implement/2-a-claimed-node-holds-the-partys-control-database-before-the-claim-returns` closes the way #79 got there: adding a machine by claiming it now waits for that machine to take the network's settings database, and reports when it could not. `implement/3-a-control-write-blocked-by-a-missing-block-gets-its-own-refusal` makes the refusal name its own cause.

What is left over:

- A claim whose wait timed out. The claim says so, but readiness still reports that machine ready.
- A machine added by handing out a seed (`CadreNode.addDrone`, used by `cadre-cli`'s admin server and by `@serfab/cadre-client`'s "add a machine" flow). There is no moment the adding machine can wait on — it hands over a seed and the other machine applies it whenever — so the catch-up runs whenever that machine connects, and nothing waits for it. Tracked separately as `debt-a-machine-added-by-seed-is-never-known-to-hold-the-control-database`.

In both, readiness is the thing that tells the app it is safe to close. That is the one wrong answer with a real user cost.

## What "done" would look like

A machine that cannot record a guest's consent is not reported ready, and the app is told which of the two it is — "the records have not arrived" (what the six existing gap names cover) or "this machine cannot save anything to the network's settings database".

Two shapes were considered during planning and neither was settled, which is why this is a backlog item and not a plan ticket:

- **Ask for the write's own reads, locally only.** The walk would re-run the reads a consent write makes with the cohort excluded, so a read only another machine can answer counts as a gap. Needs a local-only read mode on the control database that does not exist today; `control-read-retry.ts` and the Quereus plugin's offline reads are the nearest thing and are about retrying, not about refusing to ask.
- **Inventory what the machine physically holds.** The walk would check that the blocks of the consent row's table, and of its index and uniqueness trees, are in local storage. That is a block-level question about collections, which means reaching into storage layout this repository does not own.

Whichever shape wins, two things must hold: the same walk serves both the probe and the hold placed in front of an early redemption (`formation-hold.ts`), so a new gap must be one the hold can usefully wait out or must be excluded from holding by name; and the walk must stay free of writes and of waking anything, which is the property its own header comment asks every later change to preserve.

## Where this came from

Planning `plan/2-answerable-invitation-refused-for-a-control-block-only-the-inviter-held` (2026-12-06). The plan ticket offered "readiness covers the redemption's writes" as one of four directions; it was declined as the primary fix because it leaves the machine's own settings writes broken — measured as 5 of 6 rounds — and kept here because it is the only thing that stops an app being told it is safe to close.
