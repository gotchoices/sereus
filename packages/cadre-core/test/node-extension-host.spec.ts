import { describe, it, expect, vi } from 'vitest';
import type { Libp2p } from '@libp2p/interface';
import type { IKVStore } from '@optimystic/db-p2p';
import type { Database } from '@quereus/quereus';
import { ExtensionNotInstalledError, type ExtensionDefinition, type ExtensionHandle } from '../src/extension-manager.js';
import { NodeExtensionHost, type NodeExtensionManagerHandle } from '../src/node-extension-host.js';
import {
	NODE_EXTENSION_API_VERSION,
	type NodeExtensionContext,
	type NodeExtensionEntry,
	type NodeExtensionModule,
} from '../src/node-extension.js';
import { extensionProtocolId, isValidExtensionProtocolName, InvalidExtensionProtocolNameError } from '../src/node-extension-protocol.js';

/**
 * **What this protects: when a package an operator loaded is allowed to act for the party, and
 * what one misbehaving package costs.** Both are invisible from outside the host — a package that
 * never started looks exactly like one with nothing to do, and a package that took the node down
 * with it would look like a node that crashed.
 *
 * The cases:
 *
 *  - **The four verdicts of one pass, and that the pass is idempotent.** The whole design rests on
 *    the party's live `Extension` row being what activates a loaded package, so each of "row /
 *    no row" by "active / not active" is driven here, and a second pass over an active package
 *    must not start it twice.
 *  - **A tombstone runs `stop()` before the handle is put down, and the protocols go first.** The
 *    release hook exists for exactly this: a `stop()` against a closed database silently loses
 *    whatever the package was flushing, and a protocol still registered would hand a new request
 *    to a package that is winding up.
 *  - **A package whose `start` throws is disabled alone.** The isolation claim, stated as one
 *    package failing while the next one in the same pass still activates.
 *  - **Two packages cannot see each other's node-local keys.** `list('')` is the one call that
 *    could leak them, because it is the only one with no key to namespace.
 *  - **Two modules claiming one extension id are refused before the node starts.** At the
 *    activation pass one of them would silently win.
 *
 * The manager, the control node and the key-value store are fakes, so no libp2p node, control
 * database or storage is built. The real seams are covered where they live:
 * `extension-manager.spec.ts` for what `open` refuses, `control-protocol-guard.spec.ts` for the
 * class an extension protocol gets, and `node-extension-fixture.spec.ts` for the whole mechanism
 * over a real control network.
 */

const SCHEMA = 'declare schema x { }';

/** A module as a loaded package's `exports`; `overrides` replaces `start`/`stop` for a case. */
function fakeEntry(id: string, overrides: Partial<NodeExtensionModule> = {}): NodeExtensionEntry {
	const definition: ExtensionDefinition = { id, schemaVersion: 1, schema: SCHEMA };
	return {
		module: `@example/${id}`,
		exports: { hostApiVersion: NODE_EXTENSION_API_VERSION, definition, start: () => undefined, ...overrides },
	};
}

/** The node the host reads off: a party's rows, its handles, its control node and its local store. */
interface FakeNode {
	/** Extension ids the party has a live `Extension` row for; a case adds and removes them. */
	readonly rows: Set<string>;
	readonly manager: NodeExtensionManagerHandle;
	/** Every step that has an order worth asserting, as it happened. */
	readonly order: string[];
	/** Every id reported through the install edge (`extension:installed`), in order. */
	readonly installed: string[];
	/** The node-local store behind every package's slot, so a case can read the stored keys. */
	readonly keys: Map<string, string>;
	/** What another machine's uninstall does here: the release first, then the handle's database. */
	tombstone(id: string): Promise<void>;
	host(entries: readonly NodeExtensionEntry[]): NodeExtensionHost;
}

