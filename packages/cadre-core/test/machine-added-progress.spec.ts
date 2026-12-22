import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { transactionDurability } from '@optimystic/db-core';
import { ActionProgressTracker, type ActionProgress } from '../src/action-progress.js';
import { MemoryActionProgressStore } from '../src/action-progress-store.js';
import { ControlWriteProgress } from '../src/control-write-progress.js';
import { MachineAddedProgress, SEED_UNUSED_AFTER_MS } from '../src/machine-added-progress.js';
import type { PeerJoinBackfillResult } from '../src/peer-join-backfill.js';

/** docs/cadre/action-progress.md → "Adding a machine": what the scenario in integration-tests cannot wait for or does not meet. */

const NODE = 'new-machine';
/** What this machine has of the control database. */
const OURS = ['header', 'log', 'root', 'written-while-alone'];

/** A push that found the machine holding everything. */
const WHOLE_PUSH: PeerJoinBackfillResult = {
	offered: 0, alreadyHeld: OURS.length, refusedEarlier: 0, accepted: 0, rejected: [], uncommitted: 0, unmaterialized: 0,
	capped: 0, oversized: [], denied: false, failed: false
};

describe('MachineAddedProgress', () => {
	let tracker: ActionProgressTracker;
	let additions: MachineAddedProgress;
	let connected: boolean;
	/** What the machine says it holds. */
	let held: string[];

	beforeEach(() => {
		vi.useFakeTimers();
		connected = false;
		held = [];
		tracker = new ActionProgressTracker(new MemoryActionProgressStore('party'), () => {});
		additions = new MachineAddedProgress({
			tracker,
			isConnected: () => connected,
			hasDialTarget: () => false,
			pushesToPeers: () => true,
			storage: () => ({
				getMetadata: async () => ({ latest: { rev: 1, actionId: 'a' }, ranges: [] }),
				getTransaction: async () => undefined,
				listBlockIds: async function* () { yield* OURS; }
			}),
			ask: async () => ({ status: 'answered', held })
		});
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	function add(by: 'seed' | 'claim'): string {
		const id = additions.begin(NODE, by);
		additions.added(NODE);
		return id;
	}

	const read = (id: string): ActionProgress | undefined => tracker.get(id);
	const unsigned = [{ peerId: NODE, sig: null }];

	it('is only local by a commit another machine holds, and held once the machine itself holds every block', async () => {
		const id = additions.begin(NODE, 'claim');
		const everywhere = { quorum: 'full', confirmed: 2, cohort: 2, blockRevs: { row: 1 } } as const;
		new ControlWriteProgress(tracker, 'control-scope').committed({
			transactionId: 't', durability: transactionDurability(new Map([['CadrePeer', everywhere]])), tables: new Map(), followed: false
		}, [id]);
		additions.added(NODE);
		expect(read(id)).toMatchObject({ reached: 'local', awaiting: [{ gap: 'never-connected', peerId: NODE }], pursuing: false });

		connected = true;
		held = OURS.slice(0, -1);
		additions.machinesChanged();
		await vi.advanceTimersByTimeAsync(0);
		expect(read(id)).toMatchObject({
			reached: 'local', awaiting: [{ gap: 'catch-up-incomplete', peerId: NODE, cause: 'push-incomplete' }], pursuing: true
		});

		held = OURS;
		additions.machinesChanged();
		await vi.advanceTimersByTimeAsync(0);
		expect(read(id)).toMatchObject({ outcome: 'finished', reached: 'held' });
	});

	it('gives up on a seed nobody applied, seven days after it was last issued, and on no other machine', () => {
		const id = add('seed');
		vi.advanceTimersByTime(SEED_UNUSED_AFTER_MS / 2);
		add('seed');
		vi.advanceTimersByTime(SEED_UNUSED_AFTER_MS / 2);
		additions.rowsRead(unsigned);
		expect(read(id)?.outcome, 'issued again half-way').toBeUndefined();

		vi.advanceTimersByTime(SEED_UNUSED_AFTER_MS / 2);
		additions.rowsRead([{ peerId: NODE, sig: 'its own' }]);
		expect(read(id)?.outcome, 'the machine published its record, though not to this one').toBeUndefined();
		additions.rowsRead(unsigned);
		expect(read(id)).toMatchObject({ outcome: 'expired', reason: 'seed-unused' });

		add('claim');
		vi.advanceTimersByTime(2 * SEED_UNUSED_AFTER_MS);
		additions.rowsRead(unsigned);
		expect(read(id)?.outcome, 'a claimed machine took its seed').toBeUndefined();
	});

	it('starts over for a machine that is added again, however its last record ended', () => {
		const id = add('claim');
		additions.pushed(NODE, WHOLE_PUSH);
		expect(read(id)?.outcome).toBe('finished');

		add('claim');
		expect(read(id)).toMatchObject({ reached: 'local', awaiting: [{ gap: 'never-connected' }] });
		additions.removed(NODE);
		additions.pushed(NODE, WHOLE_PUSH);
		expect(read(id), 'a push that ends after the removal').toMatchObject({ outcome: 'abandoned', reason: 'machine-removed', reached: 'local' });

		add('seed');
		expect(read(id)).toMatchObject({ reached: 'local' });
		expect(read(id)?.outcome).toBeUndefined();
	});
});
