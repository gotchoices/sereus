import debug from 'debug';
import type { BlockDurabilityReachedEvent, WriteDurability } from '@optimystic/db-core';
import type { SqlCommitDurability } from '@serfab/quereus-plugin-sereus';
import type { ActionProgressTracker } from './action-progress.js';
import type { AwaitedBlock } from './action-progress-store.js';
import { isHeldElsewhere } from './commit-durability.js';
import type { ControlCommitHeld } from './control-commit-durability.js';

const log = debug('sereus:cadre:control-write-progress');

/** Commits whose blocks are remembered for {@link ControlWriteProgress.commitHeld}. */
const PENDING_COMMIT_LIMIT = 256;

/** The blocks of one or more commits, by whether another machine of the cadre holds them. */
interface CommittedBlocks {
	readonly held: readonly AwaitedBlock[];
	readonly unheld: readonly AwaitedBlock[];
	/** At least how many more no other machine holds and nothing can follow: unnamed by the report, or torn. */
	readonly untraced: number;
}

/**
 * Counts this node's commits on the control network toward its actions (docs/cadre/action-progress.md
 * → "Settings writes"): each toward the standing `control-writes` record, and toward each action its
 * write was made for, if any. It then settles the blocks as other machines come to hold them. An
 * extension's commits come through here too (`extension-write-progress.ts`).
 *
 * Runs inside the commit. The tracker writes the node-local store and never the control database,
 * so nothing here waits for the write lock the commit holds.
 */
export class ControlWriteProgress {
	/** By transaction id, the blocks of the commits `onCommitFullyHeld` will name. */
	private readonly pending = new Map<string, readonly AwaitedBlock[]>();
	private readonly standingId: string;

	constructor(
		private readonly tracker: ActionProgressTracker,
		/** `controlStorageScope(partyId)`. */
		private readonly scope: string
	) {
		this.standingId = tracker.begin('control-writes', 'control', 'held').id;
	}

	/** A commit reported by the plugin. */
	committed(report: SqlCommitDurability, actionIds: readonly string[] = []): void {
		const blocks = this.count(report.durability.collections.values(), actionIds);
		if (blocks.untraced > 0) {
			log('commit %s: at least %d block(s) cannot be followed', report.transactionId, blocks.untraced);
		}
		if (report.followed && blocks.unheld.length > 0) {
			this.remember(report.transactionId, blocks.unheld);
		}
	}

	/** Collections committed outside any transaction ({@link ControlCommitListeners.onCollectionsCreated}). */
	collectionsCreated(durability: readonly (WriteDurability | undefined)[], actionIds: readonly string[] = []): void {
		if (durability.length > 0) {
			this.count(durability, actionIds);
		}
	}

	/** At least `count` blocks were committed that no report names or will name. */
	unreported(count: number, actionId: string): void {
		for (const id of [actionId, this.standingId]) {
			this.tracker.awaitUntraced(id, count);
		}
	}

	/**
	 * A followed commit is held by its whole cohort. {@link blocksReached} says the same of each of
	 * its blocks, except when that came before the commit's own report did: the plugin remembers
	 * such an early event and answers with this one.
	 */
	commitHeld({ transactionId }: ControlCommitHeld): void {
		const blocks = this.pending.get(transactionId);
		if (blocks) {
			this.pending.delete(transactionId);
			this.tracker.blocksHeld(this.scope, blocks);
		}
	}

	/** Every member of the blocks' cohort holds them, which is more than `held` asks for. */
	blocksReached({ blockIds, rev }: BlockDurabilityReachedEvent): void {
		this.tracker.blocksHeld(this.scope, blockIds.map((blockId) => ({ blockId, rev })));
	}

	private count(answers: Iterable<WriteDurability | undefined>, actionIds: readonly string[]): CommittedBlocks {
		const blocks = committedBlocks(this.scope, answers);
		for (const id of [...actionIds, this.standingId]) {
			this.attribute(id, blocks);
		}
		// A block another machine took at this revision settles an earlier write of it too. After the
		// blocks above are awaited: settling an action's last wait finishes it, and it would then
		// ignore the blocks of this same commit that no other machine holds.
		this.tracker.blocksHeld(this.scope, blocks.held);
		return blocks;
	}

	private attribute(id: string, { unheld, untraced }: CommittedBlocks): void {
		if (!this.tracker.isHeldByItsBlocks(id)) {
			this.tracker.reach(id, 'local');
			return;
		}
		if (unheld.length === 0 && untraced === 0) {
			this.tracker.committedHeld(id);
			return;
		}
		this.tracker.awaitUntraced(id, untraced);
		this.tracker.awaitBlocks(id, unheld);
	}

	private remember(transactionId: string, blocks: readonly AwaitedBlock[]): void {
		this.pending.set(transactionId, blocks);
		if (this.pending.size > PENDING_COMMIT_LIMIT) {
			this.pending.delete(this.pending.keys().next().value!);
		}
	}
}

/**
 * Sorted per collection, not on the commit's overall answer, which is its weakest: a block of a
 * collection that is already held may have no record of missing copies, so nothing would ever
 * announce it and an action awaiting it would wait for good.
 *
 * One collection's blocks can get different answers too (`otherCohorts`), and the answer does not say
 * which block got which. They are then all awaited, though one already held is never announced;
 * asking the other machines settles it (`block-holdings-prober.ts`).
 */
function committedBlocks(scope: string, answers: Iterable<WriteDurability | undefined>): CommittedBlocks {
	const held: AwaitedBlock[] = [];
	const unheld: AwaitedBlock[] = [];
	let untraced = 0;
	for (const answer of answers) {
		const blocks = Object.entries(answer?.blockRevs ?? {}).map(([blockId, rev]) => ({ scope, blockId, rev }));
		if (isHeldElsewhere(answer)) {
			held.push(...blocks);
		} else {
			unheld.push(...blocks);
			// A collection that was written has at least one block, named or not.
			untraced += answer?.torn?.length || (blocks.length === 0 ? 1 : 0);
		}
	}
	return { held, unheld, untraced };
}
