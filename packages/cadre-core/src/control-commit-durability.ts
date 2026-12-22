import type { WriteDurability } from '@optimystic/db-core';
import type { SqlCommitDurability } from '@serfab/quereus-plugin-sereus';
import { isHeldElsewhere, machinesAwaited } from './commit-durability.js';

/**
 * What one commit on the control database wrote, and whether it survives this machine stopping for
 * good. The control-side twin of `StrandCommitDurability`.
 *
 * Nothing keeps these for a later read: a control write's transaction id is not returned to its
 * caller, and a retry runs under a new one. The standing `control-writes` action is what an app reads.
 * A commit through an extension is not one of these: the app has it from `ExtensionHandle.offline`.
 */
export interface ControlCommitDurability {
	readonly transactionId: string;
	/** Qualified names of the tables the commit wrote, as {@link report} keys them: `cadrecontrol.Strand`, the schema in lower case. */
	readonly tables: readonly string[];
	/**
	 * Another machine of the cadre holds every block the commit wrote. Every member of a control
	 * cohort is a cadre machine, or a device this one is admitting.
	 */
	readonly heldElsewhere: boolean;
	/**
	 * When {@link heldElsewhere} is false: `control:commit-held` will fire for this commit if it
	 * reaches the others while this node runs. False means no event will name this commit again.
	 */
	readonly followed: boolean;
	/**
	 * Control peer ids of the cadre machines connected now that are not confirmed to hold this
	 * commit. Empty when {@link heldElsewhere} is true. A machine that is offline is not listed.
	 */
	readonly awaitedMachines: readonly string[];
	/** The plugin's report, for per-table detail. */
	readonly report: SqlCommitDurability;
}

/** A control commit that was held only below full replication is now held by every member of its cohort. */
export interface ControlCommitHeld {
	readonly transactionId: string;
}

/**
 * What a control database tells its owner about its commits. Each is called synchronously inside
 * the commit, with the write lock held, so none may write to the control database.
 */
export interface ControlCommitListeners {
	/** `actionId` is the action the write was made for (`ControlWriteOptions.actionId`), if any. */
	onCommitDurability?: (commit: ControlCommitDurability, actionId: string | undefined) => void;
	onCommitHeld?: (event: ControlCommitHeld) => void;
	/**
	 * The empty collections committed when the party is founded, one answer each. They are committed
	 * outside any transaction, so the plugin reports no commit for them.
	 */
	onCollectionsCreated?: (durability: readonly (WriteDurability | undefined)[]) => void;
	/** Control peer ids of the cadre machines connected now, for {@link ControlCommitDurability.awaitedMachines}. */
	connectedMachines?: () => readonly string[];
}

export function controlCommitDurability(report: SqlCommitDurability, connectedMachines: readonly string[]): ControlCommitDurability {
	const { overall } = report.durability;
	return Object.freeze({
		transactionId: report.transactionId,
		tables: Object.freeze([...report.tables.keys()]),
		heldElsewhere: isHeldElsewhere(overall),
		followed: report.followed,
		awaitedMachines: machinesAwaited(overall, connectedMachines, (peerId) => peerId),
		report
	});
}
