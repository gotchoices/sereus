# Retrying a join while the inviter is offline

A party that redeems a formation invitation while the inviting party is unreachable does not have to wait and try again by hand: the request is recorded in the party's own control database and every owner machine of the party retries it until it succeeds, expires or is dismissed. This document covers the request row, which machines retry it and on what schedule, how each attempt's result is read, status and clean-up, and what happens while a machine is cut off from the rest of its party. It is for app developers who build join flows that must survive a restart and for maintainers of the pending-join code.

Related: [inviting and joining](formation.md) · [a joining machine's first sync](first-sync.md) · [closed-strand membership](membership.md) · [closed-strand keys](keys.md) · [the control database's convergence](../cadre/control-convergence.md) · [cadre-core API guide](../api.md)

`formStrand` makes one attempt from one machine and records nothing for the party. `CadreNode.requestJoin(invitation, disclosure)` keeps trying until the join succeeds, the invitation is used up or expires, or the user dismisses the request. The request survives restarts, and any **owner machine** of the party (a machine that holds an enrolled owner key) can complete it. An app uses one of the two calls per invitation: nothing coordinates them, and using both gets one of them `token-spent`.

## The request

`requestJoin` writes a `CadreControl.JoinRequest` row to the joining party's control database: one row per invitation, holding the encoded invitation, the disclosure, and the time at which trying stops. That time is the invitation's expiration or 30 days from the request (`MAX_PENDING_JOIN_MS`), whichever is earlier. The call then runs one attempt and returns the status after it, so a join whose inviter is online is as fast as `formStrand`.

The row is owner-signed, so `requestJoin` throws on a machine that is not an owner machine. It also throws on an invitation past its expiration. Asking again for an invitation whose request is still pending returns that request; asking again after it finished starts a new one.

## Who retries, and when

Every owner machine of the party runs the retry loop (`pending-join-runner.ts`). Each reads the requests at start, whenever one of the join tables changes, and at the latest 10 minutes after its last read (`PENDING_JOIN_BACKSTOP_MS`).

- **Base delay:** twice the formation dial deadline, 50 seconds at the default link declaration.
- **First attempt on a machine that did not make the request:** after a delay between zero and the base delay, fixed by the machine's peer id and the request id, so that two machines rarely dial at the same moment.
- **After a retryable failure:** the base delay doubled per failure, up to 10 minutes, moved by up to 20 % either way.
- **Concurrency:** at most two background attempts run at once on one machine. A `requestJoin` call does not wait for a slot.

Every attempt is a new `formStrand`. The schedule is kept in memory, so a restarted machine starts over from the row.

## How an attempt's result is read

| Result of the attempt | Outcome |
| --- | --- |
| Approved | The request becomes `joined`, with the strand id and, for a closed strand, the membership invitation. |
| `FormationUnreachableError`, a retryable rejection, or an unexpected error | Retry later. |
| A rejection that is not retryable, other than `token-spent` | The request becomes `failed` with that code. |
| `FormationPostApprovalError` | `failed` with code `local`. |
| The attempt falls due at or after the request's expiry | No attempt is made; `failed` with code `expired`. |
| `token-spent` | `failed` with that code, after the check for the party's own success. |

**A spent token may be this party's own success.** `token-spent` can mean that another owner machine of the same party has just redeemed the invitation. The machine re-reads the request and adopts an outcome it finds. Otherwise it tries once more after twice the formation session deadline, long enough for the other machine's `joined` outcome to replicate, and fails the request only if that attempt is also refused as spent.

**Two machines recording outcomes.** An outcome write is refused if another write changed or removed the request since the writer read it; the writer then decides again. A `joined` outcome always wins over a `failed` one, and a request dismissed while an attempt was running is not recreated.

## Status and clean-up

`listPendingJoins()` returns every request not dismissed, and the `pendingJoin:changed` event reports each change this machine sees. In `PendingJoinStatus.state`, the values `pending`, `joined` and `failed` come from the replicated rows and read the same on every machine. `trying` (an attempt is running here) and `waiting` (this machine's last attempt failed retryably) are the machine's own view of a pending request. A joined strand is offered through `strand:discovered` like any other join, and the app starts it with `addStrand`.

A finished request stays until `dismissPendingJoin(id)`, or until an owner machine removes it 7 days after its outcome, when the membership invitation it carries has expired. Dismissing a pending request cancels it on each machine at its next read.

## The membership invitation on other machines

A closed strand joined in the background on one owner machine may be started first on another, typically the phone. The membership invitation is therefore stored in the `JoinSuccess` row, and each owner machine takes it from there when it holds none for that strand. Whichever machine starts the strand redeems it for the party's `Member` seat.

## While cut off from the party

A machine that reaches none of its party's other machines still writes a request and the outcome of an attempt it already made, because both exist only in its memory until written. It writes them again, unchanged, when another machine of the party becomes reachable ([writes made while alone](../cadre/control-convergence.md#writes-made-while-alone)).

Other writes are deferred. While a machine reaches no other machine of a party that has several, it makes no background attempt, records no `expired` outcome and removes no finished request, because another owner machine writing the same tables then would create a second history of them. A direct `requestJoin` call still attempts at once.

## Limits and accepted tradeoffs

- **Only owner machines complete a pending join.** Every pending-join write is owner-signed, so a cadre-host node or a provider container neither retries nor records outcomes, and `requestJoin` throws there (ticket `decide-non-owner-machine-completes-a-pending-join`).
- **Stopping the node during an attempt can lose an approved join.** `formStrand` takes no abort signal, so `stop()` does not wait for an attempt in flight. An approval that arrives while the node stops can lose its local records, and the next start's attempt is then refused as `token-spent`.
- **A large cadre hears of a dismissal late.** In a cadre of more than 16 machines, a machine outside the cluster that holds the join tables learns of a dismissal or another machine's outcome up to 10 minutes late, which costs at most one extra attempt.
