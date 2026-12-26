import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Database } from '@quereus/quereus';
import { createSandbox, exposureAuthorizer, SandboxCodeError, sqlHostFunction, type SandboxValue, type SqlExposure, type SqlLimits } from '../src/index.js';

const sandbox = createSandbox({ workers: 2 });
afterAll(() => sandbox.close());

const ALL = ['read', 'insert', 'update', 'delete'] as const;
const EXPOSURE: SqlExposure = {
	tables: { Post: ALL, Reply: ALL, PostView: ['read'], LeakView: ['read'], Ledger: ['read', 'insert'] },
};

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
			insert into Secret values (1, 'hidden');
			insert into Post values (1, 'hello', null);
		`);
	});

	afterEach(async () => {
		await db.close();
	});

	/** Runs `body` as a handler with `host.sql` over `db`, limited to {@link EXPOSURE}. */
	function run(body: string, limits: Partial<SqlLimits> = {}, exposure: SqlExposure = EXPOSURE): Promise<SandboxValue> {
		return sandbox.call({
			code: `register({ run: async (input, host) => { ${body} } });`,
			handler: 'run',
			input: null,
			host: { sql: sqlHostFunction(db, exposure, limits) },
			limits: { timeMs: 10_000 },
		});
	}

	/** The message `host.sql(statement)` rejects with inside the sandbox, or 'ran' if it did not. */
	async function refusalOf(statement: string, limits: Partial<SqlLimits> = {}, exposure: SqlExposure = EXPOSURE): Promise<string> {
		return await run(`try { await host.sql(${JSON.stringify(statement)}); return 'ran'; } catch (e) { return e.message; }`, limits, exposure) as string;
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
		['an update of an add-only table', 'update Ledger set amount = 0'],
		['a delete from an add-only table', 'delete from Ledger'],
		['a write through a read-only view', `insert into PostView values (2, 'x')`],
	])('refuses %s', async (_what, statement) => {
		expect(await refusalOf(statement)).toMatch(/^Not authorized/);
	});

	it('refuses two statements sent as one', async () => {
		expect(await refusalOf('select 1; select 2')).toMatch(/one statement at a time/);
	});

	it('adds to an add-only table and reads it back', async () => {
		expect(await run(`
			await host.sql('insert into Ledger values (1, 5)');
			return await host.sql('select amount from Ledger');
		`)).toEqual([{ amount: 5 }]);
	});

	it('runs inside a transaction the caller opened around the call', async () => {
		await db.exec('begin');
		await run(`await host.sql('insert into Ledger values (1, 5)'); return null;`);
		await db.exec('rollback');
		const rows: unknown[] = [];
		for await (const row of db.eval('select * from Ledger')) rows.push(row);
		expect(rows).toEqual([]);
	});

	it('refuses a statement kind the exposure leaves out', async () => {
		expect(await refusalOf('delete from Post', {}, { ...EXPOSURE, statements: ['select', 'insert'] })).toMatch(/^Not authorized/);
	});

	it('rejects an exposure naming an unknown action or statement kind', () => {
		expect(() => exposureAuthorizer({ tables: { Post: ['drop' as 'read'] } })).toThrow(/unknown action/);
		expect(() => exposureAuthorizer({ tables: {}, statements: ['createTable' as 'select'] })).toThrow(/not a statement kind/);
	});

	it('fails a result past the row limit', async () => {
		expect(await refusalOf('select value from generate_series(1, 50)', { maxRows: 10 })).toMatch(/more than 10 rows/);
	});

	it('stops a statement past the work limit, which the sandbox timer could not', async () => {
		expect(await refusalOf('select count(*) from generate_series(1, 1000000000)', { workLimit: 100_000 })).toMatch(/work limit/i);
	});

	it('stops a call that sends too many statements', async () => {
		const message = await run(`try { for (let i = 0; i < 5; i++) await host.sql('select 1'); return 'ran'; } catch (e) { return e.message; }`, { maxStatements: 3 });
		expect(message).toMatch(/more than 3 statements/);
	});

	it('refuses to run on a Quereus that ignores the authorizer', async () => {
		const older = new Proxy(db, {
			get: (target, key) => key === 'prepare'
				? (sql: string) => target.prepare(sql)
				: Reflect.get(target, key, target) as unknown,
		});
		const message = await sandbox.call({
			code: `register({ run: async (input, host) => { try { await host.sql('select 1'); return 'ran'; } catch (e) { return e.message; } } });`,
			handler: 'run',
			input: null,
			host: { sql: sqlHostFunction(older, EXPOSURE) },
		});
		expect(message).toMatch(/does not honour a statement authorizer/);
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
