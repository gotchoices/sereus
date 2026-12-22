import debug from 'debug';
import type { IRawStorage } from '@optimystic/db-p2p';
import type { ActionProgressTracker } from './action-progress.js';
import type { AwaitedBlock } from './action-progress-store.js';
import {
	MAX_BLOCKS_PER_HOLDINGS_REQUEST,
	type BlockAtRev,
	type BlockHoldingsAnswer,
	type BlockHoldingsRequest
} from './block-holdings-protocol.js';
import { defaultTimeoutScheduler } from './timeout-scheduler.js';

const log = debug('sereus:cadre:block-holdings-prober');

/** The first wait between rounds of one scope, doubling per round. A push usually settles a block well inside it. */
export const HOLDINGS_ASK_FIRST_MS = 5_000;
/** The longest wait. A machine that comes online starts the waits over, so this bounds only what nothing signals. */
export const HOLDINGS_ASK_MAX_MS = 5 * 60 * 1_000;

/** What is read of this machine's own raw storage to say which blocks to ask about. */
export type HoldingsStorage = Pick<IRawStorage, 'getMetadata' | 'getTransaction' | 'listBlockIds'>;

/** This party's other machines that store a scope, by control peer id. */
export interface ScopeMachines {
	readonly ask: readonly string[];
	/** Known to be out of reach now, so not asked. */
	readonly offline: readonly string[];
}

export interface BlockHoldingsProberOptions {
	readonly tracker: Pick<ActionProgressTracker,
		'onAwaitedBlocks' | 'blocksHeld' | 'untracedBlocks' | 'untracedHeld' | 'machinesAsked'>;
	/** The control database's storage scope, which every untraced block belongs to. */
	readonly controlScope: string;
	/** This machine's own raw storage for `scope`, if it is open. */
	storageOf(scope: string): HoldingsStorage | undefined;
	machinesFor(scope: string): Promise<ScopeMachines>;
	/** `askBlockHoldings` on the control node. Never rejects. */
	ask(peerId: string, request: BlockHoldingsRequest): Promise<BlockHoldingsAnswer>;
}

/** When one scope is asked about next. At most one round of it runs at a time. */
interface Ladder {
	readonly scope: string;
	/** Rounds since the waits last started over. */
	step: number;
	timer?: unknown;
	asking: boolean;
}

/** One pass over the machines that store a scope. */
interface Round {
	readonly scope: string;
	/** Still worth asking in this round. */
	readonly machines: Set<string>;
	readonly unreachable: Set<string>;
	/** Some machine replied, whatever it said. */
	reached: boolean;
}

/**
 * Asks this party's other machines which awaited blocks they hold, for as long as an action waits
 * for any, and tells the tracker. It settles what no push announces: a block announced while this
 * node was stopped, and one whose commit Optimystic does not follow
 * (docs/cadre/action-progress.md → "Checking with the other machines").
 *
 * It only observes. Getting a missing block to the other machines is the job of Optimystic's drain
 * and of the catch-up push.
 */
export class BlockHoldingsProber {
	private readonly ladders = new Map<string, Ladder>();
	private awaited: readonly AwaitedBlock[] = [];
	private online: ReadonlySet<string> = new Set();
	private unsubscribe: (() => void) | undefined;

	constructor(private readonly options: BlockHoldingsProberOptions) {}

	/** Ask at once about everything still awaited from an earlier run, then as blocks come to be awaited. */
	start(): void {
		this.unsubscribe = this.options.tracker.onAwaitedBlocks((blocks) => this.follow(blocks));
		for (const ladder of this.ladders.values()) {
			this.disarm(ladder);
			void this.round(ladder, true);
		}
	}

	stop(): void {
		this.unsubscribe?.();
		for (const ladder of this.ladders.values()) {
			this.disarm(ladder);
		}
		this.ladders.clear();
	}

	/** The party's machines online now. One that was not may hold what is awaited, so every scope's waits start over. */
	machinesOnline(peerIds: Iterable<string>): void {
		const before = this.online;
		this.online = new Set(peerIds);
		if ([...this.online].some((peerId) => !before.has(peerId))) {
			for (const ladder of this.ladders.values()) {
				this.startOver(ladder);
			}
		}
	}

