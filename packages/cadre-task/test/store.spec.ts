import { describe, expect, it } from 'vitest';
import { Database } from '@quereus/quereus';
import { createQuereusTaskStore } from '../src/store.js';
import { TASK_TABLES } from '../src/schema.js';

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

async function store() {
	const db = new Database();
	await db.exec(APP_SCHEMA);
	await db.exec('apply schema chat');
	return { db, store: createQuereusTaskStore(db, 'chat') };
}

describe('createQuereusTaskStore', () => {
	it('reads back what it writes', async () => {
		const { store: s } = await store();
		await s.putWorker({ Machine: 'm1', AlwaysOn: 1, Types: '["notice"]', At: 5 });
		await s.putAttempt({ Key: 'k', Machine: 'm1', At: 10, Until: 20 });
		await s.putResult({ Key: 'k', Machine: 'm1', At: 15, Outcome: 'done', Detail: null });
		expect(await s.workers()).toEqual([{ Machine: 'm1', AlwaysOn: 1, Types: '["notice"]', At: 5 }]);
		expect(await s.attempts('k')).toEqual([{ Key: 'k', Machine: 'm1', At: 10, Until: 20 }]);
		expect(await s.results('k')).toEqual([{ Key: 'k', Machine: 'm1', At: 15, Outcome: 'done', Detail: null }]);
		expect(await s.attempts('other')).toEqual([]);
	});

	it('lists a recorded task as open until a machine finishes or abandons it, not while it only failed', async () => {
		const { store: s } = await store();
		const task = { Key: 'k', Type: 'notice', Affinity: 'k', Payload: '{}', NotBefore: 1, Deadline: 100, PinnedTo: null, RecordedBy: 'phone', At: 1 };
		await s.putTask(task);
		expect(await s.openTasks()).toEqual([task]);
		await s.putResult({ Key: 'k', Machine: 'm1', At: 2, Outcome: 'failed', Detail: 'no' });
		expect((await s.openTasks()).map((t) => t.Key)).toEqual(['k']);
		await s.putResult({ Key: 'k', Machine: 'm2', At: 3, Outcome: 'done', Detail: null });
		expect(await s.openTasks()).toEqual([]);
	});

	it('hears a change to its tables', async () => {
		const { db, store: s } = await store();
		let heard = 0;
		const unwatch = s.watch(() => { heard++; });
		await s.putAttempt({ Key: 'k', Machine: 'm1', At: 1, Until: 2 });
		await db.exec("insert into chat.Note (Id, Body) values ('n', 'not a task table')");
		unwatch();
		await s.putAttempt({ Key: 'k', Machine: 'm2', At: 1, Until: 2 });
		expect(heard).toBe(1);
	});
});
