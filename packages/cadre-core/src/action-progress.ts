/**
 * Action progress: how far each thing an app asked this node to do has got, as one stored record
 * per action. The model, the kinds and what each milestone promises are in
 * docs/cadre/action-progress.md; this module is the types an app reads and the tracker the
 * node's own code feeds. `action-progress-store.ts` is where the records are kept.
 */
import debug from 'debug';
import { canonicalJson } from './canonical-json.js';
import { isControlStorageScope } from './storage-scope.js';
import { defaultTimeoutScheduler } from './timeout-scheduler.js';
import type { ActionProgressStore, AwaitedBlock, ExtensionQueue, InvitationToAsk, StoredAction } from './action-progress-store.js';
import type { CatchUpShortfall, FormationReadinessGap } from './types.js';

const log = debug('sereus:cadre:action-progress');

export const ACTION_KINDS = ['strand-founding', 'invitation', 'machine-added', 'control-writes', 'extension-writes'] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

/**
 * In the order they are reached. `local`: committed on this device. `held`: every block the
 * action wrote is held by at least one other machine of this party's cadre; another party's
 * machine does not count. On `machine-added` it means instead that the new machine holds the control
 * database. `answerable`: the cadre can carry on without this device.
 */
export const ACTION_MILESTONES = ['local', 'held', 'answerable'] as const;
export type ActionMilestone = (typeof ACTION_MILESTONES)[number];

/** Why the next milestone is not reached yet. */
export type ActionGap =
	/** Blocks no other cadre machine is known to hold: at least `count` of them. */
	| { readonly gap: 'blocks-unheld'; readonly count: number }
	/** The cadre has no other machine to hold anything. On an `invitation`: it names no other machine to answer the guest. */
	| { readonly gap: 'no-other-machine' }
	| { readonly gap: 'machine-unreachable'; readonly peerId: string }
	/** What the machine `peerId`, which an invitation names, lacks before it could answer the guest. */
	| { readonly gap: FormationReadinessGap; readonly peerId: string }
	/** The machine being added has not connected to this one since it was added. */
	| { readonly gap: 'never-connected'; readonly peerId: string }
	/** It has connected, and is not known to hold the control database: what this machine's last push to it lacked. */
	| { readonly gap: 'catch-up-incomplete'; readonly peerId: string; readonly cause: CatchUpShortfall }
	/** Transactions saved in the extension's write queue on this device and not yet committed to the cadre's machines. */
	| { readonly gap: 'queued'; readonly count: number; readonly extensionId: string }
	/** Transactions the extension's write queue gave up. They will never be held; the app clears each with `offline.acknowledge`. */
	| { readonly gap: 'write-failed'; readonly count: number; readonly extensionId: string };

export const ACTION_OUTCOMES = ['finished', 'expired', 'abandoned', 'untracked'] as const;
/** How an action ended. `untracked`: the record could no longer follow it, so it says nothing about `held`. */
export type ActionOutcome = (typeof ACTION_OUTCOMES)[number];

/** One action's progress. Frozen, and replaced rather than changed, so a value held never moves under its reader. */
export interface ActionProgress {
	/** {@link actionId} of the kind and subject, so re-running an action reaches the same record. */
	readonly id: string;
	readonly kind: ActionKind;
	/** The strand id, the invitation's tag, the added machine's peer id, the extension id, or `'control'`. */
	readonly subject: string;
	readonly startedAt: number;
	readonly updatedAt: number;
	/**
	 * The highest milestone reached; undefined before `local`. Never moves backwards, except on
	 * `control-writes` and `extension-writes`, where a new write no other machine holds returns it to `local`.
	 */
	readonly reached?: ActionMilestone;
	readonly target: ActionMilestone;
	/** What the next milestone lacks. Empty once `reached` is `target`. An action that ended short of it keeps its last gaps. */
	readonly awaiting: readonly ActionGap[];
	/** Something is working toward the next milestone now. False: nothing changes until a named gap clears. */
	readonly pursuing: boolean;
	/** Set once the action has ended. Never set on `control-writes`. */
	readonly outcome?: ActionOutcome;
	readonly reason?: string;
}

/** Which records `CadreNode.listActionProgress` returns; every field given must match. */
export interface ActionProgressFilter {
	readonly kind?: ActionKind;
	/** True: only actions still short of their target that have not ended. False: only the others. */
	readonly unfinished?: boolean;
}

/** Whether `filter` selects `progress`, as `CadreNode.listActionProgress` applies it: for a reader holding records of its own. */
export function matchesActionFilter(progress: ActionProgress, { kind, unfinished }: ActionProgressFilter = {}): boolean {
	return (kind === undefined || progress.kind === kind)
		&& (unfinished === undefined || isUnfinished(progress) === unfinished);
}

/** The id of the action of `kind` on `subject`. `control-writes` is one record, so its subject is not in its id. */
export function actionId(kind: ActionKind, subject: string): string {
	return kind === 'control-writes' ? kind : `${kind}:${subject}`;
}

/**
 * A wait ended with its milestone unreached: the budget ran out, the action ended short of it, or
 * the node stopped. `progress` is the record as it stood, so an app can say which gaps remained.
 */
export class ActionNotReachedError extends Error {
	constructor(readonly progress: ActionProgress, readonly budgetMs: number) {
		super(describeNotReached(progress, budgetMs));
		this.name = 'ActionNotReachedError';
	}
}

