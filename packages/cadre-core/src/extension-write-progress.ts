import type { WriteDurability } from '@optimystic/db-core';
import type { ExtensionConnection, ExtensionOfflineController, QueuedTransactionStatus } from '@serfab/quereus-plugin-sereus';
import { actionId, type ActionProgressTracker } from './action-progress.js';
import type { ControlWriteProgress } from './control-write-progress.js';

type FailedTransaction = Extract<QueuedTransactionStatus, { kind: 'failed' }>;

/** One open extension's write queue, as this run has seen it. */
interface FollowedQueue {
	readonly extensionId: string;
	/** Its `extension-writes` record. */
	readonly recordId: string;
	readonly offline: ExtensionOfflineController;
	/** Not committed yet, by transaction id. One stays until its `committed` or `failed` status, which `entries()` drops it ahead of. */
	readonly queued: Set<string>;
	/** Given up by the queue, and not acknowledged by the app. */
	readonly failed: Set<string>;
}

/**
 * Counts what this device writes to its extensions toward each one's standing `extension-writes`
 * record and toward `control-writes` (docs/cadre/action-progress.md → "Extension writes").
 *
 * A write is counted twice over, by its transaction id: as `queued` from the moment the extension's
 * queue acknowledges it, and by its blocks from the queue's commit of it, which is reported before the
 * transaction leaves the queue. So the records are never `held` in between.
 */
export class ExtensionWriteProgress {
	private readonly queues = new Map<string, FollowedQueue>();

	constructor(
		private readonly tracker: ActionProgressTracker,
		private readonly commits: ControlWriteProgress,
		/** The party's other machines, by control peer id, when this one reaches none of them. Otherwise empty. */
		private readonly machinesOutOfReach: () => readonly string[]
	) {}

	/**
	 * Follow an extension this node has just opened, before anything can write through it. Returns its
	 * queue for the app to use, whose `acknowledge` is reported here: Optimystic announces none.
	 */
	follow(
		extensionId: string,
		{ offline, onCommitDurability, onCommitFullyHeld }: Pick<ExtensionConnection, 'offline' | 'onCommitDurability' | 'onCommitFullyHeld'>
	): ExtensionOfflineController {
		const recordId = this.tracker.begin('extension-writes', extensionId, 'held').id;
		const queue: FollowedQueue = { extensionId, recordId, offline, queued: new Set(), failed: new Set() };
		this.queues.set(extensionId, queue);
		// Never unsubscribed: the listeners live on this connection and end with it.
		onCommitDurability((report) => {
			if (this.isFollowed(queue)) {
				this.commits.committed(report, [recordId]);
			}
		});
		onCommitFullyHeld((held) => this.commits.commitHeld(held));
		offline.onStatus((status) => this.statusChanged(queue, status));
		offline.onQueueState(() => this.report(queue));
		this.resume(queue);
		return reportingAcknowledge(offline, (transactionId) => {
			queue.failed.delete(transactionId);
			this.report(queue);
		});
	}

	/** An empty collection was committed for a table of the extension, outside any transaction. */
	collectionCreated(extensionId: string, durability: WriteDurability | undefined): void {
		this.commits.collectionsCreated([durability], [actionId('extension-writes', extensionId)]);
	}

	/** The extensions with a record that has not ended, whether or not they are open. */
	recorded(): string[] {
		return this.tracker.list({ kind: 'extension-writes' })
			.filter(({ outcome }) => outcome === undefined)
			.map(({ subject }) => subject);
	}

	/** The party withdrew the extension: what it had not sent never will be, and nobody waits for the rest. */
	uninstalled(extensionId: string): void {
		this.queues.delete(extensionId);
		this.tracker.extensionUninstalled(extensionId);
	}

	/** Which of the party's machines this one reaches may have changed. */
	machinesChanged(): void {
		for (const queue of this.queues.values()) {
			this.report(queue);
		}
	}

