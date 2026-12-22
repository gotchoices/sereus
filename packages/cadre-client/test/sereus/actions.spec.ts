/**
 * The actions model over a stand-in node: what it knows before a node is up, while one runs, and
 * once another has taken its place, and the settings mark read from it.
 */
import { describe, expect, it } from 'vitest';
import type { ActionProgress, CadreNode } from '@serfab/cadre-core';
import { settingsSavedStore, unfinishedActionsStore, type ActionsView } from '../../src/index.js';
import { createActions } from '../../src/sereus/actions.js';
import type { CadreNodeHost } from '../../src/sereus/host.js';

function record(over: Pick<ActionProgress, 'id' | 'kind' | 'subject'> & Partial<ActionProgress>): ActionProgress {
	return { startedAt: 1, updatedAt: 1, reached: 'local', target: 'held', awaiting: [], pursuing: true, ...over };
}

const founding = record({ id: 'strand-founding:s1', kind: 'strand-founding', subject: 's1' });
const controlWrites = record({ id: 'control-writes', kind: 'control-writes', subject: 'control' });
const chatWrites = record({ id: 'extension-writes:chat', kind: 'extension-writes', subject: 'chat' });
const held = (progress: ActionProgress): ActionProgress => ({ ...progress, reached: 'held', pursuing: false });

/** A node holding `records`, by id. */
function fakeNode(...records: ActionProgress[]) {
	const byId = new Map(records.map(r => [r.id, r]));
	let removed = false;
	const node = {
		listActionProgress: () => [...byId.values()],
		removedFromCadre: () => (removed ? { partyId: 'party' } : null),
	} as unknown as CadreNode;
	return { node, put: (r: ActionProgress) => { byId.set(r.id, r); }, remove: () => { removed = true; } };
}

/** A host with no node until `attach`, and the model over it. */
function setup() {
	const handlers = new Map<string, () => void>();
	let restarted = () => {};
	let node: CadreNode | null = null;
	const host = {
		get node() { return node; },
		on: (event: string, handler: () => void) => { handlers.set(event, handler); return () => {}; },
		onReachabilityChange: (handler: () => void) => { restarted = handler; return () => {}; },
	} as unknown as CadreNodeHost;
	const { actions, onChange } = createActions(host);
	const view: ActionsView = { actions, changes: { actions: onChange } };
	return {
		view,
		attach: (next: CadreNode | null) => { node = next; restarted(); },
		fire: (event: string) => handlers.get(event)?.(),
	};
}

describe('the actions model', () => {
	it('is empty before a node is up, then loads its records and follows each change', () => {
		const { view, attach, fire } = setup();
		const unfinished = unfinishedActionsStore(view);
		const seen: string[][] = [];
		unfinished.subscribe(actions => seen.push(actions.map(a => a.id)));
		expect(view.actions.list()).toEqual([]);

		const phone = fakeNode(founding, held(controlWrites));
		attach(phone.node);
		expect(view.actions.get('strand-founding:s1')).toBe(founding);
		expect(view.actions.forSubject('strand-founding', 's1')).toBe(founding);
		expect(view.actions.list({ kind: 'control-writes' })).toHaveLength(1);

		phone.put(held(founding));
		fire('action:progress');
		expect(view.actions.get('strand-founding:s1')?.reached).toBe('held');
		expect(seen).toEqual([[], ['strand-founding:s1'], []]);
	});

	it('keeps its records while the node is down, and takes the next node\'s in their place', () => {
		const { view, attach } = setup();
		attach(fakeNode(founding, controlWrites).node);
		let changes = 0;
		view.changes.actions(() => { changes++; });

		attach(null);
		expect(view.actions.list()).toHaveLength(2);
		expect(changes).toBe(0);

		attach(fakeNode(held(controlWrites)).node);
		expect(view.actions.list().map(a => [a.id, a.reached])).toEqual([['control-writes', 'held']]);
		expect(changes).toBe(1);
	});

	it('has none once an owner has removed this device, though its node has gone', () => {
		const { view, attach } = setup();
		const phone = fakeNode(founding);
		attach(phone.node);
		phone.remove();
		attach(null);
		expect(view.actions.list()).toEqual([]);
	});
});

describe('settingsSavedStore', () => {
	it('reads everything written to the cadre, or one extension\'s own record', () => {
		const { view, attach, fire } = setup();
		const all = settingsSavedStore(view);
		const chat = settingsSavedStore(view, 'chat');
		all.subscribe(() => {});
		chat.subscribe(() => {});
		const mark = () => [all.get(), chat.get()];
		expect(mark(), 'no node yet').toEqual([false, false]);

		const phone = fakeNode(held(controlWrites));
		attach(phone.node);
		expect(mark(), 'the extension was never opened here').toEqual([true, false]);

		phone.put(controlWrites);
		phone.put(held(chatWrites));
		fire('action:progress');
		expect(mark(), 'another write is on its way').toEqual([false, true]);

		phone.put({ ...held(chatWrites), outcome: 'abandoned' });
		fire('action:progress');
		expect(mark(), 'the extension was uninstalled').toEqual([false, false]);
	});
});