function describeNotReached({ id, reached, awaiting, outcome, reason }: ActionProgress, budgetMs: number): string {
	const at = reached ?? 'no milestone';
	if (outcome !== undefined) {
		return `Action ${id} ended as ${outcome}${reason === undefined ? '' : ` (${reason})`}, having reached ${at}`;
	}
	const gaps = awaiting.map((gap) => canonicalJson(gap)).join(', ');
	return `Action ${id} had reached ${at} when the wait for it ended (budget ${budgetMs}ms); awaiting: ${gaps || 'nothing named'}`;
}

/** The most blocks one action may await. */
export const MAX_AWAITED_BLOCKS_PER_ACTION = 4_096;
/** The most blocks all of a node's actions may await together. */
export const MAX_AWAITED_BLOCKS = 16_384;
/** How long an ended action's record is kept. A finished invitation's is kept until the invitation expires, if that is later. */
export const ENDED_ACTION_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
/** The most ended actions kept, oldest dropped first. */
export const MAX_ENDED_ACTIONS = 256;
const TOO_MANY_BLOCKS = 'too-many-blocks';
const BLOCKS_UNNAMED = 'blocks-unnamed';

/** The longest delay a timer takes; a longer one, `Infinity` included, would fire at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** What a transition changes. A field named with `undefined` is cleared; one left out is kept. */
interface ActionChanges {
	readonly progress?: Partial<Pick<ActionProgress, 'reached' | 'awaiting' | 'pursuing' | 'outcome' | 'reason'>>;
	readonly awaitedBlocks?: readonly AwaitedBlock[];
	readonly untracedBlocks?: number;
	readonly blocksDue?: boolean;
	readonly queues?: readonly ExtensionQueue[];
	readonly invitation?: InvitationToAsk;
	readonly giveUpAtMs?: number;
}

/** How {@link ActionProgressTracker.begin} starts an action. */
export interface BeginOptions {
	/** Replace a record of the same id that has ended: this subject is a new one. Default: only for a standing record. */
	readonly startOver?: boolean;
	/** The action names some of its blocks later, with {@link ActionProgressTracker.awaitLastBlocks}. */
	readonly blocksDue?: boolean;
	/** For an `invitation`: what asking its machines takes. */
	readonly invitation?: InvitationToAsk;
}

/** What an extension's write queue is doing about the transactions it holds. Not stored: a restarted node learns it afresh. */
export interface QueueActivity {
	/** It is sending them, or will try again without anything else changing. */
	readonly sending: boolean;
	/** Machines whose absence it waits out, by control peer id. */
	readonly unreachable: readonly string[];
}

interface Waiter {
	readonly id: string;
	readonly milestone: ActionMilestone;
	readonly budgetMs: number;
	/** The record when the wait began, for an answer after the record itself is gone. */
	readonly begun: ActionProgress;
	readonly resolve: (progress: ActionProgress) => void;
	readonly reject: (error: ActionNotReachedError) => void;
	timer?: unknown;
}

type AwaitedBlocksListener = (blocks: readonly AwaitedBlock[]) => void;

/**
 * Moves the records along. `CadreNode` owns one per start, over a store it keeps across restarts;
 * the node's own code feeds it and app code never calls it. A change to an action that has ended,
 * or that is not recorded, is logged and ignored, because a late signal for one is ordinary.
 *
 * Each change to a public field saves the store and then calls `onProgress`, in that order, so an
 * app that acts on an event has a record that survives the app closing.
 *
 * NOTE: every change writes the whole record set, which at the cap of 16,384 awaited blocks is a
 * megabyte or two per control write, and which carries two copies of the id of every transaction an
 * extension has queued, with no cap. Fine at the handful of either that a write awaits today; if a long
 * offline stretch shows up as slow writes, keep the awaited blocks and the ids in slots of their own.
 */
export class ActionProgressTracker {
	private readonly waiters = new Set<Waiter>();
	private readonly awaitedBlocksListeners = new Set<AwaitedBlocksListener>();
	/** By storage scope, the machines named by the last {@link machinesAsked}. */
	private readonly unreachable = new Map<string, readonly string[]>();
	/** The actions whose blocks this run has begun to push and ask about, by id. */
	private readonly followed = new Set<string>();
	/** By extension id, from the last {@link queueChanged}. */
	private readonly queueActivity = new Map<string, QueueActivity>();
	/** False once {@link setHasOtherMachine} says so; until then the cadre is taken to have one. */
	private hasOtherMachine = true;
	private closed = false;

	constructor(
		private readonly store: ActionProgressStore,
		private readonly onProgress: (progress: ActionProgress) => void
	) {
		this.dropExpired();
		this.forgetActivity();
	}

	get(id: string): ActionProgress | undefined {
		return this.store.get(id)?.progress;
	}

	list(filter?: ActionProgressFilter): ActionProgress[] {
		return [...this.store.all().values()]
			.map(({ progress }) => progress)
			.filter((progress) => matchesActionFilter(progress, filter));
	}

	/**
	 * Start an action, or return its record when it has one, ended or not. A standing record that ended,
	 * because its extension was uninstalled, starts afresh.
	 */
	begin(
		kind: ActionKind,
		subject: string,
		target: ActionMilestone,
		{ startOver = isStanding(kind), blocksDue = false, invitation }: BeginOptions = {}
	): ActionProgress {
		const id = actionId(kind, subject);
		const existing = this.get(id);
		if (existing && !(startOver && existing.outcome !== undefined)) {
			return existing;
		}
		const now = Date.now();
		const action = withRules({
			progress: { id, kind, subject, startedAt: now, updatedAt: now, target, awaiting: [], pursuing: true },
			awaitedBlocks: [],
			...(blocksDue && { blocksDue }),
			...(invitation && { invitation })
		});
		const progress = frozenProgress(action.progress);
		void this.save({ ...action, progress }, true);
		return progress;
	}

