import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	ActionNotReachedError,
	ActionProgressTracker,
	ENDED_ACTION_RETENTION_MS,
	MAX_AWAITED_BLOCKS,
	MAX_AWAITED_BLOCKS_PER_ACTION,
	MAX_ENDED_ACTIONS,
	type ActionProgress
} from '../src/action-progress.js';
import { MemoryActionProgressStore, PersistentActionProgressStore, type AwaitedBlock } from '../src/action-progress-store.js';
import type { DurableSlot } from '../src/node-local-snapshot.js';

const PARTY = 'party-alpha';
const SCOPE = 'control-abc';

function block(blockId: string, rev: number, scope = SCOPE): AwaitedBlock {
	return { scope, blockId, rev };
}

function blocks(count: number, prefix = 'b'): AwaitedBlock[] {
	return Array.from({ length: count }, (_, index) => block(`${prefix}${index}`, 1));
}

function newTracker(store = new MemoryActionProgressStore(PARTY)) {
	const events: ActionProgress[] = [];
	return { store, events, tracker: new ActionProgressTracker(store, (progress) => events.push(progress)) };
}

describe('ActionProgressTracker', () => {
	beforeEach(() => { vi.useFakeTimers({ now: 1_000_000 }); });
	afterEach(() => { vi.useRealTimers(); });

	it('settles a held block for every action awaiting it at that revision or lower, in its own scope only', () => {
		const { tracker } = newTracker();
		const low = tracker.begin('strand-founding', 'low', 'held').id;
		const high = tracker.begin('strand-founding', 'high', 'held').id;
		const elsewhere = tracker.begin('strand-founding', 'elsewhere', 'held').id;
		tracker.awaitBlocks(low, [block('x', 3)]);
		tracker.awaitBlocks(high, [block('x', 3), block('x', 5), block('y', 1)]);
		tracker.awaitBlocks(elsewhere, [block('x', 1, 'strand-1')]);
		expect(tracker.get(high)).toMatchObject({ reached: 'local', awaiting: [{ gap: 'blocks-unheld', count: 2 }] });

		tracker.blocksHeld(SCOPE, [{ blockId: 'x', rev: 4 }, { blockId: 'y', rev: 1 }]);

		expect(tracker.get(low)).toMatchObject({ reached: 'held', outcome: 'finished', awaiting: [], pursuing: false });
		expect(tracker.get(high)).toMatchObject({ reached: 'local', awaiting: [{ gap: 'blocks-unheld', count: 1 }] });
		expect(tracker.get(elsewhere)).toMatchObject({ reached: 'local', awaiting: [{ gap: 'blocks-unheld', count: 1 }] });

		tracker.blocksHeld(SCOPE, [{ blockId: 'x', rev: 5 }]);
		expect(tracker.get(high)).toMatchObject({ reached: 'held', outcome: 'finished' });
	});

	it('is not held while blocks are still to be named, whatever becomes of those already named', () => {
		const { tracker } = newTracker();
		const id = tracker.begin('strand-founding', 's', 'held', { blocksDue: true }).id;
		tracker.awaitBlocks(id, [block('control-row', 1)]);

		tracker.blocksHeld(SCOPE, [{ blockId: 'control-row', rev: 1 }]);
		expect(tracker.get(id)).toMatchObject({ reached: 'local', awaiting: [{ gap: 'blocks-unheld', count: 1 }], pursuing: true });

		tracker.awaitLastBlocks(id, [block('header', 1, 's')]);
		tracker.blocksHeld('s', [{ blockId: 'header', rev: 1 }]);
		expect(tracker.get(id)).toMatchObject({ reached: 'held', outcome: 'finished', awaiting: [] });
	});

	it('keeps an action with a milestone past held going, with the gaps that are not about its blocks', () => {
		const { tracker } = newTracker();
		const id = tracker.begin('invitation', 'tag', 'answerable').id;
		tracker.awaitBlocks(id, [block('x', 1)]);
		tracker.setAwaiting(id, [{ gap: 'machine-unreachable', peerId: 'peer-1' }], true);
		expect(tracker.get(id)?.awaiting).toEqual([
			{ gap: 'blocks-unheld', count: 1 }, { gap: 'machine-unreachable', peerId: 'peer-1' }
		]);

		tracker.blocksHeld(SCOPE, [{ blockId: 'x', rev: 1 }]);
		expect(tracker.get(id)).toMatchObject({
			reached: 'held', awaiting: [{ gap: 'machine-unreachable', peerId: 'peer-1' }], pursuing: true
		});
		expect(tracker.get(id)?.outcome).toBeUndefined();
	});

	it('stops following an action past either cap, and never reports it held', () => {
		const { tracker, store } = newTracker();
		const own = tracker.begin('strand-founding', 'own-cap', 'held').id;
		tracker.awaitBlocks(own, blocks(MAX_AWAITED_BLOCKS_PER_ACTION));
		expect(tracker.get(own)?.outcome).toBeUndefined();
		tracker.awaitBlocks(own, [block('one-more', 1)]);
		tracker.blocksHeld(SCOPE, [...blocks(MAX_AWAITED_BLOCKS_PER_ACTION), block('one-more', 1)]);
		expect(tracker.get(own)).toMatchObject({ reached: 'local', outcome: 'untracked', reason: 'too-many-blocks', pursuing: false });
		expect(store.get(own)?.awaitedBlocks).toEqual([]);

		for (let index = 0; index < MAX_AWAITED_BLOCKS / MAX_AWAITED_BLOCKS_PER_ACTION; index++) {
			const id = tracker.begin('strand-founding', `full-${index}`, 'held').id;
			tracker.awaitBlocks(id, blocks(MAX_AWAITED_BLOCKS_PER_ACTION));
			expect(tracker.get(id)?.outcome).toBeUndefined();
		}
		const last = tracker.begin('strand-founding', 'store-cap', 'held').id;
		tracker.awaitBlocks(last, [block('x', 1)]);
		expect(tracker.get(last)?.outcome).toBe('untracked');
	});

	it('moves control-writes back to local for a new unheld write, and keeps it there past the cap', async () => {
		const { tracker, events } = newTracker();
		const id = tracker.begin('control-writes', 'control', 'held').id;
		tracker.awaitBlocks(id, [block('x', 1)]);
		tracker.blocksHeld(SCOPE, [{ blockId: 'x', rev: 1 }]);
		expect(tracker.get(id)).toMatchObject({ reached: 'held', awaiting: [] });

		tracker.awaitBlocks(id, [block('x', 2)]);
		// A write that committed held says nothing about the one still waiting.
		tracker.reach(id, 'local');
		expect(tracker.get(id)).toMatchObject({ reached: 'local', awaiting: [{ gap: 'blocks-unheld', count: 1 }] });
		await vi.advanceTimersByTimeAsync(0);
		expect(events.map(({ reached }) => reached)).toEqual(['held', 'local', 'held', 'local']);

		tracker.awaitBlocks(id, blocks(MAX_AWAITED_BLOCKS_PER_ACTION));
		tracker.awaitBlocks(id, [block('later', 1)]);
		tracker.blocksHeld(SCOPE, [block('later', 1)]);
		tracker.dismiss(id);
		expect(tracker.get(id)).toMatchObject({ reached: 'local', reason: 'too-many-blocks' });

		tracker.reach(id, 'held');
		expect(tracker.get(id)).toMatchObject({ reached: 'held', awaiting: [] });
		expect(tracker.get(id)?.reason).toBeUndefined();
		expect(tracker.get(id)?.outcome).toBeUndefined();
	});

	it('leaves control-writes held when a gap about its blocks is named after the last one settled', () => {
		const { tracker } = newTracker();
		const id = tracker.begin('control-writes', 'control', 'held').id;
		tracker.awaitBlocks(id, [block('x', 1)]);
		tracker.setAwaiting(id, [{ gap: 'machine-unreachable', peerId: 'peer-1' }], true);
		expect(tracker.get(id)?.reached).toBe('local');
		tracker.blocksHeld(SCOPE, [block('x', 1)]);
		tracker.setAwaiting(id, [{ gap: 'machine-unreachable', peerId: 'peer-1' }], true);
		expect(tracker.get(id)).toMatchObject({ reached: 'held', awaiting: [], pursuing: false });
	});

	it('keeps a change an awaited-blocks listener makes while held blocks are being settled', () => {
		const { tracker } = newTracker();
		const first = tracker.begin('strand-founding', 'first', 'held').id;
		const second = tracker.begin('strand-founding', 'second', 'held').id;
		tracker.awaitBlocks(first, [block('x', 1)]);
		tracker.awaitBlocks(second, [block('x', 1), block('y', 1)]);
		let calls = 0;
		tracker.onAwaitedBlocks(() => {
			// The first call is the subscription's own; the second comes from settling `first`.
			if (++calls === 2) {
				tracker.awaitBlocks(second, [block('z', 1)]);
			}
		});

		tracker.blocksHeld(SCOPE, [block('x', 1)]);

		expect(tracker.get(second)).toMatchObject({ reached: 'local', awaiting: [{ gap: 'blocks-unheld', count: 2 }] });
	});

	it('answers a wait when the milestone is reached, and rejects on an end short of it, on the budget and on close', async () => {
		const { tracker } = newTracker();
		const id = tracker.begin('strand-founding', 's', 'held').id;
		const reached = tracker.whenReaches(id, 'held', { budgetMs: 1_000 });
		tracker.reach(id, 'held');
		await expect(reached).resolves.toMatchObject({ reached: 'held' });
		await expect(tracker.whenReaches(id, 'local', { budgetMs: 1_000 })).resolves.toMatchObject({ reached: 'held' });
		await expect(tracker.whenReaches(id, 'answerable', { budgetMs: 1_000 })).rejects.toThrow(ActionNotReachedError);
		await expect(tracker.whenReaches('strand-founding:none', 'held', { budgetMs: 1_000 })).rejects.toThrow('no record');

		const ending = tracker.begin('strand-founding', 'ending', 'held').id;
		const ended = expect(tracker.whenReaches(ending, 'held', { budgetMs: 1_000 }))
			.rejects.toMatchObject({ progress: { outcome: 'abandoned', reason: 'strand-removed' } });
		tracker.abandon(ending, 'strand-removed');
		await ended;

		const slow = tracker.begin('strand-founding', 'slow', 'held').id;
		tracker.awaitBlocks(slow, [block('x', 1)]);
		const outOfBudget = expect(tracker.whenReaches(slow, 'held', { budgetMs: 1_000 }))
			.rejects.toMatchObject({ budgetMs: 1_000, progress: { awaiting: [{ gap: 'blocks-unheld', count: 1 }] } });
		const unbounded = expect(tracker.whenReaches(slow, 'held', { budgetMs: Infinity })).rejects.toThrow(ActionNotReachedError);
		await vi.advanceTimersByTimeAsync(1_000);
		await outOfBudget;
		tracker.close();
		await unbounded;
	});

	it('drops only ended actions, by age at start and by number when one ends', async () => {
		const { tracker, store } = newTracker();
		const waiting = tracker.begin('strand-founding', 'waiting', 'held').id;
		const old = tracker.begin('strand-founding', 'old', 'held').id;
		tracker.reach(old, 'held');
		await vi.advanceTimersByTimeAsync(ENDED_ACTION_RETENTION_MS + 1);
		const restarted = newTracker(store).tracker;
		expect(restarted.list().map(({ id }) => id)).toEqual([waiting]);
		expect(restarted.get(waiting)?.pursuing).toBe(false);

		for (let index = 0; index <= MAX_ENDED_ACTIONS; index++) {
			vi.advanceTimersByTime(1);
			restarted.finish(restarted.begin('strand-founding', `n${index}`, 'held').id);
		}
		expect(restarted.list({ unfinished: false })).toHaveLength(MAX_ENDED_ACTIONS);
		expect(restarted.get('strand-founding:n0')).toBeUndefined();
		expect(restarted.list({ unfinished: true }).map(({ id }) => id)).toEqual([waiting]);
	});
});

describe('PersistentActionProgressStore', () => {
	it('keeps an action and its awaited blocks across a reopen, and drops an unusable entry alone', async () => {
		let text: string | undefined;
		const slot: DurableSlot = { load: async () => text, save: async (next) => { text = next; } };
		const first = newTracker(new MemoryActionProgressStore(PARTY));
		const store = await PersistentActionProgressStore.open(slot, PARTY);
		const id = first.tracker.begin('strand-founding', 's', 'held').id;
		first.tracker.awaitBlocks(id, [block('x', 3)]);
		await store.put(first.store.get(id)!);

		const envelope = JSON.parse(text!) as { actions: Record<string, { awaitedBlocks: unknown[] }> };
		envelope.actions['strand-founding:junk'] = { ...envelope.actions[id], awaitedBlocks: [{ blockId: 'x' }] };
		text = JSON.stringify(envelope);

		const reopened = await PersistentActionProgressStore.open(slot, PARTY);
		expect([...reopened.all().keys()]).toEqual([id]);
		expect(reopened.get(id)).toEqual(first.store.get(id));
		await reopened.remove([id]);
		expect((await PersistentActionProgressStore.open(slot, PARTY)).all().size).toBe(0);
	});
});
