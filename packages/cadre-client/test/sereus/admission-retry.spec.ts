import { describe, expect, it } from 'vitest';
import type { CadreNode } from '@serfab/cadre-core';
import { retryStrandAdmission } from '../../src/sereus/admission-retry.js';

const quiet = { info: () => {}, warn: () => {} };

/** A node whose strand gets its database after `restartsNeeded` sleep-and-wake cycles. */
function fakeNode(restartsNeeded: number) {
	const calls: string[] = [];
	let restarts = 0;
	const strand = { strandId: 's', status: 'syncing', database: undefined as unknown };
	const node = {
		getStrands: () => new Map([['s', strand]]),
		hibernateStrand: async () => { calls.push('hibernate'); },
		wakeStrand: async () => {
			calls.push('wake');
			if (++restarts >= restartsNeeded) { strand.database = {}; strand.status = 'active'; }
		},
	} as unknown as CadreNode;
	return { node, calls };
}

describe('retryStrandAdmission (WORKAROUND sereus#72)', () => {
	it('restarts the strand until it has its database, then stops', async () => {
		const { node, calls } = fakeNode(2);
		const retry = retryStrandAdmission(node, 's', { schedule: [5, 5], log: quiet });
		expect(await retry.done).toBe('writable');
		expect(calls).toEqual(['hibernate', 'wake', 'hibernate', 'wake']);
	});

	it('does nothing to a strand that is already writable', async () => {
		const { node, calls } = fakeNode(0);
		await node.wakeStrand('s'); calls.length = 0; // database set
		expect(await retryStrandAdmission(node, 's', { schedule: [5], log: quiet }).done).toBe('writable');
		expect(calls).toEqual([]);
	});

	it('gives up after maxMs, and stops when asked', async () => {
		const { node } = fakeNode(Infinity);
		expect(await retryStrandAdmission(node, 's', { schedule: [5], maxMs: 40, log: quiet }).done).toBe('gave-up');
		const retry = retryStrandAdmission(node, 's', { schedule: [60_000], log: quiet });
		retry.stop();
		expect(await retry.done).toBe('stopped');
	});
});