	/**
	 * Every member of the cohort of some blocks of `scope` holds them now. In a strand that may be other
	 * parties' machines alone, and the announcement does not say, so the party's own are asked soon.
	 */
	blocksArrived(scope: string): void {
		const ladder = this.ladders.get(scope);
		if (ladder) {
			this.startOver(ladder);
		}
	}

	private follow(blocks: readonly AwaitedBlock[]): void {
		this.awaited = blocks;
		const scopes = new Set([...blocks.map(({ scope }) => scope), ...this.ladders.keys(), this.options.controlScope]);
		for (const scope of scopes) {
			const ladder = this.ladders.get(scope);
			if (!this.isAwaited(scope)) {
				// A round in progress keeps its ladder, so that no second round of the scope can begin beside it.
				if (ladder && !ladder.asking) {
					this.disarm(ladder);
					this.ladders.delete(scope);
				}
			} else if (!ladder) {
				const added: Ladder = { scope, step: 0, asking: false };
				this.ladders.set(scope, added);
				this.arm(added);
				this.options.tracker.machinesAsked(scope, []);
			}
		}
	}

	private isAwaited(scope: string): boolean {
		return this.awaited.some((block) => block.scope === scope)
			|| (scope === this.options.controlScope && this.options.tracker.untracedBlocks().size > 0);
	}

	private isCurrent(ladder: Ladder): boolean {
		return this.ladders.get(ladder.scope) === ladder;
	}

	private arm(ladder: Ladder): void {
		const waitMs = Math.min(HOLDINGS_ASK_FIRST_MS * 2 ** ladder.step, HOLDINGS_ASK_MAX_MS);
		ladder.timer = defaultTimeoutScheduler.setTimeout(() => {
			ladder.step++;
			void this.round(ladder);
		}, waitMs);
	}

	private disarm(ladder: Ladder): void {
		defaultTimeoutScheduler.clearTimeout(ladder.timer);
		ladder.timer = undefined;
	}

	private startOver(ladder: Ladder): void {
		if (ladder.step === 0) {
			return;
		}
		ladder.step = 0;
		if (!ladder.asking) {
			this.disarm(ladder);
			this.arm(ladder);
		}
	}

	/** @param starting - The node has just started: its connections are still being made, so a machine not reached yet is not named. */
	private async round(ladder: Ladder, starting = false): Promise<void> {
		const { scope } = ladder;
		ladder.asking = true;
		try {
			const { ask, offline } = await this.options.machinesFor(scope);
			const round: Round = { scope, machines: new Set(ask), unreachable: new Set(offline), reached: false };
			await this.askAwaited(ladder, round);
			await this.askWholeStore(ladder, round);
			if (this.isCurrent(ladder)) {
				const nobody = !round.reached && round.machines.size === 0;
				this.options.tracker.machinesAsked(scope, nobody && !starting ? [...round.unreachable] : []);
			}
		} catch (error) {
			log('a round about %s failed; asking again later: %o', scope, error);
		} finally {
			ladder.asking = false;
			this.afterRound(ladder);
		}
	}

	private afterRound(ladder: Ladder): void {
		if (!this.isCurrent(ladder)) {
			return;
		}
		if (this.isAwaited(ladder.scope)) {
			this.arm(ladder);
		} else {
			this.ladders.delete(ladder.scope);
		}
	}

	private async askAwaited(ladder: Ladder, round: Round): Promise<void> {
		for (const batch of batches(highestRevs(this.awaited, round.scope))) {
			if (round.machines.size === 0) {
				return;
			}
			const missing = new Set(await this.missingFrom(round, batch));
			if (!this.isCurrent(ladder)) {
				return;
			}
			this.options.tracker.blocksHeld(round.scope, batch.filter((block) => !missing.has(block)));
		}
	}

