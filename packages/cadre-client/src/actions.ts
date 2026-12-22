/**
 * How far each thing this device was asked to do has got toward the person's other machines:
 * cadre-core's `ActionProgress` records (docs/cadre/action-progress.md), read synchronously by a
 * screen. The stores over them are in `stores.ts`.
 */
import type { ActionKind, ActionProgress, ActionProgressFilter } from '@serfab/cadre-core';

export type { ActionGap, ActionKind, ActionMilestone, ActionOutcome, ActionProgress, ActionProgressFilter } from '@serfab/cadre-core';

/**
 * This device's action records. Empty until its node has first come up; while the node is stopped or
 * restarting, as they last stood. A record is replaced when it changes, so the same object is the same progress.
 */
export interface ActionsModel {
	/** The record with this `ActionProgress.id`, or undefined when there is none. */
	get(id: string): ActionProgress | undefined;
	/** The records `filter` selects, in no particular order. */
	list(filter?: ActionProgressFilter): ActionProgress[];
	/** The record of the action of `kind` on `subject` (`ActionProgress.subject`): a strand id, an extension id, `'control'`. */
	forSubject(kind: ActionKind, subject: string): ActionProgress | undefined;
}

/** What a display of progress needs. */
export interface ActionsView {
	actions: ActionsModel;
	changes: { actions(onChange: () => void): () => void };
}

/**
 * Whether the person's other machines hold everything a standing record of writes (`control-writes`,
 * or an extension's `extension-writes`) counts. Null when nothing says: there is no record, as for an
 * extension never opened on this device, or it ended with its extension uninstalled.
 */
export function writesHeld(record: ActionProgress | undefined): boolean | null {
	if (!record || record.outcome !== undefined) return null;
	return record.reached === record.target;
}

/** What the actions of `kind` among `actions` are about: for `strand-founding`, the strands a list marks. */
export function subjectsOf(actions: readonly ActionProgress[], kind: ActionKind): ReadonlySet<string> {
	return new Set(actions.filter(action => action.kind === kind).map(action => action.subject));
}
