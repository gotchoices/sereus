import { format } from 'node:util';
import { describe, expect, it } from 'vitest';
import { Database } from '@quereus/quereus';
import type { NodeExtensionContext } from '@serfab/cadre-core';
import { startExtensionTaskRunner } from '../src/node/index.js';
import { TASK_TABLES } from '../src/schema.js';
import { createVirtualClock } from '../src/testing/index.js';

async function context(): Promise<{ ctx: NodeExtensionContext; abort: AbortController; db: Database; warnings: string[] }> {
	const warnings: string[] = [];
	const db = new Database();
	await db.exec(`declare schema chat { table Note (Id text, primary key (Id)) with tags ("sereus.extensionSchemaVersion" = 1); ${TASK_TABLES} }`);
	await db.exec('apply schema chat');
	const abort = new AbortController();
	const ctx = {
		extensionId: 'chat',
		partyId: 'party',
		peerId: '12D3KooWthis',
		options: undefined,
		database: db,
		signal: abort.signal,
		siblings: () => [],
		registerProtocol: async () => undefined,
		log: () => undefined,
		warn: (message: string, ...a: unknown[]) => warnings.push(format(message, ...a)),
	} as unknown as NodeExtensionContext;
	return { ctx, abort, db, warnings };
}

describe('startExtensionTaskRunner', () => {
	it('names the machine by its peer id, counts it always on, and does a task', async () => {
		const { ctx, abort } = await context();
		const clock = createVirtualClock(1000);
		const ran: string[] = [];
		const runner = await startExtensionTaskRunner(ctx, {
			clock,
			types: [{ name: 'notice', attemptMs: 5000, handle: async (_t, c) => { ran.push(c.machine); return { outcome: 'done' }; } }],
		});
		runner.derive({ type: 'notice', key: 'k', payload: null, deadline: 100_000 });
		await clock.advance(10);
		expect(ran).toEqual(['12D3KooWthis']);
		expect(await runner.status('k')).toMatchObject({ state: 'done', machine: '12D3KooWthis' });
		abort.abort();
		await runner.stop();
	});

	it('warns of a slot too short for machines that reach each other through a relay', async () => {
		const { ctx, abort, warnings } = await context();
		const runner = await startExtensionTaskRunner(ctx, {
			clock: createVirtualClock(1000),
			slotMs: 500,
			types: [{ name: 'notice', attemptMs: 5000, handle: async () => ({ outcome: 'done' }) }],
		});
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toMatch(/the runner has a 500 ms slot/);
		abort.abort();
		await runner.stop();
	});
});
