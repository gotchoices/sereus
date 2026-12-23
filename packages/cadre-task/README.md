# @serfab/cadre-task

Work that belongs to a Sereus party rather than to one of its machines: one of the party's always-on machines (cadrons) does each task, chosen without any messages between them, and the next one does it if the first does not finish.

The model is in [Cadre tasks](https://github.com/gotchoices/sereus/blob/master/docs/cadre/tasks.md).

## Entry points

- **`@serfab/cadre-task`**: what an app and a cadron share, on every platform:
  - task types, specs and results;
  - the task tables, which an app places in its own extension's schema;
  - the order of machines for a task (`rankMachines`);
  - the runner (`createTaskRunner`) over a store (`createQuereusTaskStore`).
- **`@serfab/cadre-task/schema`**: the task tables and their row types alone, with no dependencies, for an extension's shared definition that a device and a cadron both load.
- **`@serfab/cadre-task/node`**: a runner bound to the context of a package an operator loads (`startExtensionTaskRunner`).
- **`@serfab/cadre-task/testing`**: an in-memory store several runners share, with machines that can be cut off from each other, and a virtual clock.

## Using it in an app

1. **Declare the tables.** Place `TASK_TABLES` inside your extension's `declare schema <id> { … }`, and raise your extension's version when `TASK_TABLES_VERSION` changes.
2. **Define task types.** Each has a name, an eligibility, how long an attempt counts, and a handler. A handler must be harmless when it runs twice; see [what "once" means](https://github.com/gotchoices/sereus/blob/master/docs/cadre/tasks.md#what-once-means).
3. **Run the handlers on a cadron**, from your app's extension package: call `startExtensionTaskRunner(context, { types })` in its `start`.
4. **Give it tasks.**
   - **Derived:** every machine computes the same task from data all of them hold, and calls `runner.derive(spec)` with the same key.
   - **Recorded:** one machine or device calls `runner.record(spec)`.
5. **Read the outcome** with `runner.status(key)`.

## Examples

Each is run by this package's tests, so it stays in step with the API.

- [`examples/package.ts`](examples/package.ts): an app's extension package for a cadron, with the task tables in its schema and a task derived from strand arrivals.
- [`examples/recorded.ts`](examples/recorded.ts): a device records a task before it sleeps; one always-on machine does it.
- [`examples/pinned.ts`](examples/pinned.ts): the first step is done by whichever machine's turn comes, with its own key; the step after it is pinned to that machine.

The tests in [`test/runner.spec.ts`](test/runner.spec.ts) show the rest: two of four machines up, a machine that hangs, one that fails, and machines that cannot reach each other.