	/**
	 * Record a milestone the caller knows is reached. From `held` on, that includes every block the
	 * action still awaited, so they are dropped. The action finishes at its target.
	 */
	reach(id: string, milestone: ActionMilestone): void {
		const action = this.live(id);
		if (!action) {
			return;
		}
		const { progress } = action;
		const reached = later(progress.reached, milestone);
		if (rank(milestone) < rank('held')) {
			this.apply(action, { progress: { reached } });
			return;
		}
		const awaiting = rank(milestone) >= rank(progress.target) ? [] : gapsOnceHeld(progress);
		this.apply(action, {
			awaitedBlocks: [], untracedBlocks: 0, blocksDue: false, progress: { reached, awaiting, reason: undefined }
		});
	}

	/**
	 * A write made for the action committed, and other machines hold every block of it already. The
	 * action is `held` with it, unless it waits for other blocks or has some still to name.
	 */
	committedHeld(id: string): void {
		this.reach(id, 'local');
		const action = this.store.get(id);
		if (action && action.progress.outcome === undefined && !isStanding(action.progress.kind) && unheldCount(action) === 0) {
			this.reach(id, 'held');
		}
	}

	/** Replace the gaps the caller names. Those of the blocks awaited are the tracker's own and are kept ({@link gapsOf}). */
	setAwaiting(id: string, gaps: readonly ActionGap[], pursuing: boolean): void {
		const action = this.live(id);
		if (action) {
			const awaiting = unheldCount(action) > 0 ? this.withMachineGap(action, gaps) : gaps;
			this.apply(action, { progress: { awaiting, pursuing } });
		}
	}

	/**
	 * When the caller means to {@link expire} the action, kept with it across a restart; undefined for
	 * never. The caller watches the clock.
	 */
	giveUpAt(id: string, giveUpAtMs: number | undefined): void {
		const action = this.live(id);
		if (action) {
			this.apply(action, { giveUpAtMs });
		}
	}

	/** Whether the time given to {@link giveUpAt} is past. */
	isOverdue(id: string): boolean {
		return (this.store.get(id)?.giveUpAtMs ?? Infinity) <= Date.now();
	}

	/**
	 * Whether the action is `held` once its own blocks are. False for `machine-added`, which waits for the
	 * new machine to hold the whole control database, wherever the blocks of its own write are.
	 */
	isHeldByItsBlocks(id: string): boolean {
		return this.get(id)?.kind !== 'machine-added';
	}

	/** What asking the machines of the invitation `id` takes, or undefined once it has ended. */
	invitation(id: string): InvitationToAsk | undefined {
		const action = this.store.get(id);
		return action?.progress.outcome === undefined ? action?.invitation : undefined;
	}

	/**
	 * The invitation `id` is handed out naming `machines` from now on. What the earlier ones lacked says
	 * nothing about these. An action finished on the word of a machine that may no longer be named starts
	 * again from `held`; one that ended otherwise stays ended.
	 */
	nameMachines(id: string, machines: readonly string[]): void {
		const action = this.store.get(id);
		if (!action?.invitation) {
			return;
		}
		const { progress, invitation: { machines: before, ...rest } } = action;
		const invitation = { ...rest, machines };
		const stillNamed = before.every((peerId) => machines.includes(peerId));
		if (progress.outcome === 'finished' && !stillNamed) {
			this.begin(progress.kind, progress.subject, progress.target, { startOver: true, invitation });
			this.reach(id, 'held');
		} else if (progress.outcome !== undefined || (stillNamed && before.length === machines.length)) {
			this.apply(action, { invitation });
		} else {
			this.apply(action, { invitation, progress: { awaiting: [], pursuing: true } });
		}
	}

	/**
	 * Await another machine of the cadre holding `blocks`, which this device has committed. An empty
	 * list changes nothing. The blocks are pushed and asked about, so the action counts as pursued
	 * until {@link setAwaiting} says otherwise, unless the cadre has no other machine.
	 *
	 * An action whose target is `held` finishes when the last block it awaits is held, so one that
	 * names its blocks in stages begins with {@link BeginOptions.blocksDue}.
	 */
	awaitBlocks(id: string, blocks: readonly AwaitedBlock[]): void {
		const action = blocks.length > 0 ? this.live(id) : undefined;
		if (action) {
			this.awaitMore(action, blocks, action.blocksDue);
		}
	}

	/** {@link awaitBlocks} for the blocks that were still due ({@link BeginOptions.blocksDue}). */
	awaitLastBlocks(id: string, blocks: readonly AwaitedBlock[]): void {
		const action = this.live(id);
		if (action) {
			this.awaitMore(action, blocks, false);
		}
	}

	/** Whether the action has not ended and has blocks still to name. */
	blocksDue(id: string): boolean {
		const action = this.store.get(id);
		return action?.progress.outcome === undefined && action?.blocksDue === true;
	}

	private awaitMore(action: StoredAction, blocks: readonly AwaitedBlock[], blocksDue: boolean | undefined): void {
		const awaitedBlocks = mergeAwaited(action.awaitedBlocks, blocks);
		if (this.exceedsCaps(action, awaitedBlocks)) {
			this.loseTrack(action, awaitedBlocks.length);
			return;
		}
		this.apply(action, { awaitedBlocks, blocksDue, progress: this.awaitingHeld(action) });
	}

