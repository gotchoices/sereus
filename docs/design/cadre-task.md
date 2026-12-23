# Cadre tasks

Design, not built. Nothing here is implemented.

Some work belongs to a party rather than to one of its machines: telling a person that a message arrived while their phone is off, or answering a route search for a lift. Each such piece of work should be done by one of the party's always-on machines, while any of them is up, without the machines spending effort agreeing on who does it. This design is a package, `@serfab/cadre-task`, that decides which machine does a task, lets the next one do it when the first does not, and records that it was done. Sereus defines what a task is and how it is assigned. An app defines what its tasks do.

The first user would be the notifier ([notifiers](../cadre/notifier.md)), whose own sender selection this replaces. The second would be Taleus, whose lifts need a machine of the party to act while the person's phone is asleep. How to use the package, with examples, is in [its README](../../packages/cadre-task/README.md).

## Requirements

- **Any eligible machine that is up can do a task.** No machine is assigned in advance. If only two of a party's machines are up, one of those two does it.
- **The machines choose without exchanging messages.** Each one works out the same order of machines for a task from what it already knows, and acts when its turn comes.
- **A task that one machine starts and does not finish is done by the next.**
- **Tasks are general.** Sereus knows a task's key, timing and eligibility. What it does belongs to the app.
- **By default only always-on machines do tasks.** An app may let its own running devices take part as well.
- **A task is done once in the normal case.** A duplicate is possible and must be rare; [what "once" means](#what-once-means) says when one can happen and what a handler does about it.

## What a task is

A task has:

- **a type**, which names the app's handler, as `<app id>/<name>`;
- **a key**, which identifies the task: two machines that mean the same task use the same key;
- **an affinity key**, which decides the order of machines ([who does a task](#who-does-a-task)); it is the task key unless the app gives another;
- **a payload**, which is the handler's own data;
- **a not-before time and a deadline**, so a task can wait for a condition to settle and be abandoned when it no longer matters;
- **an eligibility rule**: always-on machines (the default), any machine of the party that runs the handler, or one named machine ([pinned tasks](#pinned-tasks)).

### Where a task comes from

A task arises in one of two ways, and the rest of the design treats them alike.

- **Derived.** Every machine computes the task, with the same key, from data all of them hold: an arrival on a strand, a row in a replicated table. Nobody writes the task down. The notifier's tasks are derived: every machine sees the same arrival and the same `Seen` row, so every machine arrives at the same notice with the same key.
- **Recorded.** A machine or a device writes a `TaskRecord` row. A phone can leave work for the party's machines before it sleeps; a machine that received a request from outside can hand the work to whichever machine should do it.

A recorded task needs a written row and the replication time that comes with it. A derived task needs neither, so an app derives a task when it can.

## Who does a task

Every machine ranks the eligible machines for a task by rendezvous hashing: each machine's score is a hash of the affinity key and the machine's peer id, and the machines are taken in descending order of score. Every machine computes the same order, because the inputs are the same everywhere.

Each machine then waits its turn before acting: the machine ranked `r` (counting from 0) waits `r` slots past the task's not-before time. When its turn comes it reads what other machines have recorded about the task ([doing a task](#doing-a-task)), and acts only if nobody has done the task and nobody is doing it.

Because the affinity key differs from task to task, so does the order, and the work spreads over the party's machines. An app that wants related tasks done by one machine gives them one affinity key, such as a lift's id.

### Why rendezvous hashing and not a ring

A ring of machine addresses assigns each task to the machine whose address follows the task's hash. Rendezvous hashing gives the same result with three advantages at a party's size, which is a few machines:

- **The load is even.** With three machines on a ring, the gaps between addresses are uneven, and one machine can own most of the ring. Rendezvous hashing gives each machine an equal share of tasks, whatever the ids.
- **The next machine is defined.** The order of all machines comes from the same calculation, so the machine that takes over from the first is the second in that order, with nothing else to compute.
- **A change of membership moves only that machine's tasks.** Adding or removing a machine leaves the relative order of the others unchanged.

### Why not Optimystic's coordinator

Optimystic already chooses a coordinator for a key (`findCoordinator`). Its view comes from routing, which is not authenticated and includes the party's phones, and two machines can hold different views of it. The order here comes from the party's own record of its machines, which is authenticated and replicated.

### Machines that are down

A machine knows which of its party's machines are eligible from the `TaskWorker` table ([tables](#tables)). It does not know which of them are up: a package's context reports nothing about the party's other machines ([packages an operator loads on a machine](../cadre/extensions.md#packages-an-operator-loads-on-a-machine)). So the order includes machines that are down, and each one ranked above the first machine that is up delays the task by one slot.

The cost is a few seconds per task while a machine is down. Reporting which machines are reachable to the package removes it ([changes to cadre-core](#changes-to-cadre-core)): a machine then skips those it cannot reach when it counts its own rank.

## Tables

The package keeps its records in tables an app places in its own extension, which every machine of the party reads ([control database extensions](../cadre/extensions.md)). Placing them in the app's extension, rather than one of the package's own, keeps the party's consent per app and one app's tasks out of another's sight. Each row has one writer, as [give each row one writer](../cadre/extensions.md#give-each-row-one-writer) recommends, so nothing conflicts.

| Table | Key | Written by | Holds |
|---|---|---|---|
| `TaskWorker` | machine | that machine | the task types it runs, whether it is always on, when it last started |
| `TaskRecord` | task key | whoever records the task | type, affinity key, payload, not-before, deadline, eligibility |
| `TaskAttempt` | task key, machine | the machine attempting | when it started, and until when the attempt counts |
| `TaskDone` | task key, machine | the machine that finished | when, and the outcome: done, failed, or abandoned at the deadline |

A machine writes its `TaskWorker` row when the package starts, and again when the task types it runs change. Derived tasks have no `TaskRecord` row.

## Doing a task

When a machine's turn comes:

1. It reads the task's `TaskDone` rows. If one says the task was done, it stops.
2. It reads the task's `TaskAttempt` rows. If another machine's attempt still counts, it waits until that attempt expires and then starts again from step 1.
3. It writes its own `TaskAttempt` row, runs the handler, and writes a `TaskDone` row with the outcome.

An attempt counts for a period the task type sets, long enough for its handler to finish. A machine that dies during an attempt leaves a row that stops counting when that period ends, and the next machine in the order acts.

A handler that fails writes a `TaskDone` row with the outcome `failed`, which the next machine in the order reads as "not done". The task type sets how many machines try before the task is given up. A task that reaches its deadline undone is given up by the first machine that notices, which records `abandoned`.

### Pinned tasks

Some work can be done by only one machine, because only that machine holds what it needs. A pinned task names that machine as its only eligible one. It is still recorded and still tracked, so the app can see whether it was done. If the machine is down, the task waits for it and is abandoned at its deadline.

Work that needs a key one machine holds is pinned ([work that needs a key one machine holds](#work-that-needs-a-key-one-machine-holds)).

## What "once" means

The design promises that a task is done at least once, before its deadline, as long as one eligible machine is up for long enough. It does not promise that a task is done at most once. Two things can produce a duplicate:

- **Machines that cannot see each other's rows in time.** Two machines that cannot reach each other each see no `TaskAttempt` row and each act. So can two that are connected, if replicating a row takes longer than a slot.
- **A machine that dies after the work and before its `TaskDone` row.** The next machine does the work again. For work outside the party's databases, such as an HTTPS request to a notification service, no protocol can prevent this.

So a handler is written so that doing its work twice is harmless:

- **Work in a database** is keyed by the task key, or by what it is, so that a second write collides with the first instead of adding a row.
- **Work outside the databases** is either harmless twice, like a second notice, or carries the task key so the receiver can discard the second.

A policy that prevents duplicates, by having a machine win a claim before it acts, is possible later ([an exclusive policy](#an-exclusive-policy)). The notifier does not need one, and an app that signs can avoid needing one ([work that needs a key one machine holds](#work-that-needs-a-key-one-machine-holds)).

## Handlers and where their code runs

A handler receives the task and a context, and reaches nothing else: no module-level state, no node, no network except through what the context provides. The context offers the extension's own tables, a clock, logging, an abort signal, and whatever the host chooses to grant the task type.

Keeping a handler to its context is what lets the same handler run in three places:

- **in the app**, on a device that is up and eligible, where the app runs its own code;
- **in a package an operator loads** on an always-on machine ([packages an operator loads on a machine](../cadre/extensions.md#packages-an-operator-loads-on-a-machine)), which embeds `@serfab/cadre-task` as a library;
- **in a sandbox** on an always-on machine, for app code its operator did not install.

The first build supports the first two. A party installs each app's extension separately, so its consent stays per app, and one app's tasks are not visible to another.

### App code the operator did not install

An operator who installs a package for each app does not scale past a few well-known apps, and a provider-hosted node loads no packages at all. Running an app's handlers on a machine without installing them needs a sandbox. That is a separate design; its outline is:

- **Every always-on machine runs Node.js,** so the sandbox needs to run there only. A device runs its own app's handlers without one.
- **The candidate is QuickJS compiled to WebAssembly.** The interpreter has its own heap, a memory limit and a hook that can stop runaway code, and it reaches the host only through functions passed to it. Hardened JavaScript (SES) in a worker thread is the fallback if QuickJS is too slow. Node's `vm` module is not a security boundary, by Node's own statement.
- **The code is named by hash.** The owner-signed `Extension` row names the bundle, which is the party's consent; the operator's settings say whether the machine runs app code at all, and within what limits.
- **Keys stay outside.** Signing is a function the host provides, so a private key never enters the sandbox.

## The notifier on cadre tasks

The notifier's rule for when to send stays as it is ([when a notice is sent](../cadre/notifier.md#when-a-notice-is-sent)). What changes is how one sender is chosen ([exactly one sender](../cadre/notifier.md#exactly-one-sender)): its per-machine delay and its re-read of `Sent` become a derived task.

- **The key** is a hash of the notification address and the newest visit among the registrations that share it. Every machine computes the same key from the replicated `Registration` and `Seen` rows, and a new visit yields a new key, which keeps the rule "once, then not again until it has been back".
- **The not-before time** is when the arrivals settle (`debounceMs`) and no presence mark holds the notice back.
- **The `TaskDone` row replaces `Sent`.** The app reads failures from it as it reads them from `Sent` today.
- **The slot** replaces `graceMs`.

The notifier's limits on where a notice may go are unchanged.

## Work that needs a key one machine holds

Some apps sign on the party's behalf, and two machines signing different choices for one party can be worse than a duplicate. An app avoids that without an exclusive claim by giving each machine its own key, so only the machine that took part can sign for the party in what follows:

- the first step is a derived task, done by whichever machine's turn comes first, which signs with its own key;
- if two machines both do it, the other parties see two alternatives from the party and use one;
- the steps after it are [pinned](#pinned-tasks) to the machine whose key was used;
- work that needs no key, such as copying another party's signed facts or recording an outcome, stays unpinned, so any machine does it.

If the pinned machine dies, nobody else signs for the party in that piece of work, and the app's protocol must end it the way it ends work with a silent participant.

## Changes to cadre-core

None is needed for the first build. The package can mint its own machine id, as the notifier does, and learn the eligible machines from `TaskWorker` rows.

Two read-only additions to `NodeExtensionContext` would improve it without changing how the node behaves:

- **The node's peer id**, so a `TaskWorker` row names a machine other machines can check against its `CadrePeer` row, and an id lost with the machine's local store is not replaced by a new one.
- **The party's machines and which are reachable now, with events when that changes.** A machine then skips unreachable machines when it counts its rank, and drops `TaskWorker` rows of machines removed from the party.

### An exclusive policy

A task type that must never be done twice needs a claim that one machine wins and every other machine learns it lost. An extension cannot make one today: every extension write is queued and acknowledged locally ([writes are always queued](../cadre/extensions.md#writes-are-always-queued)), so the writer never learns that its claim lost.

The smallest change that would provide it uses the consensus the control network already runs: an extension write that commits through the cluster or fails, is refused while the machine is alone, and is not queued. Two machines inserting the same claim key then conflict, and one loses. Whether Optimystic reports the loss as a definite failure, rather than a timeout, has to be tested first. This is not part of the first build.

## Limits and accepted tradeoffs

- **A duplicate is possible.** When machines cannot see each other's rows within a slot, or one dies between its work and its `TaskDone` row, a task is done twice. Handlers are written to make that harmless ([what "once" means](#what-once-means)). Revisit if a task type appears whose work cannot be made harmless twice.
- **A machine that is down costs a slot.** Until the package can tell which machines are reachable, each one ranked above the first machine that is up delays a task.
- **Every `TaskAttempt` and `TaskDone` row is a control-network commit,** which every machine of the party, phones included, stores. This suits tasks that happen a few times an hour, not many per second. Revisit if an app needs that rate.
- **Rows are not removed.** Optimystic cannot drop a collection, and deleting old `TaskDone` rows leaves tombstones. The tables grow with the number of tasks.
- **A pinned task waits for its machine.** If that machine is down, nobody else does the task.

## Open questions

- The length of a slot, and how long an attempt counts by default.
- Whether a short task needs an `TaskAttempt` row, or a `TaskDone` row read at the machine's turn is enough, as the notifier's `Sent` row is today.
- How long `TaskDone` rows are kept, and whether they are removed.
- Whether a task type may give machines different weights, for example to favour a home server over a rented one.
