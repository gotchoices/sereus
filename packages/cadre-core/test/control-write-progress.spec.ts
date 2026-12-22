import { beforeEach, describe, expect, it } from 'vitest';
import { transactionDurability, type WriteDurability } from '@optimystic/db-core';
import type { SqlCommitDurability } from '@serfab/quereus-plugin-sereus';
import { ActionProgressTracker } from '../src/action-progress.js';
import { MemoryActionProgressStore } from '../src/action-progress-store.js';
import { ControlWriteProgress } from '../src/control-write-progress.js';

/** docs/cadre/action-progress.md → "Settings writes": the reports a healthy two-node cadre does not produce. */

const STANDING = 'control-writes';

function commit(transactionId: string, answers: Record<string, WriteDurability | undefined>, followed = true): SqlCommitDurability {
	return { transactionId, durability: transactionDurability(new Map(Object.entries(answers))), tables: new Map(), followed };
}

const onlyHere = (blockRevs: Record<string, number>): WriteDurability => ({ quorum: 'local', confirmed: 1, cohort: 2, blockRevs });
const everywhere = (blockRevs: Record<string, number>): WriteDurability => ({ quorum: 'full', confirmed: 2, cohort: 2, blockRevs });

describe('ControlWriteProgress', () => {
	let tracker: ActionProgressTracker;
	let progress: ControlWriteProgress;
	let action: string;

	beforeEach(() => {
		tracker = new ActionProgressTracker(new MemoryActionProgressStore('party'), () => {});
		progress = new ControlWriteProgress(tracker, 'control-scope');
		action = tracker.begin('strand-founding', 'strand', 'held').id;
	});

	it('does not finish an action on a commit that settles its earlier block and writes one only this machine holds', () => {
		progress.committed(commit('t1', { Strand: onlyHere({ a: 1 }) }), [action]);
		progress.committed(commit('t2', { Strand: everywhere({ a: 2 }), Peer: onlyHere({ b: 1 }) }), [action]);
		for (const id of [action, STANDING]) {
			expect(tracker.get(id)).toMatchObject({ reached: 'local', awaiting: [{ gap: 'blocks-unheld', count: 1 }] });
		}

		progress.blocksReached({ blockIds: ['b'], rev: 1, actionId: 't2' });
		expect(tracker.get(action)).toMatchObject({ reached: 'held', outcome: 'finished' });
		expect(tracker.get(STANDING)).toMatchObject({ reached: 'held' });
	});

	it('stays short of held after a report that names no blocks, whatever else is held', () => {
		progress.committed(commit('t1', { Strand: undefined, Peer: onlyHere({ b: 1 }) }, false), [action]);
		progress.blocksReached({ blockIds: ['b'], rev: 1, actionId: 't1' });
		for (const id of [action, STANDING]) {
			expect(tracker.get(id)).toMatchObject({
				reached: 'local', awaiting: [{ gap: 'blocks-unheld', count: 1 }], pursuing: true, reason: 'blocks-unnamed'
			});
		}
	});

	it('settles a commit whose blocks were announced before its own report', () => {
		progress.blocksReached({ blockIds: ['a'], rev: 1, actionId: 't1' });
		progress.committed(commit('t1', { Strand: onlyHere({ a: 1 }) }), [action]);
		expect(tracker.get(action)).toMatchObject({ reached: 'local' });
		progress.commitHeld({ transactionId: 't1' });
		expect(tracker.get(action)).toMatchObject({ reached: 'held', outcome: 'finished' });
	});
});
