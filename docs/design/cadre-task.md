# Cadre tasks: what is not built

Design, not built. Nothing here is implemented.

[Cadre tasks](../cadre/tasks.md) describes what is built: which of a party's machines does each task, chosen without messages, and handed on when a machine does not finish. This document holds extensions that are not built: a shorter slot and a message for a machine that leaves, a claim that prevents duplicates, and the parts of [app code on always-on machines](../cadre/app-code.md) not built yet.

## A shorter slot, and machines that leave

[Messages between machines](../cadre/tasks.md#messages-between-machines) are built: a machine announces its attempts and results, and asks the machines above it before acting. Two more uses are not built:

- **A shorter slot.** A message arrives in one round trip, so the slot could shrink toward that. It stays 4 s for now, because a machine that cannot be reached still costs a whole slot, and messages do not reach a machine that is down.
- **"Leaving", when a machine stops,** so the others stop counting it in the order. With the party's reachable machines read as well, a machine that is down would cost no slot. Not done today: a machine that is up but briefly looks unreachable would then act beside the next one ([cadre tasks](../cadre/tasks.md#limits-and-accepted-tradeoffs)).

## An exclusive policy

A task type that must never be done twice needs a claim that one machine wins and every other machine learns it lost. An extension cannot make one today: every extension write is queued and acknowledged locally ([writes are always queued](../cadre/extensions.md#writes-are-always-queued)), so the writer never learns that its claim lost.

The smallest change that would provide it uses the consensus the control network already runs: an extension write that commits through the cluster or fails, is refused while the machine is alone, and is not queued. Two machines inserting the same claim key then conflict, and one loses. Because the write is refused while alone, a party of two or three machines split by the network has at most one side able to claim. Whether Optimystic reports the loss as a definite failure, rather than a timeout, has to be tested first.

## App code: what is not built

[App code on always-on machines](../cadre/app-code.md) is built. These parts are not.

### Signing as the party in a strand

A signer over the party's membership key for a strand ([closed-strand member key handling](../strands/keys.md#closed-strand-member-key-handling)), only for strands of the manifest's app. That key also signs the strand's own membership rows, so its signatures would be domain-separated by the app. A package cannot reach that key today; cadre-core would expose it as a signing function, never as key bytes, turned on per package as strand access is. No app needs it yet.

### An owner's approval

For a step only the person may authorize. An owner key never leaves the person's device, so this signer cannot answer at once:

- **The code asks, and the task ends.** The host writes an approval request into cadre-task's extension: what is to be signed, why, and until when it may be answered. The handler then returns, and nothing waits in memory.
- **The person's device shows the request.** The app's own code on the device watches that table and asks the person, in the app's own words. On approval the device signs with `signOwner` and writes the answer; on refusal it writes a refusal.
- **The answer starts the next step.** A trigger derives a task from an answer row, keyed by the request, so whichever machine's turn comes picks up from there with the signature.
- **The person may not be looking.** A notice can tell them a request is waiting ([notifiers](../cadre/notifier.md)). A request past its time is answered by no one, and the app's protocol treats it as refused.

### Open questions

- **Keys shared among the party's machines.** A made key lives on one machine, so a step that must sign with it waits for that machine. A key every machine of the party can use would need its private part replicated or wrapped for each machine, with revocation. Revisit when an app's step cannot wait for one machine.
- **Requests from outside the party.** A party's always-on machine could accept a request for an app from someone outside the party, hand it to the app's sandboxed handler, and return its answer or record a task. Decide when an app needs it.
