# @serfab/cadre-task-sandbox

Runs a Sereus app's task handlers, supplied by the app rather than installed by the machine's operator, in a sandbox on a party's always-on machines. Node.js only.

Not built yet beyond the engine and its SQL function: the manifest, the code rows, the host functions and the runner wiring are designed in [Cadre tasks: what is not built](https://github.com/gotchoices/sereus/blob/master/docs/design/cadre-task.md#app-code-the-operator-did-not-install).

## The engine

```ts
import { createSandbox } from '@serfab/cadre-task-sandbox';

const sandbox = createSandbox({ workers: 2, limits: { timeMs: 30_000, memoryMb: 128 } });
const result = await sandbox.call({
	code: 'register({ step: async (input, host) => ({ sum: await host.add(input.a, input.b) }) });',
	handler: 'step',
	input: { a: 2, b: 3 },
	host: { add: ([a, b]) => (a as number) + (b as number) },
});
await sandbox.close();
```

- **The code** is a script that calls `register({ <name>: async (input, host) => result })`. It sees `register`, `host`, `console`, `now()`, `TextEncoder` and `TextDecoder`, and nothing of Node: no timers, network, modules or `process`. `Date.now()` throws; use `now()`.
- **`host`** holds the functions the call offers. Each runs on the machine's own thread, gets the code's arguments as an array and a context whose `signal` aborts when the call ends, and returns a promise inside the sandbox; a throw becomes a rejection.
- **Values** crossing in either direction are structured-cloneable data (`SandboxValue`).
- **A bundle must not contain the text `import(`**, even in a comment: SES refuses it. Building with esbuild's `--minify-whitespace --legal-comments=none` removes comments.

| Option | Default | Meaning |
|---|---|---|
| `workers` | 2 | Calls running at once; more wait. |
| `limits.timeMs` | 30000 | Wall-clock time for one call, host calls included. |
| `limits.memoryMb` | 128 | The heap of the worker running one call. |

A call fails with `SandboxCodeError` (the code threw, or registered no such handler), `SandboxTimeoutError`, `SandboxMemoryError`, `SandboxAbortedError` (its `signal`, or `close()`) or `SandboxCrashedError`. After a limit or a crash the worker is replaced; the next call is unaffected.

## SQL on a strand

```ts
import { sqlHostFunction } from '@serfab/cadre-task-sandbox';

const sql = sqlHostFunction(strandDb, { tables: ['Tally', 'Chit'], functions: ['digest', 'verify'] });
await sandbox.call({ code, handler, input, host: { sql } });
// in the code: const rows = await host.sql('select * from Chit where TallyId = ?', [id]);
```

- **Every statement is prepared with a Quereus statement authorizer** (`exposureAuthorizer`). It allows `select`, `values`, `insert`, `update` and `delete`; reads and writes of the exposed tables and views; the computation functions in `SAFE_FUNCTIONS` and the exposure's own `functions`; and whatever a table's own defaults, checks and foreign keys read. Anything else is refused while the statement plans, by any route: subqueries, joins, CTEs, views over other tables, catalog functions.
- **One statement per call,** judged by Quereus's parser. Parameters are an array or an object.
- **A result is capped** at `maxRows` rows (default 10000).
- **Needs a Quereus with `PrepareOptions.authorizer`** ([gotchoices/quereus#41](https://github.com/gotchoices/quereus/pull/41)).

### Limits

- **A query runs on the machine's own thread, outside the sandbox's limits.** A statement over very many rows, such as `count(*)` over a large `generate_series` or a cross join, holds that thread without yielding and grows its memory; the call's time limit cannot stop it, because the abort is never seen. Until Quereus can bound a statement's work, a machine trusts the owner-signed code not to send one.
