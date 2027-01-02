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
	type NodeExtensionStrand,
	type NodeExtensionStrandActivity,
} from '../src/node-extension.js';
import type { SAppConfig } from '../src/types.js';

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
 *  - **Two packages cannot see each other's node-local keys**, and no package can write the one key
 *    that would fabricate a block id. `list('')` is the call a leak would show in, because it is the
 *    only one with no key to namespace.
 *  - **A protocol registered as the package was being stopped is unregistered again.** Otherwise it
 *    would serve the party's members a package nothing is running, for the life of the node.
 *  - **An arrival listener that throws disables its own package only.** The third way a package can
 *    fail, and the one that arrives on a path no peer triggers.
 *  - **A package hears the party's reachable machines once per change, and calls only them.** A
 *    node reports many edges that leave the set as it was, and a call to a peer outside it would
 *    let a package reach a relay or a stranger the node is connected to.
 *  - **Two modules claiming one extension id are refused before the node starts.** At the
 *    activation pass one of them would silently win.
 *
 * The manager, the control node and the key-value store are fakes, so no libp2p node, control
 * database or storage is built. The real seams are covered where they live:
 * `extension-manager.spec.ts` for what `open` refuses, `control-protocol-guard.spec.ts` for the
 * class an extension protocol gets, `node-extension-protocol.spec.ts` for the id and the exchange
 * a package's handler sits behind, and `node-extension-fixture.spec.ts` for the whole mechanism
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
	/** Awaited inside the control node's `handle`, so a case can land a tombstone mid-registration. */
	holdHandle(hold: () => Promise<void>): void;
	/** Raise one arrival on the node's activity feed, as the strand activity detector does. */
	arrive(activity: NodeExtensionStrandActivity): void;
	/** The party's machines the node reaches; a case sets it, then tells the host. */
	siblings: string[];
	/** Every call a package made to another machine, as the node was asked to send it. */
	readonly calls: Array<{ readonly peerId: string; readonly protocolId: string; readonly timeoutMs: number | undefined }>;
	/** The strands the node runs, of every app; a case sets it. */
	strands: NodeExtensionStrand[];
	/** Every claim and database request that reached the node, past the host's grant check. */
	readonly strandCalls: string[];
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
	const arrivals = new Set<(activity: NodeExtensionStrandActivity) => void>();
	let hold: (() => Promise<void>) | undefined;
	const controlNode = {
		handle: async (protocol: string) => { await hold?.(); order.push(`handle:${protocol}`); },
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
			return { id: def.id, schemaVersion: def.schemaVersion, database: {} as Database, ownerKeys: async () => new Set(['owner-key-a']) } as unknown as ExtensionHandle;
		},
		openAtLeast: async (def) => {
			if (!rows.has(def.id)) {
				throw new ExtensionNotInstalledError(def.id);
			}
			order.push(`openAtLeast:${def.id}@${def.schemaVersion}`);
			return { id: def.id, schemaVersion: def.schemaVersion, database: {} as Database } as unknown as ExtensionHandle;
		},
		registerRelease: (id, release) => {
			releases.set(id, release);
			return () => { releases.delete(id); };
		},
	};

	const calls: FakeNode['calls'] = [];
	const strandCalls: string[] = [];
	const fake: FakeNode = {
		rows, manager, order, installed, keys, calls, strandCalls,
		siblings: [],
		strands: [],
		holdHandle(next) { hold = next; },
		arrive(activity) { for (const listener of [...arrivals]) listener(activity); },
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
				peerId: () => 'this-machine',
				nodeLocalStore: async () => store,
				subscribeStrandActivity: (listener) => {
					arrivals.add(listener);
					return () => arrivals.delete(listener);
				},
				siblings: () => fake.siblings,
				callSibling: async (peerId, protocolId, request, timeoutMs) => {
					calls.push({ peerId, protocolId, timeoutMs });
					return new Uint8Array([...request].reverse());
				},
				strands: {
					list: () => fake.strands,
					claim: async (strandId, sApp, extensionId) => { strandCalls.push(`claim:${strandId}:${sApp.id}:${extensionId}`); },
					database: async (strandId) => {
						strandCalls.push(`database:${strandId}`);
						return {} as Database;
					},
				},
				onInstalled: (id) => installed.push(id),
			});
		},
	};
	return fake;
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
		expect(started[0]).toMatchObject({ extensionId: 'notes', partyId: 'party-under-test', peerId: 'this-machine' });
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

	it('refuses a node-local key that a block listing would read as a block', async () => {
		const node = fakeNode();
		node.rows.add('notes');
		let context: NodeExtensionContext | undefined;
		const host = node.host([fakeEntry('notes', { start: (ctx) => { context = ctx; } })]);
		host.arm();
		await host.runActivationPass('spec');

		// The node-local store shares its base path with block storage, and `sereus-ext/` is the one
		// namespace in it that Optimystic's block listing does not skip. A file-backed store writes the
		// key `meta` as `sereus-ext/notes/meta.json`, which that listing reads as the block
		// `sereus-ext/notes` — so the key is refused rather than left to fabricate one.
		await expect(context!.local.set('meta', 'x')).rejects.toThrow(/"meta"/);
		await expect(context!.local.set('seen/meta', 'x')).rejects.toThrow(/"meta"/);
		// A `meta` that is not the last segment names no metadata file, and is left alone.
		await expect(context!.local.set('meta/peer-a', 'x')).resolves.toBeUndefined();
		expect([...node.keys.keys()]).toEqual(['sereus-ext/notes/meta/peer-a']);

		await host.stop();
	});

	it('unregisters a protocol whose registration was still in flight when the package stopped', async () => {
		const node = fakeNode();
		node.rows.add('notes');
		let registering!: () => void;
		let finishRegistration!: () => void;
		const reached = new Promise<void>((resolve) => { registering = resolve; });
		const gate = new Promise<void>((resolve) => { finishRegistration = resolve; });
		node.holdHandle(async () => { registering(); await gate; });
		const host = node.host([fakeEntry('notes', {
			start: async (context) => { await context.registerProtocol('notify/1.0.0', () => undefined); },
		})]);
		host.arm();

		const pass = host.runActivationPass('spec');
		await reached;
		// The party withdraws the extension while `node.handle` has not yet resolved, so the
		// deactivation sweeps a protocol list this registration has not reached. Registering it anyway
		// would leave the handler serving the party's members a package nothing is running, for the
		// life of the node.
		await node.tombstone('notes');
		finishRegistration();
		await pass;

		expect(node.order).toEqual([
			'open:notes',
			'close:notes',
			'handle:/sereus/ext/notes/notify/1.0.0',
			'unhandle:/sereus/ext/notes/notify/1.0.0',
		]);
		// And the deactivation's own verdict stands: a package the party withdrew is idle, not failed.
		expect(host.status()[0]).toMatchObject({ state: 'idle' });

		await host.stop();
	});

	it('disables a package whose arrival listener throws, and keeps delivering to the others', async () => {
		await withoutWarnings(async () => {
			const node = fakeNode();
			node.rows.add('broken');
			node.rows.add('notes');
			const delivered: string[] = [];
			const host = node.host([
				fakeEntry('broken', {
					start: (context) => {
						context.onStrandActivity(() => { throw new Error('the listener is broken'); });
					},
				}),
				fakeEntry('notes', {
					start: (context) => { context.onStrandActivity((activity) => delivered.push(activity.strandId)); },
				}),
			]);
			host.arm();
			await host.runActivationPass('spec');

			// The feed runs on a timer with no remote trigger, so a throw here is the package's own bug
			// rather than something a peer did — unlike a request handler's throw, which leaves it serving.
			node.arrive({ strandId: 'strand-1', at: new Date() });
			await vi.waitFor(() => expect(host.status()[0]).toMatchObject({
				state: 'failed',
				detail: expect.stringContaining('the listener is broken') as unknown as string,
			}));
			expect(host.status()[1], 'the other package is untouched').toMatchObject({ state: 'active' });
			expect(delivered).toEqual(['strand-1']);

			// And it stops hearing arrivals, because its listeners went with its run.
			node.arrive({ strandId: 'strand-2', at: new Date() });
			expect(delivered).toEqual(['strand-1', 'strand-2']);

			await host.stop();
		});
	});

	it('tells a package when the party\'s reachable machines change, and calls only those machines', async () => {
		const node = fakeNode();
		node.rows.add('notes');
		const heard: string[][] = [];
		let context: NodeExtensionContext | undefined;
		const host = node.host([fakeEntry('notes', {
			start: (started) => {
				context = started;
				started.onSiblingsChanged((siblings) => heard.push([...siblings]));
			},
		})]);
		host.arm();
		await host.runActivationPass('spec');

		node.siblings = ['machine-b'];
		host.notifySiblingsChanged();
		// The node reports every connection, identify and membership edge; most change nothing.
		host.notifySiblingsChanged();
		node.siblings = ['machine-c', 'machine-b'];
		host.notifySiblingsChanged();
		expect(heard, 'once per change, sorted').toEqual([['machine-b'], ['machine-b', 'machine-c']]);
		expect(context!.siblings()).toEqual(['machine-c', 'machine-b']);

		// A call goes to the extension's own protocol on the named machine, and returns its reply.
		const reply = await context!.call('machine-b', 'ping/1.0.0', new Uint8Array([1, 2, 3]));
		expect([...reply]).toEqual([3, 2, 1]);
		expect(node.calls).toEqual([{ peerId: 'machine-b', protocolId: '/sereus/ext/notes/ping/1.0.0', timeoutMs: undefined }]);
		// Never to a peer the node reaches for another reason, such as a relay.
		await expect(context!.call('a-relay', 'ping/1.0.0', new Uint8Array())).rejects.toThrow(/not one of the party's machines/);
		expect(node.calls).toHaveLength(1);

		// A stopped package hears nothing more and calls nobody.
		await node.tombstone('notes');
		node.siblings = [];
		host.notifySiblingsChanged();
		expect(heard).toHaveLength(2);
		await expect(context!.call('machine-b', 'ping/1.0.0', new Uint8Array())).rejects.toThrow(/being stopped/);

		await host.stop();
	});

	it('refuses two packages that claim one extension id, naming both modules', () => {
		const node = fakeNode();
		const second: NodeExtensionEntry = { ...fakeEntry('notes'), module: '@example/other-notes' };
		expect(() => node.host([fakeEntry('notes'), second]))
			.toThrow(/@example\/notes.*@example\/other-notes.*"notes"/s);
	});

	it('hears a machine again after the node restarts, though it is the one last reported', async () => {
		const node = fakeNode();
		node.rows.add('notes');
		const heard: string[][] = [];
		const host = node.host([fakeEntry('notes', {
			start: (context) => { context.onSiblingsChanged((siblings) => heard.push([...siblings])); },
		})]);
		host.arm();
		await host.runActivationPass('the node started');
		node.siblings = ['tablet'];
		host.notifySiblingsChanged();

		await host.stop();
		node.siblings = [];
		host.arm();
		await host.runActivationPass('the node started again');
		node.siblings = ['tablet'];
		host.notifySiblingsChanged();
		await host.stop();

		expect(heard).toEqual([['tablet'], ['tablet']]);
	});
});

