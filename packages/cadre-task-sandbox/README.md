# @serfab/cadre-task-sandbox

Runs a Sereus app's task handlers, supplied by the app rather than installed by the machine's operator, in a sandbox on a party's always-on machines. Node.js only.

Not built yet beyond the engine, its SQL function and its crypto functions: the manifest, the code rows and the runner wiring are designed in [Cadre tasks: what is not built](https://github.com/gotchoices/sereus/blob/master/docs/design/cadre-task.md#app-code-the-operator-did-not-install).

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
import { sqlHostFunction } from '@serfab/cadre-task-sandbox';

const exposure = {
	tables: { Tally: ['read'], Chit: ['read', 'insert', 'update'] },
	functions: ['digest', 'verify'],
};
// One per call: maxStatements counts what it has run.
const sql = sqlHostFunction(strandDb, exposure, { maxRows: 1000, workLimit: 1_000_000 });
await sandbox.call({ code, handler, input, host: { sql } });
// in the code: const rows = await host.sql('select * from Chit where TallyId = ?', [id]);
```

- **Every statement is prepared with a Quereus statement authorizer** (`exposureAuthorizer`). It allows the exposure's statement kinds (`statements`, at most `select`, `values`, `insert`, `update` and `delete`, all by default); the actions each exposed table or view lists (`read`, `insert`, `update`, `delete`); the computation functions in `SAFE_FUNCTIONS` and the exposure's own `functions`; and whatever a table's own defaults, checks and foreign keys read. Anything else is refused while the statement plans, by any route: subqueries, joins, CTEs, views over other tables, catalog functions.
- **One statement per `host.sql` call,** judged by Quereus's parser. Parameters are an array or an object.
- **Each statement runs in its own transaction** unless the caller of the sandbox opened one on the database around the call.
- **The database is probed once before its first statement,** and `host.sql` fails if its Quereus ignores the authorizer or the work limit: an older Quereus accepts both options and does nothing with them.

| Limit | Default | Meaning |
|---|---|---|
| `maxRows` | 10000 | A statement returning more rows fails. |
| `workLimit` | 5000000 | Rows a statement's operators may produce between them before it fails. Quereus does not yield while a statement runs, so the sandbox's time limit cannot stop one; this does. |
| `maxStatements` | 1000 | Statements one sandbox call may send. |

Needs a Quereus with `PrepareOptions.authorizer` ([gotchoices/quereus#41](https://github.com/gotchoices/quereus/pull/41)) and `StatementOptions.workLimit` ([gotchoices/quereus#42](https://github.com/gotchoices/quereus/pull/42)).

## Hashing and signing

```ts
import { cryptoHostFunctions, memoryKeyStore } from '@serfab/cadre-task-sandbox';

const host = { sql, ...cryptoHostFunctions({ keys: memoryKeyStore(), identity: { publicKey, sign } }) };
// in the code:
//   await host.sha256(bytesOrText)                        → Uint8Array(32)
//   await host.ed25519Verify(publicKey, message, sig)     → boolean
//   const { handle, publicKey } = await host.keyCreate()  → a new Ed25519 key, kept by the host
//   await host.keySign(handle, message)                   → Uint8Array(64)
//   await host.keyPublicKey(handle), await host.keyDelete(handle)
//   await host.identityPublicKey(), await host.identitySign(message)
```

- **They run on the machine's thread,** at native speed; a private key never enters the sandbox.
- **A message is bytes or text,** text read as UTF-8. Keys and signatures are `Uint8Array`; a malformed one verifies as `false`.
- **`keys`** is where made keys are kept by handle (`KeyStore`); on a machine, the app's node-local slot. Without it the `key*` functions are absent.
- **`identity`** signs with the machine's identity key. The signer given applies any domain separation; without it the `identity*` functions are absent.
