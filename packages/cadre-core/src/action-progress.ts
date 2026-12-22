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
import type { ActionProgressStore, AwaitedBlock, StoredAction } from './action-progress-store.js';

const log = debug('sereus:cadre:action-progress');

export const ACTION_KINDS = ['strand-founding', 'invitation', 'machine-added', 'control-writes'] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

/**
 * In the order they are reached. `local`: committed on this device. `held`: every block the
 * action wrote is held by at least one other machine of this party's cadre; another party's
 * machine does not count. `answerable`: the cadre can carry on without this device.
 */
export const ACTION_MILESTONES = ['local', 'held', 'answerable'] as const;
export type ActionMilestone = (typeof ACTION_MILESTONES)[number];

/** Why the next milestone is not reached yet. */
export type ActionGap =
	/** Blocks no other cadre machine is known to hold. */
	| { readonly gap: 'blocks-unheld'; readonly count: number }
	/** The cadre has no other machine to hold anything. */
	| { readonly gap: 'no-other-machine' }
	| { readonly gap: 'machine-unreachable'; readonly peerId: string };

export const ACTION_OUTCOMES = ['finished', 'expired', 'abandoned', 'untracked'] as const;
/** How an action ended. `untracked`: the record could no longer follow it, so it says nothing about `held`. */
export type ActionOutcome = (typeof ACTION_OUTCOMES)[number];

/** One action's progress. Frozen, and replaced rather than changed, so a value held never moves under its reader. */
export interface ActionProgress {
	/** {@link actionId} of the kind and subject, so re-running an action reaches the same record. */
	readonly id: string;
	readonly kind: ActionKind;
	/** The strand id, the invitation's tag, the added machine's peer id, or `'control'`. */
	readonly subject: string;
	readonly startedAt: number;
	readonly updatedAt: number;
	/**
	 * The highest milestone reached; undefined before `local`. Never moves backwards, except on
	 * `control-writes`, where a new write no other machine holds returns it to `local`.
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

/** The id of the action of `kind` on `subject`. `control-writes` is one record, so its subject is not in its id. */
export function actionId(kind: ActionKind, subject: string): string {
	return isStanding(kind) ? kind : `${kind}:${subject}`;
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
/** How long an ended action's record is kept. */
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
 * megabyte or two per control write. Fine at the handful of blocks a write awaits today; if a long
 * offline stretch shows up as slow writes, keep the awaited blocks in slots of their own.
 */
export class ActionProgressTracker {
	private readonly waiters = new Set<Waiter>();
	private readonly awaitedBlocksListeners = new Set<AwaitedBlocksListener>();
	/** By storage scope, the machines named by the last {@link machinesAsked}. */
	private readonly unreachable = new Map<string, readonly string[]>();
	/** False once {@link setHasOtherMachine} says so; until then the cadre is taken to have one. */
	private hasOtherMachine = true;
	private closed = false;

	constructor(
		private readonly store: ActionProgressStore,
		private readonly onProgress: (progress: ActionProgress) => void
	) {
		this.dropExpired();
		this.clearPursuing();
	}

	get(id: string): ActionProgress | undefined {
		return this.store.get(id)?.progress;
	}

	list({ kind, unfinished }: ActionProgressFilter = {}): ActionProgress[] {
		return [...this.store.all().values()]
			.map(({ progress }) => progress)
			.filter((progress) => (kind === undefined || progress.kind === kind)
				&& (unfinished === undefined || isUnfinished(progress) === unfinished));
	}

	/** Start an action, or return its record when it has one, ended or not. */
	begin(kind: ActionKind, subject: string, target: ActionMilestone): ActionProgress {
		const id = actionId(kind, subject);
		const existing = this.get(id);
		if (existing) {
			return existing;
		}
		const now = Date.now();
		const action = withRules({
			progress: { id, kind, subject, startedAt: now, updatedAt: now, target, awaiting: [], pursuing: true },
			awaitedBlocks: []
		});
		const progress = frozenProgress(action.progress);
		void this.save({ ...action, progress }, true);
		return progress;
	}

	/**
	 * Record a milestone the caller knows is reached. From `held` on, that includes every block the
	 * action still awaited, so they are dropped. The action finishes at its target.
	 *
	 * `reach('control-writes', 'local')` says a write committed with nothing to wait for: the record
	 * is `held` unless an earlier write still waits.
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
		this.apply(action, { awaitedBlocks: [], untracedBlocks: 0, progress: { reached, awaiting, reason: undefined } });
	}

	/** Replace the gaps the caller names. The count of awaited blocks is the tracker's own and is kept ({@link gapsOf}). */
	setAwaiting(id: string, gaps: readonly ActionGap[], pursuing: boolean): void {
		const action = this.live(id);
		if (action) {
			this.apply(action, { progress: { awaiting: gaps, pursuing } });
		}
	}

	/**
	 * Await another machine of the cadre holding `blocks`, which this device has committed. An empty
	 * list changes nothing. The blocks are pushed and asked about, so the action counts as pursued
	 * until {@link setAwaiting} says otherwise, unless the cadre has no other machine.
	 *
	 * NOTE: an action whose target is `held` finishes when the last block it awaits is held, so one
	 * that names its blocks in stages must keep an earlier stage from emptying the set.
	 */
	awaitBlocks(id: string, blocks: readonly AwaitedBlock[]): void {
		const action = blocks.length > 0 ? this.live(id) : undefined;
		if (!action) {
			return;
		}
		const awaitedBlocks = mergeAwaited(action.awaitedBlocks, blocks);
		if (this.exceedsCaps(action, awaitedBlocks)) {
			this.loseTrack(action, awaitedBlocks.length);
			return;
		}
		this.apply(action, { awaitedBlocks, progress: this.awaitingHeld(action) });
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
				const others = action.progress.awaiting.filter(({ gap }) => gap !== 'machine-unreachable');
				const awaiting = [...others, ...this.unreachableFor(action)];
				this.apply(action, { progress: { awaiting, pursuing: !namesNoOtherMachine(others) } });
			}
		}
	}

