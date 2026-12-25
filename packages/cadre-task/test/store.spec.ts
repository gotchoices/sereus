/**
 * What the runner needs of a store, held to by the Quereus store an app runs on and by the
 * in-memory one this package's tests and apps' tests use, so a test over the memory store says
 * something about the real one.
 */
import { describe, expect, it } from 'vitest';
import { Database } from '@quereus/quereus';
import { createQuereusTaskStore, type TaskStore } from '../src/store.js';
import { TASK_TABLES } from '../src/schema.js';
import { createMemoryTaskStore } from '../src/testing/index.js';

/** An app's extension schema with the task tables placed inside it, as an app declares it. */
const APP_SCHEMA = `
declare schema chat {
	table Note (
		Id text,
		Body text not null,
		primary key (Id)
	) with tags ("sereus.extensionSchemaVersion" = 1);
	${TASK_TABLES}
}
`;

async function quereus(): Promise<{ db: Database; store: TaskStore }> {
	const db = new Database();
	await db.exec(APP_SCHEMA);
	await db.exec('apply schema chat');
	return { db, store: createQuereusTaskStore(db, 'chat') };
}

const STORES: Array<[string, () => Promise<TaskStore>]> = [
	['the Quereus store', async () => (await quereus()).store],
	['the memory store', async () => createMemoryTaskStore().view('m1')],
];

const task = (Key: string) => ({ Key, Type: 'notice', Affinity: Key, Payload: '{"a":1}', NotBefore: 1, Deadline: 100, PinnedTo: null, RecordedBy: 'phone', At: 1 });

describe.each(STORES)('%s', (_name, make) => {
	it('reads back what it writes', async () => {
		const s = await make();
		await s.putWorker({ Machine: 'm1', AlwaysOn: 1, Types: '["notice"]', At: 5 });
		await s.putAttempt({ Key: 'k', Machine: 'm1', At: 10, Until: 20 });
		await s.putResult({ Key: 'k', Machine: 'm1', At: 15, Outcome: 'done', Detail: null });
		expect(await s.workers()).toEqual([{ Machine: 'm1', AlwaysOn: 1, Types: '["notice"]', At: 5 }]);
		expect(await s.attempts('k')).toEqual([{ Key: 'k', Machine: 'm1', At: 10, Until: 20 }]);
		expect(await s.results('k')).toEqual([{ Key: 'k', Machine: 'm1', At: 15, Outcome: 'done', Detail: null }]);
		expect(await s.attempts('other')).toEqual([]);
	});

	it('keeps epoch milliseconds and a detail as written', async () => {
		const s = await make();
		const at = 1_798_000_000_123;
		await s.putResult({ Key: 'k', Machine: 'm1', At: at, Outcome: 'failed', Detail: 'refused: "quota"' });
		expect(await s.results('k')).toEqual([{ Key: 'k', Machine: 'm1', At: at, Outcome: 'failed', Detail: 'refused: "quota"' }]);
	});

	it('replaces a row written again under its key, and keeps one row per outcome', async () => {
		const s = await make();
		await s.putWorker({ Machine: 'm1', AlwaysOn: 1, Types: '[]', At: 1 });
		await s.putWorker({ Machine: 'm1', AlwaysOn: 0, Types: '["notice"]', At: 2 });
		await s.putAttempt({ Key: 'k', Machine: 'm1', At: 1, Until: 2 });
		await s.putAttempt({ Key: 'k', Machine: 'm1', At: 3, Until: 4 });
		await s.putResult({ Key: 'k', Machine: 'm1', At: 5, Outcome: 'failed', Detail: 'no' });
		await s.putResult({ Key: 'k', Machine: 'm1', At: 6, Outcome: 'abandoned', Detail: 'gave up' });
		expect(await s.workers()).toEqual([{ Machine: 'm1', AlwaysOn: 0, Types: '["notice"]', At: 2 }]);
		expect(await s.attempts('k')).toEqual([{ Key: 'k', Machine: 'm1', At: 3, Until: 4 }]);
		expect((await s.results('k')).map((r) => r.Outcome).sort()).toEqual(['abandoned', 'failed']);
	});

	it('lists a recorded task as open until a machine finishes or abandons it, not while it only failed', async () => {
		const s = await make();
		await s.putTask(task('k'));
		expect(await s.openTasks()).toEqual([task('k')]);
		await s.putResult({ Key: 'k', Machine: 'm1', At: 2, Outcome: 'failed', Detail: 'no' });
		expect((await s.openTasks()).map((t) => t.Key)).toEqual(['k']);
		await s.putResult({ Key: 'k', Machine: 'm2', At: 3, Outcome: 'done', Detail: null });
		expect(await s.openTasks()).toEqual([]);
	});

	it('finds results by key prefix, taking the prefix literally', async () => {
		const s = await make();
		for (const Key of ['n:a_%:0', 'n:a_%:1', 'n:ab%:0', 'n:a_%', 'm:a_%:0']) {
			await s.putResult({ Key, Machine: 'm1', At: 1, Outcome: 'done', Detail: null });
		}
		expect((await s.resultsUnder('n:a_%:')).map((r) => r.Key).sort()).toEqual(['n:a_%:0', 'n:a_%:1']);
		expect(await s.resultsUnder('none:')).toEqual([]);
	});

	it('tells a watcher of a write, and not once unsubscribed', async () => {
		const s = await make();
		let heard = 0;
		const unwatch = s.watch(() => { heard++; });
		await s.putAttempt({ Key: 'k', Machine: 'm1', At: 1, Until: 2 });
		const before = heard;
		unwatch();
		await s.putAttempt({ Key: 'k', Machine: 'm2', At: 1, Until: 2 });
		expect(before).toBeGreaterThan(0);
		expect(heard).toBe(before);
	});
});

