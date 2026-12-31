# Cadre tasks: what is not built

Design, not built. Nothing here is implemented.

[Cadre tasks](../cadre/tasks.md) describes what is built: which of a party's machines does each task, chosen without messages, and handed on when a machine does not finish. This document holds three extensions that are not built: a shorter slot and a message for a machine that leaves, a claim that prevents duplicates, and running an app's handlers on a machine whose operator did not install them.

## A shorter slot, and machines that leave

[Messages between machines](../cadre/tasks.md#messages-between-machines) are built: a machine announces its attempts and results, and asks the machines above it before acting. Two more uses are not built:

- **A shorter slot.** A message arrives in one round trip, so the slot could shrink toward that. It stays 4 s for now, because a machine that cannot be reached still costs a whole slot, and messages do not reach a machine that is down.
- **"Leaving", when a machine stops,** so the others stop counting it in the order. With the party's reachable machines read as well, a machine that is down would cost no slot. Not done today: a machine that is up but briefly looks unreachable would then act beside the next one ([cadre tasks](../cadre/tasks.md#limits-and-accepted-tradeoffs)).

## An exclusive policy

A task type that must never be done twice needs a claim that one machine wins and every other machine learns it lost. An extension cannot make one today: every extension write is queued and acknowledged locally ([writes are always queued](../cadre/extensions.md#writes-are-always-queued)), so the writer never learns that its claim lost.

The smallest change that would provide it uses the consensus the control network already runs: an extension write that commits through the cluster or fails, is refused while the machine is alone, and is not queued. Two machines inserting the same claim key then conflict, and one loses. Because the write is refused while alone, a party of two or three machines split by the network has at most one side able to claim. Whether Optimystic reports the loss as a definite failure, rather than a timeout, has to be tested first.

## App code the operator did not install

A machine runs an app's handlers today only if its operator installed the app's extension package. That does not scale past a few well-known apps, and a provider-hosted node loads no packages at all. The aim is that an always-on machine installs only Sereus's own packages (cadre-task, the notifier), and an app makes it able to do the app's tasks by supplying the code itself, from a phone or a browser. Nothing taleus-specific, or specific to any app, is installed by the operator, the installer, cadre-host or a provider.

### What runs in the sandbox

- **Only task handlers.** Finding tasks, ranking machines, waiting turns and handing on stay in the runner. A handler receives the task and its context and reaches nothing else ([where a handler runs](../cadre/tasks.md#where-a-handler-runs)), which is the boundary the sandbox enforces.
- **The engine is SES (Hardened JavaScript) in a worker thread.** The worker's JavaScript is locked down, so its built-ins are frozen, and each call runs in a fresh compartment that reaches only what the host passes in. The worker has its own heap with a memory limit, and the host stops it when a call runs past its time. Node's `vm` module is not a security boundary, by Node's own statement. Every always-on machine runs Node.js, so the sandbox needs to run there only; a device runs its own app's handlers without one.

  QuickJS compiled to WebAssembly would be a stronger boundary, but it interprets: on TallyNet's heaviest read, deciding whether a stuck lift can still finish, it was about ten times slower than V8, which put a four-participant lift's step at several seconds. Revisit if a party must run code its owner did not sign.
- **What the compartment offers.** No timers, no network, no module loading, and a tamed `Date`, so the host gives a clock. Text and base64 encoding and random bytes are given; hashing, signature checks and signing are host functions ([what the code can reach](#what-the-code-can-reach)).
- **cadre-task hosts it.** The sandbox, the manifest and the code table below are cadre-task's; cadre-core does not know a sandbox exists. The sandbox is its own Node-only package, `@serfab/cadre-task-sandbox`, because cadre-task also runs on phones and in browsers. Another facility that needs a sandbox would be the time to generalize it.
- **One fresh compartment per handler call.** The handler reads what it needs from the strand, does its step, writes, and returns; nothing it held in memory survives the call. Workers are kept between calls, one call at a time each, because starting and locking down a worker costs several times what a compartment does; a worker that ran past a limit is replaced. A step that must happen later is a task with a later not-before time, so a restart or a machine stopping loses nothing.

  The alternative, one instance per app kept between calls, would carry timers and queues in memory, but app code would still have to survive the instance being recycled, so it would be written to resume from storage anyway.

### Where the code and its tasks live

- **In cadre-task's own extension, shared by every sandboxed app.** The code rows, the approval requests and the task tables of sandboxed apps are tables of one extension cadre-task defines, each row naming its app. The app on the device installs that extension beside its own, so the cadre-task package on a machine runs as an ordinary package of its own extension and needs nothing new from cadre-core to read them. An app that installs a package on its machines instead keeps its task tables in its own extension, as today.
- **Not in the control `Extension` row:** that row is written once at install and never updated, and an upgrade happens by each machine migrating its own catalog, so code named there could never change.
- **An owner signs each code row** (`ExtensionHandle.signOwner`), and the cadre-task host checks the signature against `ownerKeys()` before it runs anything. The signed content names the app, so code signed for one app cannot be run as another's. That signature is the party's consent. A machine of the party trusts its owner's devices to supply reasonable code, and guards only its own resources.
- **Upgrading is writing a newer signed row.** A machine runs the highest signed version it holds, so an older app on another device cannot take the code back.
- **Machines pick up a new version at different times.** A machine's `TaskWorker` row names the code version it runs, and a task is ranked only among machines running the same one, so a task never passes from old code to new mid-way.
- **A task runs under the code version it was recorded or derived under,** even after a newer version arrives. Code rows are never removed, so every machine that ranks for the task still holds that version. A lift, or any work of several steps, therefore finishes under the code that started it; the next piece of work starts under the new one.
- **A machine that has not yet received the code** advertises none of its task types, so it is not ranked and the next machine does the task.

The rows replicate to every machine of the party, phones included, and are never removed. That suits a small bundle changed rarely; a larger one would move to a blob, which needs blobs on the control network.

### The manifest

The manifest says what the code may reach, and the host grants nothing else:

- **Its task types,** and the triggers that derive them. A trigger is data, not code, such as "rows landing in strand table T derive a task of type Y keyed by the row's primary key". A row's key is the same on every machine, so it makes a good task key ([choosing keys](../../packages/cadre-task/README.md#choosing-keys)). Tasks a device records need no trigger.

  Derivation stays out of the sandbox while data triggers are enough, because a trigger runs on every arrival on every machine. If an app needs code to derive its tasks, that code runs sandboxed under its own cost limit, separate from a handler's.
- **The app id,** which says whose strands the code may reach.
- **The strand tables it exposes,** each with what the code may do there (read, insert, update, delete). The app chooses; the code writes only within that.
- **The signers it uses,** from those the host offers ([signing](#signing)).

### What the code can reach

- **The strand's own database, through one host function.** The code sends one statement at a time; the host runs it on the strand's database, as this machine, so the strand's own schema checks apply. The control database is not reachable, beyond cadre-task's own tables for the code's app.
- **Every statement is prepared and checked before it runs.** The check allows the manifest's statement kinds (data statements only), each exposed table's actions, a list of computation functions and the manifest's own, and what a write's own schema checks read. Quereus offers no database that is a narrowed view of another, which is why the check is on each statement rather than on the catalog.

  The check is built from what Quereus reports about a prepared statement (its parsed form and its read and write scopes), so a route those reports miss would pass. An authorizer Quereus asks as each name resolves would close that; it was offered upstream (gotchoices/quereus#41) and is not relied on. The gaps are listed in the sandbox package's README.
- **Narrow by default.** A table's actions are what the app's handlers need, such as read and insert for a chit table a handler only adds to. The app's code is trusted by the party to write only what it means to; the narrowing limits the damage of a mistake, and is widened when an app needs more.
- **Limits are configuration, not code.** Time, memory, rows per result, work per statement and statements per call each have a default the machine's configuration sets, and a manifest may ask for less. Work per statement is Quereus's work limit, counted in rows its operators produce, because Quereus does not yield while a statement runs, so a timer cannot stop it.
- **Hashing, signature checks and signing,** as host functions ([signing](#signing)). A handler checks a signature on every fact it reads, so these run at the host's speed, not the interpreter's.
- **No network.** The code communicates by committing rows to the strand. Any exception would be a named set of messages to named recipients, decided when a need appears.
- **No coordination.** Hand-off and the messages between machines are the runner's.

### Signing

Apps will need keys Sereus cannot list in advance, so the host offers a set of **signers**, and the code asks for one by name. Every signer works the same way:

- **The host signs; a private key never enters the sandbox.** The code passes bytes and gets a signature and the public key back.
- **The manifest names the signers the code uses,** and the host refuses the others.
- **The set is cadre-task's, and grows.** A signer is added to cadre-task when an app needs one. A machine whose cadre-task lacks a signer the manifest names advertises none of that code's task types, so it is never ranked for them.

Verifying a signature and hashing need no key, and every manifest gets them.

The signers:

- **Keys the code asks to have made** (built in the sandbox package). The code asks the host for a new key and gets a handle, and later signs with it by that handle. The key is made on this machine and kept in the app's part of cadre-task's node-local slot, so a later step that signs with it must run here too: a [pinned task](../cadre/tasks.md#naming-the-eligible-machines). A key lives until the code deletes it, so it can serve one piece of work or stand as the machine's key for the app; it is lost with the machine.

  A made key signs exactly the bytes the code passes. It belongs to one app and signs nothing else, so there is no other use its signatures could be mistaken for, and other parties check them without knowing Sereus.
- **The party's membership key for a strand** ([closed-strand member key handling](../strands/keys.md#closed-strand-member-key-handling)), to sign as the party in that strand, only for strands of the manifest's app. Not built. That key also signs the strand's own membership rows, so its signatures would be domain-separated by the app.
- **An owner's approval,** for a step that only the person may authorize. An owner key never leaves the person's device, so this signer cannot answer at once; it is described [below](#an-owners-approval). Not built.

**The machine's identity key is not offered.** It signs the machine's address record and control-database approvals, and its peer id is the machine's address, so a signature the code could have made over arbitrary bytes would be indistinguishable from the machine's own. An app that needs a key standing for the machine makes one and publishes its public half in its own rows.

#### An owner's approval

- **The code asks, and the task ends.** The host writes an approval request into cadre-task's extension: what is to be signed, why, and until when it may be answered. The handler then returns, and nothing waits in memory.
- **The person's device shows the request.** The app's own code on the device watches that table and asks the person, in the app's own words. On approval the device signs with `signOwner` and writes the answer; on refusal it writes a refusal.
- **The answer starts the next step.** A trigger in the manifest derives a task from an answer row, keyed by the request, so whichever machine's turn comes picks up from there with the signature.
- **The person may not be looking.** A notice can tell them a request is waiting ([notifiers](../cadre/notifier.md)). A request past its time is answered by no one, and the app's protocol treats it as refused.

### What cadre-core would provide

The package context withholds two things the cadre-task host needs, on purpose (`node-extension.ts`). Neither is about the sandbox. The first is needed now; the second only for a later signer.

- **A strand's database, for strands of a named app.** An always-on machine already runs every strand of the party, so nothing has to be opened as an app opens a strand: the package needs the handle an app on that machine would run SQL through, and a way to wake a hibernating strand first. Today a package hears only that a strand had activity. Because the context withholds strands on purpose, the operator turns this on per package in the machine's configuration. Narrowing the database to the manifest's tables is cadre-task's work.
- **Signing with a strand's membership key,** when an app needs to sign as the party in a strand. A package cannot reach that key today; it would be exposed as a signing function, never as key bytes, and turned on per package as strand access is. Not needed by the first app.

## Open questions for app code

- **Keys shared among the party's machines.** A made key lives on one machine, so a step that must sign with it waits for that machine. A key every machine of the party can use would need its private part replicated or wrapped for each machine, with revocation. Revisit when an app's step cannot wait for one machine.
- **Task rows on a busy party.** Every `TaskAttempt` and `TaskDone` row is stored on every machine of the party, phones included ([cadre tasks](../cadre/tasks.md#limits-and-accepted-tradeoffs)). A party that relays many lifts an hour, each of several steps, may write more than that suits. To be measured; the likely remedy is a short task that records only its `TaskDone` row.
- **Blobs on the control network,** for a bundle too large for a row. Not needed until a bundle is.
- **How a handler's writes reach a strand.** The code can send several writes as one transaction (`sqlBatch`), which holds the database only while it runs; a transaction around the whole call would sweep other callers' writes into it. On a strand, a write also needs the strand awake and a super-majority behind it, which the strand access from cadre-core must give `host.sql`.
