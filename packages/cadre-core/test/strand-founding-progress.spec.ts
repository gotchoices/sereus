import { expect, it, vi } from 'vitest';
import { transactionDurability, type WriteDurability } from '@optimystic/db-core';
import type { IRawStorage } from '@optimystic/db-p2p';
import { ActionProgressTracker } from '../src/action-progress.js';
import { MemoryActionProgressStore } from '../src/action-progress-store.js';
import { StrandFoundingProgress } from '../src/strand-founding-progress.js';
import type { StrandCommitDurability } from '../src/strand-commit-durability.js';

const STRAND = 'strand';
const SELF = 'self';
const OWN = 'own-machine';
const OTHER_PARTY = 'other-party-machine';

/** This machine's store of a strand founded as the blocks `a` and `b`. */
const storage = {
	async *listBlockIds() { yield* ['a', 'b']; },
	getMetadata: async () => ({ latest: { rev: 1, actionId: 'found' } })
} as unknown as Pick<IRawStorage, 'getMetadata' | 'listBlockIds'>;

/** A commit held by a majority of this machine and `others`, `unconfirmed` being the one that did not answer. */
function commit(blockId: string, others: string[], unconfirmed: string[] = []): StrandCommitDurability {
	const cohortPeerIds = [SELF, ...others];
	const answer: WriteDurability = {
		quorum: unconfirmed.length > 0 ? 'majority' : 'full',
		confirmed: cohortPeerIds.length - unconfirmed.length, cohort: cohortPeerIds.length,
		cohortPeerIds, unconfirmed, blockRevs: { [blockId]: 1 }
	};
	return {
		strandId: STRAND, transactionId: blockId, heldElsewhere: true, followed: false,
		report: { transactionId: blockId, durability: transactionDurability(new Map([['c', answer]])), tables: new Map(), followed: false }
	};
}

/** docs/cadre/action-progress.md → "Founding a strand": `held` counts only the party's own machines. */
it('settles a founding by commits one of the party\'s own machines confirmed, before or after the listing, and by no other', async () => {
	const tracker = new ActionProgressTracker(new MemoryActionProgressStore('party'), () => {});
	const ownMachines = vi.fn(async () => [OWN]);
	const foundings = new StrandFoundingProgress({ tracker, storageOf: () => storage, ownMachines });
	foundings.begin(STRAND);
	const id = foundings.published(STRAND);
	tracker.untracedHeld(tracker.untracedBlocks()); // the control rows

	foundings.committed(commit('a', [OWN, OTHER_PARTY]));
	await foundings.bootstrapped(STRAND);
	await vi.waitFor(() => expect(tracker.get(id)?.awaiting).toEqual([{ gap: 'blocks-unheld', count: 1 }]));

	foundings.committed(commit('b', [OTHER_PARTY]));
	foundings.committed(commit('b', [OWN, OTHER_PARTY], [OWN]));
	expect(ownMachines).toHaveBeenCalledTimes(3);
	await new Promise((resolve) => setTimeout(resolve));
	expect(tracker.get(id)).toMatchObject({ reached: 'local', awaiting: [{ gap: 'blocks-unheld', count: 1 }] });

	foundings.committed(commit('b', [OWN]));
	await vi.waitFor(() => expect(tracker.get(id)).toMatchObject({ reached: 'held', outcome: 'finished' }));
});