	/**
	 * Note `count` more blocks of the control database that this device committed, that no other
	 * machine is known to hold, and that nothing can follow: the commit's report did not name them, or
	 * the commit abandoned them. Zero changes nothing. The action stays short of `held` until
	 * {@link untracedHeld} or {@link reach} says they are held.
	 */
	awaitUntraced(id: string, count: number): void {
		const action = count > 0 ? this.live(id) : undefined;
		if (!action) {
			return;
		}
		this.apply(action, {
			untracedBlocks: (action.untracedBlocks ?? 0) + count,
			progress: { ...this.awaitingHeld(action), reason: BLOCKS_UNNAMED }
		});
	}

	/** By action id, how many blocks no report named ({@link awaitUntraced}) are not known to be held yet. */
	untracedBlocks(): ReadonlyMap<string, number> {
		return new Map([...this.store.all().values()].flatMap(({ progress, untracedBlocks }): [string, number][] =>
			progress.outcome === undefined && untracedBlocks ? [[progress.id, untracedBlocks]] : []));
	}

	/**
	 * Other machines hold every block of the control database that this device had when `counted` was
	 * read from {@link untracedBlocks}, the unnamed ones among them. One counted since then stays.
	 */
	untracedHeld(counted: ReadonlyMap<string, number>): void {
		for (const [id, count] of counted) {
			const action = this.live(id);
			if (action) {
				this.settleBlocks(action, action.awaitedBlocks, Math.max(0, (action.untracedBlocks ?? 0) - count));
			}
		}
	}

	/**
	 * The cadre's other machines are being asked which awaited blocks of `scope` they hold, and will be
	 * asked again, so every action waiting for one there is pursued. `unreachable` names those
	 * machines when none of them could be asked, and is empty otherwise.
	 */
	machinesAsked(scope: string, unreachable: readonly string[]): void {
		this.unreachable.set(scope, unreachable);
		for (const id of this.store.all().keys()) {
			const action = this.store.get(id);
			if (action && action.progress.outcome === undefined && awaitsBlocksOf(action, scope)) {
				this.followed.add(id);
				const { awaiting: named, target } = action.progress;
				// Past `held` the machines out of reach are those the milestone waits on, which its own asking names.
				const awaiting = rank(target) > rank('held')
					? named
					: [...named.filter(({ gap }) => gap !== 'machine-unreachable'), ...this.unreachableFor(action)];
				this.apply(action, { progress: { awaiting, pursuing: !namesNoOtherMachine(awaiting) || this.isSending(action) } });
			}
		}
	}

	/** Each machine whose absence keeps this action's blocks or queued transactions waiting. */
	private unreachableFor(action: StoredAction): readonly ActionGap[] {
		const peerIds = new Set([
			...[...this.unreachable].flatMap(([scope, ids]) => awaitsBlocksOf(action, scope) ? ids : []),
			...queuesWaiting(action).flatMap(({ extensionId }) => this.queueActivity.get(extensionId)?.unreachable ?? [])
		]);
		return [...peerIds].map((peerId) => ({ gap: 'machine-unreachable', peerId }));
	}

	/**
	 * What each of the standing records `ids` counts of one extension's write queue, replacing what it
	 * counted of that queue before. While a transaction is `queued` or `failed` they are short of `held`,
	 * whatever their blocks say.
	 */
	queueChanged(ids: readonly string[], queue: ExtensionQueue, activity: QueueActivity): void {
		this.queueActivity.set(queue.extensionId, activity);
		for (const id of ids) {
			const action = this.live(id);
			if (action) {
				this.settle(action, { ...action, queues: withQueue(action.queues, queue) });
			}
		}
	}

	/** The transactions of `extensionId` that `id` last counted as queued, which after a restart are an earlier run's. */
	queuedTransactions(id: string, extensionId: string): readonly string[] {
		return this.store.get(id)?.queues?.find((queue) => queue.extensionId === extensionId)?.queued ?? [];
	}

	/** Whether a queue this action counts is sending. */
	private isSending(action: StoredAction): boolean {
		return queuesWaiting(action).some(({ extensionId }) => this.queueActivity.get(extensionId)?.sending);
	}

	/** Whether anything is working for a standing record: on its blocks, which takes another machine, or on a queue. */
	private isPursued(action: StoredAction): boolean {
		return this.isSending(action)
			|| (unheldCount(action) > 0 && this.followed.has(action.progress.id) && !namesNoOtherMachine(action.progress.awaiting));
	}

	/**
	 * Whether the cadre has a machine besides this one. While it has none, every action that waits
	 * for blocks shows `no-other-machine` and is not pursued; when it gains one, they wait for it. An
	 * invitation is left out ({@link withMachineGap}).
	 */
	setHasOtherMachine(has: boolean): void {
		this.hasOtherMachine = has;
		for (const id of this.store.all().keys()) {
			const action = this.store.get(id);
			if (action && !action.invitation && action.progress.outcome === undefined && unheldCount(action) > 0
				&& namesNoOtherMachine(action.progress.awaiting) === has) {
				const others = action.progress.awaiting.filter(({ gap }) => gap !== 'no-other-machine');
				this.apply(action, { progress: { awaiting: this.withMachineGap(action, others), pursuing: has || this.isSending(action) } });
			}
		}
	}

