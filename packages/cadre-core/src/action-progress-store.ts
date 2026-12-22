/**
 * Node-local, NON-replicated store of this node's action progress records (`action-progress.ts`):
 * how far each thing an app asked for has got, so an app's "safe to close" answer survives a
 * restart (docs/cadre/action-progress.md → "Storage and retention").
 *
 * Three implementations, split as `bootstrap-peer-store.ts` splits its own:
 *  - {@link MemoryActionProgressStore}: the default, which forgets everything on exit.
 *  - {@link PersistentActionProgressStore}: durable over any `DurableSlot`, on every platform.
 *  - `FileActionProgressStore`: that over a file, behind the Node-only subpath
 *    `@serfab/cadre-core/action-progress-store-file`.
 *
 * Nothing here is trust-bearing: a record says what to tell a person and which blocks to ask about.
 * An invitation's record also holds its token ({@link InvitationToAsk}).
 */
import {
	ACTION_KINDS,
	ACTION_MILESTONES,
	ACTION_OUTCOMES,
	frozenProgress,
	type ActionGap,
	type ActionProgress
} from './action-progress.js';
import { NodeLocalSnapshot, type DurableSlot, type NodeLocalSnapshotSpec } from './node-local-snapshot.js';

/** One block an action waits for another machine of the cadre to hold, at `rev` or later. */
export interface AwaitedBlock {
	/** The storage scope holding the block: `control-<hex>` for the control database, or a strand id. */
	readonly scope: string;
	readonly blockId: string;
	readonly rev: number;
}

/** What an action counts of one extension's write queue. */
export interface ExtensionQueue {
	readonly extensionId: string;
	/** Ids of the transactions the app was told are saved and the party's machines have not all of yet. */
	readonly queued: readonly string[];
	/** How many the queue has given up that the app has not acknowledged. */
	readonly failed: number;
}

/**
 * What asking the machines an invitation names takes. The token is also in the clear in the
 * replicated `FormationInvite` row; it is kept for as long as the record is, and never logged.
 */
export interface InvitationToAsk {
	readonly token: string;
	/** Control peer ids of the machines its bootstrap list names, this one left out. */
	readonly machines: readonly string[];
	/** When the invitation stops being redeemable. Absent: never. */
	readonly expiresAtMs?: number;
}

/** What is kept for one action: what an app reads, and what the tracker needs to carry on after a restart. */
export interface StoredAction {
	readonly progress: ActionProgress;
	/** One entry per block. Empty once the action has ended. */
	readonly awaitedBlocks: readonly AwaitedBlock[];
	/**
	 * Blocks written that no other machine is known to hold and that nothing follows: the commit's
	 * report did not name them (at least this many), the commit abandoned them, or, on
	 * `control-writes` only, there were too many. Above zero, the action is not `held`.
	 */
	readonly untracedBlocks?: number;
	/**
	 * The action also wrote blocks that are still to be listed in `awaitedBlocks`: a founding's strand
	 * is listed once its database is set up, after the control rows are committed. While true, the
	 * action is not `held`.
	 */
	readonly blocksDue?: boolean;
	/**
	 * One entry per extension with something in `queued` or `failed`. On the standing records only. The
	 * ids are how a restarted node says "not sent yet" before the extension, and with it the queue, is
	 * open again. Empty once the action has ended.
	 */
	readonly queues?: readonly ExtensionQueue[];
	/** On `invitation` only. */
	readonly invitation?: InvitationToAsk;
	/** On a `machine-added` begun by a seed only: when to stop waiting for a machine that never applied it. */
	readonly giveUpAtMs?: number;
}

export interface ActionProgressStore {
	/** Party this store is scoped to. */
	readonly partyId: string;
	get(id: string): StoredAction | undefined;
	/** Every record by action id: a copy, decoupled from later writes. */
	all(): ReadonlyMap<string, StoredAction>;
	/**
	 * Keep `action` under its `progress.id`, replacing any earlier record. {@link get} and {@link all}
	 * MUST reflect it when this returns; the promise tracks durability only.
	 */
	put(action: StoredAction): Promise<void>;
	/** Drop the records of `ids`, with {@link put}'s contract. An id with no record is ignored. */
	remove(ids: Iterable<string>): Promise<void>;
}

/** Ephemeral store: a node using it reports every action afresh after a restart. */
export class MemoryActionProgressStore implements ActionProgressStore {
	private readonly actions = new Map<string, StoredAction>();

	constructor(readonly partyId: string) {}

	get(id: string): StoredAction | undefined {
		return this.actions.get(id);
	}

	all(): ReadonlyMap<string, StoredAction> {
		return new Map(this.actions);
	}

	async put(action: StoredAction): Promise<void> {
		this.actions.set(action.progress.id, action);
	}

	async remove(ids: Iterable<string>): Promise<void> {
		for (const id of ids) {
			this.actions.delete(id);
		}
	}
}

