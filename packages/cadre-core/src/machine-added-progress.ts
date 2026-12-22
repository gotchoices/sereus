import debug from 'debug';
import { actionId, ENDED_ACTION_RETENTION_MS, type ActionGap, type ActionProgress, type ActionProgressTracker } from './action-progress.js';
import type { BlockAtRev, BlockHoldingsAnswer } from './block-holdings-protocol.js';
import { catchUpShortfall, type PeerJoinBackfillResult } from './peer-join-backfill.js';
import type { CadrePeerRow, CatchUpShortfall, ClaimNodeResult } from './types.js';

const log = debug('sereus:cadre:machine-added-progress');

/**
 * How long a machine added by a seed is waited for before its seed counts as never applied. As long as
 * an ended action is kept, so the records of unused seeds do not pile up.
 */
export const SEED_UNUSED_AFTER_MS = ENDED_ACTION_RETENTION_MS;

const MACHINE_REMOVED = 'machine-removed';
const SEED_UNUSED = 'seed-unused';

/** Asked of a block that counts as held at whatever revision the machine has: later ones were committed to a cohort. */
const ANY_REVISION = 0;

export interface MachineAddedProgressOptions {
	readonly tracker: ActionProgressTracker;
	/** Whether the machine is connected to this one as a machine of the cadre. */
	isConnected(peerId: string): boolean;
	/** Whether this machine keeps an address it dials the machine at. */
	hasDialTarget(peerId: string): boolean;
	/** Whether this machine pushes its control database to the machines that connect. */
	pushesToPeers(): boolean;
	/** `ControlGenesisHoldings.blockIds`. */
	genesisBlockIds(): Promise<readonly string[] | undefined>;
	/** `askBlockHoldings` about the control database. Never rejects. */
	ask(peerId: string, blocks: readonly BlockAtRev[]): Promise<BlockHoldingsAnswer>;
}

/**
 * Follows each machine this one adds, by claim or by seed, until that machine holds the control database
 * (docs/cadre/action-progress.md → "Adding a machine"). It listens to the pushes this machine makes, and
 * asks the new machine itself, because another machine's push may have been the one that reached it.
 */
export class MachineAddedProgress {
	/** Machines whose row is being written now, so what the rows say of them is not settled yet. */
	private readonly adding = new Set<string>();
	private readonly asking = new Set<string>();

	constructor(private readonly options: MachineAddedProgressOptions) {}

	/**
	 * The machine's row is about to be written. A record of the machine that has ended starts over, however
	 * it ended: it may have been removed and be added again, holding nothing. Returns the action's id.
	 */
	begin(peerId: string, by: 'seed' | 'claim'): string {
		const { tracker } = this.options;
		this.adding.add(peerId);
		const { id } = tracker.begin('machine-added', peerId, 'held', { startOver: true });
		tracker.giveUpAt(id, by === 'seed' ? Date.now() + SEED_UNUSED_AFTER_MS : undefined);
		this.show(peerId);
		return id;
	}

	/** The row was refused. */
	withdraw(peerId: string): void {
		this.adding.delete(peerId);
		this.options.tracker.withdraw(actionOf(peerId));
	}

	/** The row is stored, written now or by an earlier add. */
	added(peerId: string): void {
		this.adding.delete(peerId);
		// An add that found the row in place committed nothing for the action to be counted by.
		this.options.tracker.reach(actionOf(peerId), 'local');
		this.review(peerId);
	}

	/** Connections, dial targets or the cadre's members may have changed. */
	machinesChanged(): void {
		for (const { subject } of this.unfinished()) {
			this.review(subject);
		}
	}

	/** A push of this machine's whole control database to `peerId` ended. Called for every machine, added here or not. */
	pushed(peerId: string, run: PeerJoinBackfillResult): void {
		// Neither kind of block is known to have content the machine lacks, so it is asked rather than taken to hold them.
		const skipped = run.uncommitted > 0 || run.unmaterialized > 0;
		this.caughtUp(peerId, catchUpShortfall(run) ?? (skipped ? 'push-incomplete' : undefined));
	}

	/** The machine holds this machine's control database, or `incomplete` says why it is not known to. */
	caughtUp(peerId: string, incomplete: ClaimNodeResult['incomplete']): void {
		if (!this.isFollowed(peerId)) {
			return;
		}
		if (incomplete === undefined) {
			this.options.tracker.reach(actionOf(peerId), 'held');
			return;
		}
		// One that never came back is what `never-connected` says already.
		this.review(peerId, incomplete === 'never-reconnected' ? undefined : incomplete);
	}

	/** The machines followed whose row is stored. List them before reading the rows: one added during the read is not in it. */
	followed(): string[] {
		return this.unfinished().filter(({ reached }) => reached !== undefined).map(({ subject }) => subject);
	}

