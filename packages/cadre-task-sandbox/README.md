# @serfab/cadre-task-sandbox

Runs a Sereus app's task handlers, supplied by the app rather than installed by the machine's operator, in a sandbox on a party's always-on machines. Node.js only.

Two parts: the engine and its host functions (`@serfab/cadre-task-sandbox`), and the package an operator loads to run apps' code with them (`@serfab/cadre-task-sandbox/node`). The design is [App code the operator did not install](https://github.com/gotchoices/sereus/blob/master/docs/design/cadre-task.md#app-code-the-operator-did-not-install).

## Running apps' code on a machine

An app publishes its code from the person's device with `publishAppCode` from `@serfab/cadre-task/app-code`, into cadre-task's own extension (`cadretask`), which the app installs. An owner approves each version. On each always-on machine the operator loads this package and grants it the app's strands and extension:

```yaml
extensions:
  - module: '@serfab/cadre-task-sandbox/node'
    strandAccess: [app.ledger]
    extensionAccess: [ledger]
    options: { workers: 2, timeMs: 30000, maxRows: 10000 }
```

The package then, for every code row an owner of the party approved:

- **runs each manifest type's handler** as a cadre-task task type named `<appId>@<version>:<type>`, so a task stays with the code version it began under;
- **claims the app's storage replicas** with the code's strand schema, and opens the app's extension with its definition;
- **derives tasks from triggers**: when a watched strand table changes, it runs the trigger's select there and derives a task from each row.

A handler receives `input` (`type`, `key`, `payload`, `origin`, `failures`, `notBefore`, `deadline`, `eligible`, `machine`, `version`, `strands`) and these host functions, as the manifest grants them:

