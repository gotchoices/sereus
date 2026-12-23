# @serfab/cadre-task

Work that belongs to a Sereus party rather than to one of its machines: one of the party's always-on machines (cadrons) does each task, chosen without any messages between them, and the next one does it if the first does not finish.

The model is in [Cadre tasks](https://github.com/gotchoices/sereus/blob/master/docs/design/cadre-task.md). **Not built yet:** the package is a scaffold, and the API below is what it will offer.

## Entry points

- **`@serfab/cadre-task`**: what an app and a cadron share. It loads nothing of the stack:
  - task types, specs and results;
  - the task tables, which an app places in its own extension's schema;
  - the order of machines for a task (`rankMachines`);
  - the runner (`createTaskRunner`) over a store (`createQuereusTaskStore`).
- **`@serfab/cadre-task/node`**: a runner bound to the context of a package an operator loads (`startExtensionTaskRunner`).
- **`@serfab/cadre-task/testing`**: an in-memory store several runners share, with machines that can be cut off from each other, and a virtual clock.

## Using it in an app

1. **Declare the tables.** Place `TASK_TABLES` inside your extension's `declare schema <id> { … }`, and raise your extension's version when `TASK_TABLES_VERSION` changes.
2. **Define task types.** Each has a name, an eligibility, how long an attempt counts, and a handler. A handler must be harmless when it runs twice; see [what "once" means](https://github.com/gotchoices/sereus/blob/master/docs/design/cadre-task.md#what-once-means).
3. **Run the handlers on a cadron**, from your app's extension package: call `startExtensionTaskRunner(context, { types })` in its `start`.
4. **Give it tasks.**
   - **Derived:** every machine computes the same task from data all of them hold, and calls `runner.derive(spec)` with the same key.
   - **Recorded:** one machine or device calls `runner.record(spec)`.
5. **Read the outcome** with `runner.status(key)`.

## Examples

See [`examples/`](examples/). They are written alongside the implementation.