	/** An owner removed the machine from the cadre, on this machine or another. */
	removed(peerId: string): void {
		this.options.tracker.abandon(actionOf(peerId), MACHINE_REMOVED);
	}

	/** The cadre's machine rows as just read, which are not all of them if there are none. */
	rowsRead(rows: readonly Pick<CadrePeerRow, 'peerId' | 'sig'>[]): void {
		const byPeerId = new Map(rows.map((row) => [row.peerId, row]));
		for (const progress of this.unfinished()) {
			if (!this.adding.has(progress.subject)) {
				this.settleAgainst(byPeerId.get(progress.subject), progress);
			}
		}
	}

	private settleAgainst(row: Pick<CadrePeerRow, 'sig'> | undefined, { id, reached, awaiting }: ActionProgress): void {
		const { tracker } = this.options;
		if (reached === undefined) {
			// An earlier run stopped while adding it: before the row was written, or before that was saved here.
			if (row) {
				tracker.reach(id, 'local');
			} else {
				tracker.withdraw(id);
			}
			return;
		}
		// A row the machine has signed shows that it applied the seed, though it has not connected here.
		const unused = awaiting.some(({ gap }) => gap === 'never-connected') && !row?.sig;
		if (unused && tracker.isOverdue(id)) {
			tracker.expire(id, SEED_UNUSED);
		}
	}

	private unfinished(): ActionProgress[] {
		return this.options.tracker.list({ kind: 'machine-added', unfinished: true });
	}

	private isFollowed(peerId: string): boolean {
		const progress = this.options.tracker.get(actionOf(peerId));
		return progress?.reached !== undefined && progress.outcome === undefined;
	}

	private review(peerId: string, cause?: CatchUpShortfall): void {
		this.show(peerId, cause);
		void this.askMachine(peerId);
	}

	private show(peerId: string, cause?: CatchUpShortfall): void {
		const { tracker } = this.options;
		const id = actionOf(peerId);
		const named = tracker.get(id)?.awaiting[0];
		const pursuing = this.options.isConnected(peerId) || this.options.hasDialTarget(peerId);
		tracker.setAwaiting(id, [this.gapOf(peerId, named, cause)], pursuing);
	}

	/** What the machine lacks: `cause` if given, else what was `named` before, unless it has connected since. */
	private gapOf(peerId: string, named: ActionGap | undefined, cause: CatchUpShortfall | undefined): ActionGap {
		const everConnected = cause !== undefined || named?.gap === 'catch-up-incomplete' || this.options.isConnected(peerId);
		if (!everConnected) {
			return { gap: 'never-connected', peerId };
		}
		if (!this.options.pushesToPeers()) {
			return { gap: 'catch-up-incomplete', peerId, cause: 'no-catch-up' };
		}
		const before = named?.gap === 'catch-up-incomplete' ? named.cause : 'push-incomplete';
		return { gap: 'catch-up-incomplete', peerId, cause: cause ?? before };
	}

	/**
	 * Settle the action if the machine says that it holds the blocks the control database was founded
	 * with. Those are the ones that may have had a single holder; the rest were committed to a cohort.
	 * No answer, or a refusal while the machine does not know this one as a member yet, says nothing.
	 *
	 * It is asked again whenever {@link machinesChanged} says so, which each reconcile pass does.
	 *
	 * NOTE: about a hundred blocks, in one request. If the control schema ever founds enough collections
	 * to pass `MAX_BLOCKS_PER_HOLDINGS_REQUEST`, ask in batches as `block-holdings-prober.ts` does.
	 */
	private async askMachine(peerId: string): Promise<void> {
		if (!this.isFollowed(peerId) || this.asking.has(peerId) || !this.options.isConnected(peerId)) {
			return;
		}
		this.asking.add(peerId);
		try {
			const blockIds = await this.options.genesisBlockIds();
			if (!blockIds) {
				log('this machine does not hold the whole start of the control database, so it cannot ask %s about it', peerId);
				return;
			}
			const { held } = await this.options.ask(peerId, blockIds.map((blockId) => ({ blockId, rev: ANY_REVISION })));
			const has = new Set(held);
			log('%s holds %d of the %d blocks the control database was founded with', peerId, has.size, blockIds.length);
			if (blockIds.every((blockId) => has.has(blockId))) {
				this.caughtUp(peerId, undefined);
			}
		} catch (error) {
			log('asking %s whether it holds the control database failed; asking again later: %o', peerId, error);
		} finally {
			this.asking.delete(peerId);
		}
	}
}

function actionOf(peerId: string): string {
	return actionId('machine-added', peerId);
}