	/**
	 * Another machine of the cadre holds each of `blocks` at its `rev`, and so at every earlier one, or
	 * the block was deleted at that `rev` and there is nothing left to hold.
	 */
	blocksHeld(scope: string, blocks: readonly { readonly blockId: string; readonly rev: number }[]): void {
		const held = new Map<string, number>();
		for (const { blockId, rev } of blocks) {
			held.set(blockId, Math.max(rev, held.get(blockId) ?? rev));
		}
		const isHeld = (block: AwaitedBlock): boolean =>
			block.scope === scope && (held.get(block.blockId) ?? -Infinity) >= block.rev;
		for (const id of this.store.all().keys()) {
			// Read afresh: settling the one before told the awaited-blocks listeners, which may have changed this one.
			const action = this.store.get(id);
			const left = action?.awaitedBlocks.filter((block) => !isHeld(block));
			if (action && left && left.length < action.awaitedBlocks.length) {
				this.settleBlocks(action, left, action.untracedBlocks ?? 0);
			}
		}
	}

	/** End an action at its target. On `control-writes`, which has no end: everything written so far is held. */
	finish(id: string): void {
		const progress = this.get(id);
		if (progress) {
			this.reach(id, progress.target);
		}
	}

	/** End an action whose subject is gone. */
	abandon(id: string, reason: string): void {
		this.end(id, 'abandoned', reason);
	}

	/** End an action this node can no longer follow. It may be held; the record does not say so. */
	untrack(id: string, reason: string): void {
		this.end(id, 'untracked', reason);
	}

	/** Forget an action that committed nothing, because what it was begun for was refused. */
	withdraw(id: string): void {
		const progress = this.get(id);
		if (progress && progress.outcome === undefined && progress.reached === undefined) {
			this.drop([id]);
		}
	}

	/** End an action whose time has run out. */
	expire(id: string, reason: string): void {
		this.end(id, 'expired', reason);
	}

	/**
	 * End the record of an extension the party has uninstalled, and stop `control-writes` waiting for what
	 * that record still waited for. Blocks nothing can follow stay counted there: they cannot be told from
	 * the control database's own, and asking about the whole of it settles both.
	 */
	extensionUninstalled(extensionId: string): void {
		const share = this.store.get(actionId('extension-writes', extensionId));
		if (!share || share.progress.outcome !== undefined) {
			return;
		}
		this.abandon(share.progress.id, 'extension-uninstalled');
		const total = this.live('control-writes');
		if (total) {
			// No other commit writes an extension's blocks, so none of these is awaited for anything else.
			const blocks = new Set(share.awaitedBlocks.map(blockKey));
			this.settle(total, {
				...total,
				awaitedBlocks: total.awaitedBlocks.filter((block) => !blocks.has(blockKey(block))),
				queues: withQueue(total.queues, { extensionId, queued: [], failed: 0 })
			});
		}
	}

	/** Forget an ended action; abandon one that has not ended. Does nothing to a standing record that has not. */
	dismiss(id: string): void {
		const progress = this.get(id);
		if (progress && progress.outcome === undefined) {
			if (isStanding(progress.kind)) {
				log('%s stands for every write to come; not dismissing it', id);
				return;
			}
			this.abandon(id, 'dismissed');
		} else {
			this.drop([id]);
		}
	}

	/**
	 * Call `listener` with every block awaited by any action, now and again after each change to that
	 * set. Two actions awaiting one block at different revisions are two entries. Returns the unsubscribe.
	 */
	onAwaitedBlocks(listener: AwaitedBlocksListener): () => void {
		this.awaitedBlocksListeners.add(listener);
		this.isolated('awaited-blocks', () => listener(this.awaitedBlocks()));
		return () => { this.awaitedBlocksListeners.delete(listener); };
	}

	/**
	 * Resolve once `id` is at or past `milestone`; see `CadreNode.whenActionReaches`. A milestone
	 * reached during the wait resolves it once saved, as an event does.
	 */
	async whenReaches(id: string, milestone: ActionMilestone, { budgetMs }: { budgetMs: number }): Promise<ActionProgress> {
		const progress = this.get(id);
		if (!progress) {
			throw new Error(`This node has no record of an action ${id}`);
		}
		if (hasReached(progress, milestone)) {
			return progress;
		}
		if (this.closed || progress.outcome !== undefined) {
			throw new ActionNotReachedError(progress, budgetMs);
		}
		return await new Promise<ActionProgress>((resolve, reject) => {
			const waiter: Waiter = { id, milestone, budgetMs, begun: progress, resolve, reject };
			waiter.timer = defaultTimeoutScheduler.setTimeout(() => this.endWait(waiter), Math.min(budgetMs, MAX_TIMER_MS));
			this.waiters.add(waiter);
		});
	}

	/**
	 * End every wait: the node is stopping, and nothing would move a record on. The records stay readable.
	 *
	 * NOTE: a save in flight is not waited for. If a change made during a stop is ever lost with the
	 * process, or lands after `dissolve.ts` deleted the record, have the node's cleanup await the saves.
	 */
	close(): void {
		this.closed = true;
		this.awaitedBlocksListeners.clear();
		for (const waiter of [...this.waiters]) {
			this.endWait(waiter);
		}
	}

	private end(id: string, outcome: ActionOutcome, reason: string): void {
		const action = this.live(id);
		if (!action) {
			return;
		}
		if (action.progress.kind === 'control-writes') {
			log('%s has no end; ignoring %s (%s)', id, outcome, reason);
			return;
		}
		this.apply(action, { awaitedBlocks: [], blocksDue: false, ...(action.queues && { queues: [] }), progress: { outcome, reason, pursuing: false } });
	}