	/**
	 * Settle the blocks nothing named. They have no id to ask about, but once the other machines hold
	 * every block of this device's control store they hold those too. Pointless while a block that has
	 * an id is still awaited.
	 *
	 * NOTE: a round reads the metadata of the whole control store, as each catch-up push does. If one is
	 * ever slow on a phone with a large store, keep the listing between rounds and ask only about what
	 * was not held.
	 */
	private async askWholeStore(ladder: Ladder, round: Round): Promise<void> {
		const { tracker, controlScope } = this.options;
		// Counted before the store is listed: a commit made since is not in the listing, and stays counted.
		const counted = tracker.untracedBlocks();
		const awaitsNamed = this.awaited.some(({ scope }) => scope === controlScope);
		if (round.scope !== controlScope || counted.size === 0 || awaitsNamed || round.machines.size === 0) {
			return;
		}
		const storage = this.options.storageOf(controlScope);
		const blocks = storage && await listCommittedBlocks(storage);
		if (!blocks) {
			log('this node has no storage it can list the control database\'s blocks from, so those no commit named cannot be asked about');
			return;
		}
		for (const batch of batches(blocks)) {
			if ((await this.missingFrom(round, batch)).length > 0) {
				return;
			}
		}
		if (this.isCurrent(ladder)) {
			tracker.untracedHeld(counted);
		}
	}

	/**
	 * Ask every machine of the round about `blocks`, and return those none of them holds, deleted ones
	 * aside ({@link withoutDeleted}).
	 */
	private async missingFrom(round: Round, blocks: readonly BlockAtRev[]): Promise<BlockAtRev[]> {
		const held = new Set<string>();
		await Promise.all([...round.machines].map(async (peerId) => {
			const answer = await this.options.ask(peerId, { scope: round.scope, blocks });
			if (answer.status === 'unreachable') {
				round.unreachable.add(peerId);
			} else {
				round.reached = true;
			}
			if (answer.status !== 'answered') {
				round.machines.delete(peerId);
			}
			answer.held.forEach((blockId) => held.add(blockId));
		}));
		const unheld = blocks.filter(({ blockId }) => !held.has(blockId));
		const storage = this.options.storageOf(round.scope);
		return round.reached && storage ? await withoutDeleted(storage, unheld) : unheld;
	}
}

/**
 * `blocks`, which another machine lacks, less those whose latest revision in `storage` is their
 * deletion: no push carries a deletion, so a machine that missed the commit may never record it, and
 * there is no content to lose with this device.
 */
export async function withoutDeleted(
	storage: Pick<HoldingsStorage, 'getMetadata' | 'getTransaction'>,
	blocks: readonly BlockAtRev[]
): Promise<BlockAtRev[]> {
	const deleted = await Promise.all(blocks.map(async ({ blockId }) => {
		const latest = (await storage.getMetadata(blockId))?.latest;
		return latest !== undefined && (await storage.getTransaction(blockId, latest.actionId))?.delete === true;
	}));
	return blocks.filter((_, index) => !deleted[index]);
}

/** Every block committed in `storage` at its latest revision, or undefined when it cannot list them. */
export async function listCommittedBlocks(storage: Pick<IRawStorage, 'getMetadata' | 'listBlockIds'>): Promise<BlockAtRev[] | undefined> {
	if (!storage.listBlockIds) {
		return undefined;
	}
	const blocks: BlockAtRev[] = [];
	for await (const blockId of storage.listBlockIds()) {
		const rev = (await storage.getMetadata(blockId))?.latest?.rev;
		if (rev !== undefined) {
			blocks.push({ blockId, rev });
		}
	}
	return blocks;
}

/** The awaited blocks of `scope`, one entry per block at the highest revision any action awaits, which settles the lower ones too. */
function highestRevs(awaited: readonly AwaitedBlock[], scope: string): BlockAtRev[] {
	const revs = new Map<string, number>();
	for (const block of awaited) {
		if (block.scope === scope) {
			revs.set(block.blockId, Math.max(block.rev, revs.get(block.blockId) ?? block.rev));
		}
	}
	return [...revs].map(([blockId, rev]) => ({ blockId, rev }));
}

/**
 * `blocks` in requests of the size a machine answers.
 *
 * NOTE: at the tracker's limit of 16,384 awaited blocks this is 32 requests to each machine in a
 * round, sent one after another, so one asker never fills a machine's stream cap. If rounds that long
 * are seen, ask a machine only about the blocks it has not already said it holds.
 */
export function* batches(blocks: readonly BlockAtRev[]): Generator<readonly BlockAtRev[]> {
	for (let start = 0; start < blocks.length; start += MAX_BLOCKS_PER_HOLDINGS_REQUEST) {
		yield blocks.slice(start, start + MAX_BLOCKS_PER_HOLDINGS_REQUEST);
	}
}
