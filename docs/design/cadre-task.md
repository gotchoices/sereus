# Cadre tasks: what is not built

Design, not built. Nothing here is implemented.

[Cadre tasks](../cadre/tasks.md) describes what is built: which of a party's machines does each task, chosen without messages, and handed on when a machine does not finish. This document holds three extensions that are not built: messages that speed up the hand-off, a claim that prevents duplicates, and running an app's handlers on a machine whose operator did not install them.

## Messages that speed up the hand-off

Today a machine learns that another has started a task only when that machine's `TaskAttempt` row replicates to it. An extension write is queued and then committed through consensus, which can take longer than a slot, and that delay is the main source of duplicates between machines that are connected.

A machine could also tell the party's reachable machines directly, over the extension's own protocol:

- **"I have this task"**, when it writes its attempt, so the others stop waiting for their turn;
- **"Done"**, when it records the outcome, so the others drop the task;
- **"Leaving"**, when it stops, so the others stop counting it in the order.

A message arrives in one round trip, so the slot could be shorter, about the time a message takes. The rows stay the record: a machine that missed a message, or was offline, still learns from them, so a lost message makes a duplicate more likely and changes nothing else.

**What it needs from cadre-core.** A package can serve a protocol but cannot call one on another machine; cadre-client has its own caller (`sereus/extension-call.ts`). The package context would need a call to a sibling's package protocol, and the list of the party's machines it can reach now, with events when that changes. The second also removes the slot a machine that is down costs today.

## An exclusive policy

A task type that must never be done twice needs a claim that one machine wins and every other machine learns it lost. An extension cannot make one today: every extension write is queued and acknowledged locally ([writes are always queued](../cadre/extensions.md#writes-are-always-queued)), so the writer never learns that its claim lost.

The smallest change that would provide it uses the consensus the control network already runs: an extension write that commits through the cluster or fails, is refused while the machine is alone, and is not queued. Two machines inserting the same claim key then conflict, and one loses. Because the write is refused while alone, a party of two or three machines split by the network has at most one side able to claim. Whether Optimystic reports the loss as a definite failure, rather than a timeout, has to be tested first.

## App code the operator did not install

A machine runs an app's handlers today only if its operator installed the app's extension package. That does not scale past a few well-known apps, and a provider-hosted node loads no packages at all. Running an app's handlers on a machine without installing them needs a sandbox:

- **Every always-on machine runs Node.js,** so the sandbox needs to run there only. A device runs its own app's handlers without one.
- **The candidate is QuickJS compiled to WebAssembly.** The interpreter has its own heap, a memory limit and a hook that can stop runaway code, and it reaches the host only through functions passed to it. Hardened JavaScript (SES) in a worker thread is the fallback if QuickJS is too slow. Node's `vm` module is not a security boundary, by Node's own statement.
- **The code is named by hash.** The owner-signed `Extension` row names the bundle, which is the party's consent; the operator's settings say whether the machine runs app code at all, and within what limits.
- **Keys stay outside.** Signing is a function the host provides, so a private key never enters the sandbox.

A handler already reaches only the task and its context ([where a handler runs](../cadre/tasks.md#where-a-handler-runs)), which is the boundary a sandbox would enforce.
