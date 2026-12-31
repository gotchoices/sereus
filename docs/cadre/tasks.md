# Cadre tasks

Built as `@serfab/cadre-task`, on the [extension](extensions.md) mechanism. How an app uses it, with examples, is in [its README](../../packages/cadre-task/README.md).

Some work belongs to a party rather than to one of its machines: telling a person that a message arrived while their phone is off, or answering a request another party sent while the person is away. One of the party's always-on machines should do each piece of such work, while any of them is up, without the machines spending effort agreeing on who does it. A **task** is one such piece of work. The package decides which machine does a task, lets the next one do it when the first does not finish, and records the outcome. Sereus defines what a task is and how it is assigned; the app defines what its tasks do.

The [notifier](notifier.md) sends each notice as a task. An app can also supply its handlers for the party's always-on machines to run in a sandbox ([app code on always-on machines](app-code.md)). Parts not built yet (a claim that prevents duplicates, a shorter slot) are in [the design](../design/cadre-task.md).

## What it promises

- **Any eligible machine that is up can do a task.** No machine is assigned in advance. If only two of a party's machines are up, one of those two does it.
- **The machines choose without exchanging messages.** Each one works out the same order of machines for a task from data all of them hold, and acts when its turn comes.
- **A task that one machine starts and does not finish is done by the next.**
- **A task is done at least once** before its deadline, while one eligible machine is up for long enough. It is done once in the normal case; [what "once" means](#what-once-means) says when it can be done twice.

## What a task is

A task has:

- **a type**, which names the app's handler;
- **a key**, which identifies the task: two machines that mean the same task use the same key;
- **an affinity key**, which decides the order of machines ([who does a task](#who-does-a-task)); it is the task key unless the app gives another;
- **a payload**, which is the handler's own data;
- **a not-before time and a deadline**: no machine acts before the first, and the task is given up after the second;
- **an eligibility**: always-on machines (the default), any machine of the party that runs the handler, or the machines the task names ([naming the eligible machines](#naming-the-eligible-machines)).

A task type also sets how long one machine's attempt counts, and how many machines may fail the task before it is given up (by default, every eligible machine once).

### Derived and recorded tasks

A task arises in one of two ways, and the runner treats them alike once it has them.

- **Derived.** Every machine computes the task, with the same key, from data all of them hold: an arrival on a strand, a row in a replicated table. Nobody writes the task down. The notifier's tasks are derived.

  The data must reach every machine before it derives the task. Machines that compute different keys for one piece of work do it once each, since each key's order has only its own machine's attempt. A row a device writes as it goes away can reach one machine long after another, so it belongs in the handler's check of whether the work is still needed, not in the key.
- **Recorded.** A machine or a device writes a `TaskRecord` row. A phone can leave work for the party's machines before it sleeps; a machine that received a request from outside can hand the work to whichever machine should do it.

A recorded task costs a written row and the time it takes to replicate. A derived task costs neither, so an app derives a task when it can. A derived task with no not-before time counts its turns from when each machine derived it, so an app that can give one from replicated data, such as a time recorded in a row, makes the machines' turns line up more closely. A strand arrival's time is not such data: each machine reports the arrival when it detects it, by its own clock.

## Who does a task

Every machine ranks the eligible machines for a task by rendezvous hashing: each machine's score is a SHA-256 hash of the affinity key and the machine's peer id, and the machines are taken in descending order of score. Every machine computes the same order, because the inputs are the same everywhere.

Each machine waits its turn before acting: the machine ranked `r`, counting from 0, waits `r` slots past the task's not-before time. A slot is 4 s unless the app or task type sets another. When its turn comes the machine reads what the others have recorded about the task ([doing a task](#doing-a-task)), and acts only if nobody has done the task and nobody is doing it.

Because the affinity key differs from task to task, so does the order, and work spreads evenly over the party's machines. An app that wants related tasks done by one machine gives them one affinity key.

### Why rendezvous hashing and not a ring

A ring of machine addresses assigns each task to the machine whose address follows the task's hash. Rendezvous hashing does the same job better at a party's size, which is a few machines:

- **The load is even.** With three machines on a ring, the gaps between addresses are uneven, and one machine can own most of the ring.
- **The next machine is defined.** The order of every machine comes from one calculation, so the machine that takes over from the first is the second in that order.
- **A change of membership moves only that machine's tasks.** Adding or removing a machine leaves the order of the others unchanged.

Optimystic's own coordinator choice (`findCoordinator`) is not used: its view comes from routing, which is not authenticated, includes the party's phones, and can differ between two machines.

### Which machines are counted

The eligible machines are those with a `TaskWorker` row ([tables](#tables)) that runs the task's type and, for the default eligibility, declares itself always on, or for a task that names its machines, is one of them. A machine always counts itself when it is eligible, whether or not its own row has replicated back to it.

A machine does not know which of the others are up, so the order includes machines that are down, and each one ranked above the first machine that is up delays the task by one slot.

## Tables

An app places the task tables (`TASK_TABLES`) inside its own extension's schema, so every machine of the party reads them ([control database extensions](extensions.md)). Keeping them in the app's extension, rather than one of the package's own, keeps the party's consent per app and one app's tasks out of another's sight. A change to the task tables is a change to the app's schema, so the app raises its extension's version when `TASK_TABLES_VERSION` changes.

| Table | Key | Written by | Holds |
|---|---|---|---|
| `TaskWorker` | machine | that machine | the task types it runs, whether it is always on, when it started |
| `TaskRecord` | task key | whoever records the task | type, affinity key, payload, not-before, deadline, the machines it names as eligible |
| `TaskAttempt` | task key, machine | the machine attempting | when it started, and until when the attempt counts |
| `TaskDone` | task key, machine, outcome | that machine | when, the outcome (`done`, `failed` or `abandoned`), and a detail |

Each row has one writer, as [give each row one writer](extensions.md#give-each-row-one-writer) recommends, except a `TaskRecord` row two machines record with the same key, which describes the same task either way. `TaskDone` is keyed by outcome as well, so a machine that records a task given up keeps the failure it recorded before.

## Doing a task

When a machine's turn comes:

1. It reads the task's `TaskDone` rows. If one says the task was done or given up, it stops.
2. It reads the task's `TaskAttempt` rows. If another machine's attempt still counts, it waits for that attempt to end and then decides again.
3. It writes its own `TaskAttempt` row, runs the handler, and writes a `TaskDone` row with the outcome. A handler that throws has failed.

The handler runs under an abort signal that fires when its attempt's time runs out or the runner stops.

### Messages between machines

Rows reach the other machines through the control network, which between connected machines can still take longer than a slot. So a runner given the party's other machines (on a cadron, always) also messages them, on the app extension's `task/1.0.0` protocol:

- **It tells them what it writes.** When it starts a task it sends its `TaskAttempt` row, and when it ends one its `TaskDone` row, to the machines in the task's order that it can reach. A machine that hears an attempt waits for it to end; one that hears a result settles the task.
- **It asks before it acts.** When its turn comes, it asks the reachable machines ranked above it what they know of the task, and decides again with their answers. That covers an announcement that was lost.
- **The rows stay the record.** A message adds rows a machine would otherwise see later; it removes nothing. A machine that missed a message, or was offline, learns from the rows, so a lost message makes a duplicate more likely and changes nothing else.
- **A machine is believed about its own rows only.** An announcement's rows that name another machine are ignored. An answer to a question carries what the answering machine holds, which includes other machines' rows it replicated.
- **A result heard is kept until the rows hold it.** The machine that sent it may stop before its rows reach anyone. A machine that forgot the result would count rounds from rows that lack it, derive a key already settled, and leave the new work undone. The runner's `results` reports the rows and the results heard together, so an app counts from both.

A machine that asks pays one round trip per machine above it that it can reach; the machine ranked first asks nobody.

### When a machine does not finish

- **A machine that dies during an attempt** leaves a row that stops counting when its time runs out. The machines that have not tried then take turns from that moment, in the same order.
- **A machine that fails** records it, and the machines that have not tried take turns from that moment, without waiting out the failed attempt. A machine that failed a task does not try it again.
- **A machine whose own attempt ran out**, because it restarted during it, may try again.
- **A machine that failed a derived task** stays with it until the machines that have not tried have each let their turn pass. They are then taken as down, and the task is given up: no row describes a derived task, so they would not find it when they come back. A recorded task waits for them until its deadline.
- **A task given up**: once the allowed number of machines have failed it, or its deadline has passed, the machines record it `abandoned`, taking turns in the same order so that normally one row is written.

A runner re-reads recorded tasks once a minute even when it heard no change, because a table watch can miss the first rows a table receives on a machine ([what it hears and does not hear](control-convergence.md#what-it-hears-and-does-not-hear)).

### Naming the eligible machines

A task can name the machines that may do it (`eligible`), in place of its type's eligibility, when only some machines hold what the work needs, such as a key the app made on each. Only the named machines that run the task's type are ranked, always on or not, and only they follow the task. A machine the task does not name never acts on it, so naming machines also saves the failure each other machine would record by declining.

A task that names one machine is **pinned** to it. Nobody else follows it, so if that machine is down the task waits for it, and nobody records it given up until that machine comes back.

An app that signs for the party can avoid needing a claim by giving each machine its own key:

- the first step is a derived task, done by whichever machine's turn comes first, which signs with its own key;
- if two machines both do it, the other parties see two alternatives from the party and use one;
- the steps after it are pinned to the machine whose key was used;
- work that needs no key, such as copying another party's signed facts or recording an outcome, stays unpinned, so any machine does it.

If the pinned machine dies, nobody else signs for the party in that piece of work, and the app's protocol ends it the way it ends work with a silent participant.

## What "once" means

The runner promises that a task is done at least once. It does not promise at most once, because two things can produce a duplicate:

- **Machines that cannot reach each other.** Each sees no `TaskAttempt` row and hears no message from the other, and each acts. Machines that are connected but whose rows replicate slower than a slot do the task once, by [messages](#messages-between-machines); without them, as for a runner given no peers, they too each act.
- **A machine that dies after the work and before its `TaskDone` row.** The next machine does the work again. For work outside the party's databases, such as an HTTPS request to a notification service, nothing can prevent this.
- **A machine that hears of the work after its task settled.** Machines see one event at different times. One that sees it after another machine already did the round's task derives the next round, a new key, and does the work again unless its handler finds, at its turn, that the work was done.

So a handler is written so that doing its work twice is harmless:

- **work in a database** is keyed by the task key, or by what it is, so that a second write collides with the first instead of adding a row;
- **work outside the databases** is either harmless twice, like a second notice, or carries the task key so the receiver can discard the second.

## Where a handler runs

A handler receives the task and a context, and reaches nothing else: the context gives the machine's id, a clock, logging and the abort signal, and anything more is what the app gave the task type when it built it. The same handler therefore runs:

- **on a cadron**, in the app's own [extension package](extensions.md#packages-an-operator-loads-on-a-machine), which starts a runner with `startExtensionTaskRunner` from its `start`. The machine is named by its control peer id and counted as always on, since only always-on machines load packages;
- **in the app** on a device, with `createTaskRunner` over the app's extension handle (`createQuereusTaskStore`). A device declares itself not always on, so it does only tasks whose type allows any machine, and can still record tasks for the cadrons.

## Limits and accepted tradeoffs

- **A duplicate is possible.** When machines cannot reach each other, or one dies between its work and its `TaskDone` row, a task is done twice. Handlers are written to make that harmless. Revisit if a task type appears whose work cannot be made harmless twice: [an exclusive policy](../design/cadre-task.md#an-exclusive-policy) is the design for it.
- **A machine that starts again forgets the results it heard.** Until the rows that carry them arrive, it may derive a round another machine already did, and do it again, or find that round settled and leave the event undone. Revisit by keeping heard results in the machine's own local storage, which outlives a restart.
- **A machine that is down costs a slot.** The runner counts every machine with a `TaskWorker` row as up, so each one ranked above the first machine that is up delays a task.

  The package context's reachable machines ([the party's other machines](extensions.md#the-partys-other-machines)) could skip them, and `isUp` takes such a test, but `startExtensionTaskRunner` does not pass one: a machine that is up but briefly looks unreachable would then act alongside the next one, a duplicate traded for a few seconds. Revisit for a task type whose delay matters more than a duplicate.
- **A `TaskWorker` row outlives its machine.** A machine removed from the party, or one that stopped running the app's package, stays in the order and costs its slot. Revisit with reachability above, which would let the runner drop machines the party no longer authorizes.
- **Every `TaskAttempt` and `TaskDone` row is a control-network commit,** which every machine of the party, phones included, stores. This suits tasks that happen a few times an hour, not many per second. Revisit if an app needs that rate.
- **Rows are not removed.** Optimystic cannot drop a collection, and deleting old rows leaves tombstones, so the tables grow with the number of tasks.
- **A task that names its machines waits for them,** and is recorded given up only by one of them, so when none of them comes back before its deadline, no row says it was given up.

## Open questions

- Whether a short task needs a `TaskAttempt` row, or a `TaskDone` row read at the machine's turn is enough.
- How long `TaskDone` rows are kept, and whether they are removed.
- Whether a task type may give machines different weights, for example to favour a home server over a rented one.
