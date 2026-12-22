import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActionProgressTracker } from '../src/action-progress.js';
import { MemoryActionProgressStore } from '../src/action-progress-store.js';
import { BlockHoldingsProber, HOLDINGS_ASK_FIRST_MS, type ScopeMachines } from '../src/block-holdings-prober.js';
import type { BlockHoldingsAnswer, BlockHoldingsRequest } from '../src/block-holdings-protocol.js';
import { controlStorageScope } from '../src/storage-scope.js';

/** docs/cadre/action-progress.md → "Checking with the other machines". */

const CONTROL = controlStorageScope('party');
const STRAND = 'strand-1';

/** A device whose control store holds `kept` at revision 1 and the deletion of `deleted`. */
function storageOf(kept: readonly string[], deleted: readonly string[]) {
	return {
		getMetadata: async (blockId: string) => ({ ranges: [], latest: { rev: 1, actionId: blockId } }),
		getTransaction: async (_blockId: string, actionId: string) => ({ delete: deleted.includes(actionId) }),
		listBlockIds: async function* () { yield* [...kept, ...deleted]; }
	};
}

describe('BlockHoldingsProber', () => {
	let tracker: ActionProgressTracker;
	let machines: ScopeMachines;
	let answer: (request: BlockHoldingsRequest) => BlockHoldingsAnswer;
	let asked: string[][];
	let prober: BlockHoldingsProber;

	beforeEach(() => {
		vi.useFakeTimers();
		tracker = new ActionProgressTracker(new MemoryActionProgressStore('party'), () => {});
		machines = { ask: ['peer-1'], offline: [] };
		asked = [];
		prober = new BlockHoldingsProber({
			tracker,
			controlScope: CONTROL,
			storageOf: () => storageOf(['kept-1', 'kept-2'], ['deleted']),
			machinesFor: async () => machines,
			ask: async (_peerId, request) => {
				asked.push(request.blocks.map(({ blockId }) => blockId));
				return answer(request);
			}
		});
	});

	afterEach(() => {
		prober.stop();
		vi.useRealTimers();
	});

	const holding = (...held: string[]) => (): BlockHoldingsAnswer => ({ status: 'answered', held });

	it('returns control-writes to held after a commit that named no block, once the whole control store is held', async () => {
		const id = tracker.begin('control-writes', 'control', 'held').id;
		tracker.awaitBlocks(id, [{ scope: CONTROL, blockId: 'kept-1', rev: 1 }]);
		tracker.awaitUntraced(id, 1);
		answer = holding('kept-1');
		prober.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(asked).toEqual([['kept-1'], ['kept-1', 'kept-2', 'deleted']]);
		expect(tracker.get(id)).toMatchObject({ reached: 'local', reason: 'blocks-unnamed', pursuing: true });

		// A commit made while the machine is being asked is in no listing it was asked about.
		answer = () => {
			tracker.awaitUntraced(id, 1);
			answer = holding('kept-1', 'kept-2');
			return answer({ scope: CONTROL, blocks: [] });
		};
		await vi.advanceTimersByTimeAsync(HOLDINGS_ASK_FIRST_MS);
		expect(tracker.get(id)).toMatchObject({ reached: 'local', awaiting: [{ gap: 'blocks-unheld', count: 1 }] });

		await vi.advanceTimersByTimeAsync(2 * HOLDINGS_ASK_FIRST_MS);
		expect(tracker.get(id)).toMatchObject({ reached: 'held', awaiting: [], pursuing: false });
		expect(tracker.get(id)?.reason).toBeUndefined();
		const rounds = asked.length;
		await vi.advanceTimersByTimeAsync(100 * HOLDINGS_ASK_FIRST_MS);
		expect(asked).toHaveLength(rounds);
	});

	it('names the machines only while none can be reached, and asks early once one comes online', async () => {
		const id = tracker.begin('strand-founding', STRAND, 'held').id;
		prober.start();
		tracker.awaitBlocks(id, [{ scope: STRAND, blockId: 'x', rev: 1 }]);
		machines = { ask: ['peer-1'], offline: ['peer-2'] };
		answer = () => ({ status: 'unreachable', held: [] });
		await vi.advanceTimersByTimeAsync(HOLDINGS_ASK_FIRST_MS);
		expect(tracker.get(id)).toMatchObject({
			awaiting: [
				{ gap: 'blocks-unheld', count: 1 },
				{ gap: 'machine-unreachable', peerId: 'peer-2' }, { gap: 'machine-unreachable', peerId: 'peer-1' }
			],
			pursuing: true
		});

		// Rounds at 5, 15, 35 and 75 s, so the next would be at 155 s.
		await vi.advanceTimersByTimeAsync(70_000);
		expect(asked).toHaveLength(4);
		answer = () => ({ status: 'unavailable', held: [] });
		prober.machinesOnline(['peer-1']);
		await vi.advanceTimersByTimeAsync(HOLDINGS_ASK_FIRST_MS);
		expect(asked).toHaveLength(5);
		expect(tracker.get(id)?.awaiting).toEqual([{ gap: 'blocks-unheld', count: 1 }]);

		answer = holding('x');
		await vi.advanceTimersByTimeAsync(2 * HOLDINGS_ASK_FIRST_MS);
		expect(tracker.get(id)).toMatchObject({ reached: 'held', outcome: 'finished' });
	});
});