	/** What a record shows once blocks of its action are committed here and wait for another machine, which is pursued if there is one. */
	private awaitingHeld(action: StoredAction): Pick<ActionProgress, 'reached' | 'awaiting' | 'pursuing'> {
		this.followed.add(action.progress.id);
		const awaiting = this.withMachineGap(action, action.progress.awaiting);
		const pursuing = !namesNoOtherMachine(awaiting) || this.isSending(action);
		return { reached: later(action.progress.reached, 'local'), awaiting, pursuing };
	}

	/**
	 * `gaps`, naming `no-other-machine` when the cadre has none. Not for an invitation, whose own list
	 * decides that ({@link gapsOf}): it may name a machine just claimed, which the cadre does not count
	 * until its first record arrives, and that machine is being asked.
	 */
	private withMachineGap({ invitation }: StoredAction, gaps: readonly ActionGap[]): readonly ActionGap[] {
		return this.hasOtherMachine || invitation || namesNoOtherMachine(gaps) ? gaps : [...gaps, { gap: 'no-other-machine' }];
	}

	/** Leave `action` waiting for `awaitedBlocks` and `untracedBlocks` alone; with neither, and none due, it is held. */
	private settleBlocks(action: StoredAction, awaitedBlocks: readonly AwaitedBlock[], untracedBlocks: number): void {
		const { progress } = action;
		if (isStanding(progress.kind)) {
			this.settle(action, { ...action, awaitedBlocks, untracedBlocks });
			return;
		}
		const reason = untracedBlocks > 0 ? progress.reason : undefined;
		this.apply(action, awaitedBlocks.length > 0 || untracedBlocks > 0 || action.blocksDue
			? { awaitedBlocks, untracedBlocks, progress: { reason } }
			: { awaitedBlocks, untracedBlocks, progress: { reached: later(progress.reached, 'held'), awaiting: gapsOnceHeld(progress), reason } });
	}

	/**
	 * Leave the standing record `current` waiting for what `next` waits for, less or other than before.
	 * What it shows follows from that alone.
	 */
	private settle(current: StoredAction, next: StoredAction): void {
		const { awaitedBlocks, untracedBlocks, queues } = next;
		const others = next.progress.awaiting.filter(({ gap }) => gap !== 'machine-unreachable');
		this.apply(current, {
			awaitedBlocks,
			untracedBlocks,
			queues,
			progress: {
				awaiting: [...others, ...this.unreachableFor(next)],
				pursuing: this.isPursued(next),
				reason: untracedBlocks ? next.progress.reason : undefined
			}
		});
	}

	/**
	 * Stop following an action's blocks: it awaits more than the caps allow. It must never read
	 * `held` on the strength of the few that would be left. A standing record does not end for it, so it
	 * keeps the number it dropped, which holds it at `local` until {@link untracedHeld} clears it.
	 */
	private loseTrack(action: StoredAction, blocks: number): void {
		const lost = { ...this.awaitingHeld(action), reason: TOO_MANY_BLOCKS };
		const untracedBlocks = (action.untracedBlocks ?? 0) + blocks;
		if (isStanding(action.progress.kind)) {
			this.apply(action, { awaitedBlocks: [], untracedBlocks, progress: lost });
			return;
		}
		const awaiting = gapsOf({ ...action, awaitedBlocks: [], untracedBlocks, blocksDue: false });
		this.apply(action, { awaitedBlocks: [], blocksDue: false, progress: { ...lost, awaiting, pursuing: false, outcome: 'untracked' } });
	}

	private exceedsCaps(action: StoredAction, awaitedBlocks: readonly AwaitedBlock[]): boolean {
		if (awaitedBlocks.length > MAX_AWAITED_BLOCKS_PER_ACTION) {
			return true;
		}
		let total = awaitedBlocks.length;
		for (const other of this.store.all().values()) {
			total += other.progress.id === action.progress.id ? 0 : other.awaitedBlocks.length;
		}
		return total > MAX_AWAITED_BLOCKS;
	}

	private live(id: string): StoredAction | undefined {
		const action = this.store.get(id);
		if (action && action.progress.outcome === undefined) {
			return action;
		}
		log('ignoring a change to %s: %s', id, action ? `it ended as ${action.progress.outcome}` : 'not recorded');
		return undefined;
	}

	/** Make `changes`, save what moved, and report it when a public field did. */
	private apply(current: StoredAction, changes: ActionChanges): void {
		const next = withRules({ ...current, ...changes, progress: { ...current.progress, ...changes.progress } });
		const changed = !sameProgress(current.progress, next.progress);
		const blocksChanged = !sameBlocks(current, next);
		if (!changed && !blocksChanged && sameQueues(current.queues, next.queues) && sameInvitation(current, next)
			&& current.giveUpAtMs === next.giveUpAtMs) {
			return;
		}
		const progress = changed ? frozenProgress({ ...next.progress, updatedAt: Date.now() }) : current.progress;
		void this.save({ ...next, progress }, changed);
		if (blocksChanged) {
			this.announceAwaitedBlocks();
		}
		if (progress.outcome !== undefined) {
			this.dropExpired();
		}
	}

	/** The store holds `action` when this returns; the promise covers durability and the report after it. */
	private async save(action: StoredAction, changed: boolean): Promise<void> {
		try {
			await this.store.put(action);
		} catch (error) {
			// Reported all the same: the record stands for this session, and a later save lands it.
			log('saving %s failed: %o', action.progress.id, error);
		}
		if (changed) {
			this.report(action.progress);
		}
	}

