description: A device that is not the owner of its own account gets exactly one attempt at joining a shared workspace. If the host's machine is momentarily not ready, the join fails and the person has to try again by hand, so every app ends up writing its own retry loop.
architecture: docs/strands/formation.md#joining-while-the-inviter-is-offline
files: packages/cadre-core/src/cadre-node.ts (`formStrand`, `requestJoin`, `requireEnrolledOwnerSigner`), packages/cadre-core/src/pending-join-runner.ts (the backoff ladder worth reusing), packages/cadre-core/src/strand-formation-protocol.ts (`dialFormationByMachine`), docs/strands/formation.md
tradeoffs: An app can already write this correctly in a dozen lines — every refusal carries whether it is worth retrying — so this adds public surface for something that is not broken, only inconvenient; and the durable, party-wide version of it is an open decision a maintainer has not made yet.
----

**From [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75), endpoint E7.** Filed here rather than planned because, unlike the rest of that report, nothing here is silent or misleading: the refusal does reach the app, with a code and a retryable flag. What is missing is a retry.

# One attempt per join, unless the machine holds an owner key

## What happens today

There are two ways to join through an invitation.

`formStrand` makes **one** pass: it tries each machine the invitation names in turn, and throws the last refusal. A retryable refusal — the answering machine has not received the invitation's record yet, or is not running the host strand yet — ends the call. Both of those usually clear within seconds.

`requestJoin` keeps trying for up to thirty days, across restarts, from any of the party's owner machines. It writes a party-wide record, which is owner-signed, so it throws on a machine that holds no enrolled owner key, and its error tells such a machine to use `formStrand` instead, "with no retries".

So a device that is not an owner machine of its own party gets one pass plus whatever retry its app writes. The reference chat app writes a sixty-second loop.

## Why it matters

The refusals this would retry are precisely the ones the inviter's readiness chain produces while it is still settling, and the companion tickets from the same report make them individually named rather than merged. Naming them is only useful if something acts on them, and today the only thing that can is the app.

## What is wanted

A machine that holds no owner key should be able to ask to join and have the attempt retried for it, on a sensible schedule, without the app writing a backoff.

- It retries only what is worth retrying — the same classification `FormationRejectedError.retryable` already carries — and stops at the first refusal that is final, or when the invitation expires.
- It reports progress and the outcome the way a join already does, so an app shows a state rather than polling.
- It does **not** need to survive a restart or involve the party's other machines. That is what `requestJoin` is for, and whether a non-owner machine may take part in *that* is the open maintainer decision in `tickets/blocked/decide-non-owner-machine-completes-a-pending-join.md`. Nothing here should pre-empt it: a retry that lives only in the asking machine's memory touches none of the owner-signed records that decision is about.

## Recommended shape, for whoever picks this up

An in-memory retrying form alongside `formStrand`, reusing the schedule `pending-join-runner.ts` already derives from the formation dial deadline — base delay, doubling per retryable failure, jitter, a concurrency cap — rather than a second backoff written beside it. Keep `requestJoin` as the durable party-wide form and say in one sentence which to use when; an app must not call both with the same invitation, as the documentation already warns.

The alternative of simply dropping the owner requirement from `requestJoin` is the worse one: its retry loop is driven by replicated rows, so a memory-only request needs a parallel path through it anyway, and the same call then means two different things depending on what key the machine holds.

## What happens if this is declined

Apps keep writing their own loops. The cost is duplicated backoff logic per app and a user-visible failure whenever an app's loop is shorter than the inviter's settling time — which is what the sixty-second loop in the reference app is, and nobody has measured whether sixty seconds is enough on a slow link.
