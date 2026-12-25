import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Database } from '@quereus/quereus';
import { createSandbox, SandboxCodeError, sqlHostFunction, type SandboxValue, type SqlExposure } from '../src/index.js';

const sandbox = createSandbox({ workers: 2 });
afterAll(() => sandbox.close());

const EXPOSURE: SqlExposure = { tables: ['Post', 'Reply', 'PostView', 'LeakView'] };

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
			insert into Secret values (1, 'hidden');
			insert into Post values (1, 'hello', null);
		`);
	});

	afterEach(async () => {
		await db.close();
	});

	/** Runs `body` as a handler with `host.sql` over `db`, limited to {@link EXPOSURE}. */
	function run(body: string, options: { timeMs?: number; maxRows?: number } = {}): Promise<SandboxValue> {
		return sandbox.call({
			code: `register({ run: async (input, host) => { ${body} } });`,
			handler: 'run',
			input: null,
			host: { sql: sqlHostFunction(db, EXPOSURE, { maxRows: options.maxRows }) },
			limits: { timeMs: options.timeMs ?? 10_000 },
		});
	}

	/** The message `host.sql(statement)` rejects with inside the sandbox, or 'ran' if it did not. */
	async function refusalOf(statement: string): Promise<string> {
		return await run(`try { await host.sql(${JSON.stringify(statement)}); return 'ran'; } catch (e) { return e.message; }`) as string;
	}

	it('reads and writes the exposed tables, with parameters', async () => {
		const result = await run(`
			await host.sql('insert into Reply (id, postId, body) values (?, ?, ?)', [1, 1, 'hi back']);
			await host.sql('update Post set body = :body where id = :id', { ':body': 'hello!', ':id': 1 });
			return await host.sql('select p.body as post, r.body as reply from Post p join Reply r on r.postId = p.id');
		`);
		expect(result).toEqual([{ post: 'hello!', reply: 'hi back' }]);
	});

	it('reads an exposed view over exposed tables, and uses safe functions', async () => {
		expect(await run(`return await host.sql("select upper(body) as b, count(*) over () as n from PostView");`)).toEqual([{ b: 'HELLO', n: 1 }]);
	});

	it('writes a row whose foreign key the schema checks against a table the code cannot see', async () => {
		await run(`await host.sql('update Post set secretId = 1 where id = 1'); return null;`);
		const rows: unknown[] = [];
		for await (const row of db.eval('select secretId from Post')) rows.push(row);
		expect(rows).toEqual([{ secretId: 1 }]);
	});

	it.each([
		['a hidden table', 'select * from Secret'],
		['a hidden table in a subquery', 'select (select value from Secret) as v from Post'],
		['a hidden table through an exposed view', 'select * from LeakView'],
		['a write to a hidden table', `insert into Secret values (2, 'x')`],
		['the catalog', 'select * from schema()'],
		['a table description', `select * from table_info('Secret')`],
		['a query plan', `select * from query_plan('select * from Secret')`],
		['DDL', 'create table Mine (id integer primary key)'],
		['a pragma', 'pragma schema_path = main'],
		['transaction control', 'begin'],
	])('refuses %s', async (_what, statement) => {
		expect(await refusalOf(statement)).toMatch(/^Not authorized/);
	});

	it('refuses two statements sent as one', async () => {
		expect(await refusalOf('select 1; select 2')).toMatch(/one statement at a time/);
	});

	it('fails a result past the row limit', async () => {
		const message = await run(`try { await host.sql('select value from generate_series(1, 50)'); return 'ran'; } catch (e) { return e.message; }`, { maxRows: 10 });
		expect(message).toMatch(/more than 10 rows/);
	});

	it('gives the code the error of a statement that fails', async () => {
		expect(await refusalOf(`insert into Reply (id, postId, body) values (1, 1, 'a'), (1, 1, 'b')`)).toMatch(/constraint|unique|primary/i);
	});

	it('reports a refusal the code does not catch as the handler failing', async () => {
		const error = await run(`return await host.sql('select * from Secret');`).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(SandboxCodeError);
		expect((error as Error).message).toMatch(/^Not authorized: read main\.Secret/);
	});
});