function fakeNode(): FakeNode {
	const rows = new Set<string>();
	const order: string[] = [];
	const installed: string[] = [];
	const keys = new Map<string, string>();
	const releases = new Map<string, () => Promise<void>>();

	const store: IKVStore = {
		get: async (key) => keys.get(key),
		set: async (key, value) => { keys.set(key, value); },
		delete: async (key) => { keys.delete(key); },
		list: async (prefix) => [...keys.keys()].filter((key) => key.startsWith(prefix)),
	};
	const controlNode = {
		handle: async (protocol: string) => { order.push(`handle:${protocol}`); },
		unhandle: async (protocol: string) => { order.push(`unhandle:${protocol}`); },
	} as unknown as Pick<Libp2p, 'handle' | 'unhandle'>;
	const manager: NodeExtensionManagerHandle = {
		open: async (def) => {
			if (!rows.has(def.id)) {
				throw new ExtensionNotInstalledError(def.id);
			}
			order.push(`open:${def.id}`);
			// The handle is a pass-through: the host hands `database` and `offline` to the package
			// and reads neither.
			return { id: def.id, schemaVersion: def.schemaVersion, database: {} as Database } as ExtensionHandle;
		},
		registerRelease: (id, release) => {
			releases.set(id, release);
			return () => { releases.delete(id); };
		},
	};

	return {
		rows, manager, order, installed, keys,
		async tombstone(id) {
			// `ExtensionManager.closeHandle`'s own order: the release callback, then the database.
			rows.delete(id);
			const release = releases.get(id);
			releases.delete(id);
			if (release) {
				await release();
			}
			order.push(`close:${id}`);
		},
		host(entries) {
			return new NodeExtensionHost({
				partyId: 'party-under-test',
				modules: entries,
				extensions: () => manager,
				controlNode: () => controlNode,
				nodeLocalStore: async () => store,
				subscribeStrandActivity: () => () => undefined,
				onInstalled: (id) => installed.push(id),
			});
		},
	};
}

/** Run `body` with `console.warn` silenced — the host warns on every package it disables. */
async function withoutWarnings(body: () => Promise<void>): Promise<void> {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
	try {
		await body();
	} finally {
		warn.mockRestore();
	}
}

