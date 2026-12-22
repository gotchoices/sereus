/**
 * The actions model over a running node: every record of the node's, copied whenever one may have changed.
 */
import { actionId, matchesActionFilter, type ActionProgress, type CadreNode } from '@serfab/cadre-core';
import type { ActionsModel } from '../actions.js';
import type { CadreNodeHost } from './host.js';

type Records = ReadonlyMap<string, ActionProgress>;

export interface Actions {
	actions: ActionsModel;
	/** Some record changed, appeared or went. */
	onChange(listener: () => void): () => void;
}

export function createActions(host: CadreNodeHost): Actions {
	const listeners = new Set<() => void>();
	let records: Records = new Map();
	/** The node the records are of; kept once it stops, since a removal is reported by a node going down. */
	let source: CadreNode | null = null;

	/**
	 * Every signal re-reads the whole list, so an event's own payload is never used: a node that comes up
	 * needs no replay, and a record dropped with no event of its own goes at the next change.
	 */
	const reload = () => {
		source = host.node ?? source;
		if (!source) return;
		const now = recordsOf(source);
		if (sameRecords(records, now)) return;
		records = now;
		for (const listener of [...listeners]) listener();
	};
	reload();
	host.on('action:progress', reload);
	// A node has come up: one signal or the other, by host. An edge node's `node` is still null at `control:connected`.
	host.on('control:connected', reload);
	host.onReachabilityChange(reload);
	host.on('cadre:removed', reload);

	return {
		actions: {
			get: id => records.get(id),
			list: filter => [...records.values()].filter(record => matchesActionFilter(record, filter)),
			forSubject: (kind, subject) => records.get(actionId(kind, subject)),
		},
		onChange(listener) {
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		},
	};
}

/** None once an owner has removed this device: nothing it did there is on its way to that party any more. */
function recordsOf(node: CadreNode): Records {
	return new Map(node.removedFromCadre() ? [] : node.listActionProgress().map(record => [record.id, record]));
}

/** A record is replaced when it changes, so identity settles it. */
function sameRecords(a: Records, b: Records): boolean {
	return a.size === b.size && [...a].every(([id, record]) => b.get(id) === record);
}