	private unreachableFor(action: StoredAction): readonly ActionGap[] {
		const peerIds = new Set([...this.unreachable].flatMap(([scope, ids]) => awaitsBlocksOf(action, scope) ? ids : []));
		return [...peerIds].map((peerId) => ({ gap: 'machine-unreachable', peerId }));
	}

	/**
	 * Whether the cadre has a machine besides this one. While it has none, every action that waits
	 * for blocks shows `no-other-machine` and is not pursued; when it gains one, they wait for it.
	 */
	setHasOtherMachine(has: boolean): void {
		this.hasOtherMachine = has;
		for (const id of this.store.all().keys()) {
			const action = this.store.get(id);
			if (action && action.progress.outcome === undefined && unheldCount(action) > 0
				&& namesNoOtherMachine(action.progress.awaiting) === has) {
				const others = action.progress.awaiting.filter(({ gap }) => gap !== 'no-other-machine');
				this.apply(action, { progress: { awaiting: this.withMachineGap(others), pursuing: has } });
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

	/** End an action whose time has run out. */
	expire(id: string, reason: string): void {
		this.end(id, 'expired', reason);
	}

	/** Forget an ended action; abandon one that has not ended. Does nothing to `control-writes`. */
	dismiss(id: string): void {
		const progress = this.get(id);
		if (progress && progress.outcome === undefined) {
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
		if (isStanding(action.progress.kind)) {
			log('%s has no end; ignoring %s (%s)', id, outcome, reason);
			return;
		}
		this.apply(action, { awaitedBlocks: [], progress: { outcome, reason, pursuing: false } });
	}

	/** What a record shows once blocks of its action are committed here and wait for another machine, which is pursued if there is one. */
	private awaitingHeld({ progress }: StoredAction): Pick<ActionProgress, 'reached' | 'awaiting' | 'pursuing'> {
		const awaiting = this.withMachineGap(progress.awaiting);
		return { reached: later(progress.reached, 'local'), awaiting, pursuing: !namesNoOtherMachine(awaiting) };
	}

	/** `gaps`, naming `no-other-machine` when the cadre has none. */
	private withMachineGap(gaps: readonly ActionGap[]): readonly ActionGap[] {
		return this.hasOtherMachine || namesNoOtherMachine(gaps) ? gaps : [...gaps, { gap: 'no-other-machine' }];
	}

	/** Leave `action` waiting for `awaitedBlocks` and `untracedBlocks` alone; with neither, it is held. */
	private settleBlocks(action: StoredAction, awaitedBlocks: readonly AwaitedBlock[], untracedBlocks: number): void {
		const { progress } = action;
		const reason = untracedBlocks > 0 ? progress.reason : undefined;
		this.apply(action, awaitedBlocks.length > 0 || untracedBlocks > 0
			? { awaitedBlocks, untracedBlocks, progress: { reason } }
			: { awaitedBlocks, untracedBlocks, progress: { reached: later(progress.reached, 'held'), awaiting: gapsOnceHeld(progress), reason } });
	}

	/**
	 * Stop following an action's blocks: it awaits more than the caps allow. It must never read
	 * `held` on the strength of the few that would be left. `control-writes` has no end, so it keeps
	 * the number it dropped, which holds it at `local` until {@link untracedHeld} clears it.
	 */
	private loseTrack(action: StoredAction, blocks: number): void {
		const lost = { ...this.awaitingHeld(action), reason: TOO_MANY_BLOCKS };
		const untracedBlocks = (action.untracedBlocks ?? 0) + blocks;
		if (isStanding(action.progress.kind)) {
			this.apply(action, { awaitedBlocks: [], untracedBlocks, progress: lost });
			return;
		}
		const awaiting = gapsOf({ ...action, awaitedBlocks: [], untracedBlocks });
		this.apply(action, { awaitedBlocks: [], progress: { ...lost, awaiting, pursuing: false, outcome: 'untracked' } });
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
		if (!changed && !blocksChanged) {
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
			.map(({ progress }) => progress)
			.filter(({ outcome }) => outcome !== undefined)
			.sort((a, b) => b.updatedAt - a.updatedAt);
		const cutoff = Date.now() - ENDED_ACTION_RETENTION_MS;
		this.drop(newestFirst
			.filter(({ updatedAt }, index) => index >= MAX_ENDED_ACTIONS || updatedAt < cutoff)
			.map(({ id }) => id));
	}

	private drop(ids: readonly string[]): void {
		void this.store.remove(ids).catch((error: unknown) => log('dropping %o failed: %o', ids, error));
	}

	/** A record from an earlier run says what was working then; nothing is until this run's feeders say so. */
	private clearPursuing(): void {
		for (const action of this.store.all().values()) {
			if (action.progress.pursuing) {
				this.apply(action, { progress: { pursuing: false } });
			}
		}
	}
}

/** A copy no reader can change. */
export function frozenProgress(progress: ActionProgress): ActionProgress {
	return Object.freeze({ ...progress, awaiting: Object.freeze(progress.awaiting.map((gap) => Object.freeze({ ...gap }))) });
}

/** A record that never ends and whose `reached` follows what it awaits, in both directions. */
function isStanding(kind: ActionKind): boolean {
	return kind === 'control-writes';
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

/** The rules every record keeps, whatever changed it. */
function withRules(action: StoredAction): StoredAction {
	const { progress } = action;
	const awaiting = gapsOf(action);
	const standing = isStanding(progress.kind);
	const reached = standing ? (awaiting.length === 0 ? 'held' : 'local') : progress.reached;
	if (rank(reached) < rank(progress.target)) {
		return { ...action, progress: { ...progress, reached, awaiting } };
	}
	return {
		...action,
		progress: { ...progress, reached, awaiting: [], pursuing: false, ...(!standing && { outcome: 'finished' }) }
	};
}

/**
 * The gaps an action shows. While it awaits blocks their count comes from the blocks themselves,
 * not from a caller's `blocks-unheld`; `no-other-machine` replaces it, since no machine could hold them.
 *
 * A standing record that awaits no block shows no gap that only explains unheld blocks. One named
 * just after the last block settled would otherwise keep it at `local` with nothing left to clear it.
 */
function gapsOf(action: StoredAction): readonly ActionGap[] {
	const { progress } = action;
	const { awaiting } = progress;
	const unheld = unheldCount(action);
	if (unheld === 0) {
		return isStanding(progress.kind) && gapsOnceHeld(progress).length === 0 ? [] : awaiting;
	}
	const named = awaiting.filter(({ gap }) => gap !== 'blocks-unheld');
	return namesNoOtherMachine(named)
		? named
		: [{ gap: 'blocks-unheld', count: unheld }, ...named];
}

/** Blocks the action wrote that no other machine is known to hold, followed or not. */
function unheldCount({ awaitedBlocks, untracedBlocks }: StoredAction): number {
	return awaitedBlocks.length + (untracedBlocks ?? 0);
}

/** Untraced blocks are always the control database's ({@link ActionProgressTracker.awaitUntraced}). */
function awaitsBlocksOf({ awaitedBlocks, untracedBlocks }: StoredAction, scope: string): boolean {
	return awaitedBlocks.some((block) => block.scope === scope) || (!!untracedBlocks && isControlStorageScope(scope));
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
		&& (a.awaitedBlocks === b.awaitedBlocks || a.awaitedBlocks.length + b.awaitedBlocks.length === 0);
}

function sameProgress(a: ActionProgress, b: ActionProgress): boolean {
	return canonicalJson({ ...a, updatedAt: 0 }) === canonicalJson({ ...b, updatedAt: 0 });
}