describe('when a loaded extension package may act for the party', () => {
	it('activates only while the party holds a live row for it, and one more pass changes nothing', async () => {
		const node = fakeNode();
		const started: NodeExtensionContext[] = [];
		const host = node.host([fakeEntry('notes', { start: (context) => { started.push(context); } })]);
		host.arm();

		// No row, not active: idle, naming the party's consent as what is missing, and no install edge.
		await host.runActivationPass('spec');
		expect(host.status()).toEqual([{
			module: '@example/notes', extensionId: 'notes', state: 'idle',
			detail: expect.stringContaining('has not installed') as unknown as string,
		}]);
		expect(started, 'nothing may run for a party that did not install it').toEqual([]);
		expect(node.installed).toEqual([]);

		// A row, not active: opened, started, and reported as the install edge a package needs.
		node.rows.add('notes');
		await host.runActivationPass('spec');
		expect(host.status()).toEqual([{ module: '@example/notes', extensionId: 'notes', state: 'active' }]);
		expect(started).toHaveLength(1);
		expect(started[0]).toMatchObject({ extensionId: 'notes', partyId: 'party-under-test' });
		expect(node.installed).toEqual(['notes']);

		// A row, already active: nothing. A second `start` would run a package's setup twice over one
		// handle, and a second `open` would cost a control read every pass.
		await host.runActivationPass('spec');
		expect(started, 'an active package is started once').toHaveLength(1);
		expect(node.order.filter((step) => step === 'open:notes')).toHaveLength(1);

		// No row, active: deactivated through the release hook, and idle again rather than failed.
		await node.tombstone('notes');
		expect(host.status()[0]).toMatchObject({ state: 'idle' });
		expect(started[0]!.signal.aborted, 'the context is aborted when the package stops').toBe(true);

		await host.stop();
	});

	it('stops a package before its handle is put down, with its protocols unregistered first', async () => {
		const node = fakeNode();
		node.rows.add('notes');
		const host = node.host([fakeEntry('notes', {
			start: async (context) => { await context.registerProtocol('notify/1.0.0', () => undefined); },
			stop: () => { node.order.push('stop:notes'); },
		})]);
		host.arm();
		await host.runActivationPass('spec');
		expect(node.order).toEqual(['open:notes', 'handle:/sereus/ext/notes/notify/1.0.0']);

		await node.tombstone('notes');

		// The order is the whole claim: no new inbound request can reach a package that is winding
		// up, and `stop()` still has the database it may be flushing into.
		expect(node.order).toEqual([
			'open:notes',
			'handle:/sereus/ext/notes/notify/1.0.0',
			'unhandle:/sereus/ext/notes/notify/1.0.0',
			'stop:notes',
			'close:notes',
		]);
		await host.stop();
	});

	it('disables a package whose start throws and activates the next one anyway', async () => {
		await withoutWarnings(async () => {
			const node = fakeNode();
			node.rows.add('broken');
			node.rows.add('notes');
			let notesStarted = false;
			const host = node.host([
				fakeEntry('broken', { start: () => { throw new Error('the package is broken'); } }),
				fakeEntry('notes', { start: () => { notesStarted = true; } }),
			]);
			host.arm();
			await host.runActivationPass('spec');

			expect(host.status()).toEqual([
				{
					module: '@example/broken', extensionId: 'broken', state: 'failed',
					detail: expect.stringContaining('the package is broken') as unknown as string,
				},
				{ module: '@example/notes', extensionId: 'notes', state: 'active' },
			]);
			expect(notesStarted, 'one package\'s throw is not the next package\'s problem').toBe(true);

			// And it stays disabled: a package that threw on start throws again, so neither the next
			// pass nor the backstop may retry it. A node restart is the operator's remedy.
			await host.runActivationPass('spec');
			expect(host.status()[0]).toMatchObject({ state: 'failed' });
			await host.stop();
		});
	});

	it('shows each package only its own node-local keys', async () => {
		const node = fakeNode();
		node.rows.add('notes');
		node.rows.add('memos');
		const contexts = new Map<string, NodeExtensionContext>();
		const host = node.host([
			fakeEntry('notes', { start: (context) => { contexts.set('notes', context); } }),
			fakeEntry('memos', { start: (context) => { contexts.set('memos', context); } }),
		]);
		host.arm();
		await host.runActivationPass('spec');

		await contexts.get('notes')!.local.set('cursor', 'n-1');
		await contexts.get('notes')!.local.set('seen/peer-a', 'yes');
		await contexts.get('memos')!.local.set('cursor', 'm-1');

		// `list('')` is the only call with no key to namespace, so it is where a leak would show. The
		// keys come back as the package wrote them, with nothing of the other package's.
		expect(await contexts.get('notes')!.local.list('')).toEqual(['cursor', 'seen/peer-a']);
		expect(await contexts.get('memos')!.local.list('')).toEqual(['cursor']);
		expect(await contexts.get('memos')!.local.get('cursor')).toBe('m-1');
		// And what is stored is namespaced per package, under the one prefix the offline journal
		// cannot produce.
		expect([...node.keys.keys()].sort()).toEqual([
			'sereus-ext/memos/cursor', 'sereus-ext/notes/cursor', 'sereus-ext/notes/seen/peer-a',
		]);

		await host.stop();
	});

	it('refuses two packages that claim one extension id, naming both modules', () => {
		const node = fakeNode();
		const second: NodeExtensionEntry = { ...fakeEntry('notes'), module: '@example/other-notes' };
		expect(() => node.host([fakeEntry('notes'), second]))
			.toThrow(/@example\/notes.*@example\/other-notes.*"notes"/s);
	});
});

describe('the protocol id an extension package serves', () => {
	it('builds one id per extension and name', () => {
		expect(extensionProtocolId('notes', 'notify/1.0.0')).toBe('/sereus/ext/notes/notify/1.0.0');
	});

	// The name is the one half a package supplies, so every way of reaching outside its own prefix —
	// or of naming something that is not one protocol — is refused here rather than registered.
	it.each([
		['', 'empty'],
		['notify', 'no version'],
		['notify/1.0', 'a two-part version'],
		['notify/1.0.0.0', 'a four-part version'],
		['notify/1.0.0/extra', 'a second slash'],
		['../notify/1.0.0', 'a parent segment'],
		['./notify/1.0.0', 'a dot segment'],
		['Notify/1.0.0', 'an uppercase letter'],
		['notify/v1.0.0', 'a non-numeric version'],
		['notify/01.0.0', 'a zero-padded version'],
		['no tify/1.0.0', 'a space'],
		['notify//1.0.0', 'an empty segment'],
	])('refuses %j (%s)', (name) => {
		expect(isValidExtensionProtocolName(name)).toBe(false);
		expect(() => extensionProtocolId('notes', name)).toThrow(InvalidExtensionProtocolNameError);
	});
});