	private report(progress: ActionProgress): void {
		for (const waiter of [...this.waiters]) {
			if (waiter.id === progress.id && (progress.outcome !== undefined || hasReached(progress, waiter.milestone))) {
				this.answer(waiter, progress);
			}
		}
		this.isolated('progress', () => this.onProgress(progress));
	}

	/** End a wait that no report answered, on the record as it stands. */
	private endWait(waiter: Waiter): void {
		this.answer(waiter, this.get(waiter.id) ?? waiter.begun);
	}

	private answer(waiter: Waiter, progress: ActionProgress): void {
		this.waiters.delete(waiter);
		defaultTimeoutScheduler.clearTimeout(waiter.timer);
		if (hasReached(progress, waiter.milestone)) {
			waiter.resolve(progress);
		} else {
			waiter.reject(new ActionNotReachedError(progress, waiter.budgetMs));
		}
	}

	private awaitedBlocks(): AwaitedBlock[] {
		return [...this.store.all().values()].flatMap((action) => action.awaitedBlocks);
	}

	private announceAwaitedBlocks(): void {
		if (this.awaitedBlocksListeners.size === 0) {
			return;
		}
		const blocks = this.awaitedBlocks();
		for (const listener of [...this.awaitedBlocksListeners]) {
			this.isolated('awaited-blocks', () => listener(blocks));
		}
	}

	/** Run a listener isolated: a change can be made inside a commit, which a listener's throw must not reach. */
	private isolated(what: string, deliver: () => void): void {
		try {
			deliver();
		} catch (error) {
			log('%s listener threw: %O', what, error);
		}
	}

	/** Drop the ended actions past their retention. Run at start and when one ends, never on a timer. */
	private dropExpired(): void {
		const newestFirst = [...this.store.all().values()]
			.filter(({ progress }) => progress.outcome !== undefined)
			.sort((a, b) => b.progress.updatedAt - a.progress.updatedAt);
		const now = Date.now();
		this.drop(newestFirst
			.filter((action, index) => index >= MAX_ENDED_ACTIONS
				|| (action.progress.updatedAt < now - ENDED_ACTION_RETENTION_MS && !isReadyInvitation(action, now)))
			.map(({ progress }) => progress.id));
	}

	private drop(ids: readonly string[]): void {
		void this.store.remove(ids).catch((error: unknown) => log('dropping %o failed: %o', ids, error));
	}

	/**
	 * A record from an earlier run says what was working then; nothing is until this run's feeders say so.
	 * A standing record also named the machines that were away then, and nothing may correct that until its
	 * extension is opened again.
	 */
	private forgetActivity(): void {
		for (const action of this.store.all().values()) {
			const { kind, awaiting, outcome } = action.progress;
			if (outcome === undefined) {
				const named = isStanding(kind) ? awaiting.filter(({ gap }) => gap !== 'machine-unreachable') : awaiting;
				this.apply(action, { progress: { awaiting: named, pursuing: false } });
			}
		}
	}
}

/** A copy no reader can change. */
export function frozenProgress(progress: ActionProgress): ActionProgress {
	return Object.freeze({ ...progress, awaiting: Object.freeze(progress.awaiting.map((gap) => Object.freeze({ ...gap }))) });
}

/** A record of every write to come, whose `reached` follows what it awaits in both directions. It has no end of its own. */
function isStanding(kind: ActionKind): boolean {
	return kind === 'control-writes' || kind === 'extension-writes';
}

function isUnfinished(progress: ActionProgress): boolean {
	return progress.outcome === undefined && !hasReached(progress, progress.target);
}

function rank(milestone: ActionMilestone | undefined): number {
	return milestone === undefined ? -1 : ACTION_MILESTONES.indexOf(milestone);
}

function later(reached: ActionMilestone | undefined, milestone: ActionMilestone): ActionMilestone {
	return reached !== undefined && rank(reached) > rank(milestone) ? reached : milestone;
}

function hasReached({ reached }: ActionProgress, milestone: ActionMilestone): boolean {
	return rank(reached) >= rank(milestone);
}

/** The rules every record keeps, whatever changed it. One that has ended keeps the gaps it had. */
function withRules(action: StoredAction): StoredAction {
	const { progress } = action;
	if (progress.outcome !== undefined) {
		return action;
	}
	const awaiting = gapsOf(action);
	const standing = isStanding(progress.kind);
	const reached = standing ? (awaiting.length === 0 ? 'held' : 'local') : progress.reached;
	if (rank(reached) < rank(progress.target)) {
		const pursuing = progress.pursuing && (standing || !namesNoOtherMachine(awaiting));
		return { ...action, progress: { ...progress, reached, awaiting, pursuing } };
	}
	return {
		...action,
		progress: { ...progress, reached, awaiting: [], pursuing: false, ...(!standing && { outcome: 'finished' }) }
	};
}

/**
 * The gaps an action shows. While it awaits blocks their count comes from the blocks themselves,
 * not from a caller's `blocks-unheld`; `no-other-machine` replaces it, since no machine could hold them.
 */
function gapsOf(action: StoredAction): readonly ActionGap[] {
	const { kind, awaiting } = action.progress;
	if (isStanding(kind)) {
		return standingGapsOf(action);
	}
	if (namesOnlyThisMachine(action)) {
		return [{ gap: 'no-other-machine' }];
	}
	const unheld = unheldCount(action);
	if (unheld === 0) {
		return awaiting;
	}
	const named = awaiting.filter(({ gap }) => gap !== 'blocks-unheld');
	return namesNoOtherMachine(named)
		? named
		: [{ gap: 'blocks-unheld', count: unheld }, ...named];
}