| Function | Does |
|---|---|
| `strandSql(strandId, statement, params?)`, `strandSqlBatch(strandId, statements, params?)` | SQL on one of the app's strands, under the manifest's strand exposure ([SQL on a strand](#sql-on-a-strand)). |
| `extensionSql(statement, params?)`, `extensionSqlBatch(statements, params?)` | The same on the app's own extension. |
| `sha256`, `ed25519Verify`, and with the `made` signer `keyCreate`, `keyPublicKey`, `keySign`, `keyDelete` | [Hashing and signing](#hashing-and-signing), keys kept per app in the package's node-local slot. |

It returns nothing or `{ outcome: 'done' }` when done, `{ outcome: 'failed', detail }` when not, and may add `record: [{ type, key, deadline, payload?, notBefore?, affinity?, eligible? }]`: tasks of the same code version to record, such as the next step at a later time, pinned to `input.machine`.

The operator's `options` cap every app's limits (`timeMs`, `memoryMb`, `maxRows`, `workLimit`, `maxStatements`); a manifest may ask for less. `workers` is how many calls run at once, and `slotMs` the runner's wait per rank.

## The engine

```ts
import { createSandbox } from '@serfab/cadre-task-sandbox';

const sandbox = createSandbox({ workers: 2, limits: { timeMs: 30_000, memoryMb: 128, stackMb: 8 } });
const result = await sandbox.call({
	code: 'register({ step: async (input, host) => ({ sum: await host.add(input.a, input.b) }) });',
	handler: 'step',
	input: { a: 2, b: 3 },
	host: { add: ([a, b]) => (a as number) + (b as number) },
});
await sandbox.close();
```

- **The code** is a script that calls `register({ <name>: async (input, host) => result })`. It sees `register`, `host`, `console`, `now()`, `TextEncoder`, `TextDecoder`, `btoa`, `atob` and `crypto.getRandomValues`, and nothing of Node: no timers, network, modules or `process`. `Date.now()` throws; use `now()`.
- **`host`** holds the functions the call offers. Each runs on the machine's own thread, gets the code's arguments as an array and a context whose `signal` aborts when the call ends, and returns a promise inside the sandbox; a throw becomes a rejection.
- **Values** crossing in either direction are structured-cloneable data (`SandboxValue`). Bytes cross as `Uint8Array`, copied.
- **A bundle must not contain the text `import(`**, even in a comment: SES refuses it. Building with esbuild's `--minify-whitespace --legal-comments=none` removes comments.

| Option | Default | Meaning |
|---|---|---|
| `workers` | 2 | Calls running at once; more wait. |
| `limits.timeMs` | 30000 | Wall-clock time for one call, host calls included. |
| `limits.memoryMb` | 128 | The heap of the worker running one call. |
| `limits.stackMb` | 8 | The worker's stack; parsing a large bundle needs more than Node's 4. |

Each call may pass its own `limits`; a call with a different memory or stack size gets a worker started with it.

A call fails with `SandboxCodeError` (the code threw, or registered no such handler), `SandboxTimeoutError`, `SandboxMemoryError`, `SandboxAbortedError` (its `signal`, or `close()`) or `SandboxCrashedError`. After a limit or a crash the worker is replaced; the next call is unaffected.

## SQL on a strand

```ts
import { sqlHostFunctions } from '@serfab/cadre-task-sandbox';

const exposure = {
	tables: { Tally: ['read'], Chit: ['read', 'insert'] },
	functions: ['digest', 'verify'],
};
// Per call: maxStatements counts what they have run.
const sql = sqlHostFunctions(strandDb, exposure, { maxRows: 1000, workLimit: 1_000_000 });
await sandbox.call({ code, handler, input, host: { ...sql } });
// in the code:
//   const rows = await host.sql('select * from Chit where TallyId = ?', [id]);
//   await host.sqlBatch(['insert into Chit … values (:id, …)', 'insert into …'], { ':id': id, … });
```

- **`host.sql(statement, params?)`** runs one statement and returns its rows; it commits on its own. Parameters are an array or an object.
- **`host.sqlBatch(statements, params?)`** runs several writes (`insert`, `update`, `delete`) as one transaction, with one object of named parameters shared by all. The transaction holds the database for its length, so no other caller's statement lands inside it; a hand-written `begin` … `commit` around a call would not keep them out. If any statement is refused, none runs; if one fails, all roll back.
- **One statement per text,** judged by Quereus's parser.

### What a statement may reach

Each statement is prepared, checked, and then run. The check allows:
- **The exposure's statement kinds** (`statements`; at most `select`, `values`, `insert`, `update` and `delete`, all by default).
- **Each exposed table's actions** (`read`, `insert`, `update`, `delete`). Tables read come from Quereus's change scope, and tables written from its write scope, so a view, subquery or CTE is judged by the tables it reaches. An insert that can replace or update a row (`or replace`, `on conflict … do update`) needs `update` (and `delete` for a replace) as well as `insert`.
- **What a write's schema checks read** (foreign keys, a check's subquery) without exposure, when the write reads nothing by its own choice.
- **The functions in `SAFE_FUNCTIONS` and the exposure's own `functions`,** found by walking the whole parsed statement. Functions that read the catalog or run their own SQL (`schema`, `table_info`, `query_plan`, `execution_trace`, `row_trace`) are not among them.

| Limit | Default | Meaning |
|---|---|---|
| `maxRows` | 10000 | A statement returning more rows fails. |
| `workLimit` | 5000000 | Rows a statement's operators may produce between them before it fails. Quereus does not yield while a statement runs, so the sandbox's time limit cannot stop one; this does. |
| `maxStatements` | 1000 | Statements one sandbox call may send, a batch's each counted. |

### Limits

- **The check is built from Quereus's reports about a prepared statement, not asked by Quereus as it resolves each name.** A route to data those reports miss would pass unnoticed. Revisit when Quereus offers a statement authorizer ([gotchoices/quereus#41](https://github.com/gotchoices/quereus/pull/41)) or a list of what a plan resolved.
- **A view is judged by the tables under it,** so an app exposes those, not the view.
- **A write that reads by its own choice** (`insert … select`, a subquery) needs `read` on every table its write reads, its schema checks' included, because Quereus's write scope does not say which reads are the schema's. Read first with `host.sql`, then write with values.
- **The analysis plan is not the plan that runs,** though Quereus builds both from the same statement. A schema change while a statement runs fails it; a write it made stands.

## Hashing and signing

```ts
import { cryptoHostFunctions, localKeyStore } from '@serfab/cadre-task-sandbox';

// in a node extension package: context.local is its node-local slot
const host = { ...sql, ...cryptoHostFunctions({ keys: localKeyStore(context.local, appId) }) };
// in the code:
//   await host.sha256(bytesOrText)                        → Uint8Array(32)
//   await host.ed25519Verify(publicKey, message, sig)     → boolean
//   const { handle, publicKey } = await host.keyCreate()  → a new Ed25519 key, kept by the host
//   await host.keySign(handle, message)                   → Uint8Array(64)
//   await host.keyPublicKey(handle), await host.keyDelete(handle)
```

- **They run on the machine's thread,** at native speed; a private key never enters the sandbox.
- **A message is bytes or text,** text read as UTF-8. Keys and signatures are `Uint8Array`; a malformed one verifies as `false`.
- **A made key signs exactly the bytes passed,** with no prefix, so any Ed25519 implementation can check its signatures. The machine's own keys (its identity key, a strand's membership key) are not offered: they sign for the network and the control database.
- **`keys`** is where made keys are kept by handle (`KeyStore`). Without it the `key*` functions are absent.
  - **`localKeyStore(local, appId)`** keeps one app's keys in the node-local slot, so they survive a restart and one app's code cannot use another's. A key is lost with its machine.
  - **`memoryKeyStore()`** is for tests and for code tried outside a machine.
