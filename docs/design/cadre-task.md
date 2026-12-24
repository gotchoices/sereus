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

**What it builds on.** The package context lists the party's machines this one can reach, says when that changes, and calls the same package on them ([the party's other machines](../cadre/extensions.md#the-partys-other-machines)). The runner uses none of this yet. Reading the list would also remove the slot a machine that is down costs today.

## An exclusive policy

A task type that must never be done twice needs a claim that one machine wins and every other machine learns it lost. An extension cannot make one today: every extension write is queued and acknowledged locally ([writes are always queued](../cadre/extensions.md#writes-are-always-queued)), so the writer never learns that its claim lost.

The smallest change that would provide it uses the consensus the control network already runs: an extension write that commits through the cluster or fails, is refused while the machine is alone, and is not queued. Two machines inserting the same claim key then conflict, and one loses. Because the write is refused while alone, a party of two or three machines split by the network has at most one side able to claim. Whether Optimystic reports the loss as a definite failure, rather than a timeout, has to be tested first.

## App code the operator did not install

A machine runs an app's handlers today only if its operator installed the app's extension package. That does not scale past a few well-known apps, and a provider-hosted node loads no packages at all. The aim is that an always-on machine installs only Sereus's own packages (cadre-task, the notifier), and an app makes it able to do the app's tasks by supplying the code itself, from a phone or a browser. Nothing taleus-specific, or specific to any app, is installed by the operator, the installer, cadre-host or a provider.

### What runs in the sandbox

- **Only task handlers.** Finding tasks, ranking machines, waiting turns and handing on stay in the runner. A handler receives the task and its context and reaches nothing else ([where a handler runs](../cadre/tasks.md#where-a-handler-runs)), which is the boundary the sandbox enforces.
- **The interpreter is QuickJS compiled to WebAssembly.** It has its own heap, a memory limit and a hook that can stop runaway code, and it reaches the host only through functions passed to it. Hardened JavaScript (SES) in a worker thread is the fallback if QuickJS is too slow. Node's `vm` module is not a security boundary, by Node's own statement. Every always-on machine runs Node.js, so the sandbox needs to run there only; a device runs its own app's handlers without one.
- **cadre-task hosts it.** The sandbox, the manifest and the code table below are cadre-task's; cadre-core does not know a sandbox exists. Another facility that needs a sandbox would be the time to generalize it.

### How an app supplies its code

- **The code and its manifest are rows in the app's own extension,** in a table cadre-task supplies to place in the schema, as it supplies the task tables. Not in the control `Extension` row: that row is written once at install and never updated, and an upgrade happens by each machine migrating its own catalog, so code named there could never change.
- **An owner signs each code row** (`ExtensionHandle.signOwner`), and the cadre-task host checks the signature against `ownerKeys()` before it runs anything. That signature is the party's consent. A machine of the party trusts its owner's devices to supply reasonable code, and guards only its own resources.
- **Upgrading is writing a newer signed row.** A machine runs the highest signed version it holds, so an older app on another device cannot take the code back.
- **Machines pick up a new version at different times.** A machine's `TaskWorker` row names the code version it runs, and a task is ranked only among machines running the same one, so a task never passes from old code to new mid-way.
- **A machine that has not yet received the code** advertises none of its task types, so it is not ranked and the next machine does the task.

The rows replicate to every machine of the party, phones included, and are never removed. That suits a small bundle changed rarely; a larger one would move to a blob, which needs blobs on the control network.

### The manifest

The manifest says what the code may reach, and the host grants nothing else:

- **Its task types,** and the triggers that derive them. A trigger is data, not code, such as "rows landing in strand table T derive a task of type Y keyed by the row's primary key". A row's key is the same on every machine, so it makes a good task key ([choosing keys](../../packages/cadre-task/README.md#choosing-keys)). Tasks a device records need no trigger.
- **The app id,** which says whose strands the code may reach.
- **The strand tables it may read and write.**
- **The signers it uses,** from those the host offers ([signing](#signing)).

### What the code can reach

- **A database holding only the manifest's tables.** The host builds a Quereus database whose catalog lists only the strand tables the manifest names, as an extension's database is built without the control tables. A table that is not there cannot be named, so nothing is parsed or rewritten. Writes go to the real strand, as this machine, and the strand's own schema checks apply. The control database is not reachable, beyond the app's own extension tables if the manifest names them.
- **Signing, by the signers the manifest names** ([signing](#signing)).
- **No network.** The code communicates by committing rows to the strand. Any exception would be a named set of messages to named recipients, decided when a need appears.
- **No coordination.** Hand-off and any messages that speed it up are the runner's.

### Signing

Apps will need keys Sereus cannot list in advance, so the host offers a set of **signers**, and the code asks for one by name. Every signer works the same way:

- **The host signs; a private key never enters the sandbox.** The code passes bytes and gets a signature and the public key back.
- **Every signature is domain-separated** by the extension id and the signer, so a signature made for one app cannot be passed off as another app's or as a control-database approval.
- **The manifest names the signers the code uses,** and the host refuses the others.
- **The set is cadre-task's, and grows.** A signer is added to cadre-task when an app needs one. A machine whose cadre-task lacks a signer the manifest names advertises none of that code's task types, so it is never ranked for them.

The signers foreseen:

- **The machine's identity key,** from which the machine's control peer id is derived. Other parties can check it against the machine's peer id. Taleus will use this one first.
- **Keys the code asks to have made.** The code asks the host for a new key under a name it chooses, and later signs with it by that name. The key is made and kept on this machine only, in its key store, so the code's later step must run here too: a [pinned task](../cadre/tasks.md#pinned-tasks). The code can ask for the key to be deleted.
- **The party's membership key for a strand** ([closed-strand member key handling](../strands/keys.md#closed-strand-member-key-handling)), to sign as the party in that strand. Only for strands of the manifest's app.
- **An owner's approval,** for a step that only the person may authorize. An owner key never leaves the person's device, so this signer cannot answer at once; it is described [below](#an-owners-approval).

#### An owner's approval

- **The code asks, and the task ends.** The host writes an approval request into the app's extension, in a table cadre-task supplies: what is to be signed, why, and until when it may be answered. The handler then returns, and nothing waits in memory.
- **The person's device shows the request.** The app's own code on the device watches that table and asks the person, in the app's own words. On approval the device signs with `signOwner` and writes the answer; on refusal it writes a refusal.
- **The answer starts the next step.** A trigger in the manifest derives a task from an answer row, keyed by the request, so whichever machine's turn comes picks up from there with the signature.
- **The person may not be looking.** A notice can tell them a request is waiting ([notifiers](../cadre/notifier.md)). A request past its time is answered by no one, and the app's protocol treats it as refused.

### What cadre-core would provide

The package context withholds three things on purpose (`node-extension.ts`), and the cadre-task host needs each. None is about the sandbox.

- **A package that serves other apps' extensions.** Today a package defines one extension and starts only while that extension's `Extension` row is live. The host needs to start for every live extension whose rows declare sandboxed tasks, with a context for each. The package has no schema text for those, so the node would open an extension at the version the network's catalog holds, which `ExtensionManager.open` cannot do today.
- **A strand database limited to named tables,** for strands of the app the manifest names. Today a package hears only that a strand had activity.
- **The keys a signer uses.** The machine's identity key, the key store that holds made keys, and the strands' membership keys are all the node's; a package reaches none of them today. Each would be exposed as a signing function, never as key bytes.

## Open questions for app code

- **Keys shared among the party's machines.** A made key lives on one machine, so a step that must sign with it waits for that machine. A key every machine of the party can use would need its private part replicated or wrapped for each machine, with revocation. Revisit when an app's step cannot wait for one machine.
- **Read-only tables.** Leaving a table out of the catalog hides it. Letting the code read a table and not write it needs an authorization hook, which Quereus does not have, or a wrapper that refuses writes.
- **Blobs on the control network,** for a bundle too large for a row. Not needed until a bundle is.