/**
 * A standing record's gaps follow from what it waits for. One that only explains the waiting goes with
 * it: named just after the last block settled, it would otherwise keep the record at `local` with
 * nothing left to clear it.
 */
function standingGapsOf(action: StoredAction): readonly ActionGap[] {
	const { awaiting } = action.progress;
	const unheld = unheldCount(action);
	const waiting = unheld > 0 || queuesWaiting(action).length > 0;
	const blocks: ActionGap = namesNoOtherMachine(awaiting) ? { gap: 'no-other-machine' } : { gap: 'blocks-unheld', count: unheld };
	return [
		...(unheld > 0 ? [blocks] : []),
		...(action.queues ?? []).flatMap(queueGapsOf),
		...(waiting ? awaiting.filter(({ gap }) => gap === 'machine-unreachable') : [])
	];
}

function queueGapsOf({ extensionId, queued, failed }: ExtensionQueue): ActionGap[] {
	return [
		...(queued.length > 0 ? [{ gap: 'queued', count: queued.length, extensionId } as const] : []),
		...(failed > 0 ? [{ gap: 'write-failed', count: failed, extensionId } as const] : [])
	];
}

/** The queues with something still to send. */
function queuesWaiting({ queues }: StoredAction): readonly ExtensionQueue[] {
	return queues?.filter(({ queued }) => queued.length > 0) ?? [];
}

/** `queues` with `queue` in place of the entry for its extension, or without one when it is empty. */
function withQueue(queues: readonly ExtensionQueue[] = [], queue: ExtensionQueue): readonly ExtensionQueue[] {
	const others = queues.filter(({ extensionId }) => extensionId !== queue.extensionId);
	return queue.queued.length > 0 || queue.failed > 0 ? [...others, queue] : others;
}

/** Blocks the action wrote that no other machine is known to hold, followed or not. Blocks still due count as one, once anything is committed. */
function unheldCount({ progress, awaitedBlocks, untracedBlocks, blocksDue }: StoredAction): number {
	const due = blocksDue && progress.reached !== undefined ? 1 : 0;
	return awaitedBlocks.length + (untracedBlocks ?? 0) + due;
}

/** Untraced blocks are always the control database's ({@link ActionProgressTracker.awaitUntraced}). */
function awaitsBlocksOf({ awaitedBlocks, untracedBlocks }: StoredAction, scope: string): boolean {
	return awaitedBlocks.some((block) => block.scope === scope) || (!!untracedBlocks && isControlStorageScope(scope));
}

/** An invitation no other machine can ever answer, whatever machines the cadre has or gains. */
function namesOnlyThisMachine({ invitation }: StoredAction): boolean {
	return invitation?.machines.length === 0;
}

/** An invitation that is ready and has time left. Without its record an app would read it as not ready. */
function isReadyInvitation({ progress, invitation }: StoredAction, now: number): boolean {
	return progress.outcome === 'finished' && invitation !== undefined && (invitation.expiresAtMs ?? Infinity) > now;
}

function namesNoOtherMachine(gaps: readonly ActionGap[]): boolean {
	return gaps.some(({ gap }) => gap === 'no-other-machine');
}

/**
 * The gaps left once every awaited block is held: those that only explained why the blocks were
 * not go. An unreachable machine is one of them unless the action has a milestone past `held`,
 * which that machine may be what stands in the way of.
 */
function gapsOnceHeld({ awaiting, target }: ActionProgress): readonly ActionGap[] {
	return awaiting.filter(({ gap }) => gap !== 'blocks-unheld' && gap !== 'no-other-machine'
		&& !(gap === 'machine-unreachable' && target === 'held'));
}

/** One entry per block, at the highest revision awaited: a machine holding that one has the earlier writes too. */
function mergeAwaited(current: readonly AwaitedBlock[], added: readonly AwaitedBlock[]): readonly AwaitedBlock[] {
	const merged = new Map(current.map((block) => [blockKey(block), block]));
	let changed = false;
	for (const { scope, blockId, rev } of added) {
		const key = blockKey({ scope, blockId });
		const known = merged.get(key);
		if (!known || known.rev < rev) {
			merged.set(key, { scope, blockId, rev });
			changed = true;
		}
	}
	return changed ? [...merged.values()] : current;
}

function blockKey({ scope, blockId }: Pick<AwaitedBlock, 'scope' | 'blockId'>): string {
	return JSON.stringify([scope, blockId]);
}

/** {@link mergeAwaited} returns the list it was given when nothing changed, so only two empty lists need more than identity. */
function sameBlocks(a: StoredAction, b: StoredAction): boolean {
	return (a.untracedBlocks ?? 0) === (b.untracedBlocks ?? 0)
		&& !!a.blocksDue === !!b.blocksDue
		&& (a.awaitedBlocks === b.awaitedBlocks || a.awaitedBlocks.length + b.awaitedBlocks.length === 0);
}

function sameQueues(a: readonly ExtensionQueue[] = [], b: readonly ExtensionQueue[] = []): boolean {
	return a === b || canonicalJson(a) === canonicalJson(b);
}

function sameInvitation({ invitation: a }: StoredAction, { invitation: b }: StoredAction): boolean {
	return a === b || canonicalJson(a ?? {}) === canonicalJson(b ?? {});
}

function sameProgress(a: ActionProgress, b: ActionProgress): boolean {
	return canonicalJson({ ...a, updatedAt: 0 }) === canonicalJson({ ...b, updatedAt: 0 });
}