const ACTION_PROGRESS_SNAPSHOT: NodeLocalSnapshotSpec<StoredAction> = {
	label: 'action-progress store',
	payloadKey: 'actions',
	unusableEntry: 'drop-entry',
	acceptEntry: (id, entry) => {
		if (!isObject(entry)) return undefined;
		const { progress, awaitedBlocks, untracedBlocks, blocksDue, queues, invitation, giveUpAtMs } = entry;
		if (!isProgress(progress) || progress.id !== id) return undefined;
		// One bad block or queue costs the whole entry: without it the action could read `held` too early.
		if (!Array.isArray(awaitedBlocks) || !awaitedBlocks.every(isAwaitedBlock)) return undefined;
		if (!isOptional(untracedBlocks, isNumber) || !isOptional(blocksDue, isBoolean) || !isOptional(queues, isQueues)) return undefined;
		// Without this an invitation could never be asked about, so it would wait for good.
		if (!isOptional(invitation, isInvitationToAsk) || (progress.kind === 'invitation' && !invitation)) return undefined;
		if (!isOptional(giveUpAtMs, isNumber)) return undefined;
		return {
			progress: frozenProgress(progress),
			awaitedBlocks,
			...(untracedBlocks !== undefined && { untracedBlocks }),
			...(blocksDue !== undefined && { blocksDue }),
			...(queues !== undefined && { queues }),
			...(invitation !== undefined && { invitation }),
			...(giveUpAtMs !== undefined && { giveUpAtMs })
		};
	}
};

/**
 * Durable {@link ActionProgressStore} over an app-supplied {@link DurableSlot}. Load and persist
 * policy is `NodeLocalSnapshot`'s; an unusable record is dropped and the rest are kept.
 */
export class PersistentActionProgressStore implements ActionProgressStore {
	private constructor(private readonly snapshot: NodeLocalSnapshot<StoredAction>) {}

	/** Load (or cold-start) the party's action progress records from `slot`. */
	static async open(slot: DurableSlot, partyId: string): Promise<PersistentActionProgressStore> {
		return new PersistentActionProgressStore(await NodeLocalSnapshot.open(slot, partyId, ACTION_PROGRESS_SNAPSHOT));
	}

	get partyId(): string {
		return this.snapshot.partyId;
	}

	get(id: string): StoredAction | undefined {
		return this.snapshot.get(id);
	}

	all(): ReadonlyMap<string, StoredAction> {
		return this.snapshot.entrySnapshot();
	}

	put(action: StoredAction): Promise<void> {
		return this.snapshot.put(action.progress.id, action);
	}

	remove(ids: Iterable<string>): Promise<void> {
		return this.snapshot.removeAll(ids);
	}
}

function isProgress(value: unknown): value is ActionProgress {
	return isObject(value)
		&& isString(value.id) && isOneOf(ACTION_KINDS, value.kind) && isString(value.subject)
		&& isNumber(value.startedAt) && isNumber(value.updatedAt)
		&& isOptional(value.reached, (reached) => isOneOf(ACTION_MILESTONES, reached))
		&& isOneOf(ACTION_MILESTONES, value.target)
		&& Array.isArray(value.awaiting) && value.awaiting.every(isGap)
		&& typeof value.pursuing === 'boolean'
		&& isOptional(value.outcome, (outcome) => isOneOf(ACTION_OUTCOMES, outcome))
		&& isOptional(value.reason, isString);
}

/** Only that it names a gap: the rest of a gap is shown to a person, not acted on. */
function isGap(value: unknown): value is ActionGap {
	return isObject(value) && isString(value.gap);
}

function isAwaitedBlock(value: unknown): value is AwaitedBlock {
	return isObject(value) && isString(value.scope) && isString(value.blockId) && isNumber(value.rev);
}

function isQueues(value: unknown): value is readonly ExtensionQueue[] {
	return Array.isArray(value) && value.every((queue) => isObject(queue)
		&& isString(queue.extensionId) && Array.isArray(queue.queued) && queue.queued.every(isString) && isNumber(queue.failed));
}

function isInvitationToAsk(value: unknown): value is InvitationToAsk {
	return isObject(value) && isString(value.token)
		&& Array.isArray(value.machines) && value.machines.every(isString) && isOptional(value.expiresAtMs, isNumber);
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}

function isString(value: unknown): value is string {
	return typeof value === 'string';
}

function isBoolean(value: unknown): value is boolean {
	return typeof value === 'boolean';
}

function isNumber(value: unknown): value is number {
	return typeof value === 'number';
}

function isOneOf<T extends string>(allowed: readonly T[], value: unknown): value is T {
	return (allowed as readonly unknown[]).includes(value);
}

function isOptional<T>(value: unknown, accepts: (value: unknown) => value is T): value is T | undefined {
	return value === undefined || accepts(value);
}
