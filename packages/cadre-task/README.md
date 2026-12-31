# @serfab/cadre-task

Work that belongs to a Sereus party rather than to one of its machines: one of the party's always-on machines (cadrons) does each task, chosen without any messages between them, and the next one does it if the first does not finish.

The model is in [Cadre tasks](https://github.com/gotchoices/sereus/blob/master/docs/cadre/tasks.md).

## Install

```sh
yarn add @serfab/cadre-task
```

`@serfab/cadre-core` is a required peer. `@quereus/quereus` is an optional peer, needed for `createQuereusTaskStore`, which every app running on a real party uses.

## Entry points

- **`@serfab/cadre-task`**: what an app and a cadron share, on every platform:
  - task types, specs and results;
  - the task tables, which an app places in its own extension's schema;
  - the order of machines for a task (`rankMachines`);
  - the runner (`createTaskRunner`) over a store (`createQuereusTaskStore`).
- **`@serfab/cadre-task/schema`**: the task tables and their row types alone, with no dependencies, for an extension's shared definition that a device and a cadron both load.
- **`@serfab/cadre-task/node`**: a runner bound to the context of a package an operator loads (`startExtensionTaskRunner`).
- **`@serfab/cadre-task/testing`**: an in-memory store several runners share, with machines that can be cut off from each other (keeping the rows they have) or whose rows can be held back; a network for the messages between them, which can lose or delay them; and a virtual clock, with `skewedClock` for machines whose clocks disagree.

## Using it in an app

1. **Declare the tables.** Place `TASK_TABLES` inside your extension's `declare schema <id> { … }`, and raise your extension's version when `TASK_TABLES_VERSION` changes.
2. **Define task types.** Each has a name, an eligibility, how long an attempt counts, and a handler. A handler must be harmless when it runs twice; see [what "once" means](https://github.com/gotchoices/sereus/blob/master/docs/cadre/tasks.md#what-once-means).
3. **Run the handlers on a cadron**, from your app's extension package: call `startExtensionTaskRunner(context, { types })` in its `start`.
4. **Give it tasks.**
   - **Derived:** every machine computes the same task from data all of them hold, and calls `runner.derive(spec)` with the same key.
   - **Recorded:** one machine or device calls `runner.record(spec)`.
5. **Read the outcome** with `runner.status(key)`, or every result under a key prefix with `runner.results(prefix)`.

### Choosing keys

- **The key names one piece of work.** Build it only from data every machine holds by the time it derives the task, so they all compute the same one: the notifier's key is the notification address, the app and a round number.
- **Leave out data that reaches machines at different times.** A row a device writes just before it goes away (the notifier's `Seen`) can reach one machine minutes after another, or not until the device is back. Machines that compute different keys each do the task. Use such data in the handler instead: only the machine whose turn it is decides, from its own view, whether the work is still needed.
- **A key is used once.** A task settled stays settled under its key. To do the same kind of work again later, derive a new key `<prefix><round>` with `nextRound(await runner.results(prefix), prefix)`: one past the latest round settled. `runner.results` includes results other machines sent that this machine's rows do not hold yet; counting settled rounds instead would fall behind for good on a machine that missed one.
- **Check at the turn whether the work is still needed.** A machine that sees an event after another machine already did that round's task derives the next round. The handler decides from what it can read then, such as a result that records the event (the notifier records the device visit each notice follows).
- **The affinity decides the order of machines.** Leave it out and each task goes to whichever machine its key ranks first. Give related tasks one affinity to keep them on one machine.
- **Give a not-before time from replicated data** when there is one, such as a time recorded in a row, so every machine counts its turn from the same moment. A strand arrival's `at` is each machine's own detection time, not shared data, so leave it out of both the key and the not-before time.

## Options

**A task type** (`TaskType`):

| Field | Default | Meaning |
|---|---|---|
| `name` | required | Unique within the app's extension. |
| `eligibility` | `'always-on'` | `'always-on'`, or `'any'` to let a device do it too. |
| `attemptMs` | required | How long one machine's attempt counts; must cover the handler's longest normal run. |
| `maxFailures` | every eligible machine once | Failures before the task is given up. |
| `slotMs` | the runner's | The wait per rank, for this type. |
| `handle` | required | `(task, context) => Promise<TaskResult>`. A throw counts as a failure. |

**A task** (`TaskSpec`): `type`, `key`, `payload` and `deadline` are required. `affinity` defaults to the key, `notBefore` to now, and `eligible` names the machines that may do it, in place of the type's eligibility (one machine pins it).

**The runner** (`createTaskRunner`): `store`, `machine`, `alwaysOn`, `types` and `clock` are required. `slotMs` defaults to 4 s and `backstopMs`, how often recorded tasks are re-read with no change heard, to 60 s (`TASK_DEFAULTS`). `isUp` says whether another machine counts as up, and every machine does when it is absent. `peers` (`TaskPeers`) reaches the party's other machines for [messages between machines](https://github.com/gotchoices/sereus/blob/master/docs/cadre/tasks.md#messages-between-machines); without it the runner relies on the rows alone, and machines whose rows are slower than a slot can each do a task. `log` takes a logger. `runner.setTypes(types)` replaces the types a running machine runs, as when an app's code arrives, and republishes its worker row.

**On a cadron** (`startExtensionTaskRunner(context, options)`): `types`, and optionally `slotMs` and `clock`. The machine is the context's peer id and counts as always on. Its peers are the context's reachable machines, messaged on the extension's `task/1.0.0` protocol (`TASK_PROTOCOL`), so the app's own package cannot use that name. A slot under 2 s (`SHORT_SLOT_MS`), the runner's or a type's, is warned of in the machine's log: an attempt row may take longer than that to reach the next machine, and both do the task.

## Examples

Each is run by this package's tests, so it stays in step with the API.

- [`examples/package.ts`](https://github.com/gotchoices/sereus/blob/master/packages/cadre-task/examples/package.ts): an app's extension package for a cadron, with the task tables in its schema and a task derived from strand arrivals, keyed by the strand and the next round (`nextRound`).
- [`examples/recorded.ts`](https://github.com/gotchoices/sereus/blob/master/packages/cadre-task/examples/recorded.ts): a device records a task before it sleeps; one always-on machine does it.
- [`examples/pinned.ts`](https://github.com/gotchoices/sereus/blob/master/packages/cadre-task/examples/pinned.ts): the first step is done by whichever machine's turn comes, with its own key; the step after it is pinned to that machine.

The tests in [`test/runner.spec.ts`](https://github.com/gotchoices/sereus/blob/master/packages/cadre-task/test/runner.spec.ts) show the rest: two of four machines up, a machine that hangs, one that fails, and machines that cannot reach each other.

## Testing this package

`yarn test` includes seeded runs of a party through many rounds of derived and recorded tasks ([`test/simulation.spec.ts`](https://github.com/gotchoices/sereus/blob/master/packages/cadre-task/test/simulation.spec.ts)). Between rounds and during them, machines stop, start, are cut off, lose messages, or have their rows held back; each seed also sets how often handlers fail, how far apart clocks are, and how slow messages are. A failure names its seed and the run's log.

- `SIM_SEED=<n> yarn test test/simulation.spec.ts` replays one seed.
- `SIM_SEEDS=<n>` runs seeds 1 to n (40 by default). Run a few hundred after changing the runner or the turn rules.
- `SIM_TRACE=<file>` writes the log to a file as it happens, for a run that hangs.

The store tests hold the Quereus store and the memory store to the same behaviour, so a test over the memory store says something about the real one.
