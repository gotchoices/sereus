import debug from 'debug';
import type { WriteDurability } from '@optimystic/db-core';
import type { IRawStorage } from '@optimystic/db-p2p';
import { actionId, type ActionProgressTracker } from './action-progress.js';
import { listCommittedBlocks } from './block-holdings-prober.js';
import type { BlockAtRev } from './block-holdings-protocol.js';
import { isConfirmedBy, isHeldElsewhere } from './commit-durability.js';
import type { StrandCommitDurability } from './strand-commit-durability.js';

const log = debug('sereus:cadre:strand-founding-progress');

const STRAND_REMOVED = 'strand-removed';
const BLOCKS_UNLISTED = 'blocks-unlisted';

/** Collections remembered per strand until its blocks are listed. One forgotten costs an ask, no more. */
const EARLY_ANSWER_LIMIT = 256;

export interface StrandFoundingProgressOptions {
	readonly tracker: ActionProgressTracker;
	/** This machine's raw block storage for the strand, if it is open. */
	storageOf(strandId: string): Pick<IRawStorage, 'getMetadata' | 'listBlockIds'> | undefined;
	/** The party's other machines in the strand, by strand peer id. */
	ownMachines(strandId: string): Promise<readonly string[]>;
}

/**
 * Follows each strand this machine founds until another machine of the party holds all of it
 * (docs/cadre/action-progress.md → "Founding a strand"). The control rows are attributed to the action
 * by their commit (`control-write-progress.ts`). The strand's own blocks are listed from this
 * machine's storage once its founding bootstrap has run, because nothing scopes a strand commit to
 * an action.
 */
export class StrandFoundingProgress {
	/** By strand, what its commits wrote and another member held before its blocks were listed. */
	private readonly early = new Map<string, WriteDurability[]>();

	constructor(private readonly options: StrandFoundingProgressOptions) {}

	/** The founding is about to write its control rows, so any earlier strand of this id is gone. */
	begin(strandId: string): void {
		this.options.tracker.begin('strand-founding', strandId, 'held', { startOver: true, blocksDue: true });
	}

	/** The control rows were refused, or another machine of the party founded the strand first. */
	withdraw(strandId: string): void {
		this.options.tracker.withdraw(foundingId(strandId));
	}

	/** The control rows are stored, written now or by a call that was interrupted. Returns the action's id. */
	published(strandId: string): string {
		const { tracker } = this.options;
		const removed = tracker.get(foundingId(strandId))?.reason === STRAND_REMOVED;
		const { id } = tracker.begin('strand-founding', strandId, 'held', { startOver: removed, blocksDue: true });
		this.countStoredRows(id);
		return id;
	}

	/**
	 * The founder bootstrap has run, so every block of the strand as founded is in this machine's
	 * storage. Never rejects: a listing that fails leaves the blocks due, for the next launch to list.
	 */
	async bootstrapped(strandId: string): Promise<void> {
		const { tracker } = this.options;
		const id = foundingId(strandId);
		if (!tracker.blocksDue(id)) {
			return;
		}
		this.countStoredRows(id);
		try {
			const storage = this.options.storageOf(strandId);
			const blocks = storage && await listCommittedBlocks(storage);
			// A machine that stores none of the strand's blocks lists nothing, which does not say they are held.
			if (!blocks || blocks.length === 0) {
				this.early.delete(strandId);
				tracker.untrack(id, BLOCKS_UNLISTED);
				return;
			}
			tracker.awaitLastBlocks(id, blocks.map((block) => ({ scope: strandId, ...block })));
		} catch (error) {
			log('listing the blocks of strand %s failed; its next launch lists them: %o', strandId, error);
			return;
		}
		const early = this.early.get(strandId);
		this.early.delete(strandId);
		if (early) {
			void this.settle(strandId, early);
		}
	}

	/** Whether the founding still waits for {@link bootstrapped}. */
	blocksDue(strandId: string): boolean {
		return this.options.tracker.blocksDue(foundingId(strandId));
	}

	/** A commit on the strand, the founding's own or a later one. Runs inside the commit, so it only starts the settling. */
	committed({ strandId, report }: StrandCommitDurability): void {
		const progress = this.options.tracker.get(foundingId(strandId));
		if (!progress || progress.outcome !== undefined) {
			return;
		}
		const held = [...report.durability.collections.values()]
			.filter((answer): answer is WriteDurability => isHeldElsewhere(answer));
		if (held.length === 0) {
			return;
		}
		if (this.blocksDue(strandId)) {
			this.early.set(strandId, [...this.early.get(strandId) ?? [], ...held].slice(-EARLY_ANSWER_LIMIT));
		} else {
			void this.settle(strandId, held);
		}
	}

	/** The strands whose founding is stored and still followed. */
	followed(): string[] {
		return this.options.tracker.list({ kind: 'strand-founding', unfinished: true })
			.filter(({ reached }) => reached !== undefined)
			.map(({ subject }) => subject);
	}

	/** The party no longer has the strand. */
	removed(strandId: string): void {
		this.early.delete(strandId);
		this.options.tracker.abandon(foundingId(strandId), STRAND_REMOVED);
	}

	/**
	 * Count the control rows of a founding whose commit was never counted: an earlier run stored them and
	 * stopped before saving that, or kept no record. Nothing says which blocks they are.
	 */
	private countStoredRows(id: string): void {
		if (this.options.tracker.get(id)?.reached === undefined) {
			this.options.tracker.awaitUntraced(id, 1);
		}
	}

	/**
	 * Settle what the party's own machines confirmed. A holder of another party does not count, and is left to the asking.
	 *
	 * NOTE: reads the machine rows once per held commit until the founding ends. If a busy strand that only
	 * another party's machines hold shows that as load, first drop the answers that name no awaited block.
	 */
	private async settle(strandId: string, answers: readonly WriteDurability[]): Promise<void> {
		try {
			const own = await this.options.ownMachines(strandId);
			this.options.tracker.blocksHeld(strandId, answers.filter((answer) => isHeldByOneOf(own, answer)).flatMap(blocksOf));
		} catch (error) {
			log('the party\'s machines in strand %s could not be read; they are asked instead: %o', strandId, error);
		}
	}
}

function foundingId(strandId: string): string {
	return actionId('strand-founding', strandId);
}

/** The report does not say which cohort took which block, so every one of them must include such a machine. */
function isHeldByOneOf(peerIds: readonly string[], answer: WriteDurability): boolean {
	return [answer, ...answer.otherCohorts ?? []].every((cohort) => peerIds.some((peerId) => isConfirmedBy(cohort, peerId)));
}

function blocksOf({ blockRevs }: WriteDurability): BlockAtRev[] {
	return Object.entries(blockRevs ?? {}).map(([blockId, rev]) => ({ blockId, rev }));
}
