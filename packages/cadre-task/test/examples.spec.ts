import { describe, expect, it } from 'vitest';
import { recordedOnDeviceDoneByCadron } from '../examples/recorded.js';
import { answerThenFinishOnTheSameMachine } from '../examples/pinned.js';
import * as examplePackage from '../examples/package.js';
import { NODE_EXTENSION_API_VERSION, type NodeExtensionContext, type NodeExtensionStrandActivity } from '@serfab/cadre-core';
import { Database } from '@quereus/quereus';

describe('the examples', () => {
	it('a task a device records is done once, by an always-on machine', async () => {
		const doneBy = await recordedOnDeviceDoneByCadron();
		expect(doneBy).toHaveLength(1);
		expect(doneBy[0]).not.toBe('phone');
	});

	it('the step after an answer is finished by the machine that answered', async () => {
		const { answeredBy, finishedBy } = await answerThenFinishOnTheSameMachine();
		expect(answeredBy).toMatch(/^m[123]$/);
		expect(finishedBy).toBe(answeredBy);
	});

	it('the example package exports what a node loads', () => {
		expect(examplePackage.hostApiVersion).toBe(NODE_EXTENSION_API_VERSION);
		expect(examplePackage.definition.schema).toContain('table TaskDone');
		expect(typeof examplePackage.start).toBe('function');
	});

	it('the example package does one task per arrival burst, and a new round after it settles', async () => {
		const db = new Database();
		await db.exec(examplePackage.definition.schema);
		await db.exec('apply schema example');
		const listeners: Array<(a: NodeExtensionStrandActivity) => void> = [];
		const abort = new AbortController();
		const ctx = {
			extensionId: 'example',
			peerId: '12D3KooWthis',
			database: db,
			signal: abort.signal,
			onStrandActivity: (fn: (a: NodeExtensionStrandActivity) => void) => { listeners.push(fn); return () => undefined; },
			siblings: () => [],
			registerProtocol: async () => undefined,
			log: () => undefined,
			warn: () => undefined,
		} as unknown as NodeExtensionContext;
		await examplePackage.start(ctx);
		const arrive = () => { for (const fn of listeners) fn({ strandId: 's1', at: new Date() }); };
		const keys = async () => {
			await new Promise((r) => setTimeout(r, 100));
			const out: string[] = [];
			for await (const r of db.eval('select Key from example.TaskDone order by Key')) out.push(String(r.Key));
			return out;
		};
		arrive();
		expect(await keys()).toEqual(['arrival:s1:0']);
		arrive();
		expect(await keys()).toEqual(['arrival:s1:0', 'arrival:s1:1']);
		abort.abort();
		db.close();
	});
});
