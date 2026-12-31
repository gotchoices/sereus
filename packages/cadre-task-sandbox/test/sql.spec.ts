import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Database } from '@quereus/quereus';
import { createSandbox, exposureCheck, probeWorkLimit, SandboxCodeError, sqlHostFunctions, type SandboxValue, type SqlExposure, type SqlHostOptions, type SqlLimits } from '../src/index.js';

const sandbox = createSandbox({ workers: 2 });
afterAll(() => sandbox.close());

/** Whether the linked Quereus has `StatementOptions.workLimit` (gotchoices/quereus#42). */
const workLimitSupported = await probeWorkLimit(new Database());

const ALL = ['read', 'insert', 'update', 'delete'] as const;
const EXPOSURE: SqlExposure = { tables: { Post: ALL, Reply: ALL, Ledger: ['read', 'insert'] } };

describe('the code reaches a strand database through host.sql', () => {
	let db: Database;

	beforeEach(async () => {
		db = new Database();
		await db.exec(`
			create table Secret (id integer primary key, value text);
			create table Post (id integer primary key, body text, secretId integer null references Secret(id));
			create table Reply (id integer primary key, postId integer references Post(id), body text);
			create view PostView as select id, body from Post;
			create view LeakView as select id, value from Secret;
			create table Ledger (id integer primary key, amount integer);
			create view LedgerView as select id, amount from Ledger;
			insert into Secret values (1, 'hidden');
			insert into Post values (1, 'hello', null);
		`);
	});

	afterEach(async () => {
		await db.close();
	});

	interface RunOptions {
		readonly limits?: Partial<SqlLimits>;
		readonly exposure?: SqlExposure;
		readonly database?: Database;
		readonly options?: SqlHostOptions;
	}

	/** Runs `body` as a handler with the SQL host functions over `db`, limited to {@link EXPOSURE}. */
	function run(body: string, { limits = {}, exposure = EXPOSURE, database = db, options = { warn: () => undefined } }: RunOptions = {}): Promise<SandboxValue> {
		return sandbox.call({
			code: `register({ run: async (input, host) => { ${body} } });`,
			handler: 'run',
			input: null,
			host: sqlHostFunctions(database, exposure, limits, options),
			limits: { timeMs: 10_000 },
		});
	}

	/** The message `body` rejects with inside the sandbox, or 'ran' if it did not. */
	async function failureOf(body: string, options: RunOptions = {}): Promise<string> {
		return await run(`try { ${body}; return 'ran'; } catch (e) { return e.message; }`, options) as string;
	}

	function refusalOf(statement: string, options: RunOptions = {}): Promise<string> {
		return failureOf(`await host.sql(${JSON.stringify(statement)})`, options);
	}

	async function rowsOf(sql: string): Promise<unknown[]> {
		const rows: unknown[] = [];
		for await (const row of db.eval(sql)) rows.push(row);
		return rows;
	}

	it('reads and writes the exposed tables, with parameters', async () => {
		const result = await run(`
			await host.sql('insert into Reply (id, postId, body) values (?, ?, ?)', [1, 1, 'hi back']);
			await host.sql('update Post set body = :body where id = :id', { ':body': 'hello!', ':id': 1 });
			return await host.sql('select p.body as post, r.body as reply from Post p join Reply r on r.postId = p.id');
		`);
		expect(result).toEqual([{ post: 'hello!', reply: 'hi back' }]);
	});

	it('reads a view over exposed tables, and uses safe functions', async () => {
		expect(await run(`return await host.sql("select upper(body) as b, count(*) over () as n from PostView");`)).toEqual([{ b: 'HELLO', n: 1 }]);
	});

	it('writes a row whose foreign key the schema checks against a table the code cannot see', async () => {
		await run(`await host.sql('update Post set secretId = 1 where id = 1'); return null;`);
		expect(await rowsOf('select secretId from Post')).toEqual([{ secretId: 1 }]);
	});

	it('writes a row whose check reads a table the code cannot see', async () => {
		await db.exec(`create table Agent (key text primary key);
			create table Fact (id integer primary key, signer text, constraint known check (exists (select 1 from Agent a where a.key = new.signer)));
			insert into Agent values ('k');`);
		const exposure: SqlExposure = { tables: { ...EXPOSURE.tables, Fact: ['read', 'insert'] } };
		await run(`await host.sql("insert into Fact values (1, 'k')"); return null;`, { exposure });
		expect(await rowsOf('select id from Fact')).toEqual([{ id: 1 }]);
		// The same write, reading by its own choice, must be able to read what the check reads.
		expect(await refusalOf(`insert into Fact select 2, key from Agent`, { exposure })).toMatch(/^Not allowed: read main\.agent/i);
	});

	it('refuses a subquery in a write that reads a table a foreign key also reaches', async () => {
		expect(await refusalOf('update Post set body = (select value from Secret where id = 1) where id = 1')).toMatch(/^Not allowed: read main\.secret/i);
	});

	it('adds to an add-only table, ignoring a row already there, and reads it back', async () => {
		expect(await run(`
			await host.sql('insert into Ledger values (1, 5)');
			await host.sql('insert into Ledger values (1, 9) on conflict do nothing');
			return await host.sql('select amount from Ledger');
		`)).toEqual([{ amount: 5 }]);
	});

	it.each([
		['a hidden table', 'select * from Secret'],
		['a hidden table in a subquery', 'select (select value from Secret) as v from Post'],
		['a hidden table in a with clause', 'with s as (select * from Secret) select * from s'],
		['a hidden table through a view', 'select * from LeakView'],
		['a hidden table read inside a write', 'insert into Post (id, body) select id, value from Secret'],
		['a write to a hidden table', `insert into Secret values (2, 'x')`],
		['the catalog', 'select * from schema()'],
		['a table description', `select * from table_info('Secret')`],
		['a query plan', `select * from query_plan('select * from Secret')`],
		['an execution trace, which runs its own SQL', `select * from execution_trace('select value from Secret')`],
		['a row trace, which runs its own SQL', `select * from row_trace('select value from Secret')`],
		['DDL', 'create table Mine (id integer primary key)'],
		['a pragma', 'pragma schema_path = main'],
		['transaction control', 'begin'],
		['an update of an add-only table', 'update Ledger set amount = 0'],
		['a delete from an add-only table', 'delete from Ledger'],
		['an update through a view of an add-only table', 'update LedgerView set amount = 0'],
		['an insert that replaces into an add-only table', 'insert or replace into Ledger values (1, 7)'],
		['an upsert that updates an add-only table', 'insert into Ledger values (1, 7) on conflict (id) do update set amount = 7'],
	])('refuses %s', async (_what, statement) => {
		expect(await refusalOf(statement)).toMatch(/^Not allowed/);
	});

	it('refuses a function by name, wherever it appears', async () => {
		expect(await refusalOf(`select upper(lower(substr(row_trace('select 1'), 1))) from Post`)).toMatch(/^Not allowed: the function row_trace/);
	});

	it('refuses two statements sent as one', async () => {
		expect(await refusalOf('select 1; select 2')).toMatch(/one statement per text/);
	});

	it('refuses a statement kind the exposure leaves out', async () => {
		expect(await refusalOf('delete from Post', { exposure: { ...EXPOSURE, statements: ['select', 'insert'] } })).toMatch(/^Not allowed: a delete statement/);
	});

	it('rejects an exposure naming an unknown action or statement kind', () => {
		expect(() => exposureCheck({ tables: { Post: ['drop' as 'read'] } })).toThrow(/unknown action/);
		expect(() => exposureCheck({ tables: {}, statements: ['createTable' as 'select'] })).toThrow(/not a statement kind/);
	});

	it('fails a result past the row limit', async () => {
		expect(await refusalOf('select value from generate_series(1, 50)', { limits: { maxRows: 10 } })).toMatch(/more than 10 rows/);
	});

	it.skipIf(!workLimitSupported)('stops a statement past the work limit, which the sandbox timer could not', async () => {
		expect(await refusalOf('select count(*) from generate_series(1, 1000000000)', { limits: { workLimit: 100_000 } })).toMatch(/work limit/i);
	});

	it.skipIf(workLimitSupported)('warns once that this Quereus runs statements with no work limit', async () => {
		const warnings: string[] = [];
		await run(`await host.sql('select 1'); await host.sql('select 2'); return null;`, { options: { warn: (message) => warnings.push(message) } });
		expect(warnings).toEqual([expect.stringMatching(/ignores StatementOptions\.workLimit/)]);
	});

	it('stops a call that sends too many statements', async () => {
		expect(await failureOf(`for (let i = 0; i < 5; i++) await host.sql('select 1')`, { limits: { maxStatements: 3 } })).toMatch(/more than 3 statements/);
	});

	it('fails a statement whose schema changed while it ran', async () => {
		const changing = new Proxy(db, {
			get(target, key) {
				if (key === 'prepare') {
					return (sql: string) => {
						if (sql.includes('Post')) void target.exec('create table Later (id integer primary key)');
						return target.prepare(sql);
					};
				}
				const value: unknown = Reflect.get(target, key, target);
				return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
			},
		});
		expect(await refusalOf('select body from Post', { database: changing })).toMatch(/schema changed/);
	});

	it('gives the code the error of a statement that fails', async () => {
		expect(await refusalOf(`insert into Reply (id, postId, body) values (1, 1, 'a'), (1, 1, 'b')`)).toMatch(/constraint|unique|primary/i);
	});

	it('reports a refusal the code does not catch as the handler failing', async () => {
		const error = await run(`return await host.sql('select * from Secret');`).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(SandboxCodeError);
		expect((error as Error).message).toMatch(/^Not allowed: read main\.secret/i);
	});

	describe('sqlBatch', () => {
		it('writes several statements as one transaction', async () => {
			await run(`await host.sqlBatch([
				'insert into Ledger values (:a, 1)',
				'insert into Ledger values (:b, 2)',
				'update Post set body = :body where id = 1',
			], { ':a': 1, ':b': 2, ':body': 'paid' }); return null;`);
			expect(await rowsOf('select id, amount from Ledger order by id')).toEqual([{ id: 1, amount: 1 }, { id: 2, amount: 2 }]);
			expect(await rowsOf('select body from Post')).toEqual([{ body: 'paid' }]);
		});

		it('rolls every statement back when one fails', async () => {
			expect(await failureOf(`await host.sqlBatch(['insert into Ledger values (1, 1)', 'insert into Ledger values (1, 2)'])`)).toMatch(/constraint|unique|primary/i);
			expect(await rowsOf('select * from Ledger')).toEqual([]);
		});

		it('runs nothing when one statement is refused', async () => {
			expect(await failureOf(`await host.sqlBatch(['insert into Ledger values (1, 1)', 'delete from Ledger'])`)).toMatch(/^Not allowed: delete main\.ledger/i);
			expect(await rowsOf('select * from Ledger')).toEqual([]);
		});

		it('takes writes only, and named parameters only', async () => {
			expect(await failureOf(`await host.sqlBatch(['select * from Ledger'])`)).toMatch(/takes writes only/);
			expect(await failureOf(`await host.sqlBatch(['insert into Ledger values (?, 1)'], [1])`)).toMatch(/named parameters/);
		});

		it('keeps a trailing comment from joining two statements', async () => {
			await run(`await host.sqlBatch(['insert into Ledger values (1, 1) -- first', 'insert into Ledger values (2, 2)']); return null;`);
			expect(await rowsOf('select id from Ledger order by id')).toEqual([{ id: 1 }, { id: 2 }]);
		});

		it('counts each statement against the call', async () => {
			expect(await failureOf(`await host.sqlBatch(['insert into Ledger values (1, 1)', 'insert into Ledger values (2, 2)'])`, { limits: { maxStatements: 1 } })).toMatch(/more than 1 statements/);
		});
	});
});