describe('the party\'s data a package context reaches beyond its own tables', () => {
	const sApp = (id: string): SAppConfig => ({ id, version: '1', schemaVersion: 1, schema: 'table Note (Id text primary key);' });

	async function started(node: FakeNode, entry: NodeExtensionEntry): Promise<{ host: NodeExtensionHost; context: NodeExtensionContext }> {
		let context: NodeExtensionContext | undefined;
		node.rows.add('tasks');
		const host = node.host([{ ...entry, exports: { ...entry.exports, start: (given) => { context = given; } } }]);
		host.arm();
		await host.runActivationPass('spec');
		return { host, context: context! };
	}

	it('lets any package read the owner keys, to check an approval stored on a row', async () => {
		const node = fakeNode();
		const { host, context } = await started(node, fakeEntry('tasks'));
		expect(await context.ownerKeys()).toEqual(new Set(['owner-key-a']));
		expect(context).not.toHaveProperty('signOwner');
		await host.stop();
	});

	it('is absent unless the operator granted it', async () => {
		const node = fakeNode();
		const { host, context } = await started(node, fakeEntry('tasks'));
		expect(context.strands).toBeUndefined();
		expect(context.extensions).toBeUndefined();
		await host.stop();
	});

	it('opens only the granted extensions, at the definition the package brings', async () => {
		const node = fakeNode();
		node.rows.add('ledger');
		node.rows.add('chat');
		const { host, context } = await started(node, { ...fakeEntry('tasks'), extensionAccess: ['ledger'] });
		const definition = (id: string) => ({ id, schemaVersion: 2, schema: `declare schema ${id} { table Note (Id text primary key) with tags ("sereus.extensionSchemaVersion" = 2); }` });

		await context.extensions!.open(definition('ledger'));
		await expect(context.extensions!.open(definition('chat'))).rejects.toThrow(/not granted that extension/);
		expect(node.order.filter((step) => step.startsWith('openAtLeast'))).toEqual(['openAtLeast:ledger@2']);
		await host.stop();
		await expect(context.extensions!.open(definition('ledger'))).rejects.toThrow(/being stopped/);
	});

	it('reaches only the strands of the granted apps, and claims only with the strand\'s own app', async () => {
		const node = fakeNode();
		node.strands = [{ strandId: 's-ledger', sAppId: 'app.ledger' }, { strandId: 's-chat', sAppId: 'app.chat' }];
		const { host, context } = await started(node, { ...fakeEntry('tasks'), strandAccess: ['app.ledger'] });
		const strands = context.strands!;

		expect(strands.list()).toEqual([{ strandId: 's-ledger', sAppId: 'app.ledger' }]);
		await strands.claim('s-ledger', sApp('app.ledger'));
		await strands.database('s-ledger');
		await expect(strands.claim('s-chat', sApp('app.chat'))).rejects.toThrow(/cannot reach strand s-chat/);
		await expect(strands.database('s-chat')).rejects.toThrow(/cannot reach strand s-chat/);
		await expect(strands.database('s-unknown')).rejects.toThrow(/cannot reach strand s-unknown/);
		await expect(strands.claim('s-ledger', sApp('app.chat'))).rejects.toThrow(/the strand is app app\.ledger's/);
		// Only what passed the grant reached the node.
		expect(node.strandCalls).toEqual(['claim:s-ledger:app.ledger:tasks', 'database:s-ledger']);
		await host.stop();
	});

	it('reaches every app\'s strands under a grant of all, and nothing once the package is stopped', async () => {
		const node = fakeNode();
		node.strands = [{ strandId: 's-ledger', sAppId: 'app.ledger' }, { strandId: 's-chat', sAppId: 'app.chat' }];
		const { host, context } = await started(node, { ...fakeEntry('tasks'), strandAccess: true });
		expect(context.strands!.list()).toHaveLength(2);
		await host.stop();
		await expect(context.strands!.database('s-chat')).rejects.toThrow(/being stopped/);
		expect(node.strandCalls).toEqual([]);
	});
});