	/**
	 * Start from what the queue holds now, and account for what an earlier run left queued that it no
	 * longer does: the connect puts the journal back and may send from it before anyone can listen.
	 *
	 * NOTE: a transaction acknowledged so shortly before the process died that its id was never saved in
	 * the record, and then committed within the connect, is counted by nobody. If that is ever seen, have
	 * the connect take the listeners as options, so that they hear it.
	 */
	private resume(queue: FollowedQueue): void {
		for (const { transactionId } of queue.offline.entries()) {
			queue.queued.add(transactionId);
		}
		for (const outcome of queue.offline.outcomes()) {
			if (outcome.kind === 'failed' && !isDiscarded(outcome)) {
				queue.failed.add(outcome.transactionId);
			}
		}
		for (const transactionId of this.tracker.queuedTransactions(queue.recordId, queue.extensionId)) {
			if (!queue.queued.has(transactionId)) {
				this.leftUnseen(queue, queue.offline.status(transactionId));
			}
		}
		this.report(queue);
	}

	/** A transaction left the queue while nothing here listened. `outcome` is what the queue kept of it. */
	private leftUnseen(queue: FollowedQueue, outcome: QueuedTransactionStatus | undefined): void {
		if (outcome?.kind === 'committed') {
			this.commits.committed(outcome, [queue.recordId]);
		} else if (outcome?.kind === 'failed') {
			this.countCommittedPart(queue, outcome);
		} else {
			// Acknowledged, or kept no longer: it may have committed, and nothing says which blocks it wrote.
			this.commits.unreported(1, queue.recordId);
		}
	}

	/** False once the extension is uninstalled. Its queue may still be closing, and what that says must not reach `control-writes`. */
	private isFollowed(queue: FollowedQueue): boolean {
		return this.queues.get(queue.extensionId) === queue;
	}

	private statusChanged(queue: FollowedQueue, status: QueuedTransactionStatus): void {
		if (!this.isFollowed(queue)) {
			return;
		}
		switch (status.kind) {
			case 'queued':
				queue.queued.add(status.transactionId);
				break;
			case 'committed':
				queue.queued.delete(status.transactionId);
				break;
			case 'failed':
				this.countCommittedPart(queue, status);
				queue.queued.delete(status.transactionId);
				if (!isDiscarded(status)) {
					queue.failed.add(status.transactionId);
				}
				break;
			default:
				// `partially-committed` among them: the queue goes on sending the rest, and reports the commit once whole.
				break;
		}
		this.report(queue);
	}

	/** The queue reports no commit for the tables a transaction committed before the rest of it failed. */
	private countCommittedPart(queue: FollowedQueue, { committedTables }: FailedTransaction): void {
		this.commits.unreported(committedTables?.length ?? 0, queue.recordId);
	}

	private report(queue: FollowedQueue): void {
		if (!this.isFollowed(queue)) {
			return;
		}
		const { extensionId, recordId, offline, queued, failed } = queue;
		const { depth, waitingFor } = offline.queueState();
		// `depth` leaves out a journaled transaction that cannot be put back yet, most often because no
		// machine is there to read its table from. Nothing here works on one, and it is no `waitingFor`.
		const sending = depth > 0 && waitingFor !== 'cohort';
		this.tracker.queueChanged(
			[recordId, actionId('control-writes', 'control')],
			{ extensionId, queued: [...queued], failed: failed.size },
			{ sending, unreachable: sending ? [] : this.machinesOutOfReach() }
		);
	}
}

/** The app withdrew it, so it is not waiting to hear that the write was lost. */
function isDiscarded({ reason }: FailedTransaction): boolean {
	return reason === 'discarded';
}

/** `offline`, calling `onAcknowledged` after each `acknowledge`. */
function reportingAcknowledge(offline: ExtensionOfflineController, onAcknowledged: (transactionId: string) => void): ExtensionOfflineController {
	return {
		isEntered: () => offline.isEntered(),
		whenDrained: () => offline.whenDrained(),
		onStatus: (listener) => offline.onStatus(listener),
		onQueueState: (listener) => offline.onQueueState(listener),
		queueState: () => offline.queueState(),
		entries: () => offline.entries(),
		status: (transactionId) => offline.status(transactionId),
		discard: (transactionId) => offline.discard(transactionId),
		outcomes: () => offline.outcomes(),
		acknowledge: (transactionId) => {
			offline.acknowledge(transactionId);
			onAcknowledged(transactionId);
		}
	};
}
