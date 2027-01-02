/**
 * The stores a cadre screen binds to. Each reads through a view (`CadreView`,
 * `ReachabilityView`), so it works over the Sereus client, an app's mock, or an app's
 * whole model when that has the same two members.
 */
import { writesHeld, type ActionProgress, type ActionsView } from './actions.js';
import type { CadreStatus, CadreView, InvitationReadiness, InvitationsView, Reachability, ReachabilityView } from './model.js';
import { writable, type Readable } from './store.js';
import { cadreOk } from './result.js';
import { loader, type Loader } from './loader.js';

/** How often a store re-reads with nothing announcing a change, while subscribed. */
export interface StoreOptions {
	/** Milliseconds; 0 turns the poll off. Default 30 s. */
	pollMs?: number;
}

/**
 * The cadre: this device, the person's other machines, and whether it is an enrolled owner. Re-read on every
 * change that has an event: this node starting or stopping, a machine connecting or dropping, the
 * cadron preferences. The poll catches what has none: a machine added or removed on another
 * device (it arrives by control replication), and a machine's `lastSeenAt` ageing, so its
 * presence turns from recent to quiet. A store kept subscribed app-wide (a status badge) can poll
 * less often, or not at all if those can wait for the next screen.
 */
export function cadreStore(view: CadreView, opts: StoreOptions = {}): Loader<CadreStatus> {
	return loader({
		load: () => view.cadre.status(),
		changes: onChange => view.changes.cadre(onChange),
		pollMs: opts.pollMs ?? 30_000,
	});
}

/**
 * Reachability: can anybody answer an invitation from this device, which relays it is
 * configured with, and whether the relay reservation holds — read live, because a
 * configured relay is not a working one and a reservation can be lost after it was
 * granted. Re-read when this device's addresses change; a slow backstop poll covers a
 * change no event announces (a machine of the party's coming up or going quiet).
 */
export function reachabilityStore(view: ReachabilityView, opts: StoreOptions = {}): Loader<Reachability> {
	return loader({
		load: async () => cadreOk(await view.reachability.get()),
		changes: onChange => view.changes.reachability(onChange),
		debounceMs: 250,
		pollMs: opts.pollMs ?? 30_000,
	});
}

/**
 * Whether the invitation `token` is ready to hand out (`InvitationReadiness`), live: it turns
 * `ready` once one of the machines the invitation names can answer a join through it, and until
 * then says what those machines are missing. cadre-core asks them whether or not a store is
 * subscribed, and keeps the answer across a restart.
 */
export function invitationReadinessStore(view: InvitationsView, token: string): Readable<InvitationReadiness> {
	return live(() => view.invitations.readiness(token), onChange => view.changes.invitations(onChange), sameReadiness);
}

/** One action's record, by its `ActionProgress.id`; undefined while there is none. */
export function actionProgressStore(view: ActionsView, id: string): Readable<ActionProgress | undefined> {
	return live(() => view.actions.get(id), onChange => view.changes.actions(onChange));
}

/**
 * Everything still on its way to the person's other machines, for one "do not close yet" indicator.
 * Empty before the node has first come up, which is not the same as everything having arrived.
 */
export function unfinishedActionsStore(view: ActionsView): Readable<ActionProgress[]> {
	return live(() => view.actions.list({ unfinished: true }), onChange => view.changes.actions(onChange), sameItems);
}

/**
 * Whether another machine of the person's holds every setting saved on this device: those in the
 * extension `extensionId`, or, with no id, everything this device wrote to its cadre, extensions
 * included. False too while nothing says so (`writesHeld`), and for as long as a write the
 * extension's queue gave up is not acknowledged (docs/cadre/cadre-client.md → "Showing progress").
 */
export function settingsSavedStore(view: ActionsView, extensionId?: string): Readable<boolean> {
	const record = () => extensionId === undefined
		? view.actions.forSubject('control-writes', 'control')
		: view.actions.forSubject('extension-writes', extensionId);
	return live(() => writesHeld(record()) === true, onChange => view.changes.actions(onChange));
}

/** A store over a synchronous read, taken again when it is first subscribed to and at each change. A value the `same` as the one held does not replace it. */
function live<T>(read: () => T, changes: (onChange: () => void) => () => void, same: (held: T, now: T) => boolean = Object.is): Readable<T> {
	return writable<T>(read(), (_set, update) => {
		const refresh = () => update(held => {
			const now = read();
			return same(held, now) ? held : now;
		});
		refresh();
		return changes(refresh);
	});
}

function sameReadiness(a: InvitationReadiness, b: InvitationReadiness): boolean {
	return a.state === b.state && sameItems(a.missing, b.missing);
}

function sameItems<T>(a: readonly T[], b: readonly T[]): boolean {
	return a.length === b.length && a.every((item, i) => item === b[i]);
}