describe('createQuereusTaskStore', () => {
	it("hears a change to the task tables only, not the app's own", async () => {
		const { db, store: s } = await quereus();
		let heard = 0;
		const unwatch = s.watch(() => { heard++; });
		await s.putAttempt({ Key: 'k', Machine: 'm1', At: 1, Until: 2 });
		await db.exec("insert into chat.Note (Id, Body) values ('n', 'not a task table')");
		unwatch();
		expect(heard).toBe(1);
	});
});

describe('createMemoryTaskStore', () => {
	it('a machine cut off keeps the rows it has, sees no new ones, and gets them when joined', async () => {
		const party = createMemoryTaskStore();
		const [a, b] = [party.view('a'), party.view('b')];
		await a.putResult({ Key: 'k0', Machine: 'a', At: 1, Outcome: 'done', Detail: null });
		party.partition('b', true);
		await a.putResult({ Key: 'k1', Machine: 'a', At: 2, Outcome: 'done', Detail: null });
		await b.putResult({ Key: 'k2', Machine: 'b', At: 3, Outcome: 'done', Detail: null });
		expect((await b.resultsUnder('k')).map((r) => r.Key).sort()).toEqual(['k0', 'k2']);
		expect((await a.resultsUnder('k')).map((r) => r.Key).sort()).toEqual(['k0', 'k1']);
		party.partition('b', false);
		expect((await b.resultsUnder('k')).map((r) => r.Key).sort()).toEqual(['k0', 'k1', 'k2']);
		expect((await a.resultsUnder('k')).map((r) => r.Key).sort()).toEqual(['k0', 'k1', 'k2']);
	});

	it('rows held back reach nobody until released, and a newer version replaces an older one only where it arrives', async () => {
		const party = createMemoryTaskStore();
		const [a, b] = [party.view('a'), party.view('b')];
		await a.putAttempt({ Key: 'k', Machine: 'a', At: 1, Until: 10 });
		party.holdRows('a', true);
		await a.putAttempt({ Key: 'k', Machine: 'a', At: 5, Until: 20 });
		expect(await a.attempts('k')).toEqual([{ Key: 'k', Machine: 'a', At: 5, Until: 20 }]);
		expect(await b.attempts('k')).toEqual([{ Key: 'k', Machine: 'a', At: 1, Until: 10 }]);
		party.holdRows('a', false);
		expect(await b.attempts('k')).toEqual([{ Key: 'k', Machine: 'a', At: 5, Until: 20 }]);
	});
});
