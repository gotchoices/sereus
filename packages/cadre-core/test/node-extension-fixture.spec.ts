import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database } from '@quereus/quereus';
import { fileNodeStorage } from '@optimystic/db-p2p-storage-fs';
import { EXTENSION_SCHEMA_VERSION_TAG } from '@serfab/quereus-plugin-sereus';
import { ControlDatabase } from '../src/control-database.js';
import { ExtensionManager, type ExtensionDefinition } from '../src/extension-manager.js';
import { NodeExtensionHost } from '../src/node-extension-host.js';
import {
	NODE_EXTENSION_API_VERSION,
	type NodeExtensionContext,
	type NodeExtensionEntry,
} from '../src/node-extension.js';
import { extensionProtocolId } from '../src/node-extension-protocol.js';
import { softwareOwnerSigner } from '../src/owner-signer.js';
import { freshKeyPair } from './control-constraint-helpers.js';
import { createControlNode, freshPartyId, scopedWithin, unreadExtensionWrites } from './control-db-node-helpers.js';

/**
 * **What this protects: that a package an operator loaded really runs for the party, over the real
 * seams.** `node-extension-host.spec.ts` drives the host's verdicts over fakes; nothing there
 * shows that the context it builds is usable — that the `database` writes the extension's tables
 * on a real control network, that a protocol is really registered on the party's libp2p node, and
 * above all that `stop()` can still write when the party withdraws its row. That last one is the
 * reason the release hook exists, and a fake manager cannot show it: only a real
 * `ExtensionManager` closes a real `Database` after the release.
 *
 * One case, because the claim is one life: a fixture package idle while the party has not
 * installed its extension, active once the row lands, writing and reading its own table through
 * the context, serving its protocol on the control node, and idle again — having flushed in
 * `stop()` — once the row is tombstoned.
 *
 * The row is written straight to the control database rather than through `installExtension`,
 * because that is the shape a node-loaded package actually meets: the person installs the
 * extension from their app on another machine, the row replicates here, and this machine's first
 * open is what applies the extension's schema to its own catalog.
 *
 * File-backed storage, not `memoryNodeStorage()`: an extension journals into the control scope's
 * key-value store and the composition refuses a memory journal, so a memory-backed party cannot
 * run extensions at all.
 */

const NOTES: ExtensionDefinition = {
	id: 'notes',
	schemaVersion: 1,
	schema: `
		declare schema notes {
			table Note (
				Id text primary key,
				Body text
			) with tags ("${EXTENSION_SCHEMA_VERSION_TAG}" = 1);
		}
	`,
};

const within = scopedWithin('node-extension-fixture');

/** Hang detectors, not duration assertions — the same bounds `extension-manager.spec.ts` uses. */
const START_TIMEOUT_MS = 60_000;
const GENESIS_TIMEOUT_MS = 60_000;
const OP_TIMEOUT_MS = 60_000;
const CASE_TIMEOUT_MS = 240_000;

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		await cleanup().catch(() => undefined);
	}
});

/** What the fixture package did, in the order it did it — the record the case asserts over. */
interface FixtureLog {
	readonly entry: NodeExtensionEntry;
	readonly steps: string[];
	/** The context of the current run, for a case that wants to read the extension's tables. */
	context: NodeExtensionContext | null;
}

/**
 * A package as a third party would write one: it serves a protocol, writes a row on start, and on
 * stop writes one more — which is the flush that a handle closed under it would silently lose.
 */
function fixturePackage(): FixtureLog {
	const steps: string[] = [];
	const fixture: FixtureLog = {
		steps,
		context: null,
		entry: {
			module: '@example/notes-fixture',
			options: { label: 'from the operator\'s configuration file' },
			exports: {
				hostApiVersion: NODE_EXTENSION_API_VERSION,
				definition: NOTES,
				async start(context) {
					fixture.context = context;
					await context.registerProtocol('notify/1.0.0', (request) => request);
					await context.database.exec("insert into notes.Note (Id, Body) values ('started', 'written by the package')");
					steps.push('start');
				},
				async stop() {
					// The point of the release hook: a `stop()` whose database had already been closed
					// would throw here, and a package that flushes on stop would lose the write.
					await fixture.context?.database.exec("insert into notes.Note (Id, Body) values ('stopped', 'flushed on stop')");
					steps.push('stop');
				},
			},
		},
	};
	return fixture;
}

async function tempDir(tag: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), `${tag}-`));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

/** Every `Body` of the extension's own table, in id order. */
async function noteBodies(database: Database): Promise<string[]> {
	const bodies: string[] = [];
	for await (const row of database.eval('select Body from notes.Note order by Id')) {
		bodies.push((row as { Body: string }).Body);
	}
	return bodies;
}

describe('an extension package loaded into a node', () => {
	it('is idle until the party installs its extension, runs against the party\'s tables, and flushes on stop', async () => {
		const tag = 'node-extension-fixture';
		const partyId = freshPartyId(tag);
		const storage = fileNodeStorage(await tempDir(tag));
		const node = await createControlNode(partyId, storage);
		const controlDb = new ControlDatabase({ partyId, libp2pNode: node, coordinatedRepo: node.coordinatedRepo });
		cleanups.push(async () => {
			// Nested, not sequential: a `close()` that throws must not strand the libp2p node.
			try {
				await controlDb.close();
			} finally {
				await node.stop();
			}
		});
		await within('controlDb.initialize', START_TIMEOUT_MS, () => controlDb.initialize());
		const owner = freshKeyPair();
		await within('ensureOwnerKey', GENESIS_TIMEOUT_MS, () => controlDb.ensureOwnerKey(owner.publicKey, 'founder'));
		const signer = softwareOwnerSigner(owner.privateKey);

		const manager = new ExtensionManager({
			partyId,
			networkName: `control-${partyId}`,
			controlNode: () => ({ node, coordinatedRepo: node.coordinatedRepo }),
			journal: async () => storage.kv,
			controlDatabase: () => controlDb,
			ownerSigner: () => signer,
			// A party of one that is NOT at risk of forking, so the first open applies the schema
			// rather than refusing; what the refusal does is `extension-manager.spec.ts`'s case.
			controlWriteCouldFork: async () => false,
			cohortReachability: () => node.cohortReachability,
			committedAlone: () => false,
			onUninstalled: () => undefined,
			writes: unreadExtensionWrites(partyId),
		});
		cleanups.push(() => manager.closeAll());

		const fixture = fixturePackage();
		const installed: string[] = [];
		const host = new NodeExtensionHost({
			partyId,
			modules: [fixture.entry],
			extensions: () => manager,
			controlNode: () => node,
			peerId: () => node.peerId.toString(),
			nodeLocalStore: async () => storage.kv,
			subscribeStrandActivity: () => () => undefined,
			siblings: () => [],
			callSibling: async () => { throw new Error('a party of one has no other machine to call'); },
			strands: {
				list: () => [],
				claim: async () => { throw new Error('this fixture is granted no strands'); },
				database: async () => { throw new Error('this fixture is granted no strands'); },
			},
			onInstalled: (id) => installed.push(id),
		});
		cleanups.push(() => host.stop());
		host.arm();

		// Idle: the operator loaded the package, but the party has not consented to the extension.
		await within('pass (no row)', OP_TIMEOUT_MS, () => host.runActivationPass('the spec'));
		expect(host.status()[0]).toMatchObject({ extensionId: 'notes', state: 'idle' });
		expect(fixture.steps, 'a loaded package does not act for a party that did not install it').toEqual([]);

		// The person's app, on another machine, installs the extension: the row replicates here.
		await within('insert the Extension row', OP_TIMEOUT_MS, () => signer.approve(
			{ partyId, action: 'install notes' },
			(sign) => controlDb.insertExtension(NOTES.id, NOTES.schemaVersion, signer.publicKey, sign)
		));

		await within('pass (a live row)', GENESIS_TIMEOUT_MS, () => host.runActivationPass('the spec'));
		expect(host.status()[0]).toEqual({ module: '@example/notes-fixture', extensionId: 'notes', state: 'active' });
		expect(fixture.steps).toEqual(['start']);
		expect(installed, 'the install edge a node-loaded package has no app to tell it').toEqual(['notes']);
		expect(fixture.context!.options, 'the operator\'s options reach the package unchanged')
			.toEqual({ label: 'from the operator\'s configuration file' });

		// The context's database is the extension's own tables on the party's control network, and
		// the row the package wrote on start reads back through it.
		expect(await within('read the package\'s row', OP_TIMEOUT_MS, () => noteBodies(fixture.context!.database)))
			.toEqual(['written by the package']);
		// And the protocol is really registered on the party's control node, under the id the node
		// built — not one the package supplied.
		const protocolId = extensionProtocolId('notes', 'notify/1.0.0');
		expect(node.getProtocols()).toContain(protocolId);

		// The person withdraws the extension. The tombstone reaches an open handle through the
		// reconcile the node's `Extension` watch drives.
		await within('tombstone the Extension row', OP_TIMEOUT_MS, () => signer.approve(
			{ partyId, action: 'uninstall notes' },
			(sign) => controlDb.removeExtension(NOTES.id, signer.publicKey, sign)
		));
		await within('reconcile', OP_TIMEOUT_MS, () => manager.reconcileOpenExtensions());

		// `stop()` ran, and its write went through: the handle was still open behind it.
		expect(fixture.steps).toEqual(['start', 'stop']);
		expect(node.getProtocols(), 'a stopped package serves nothing').not.toContain(protocolId);
		await within('pass (the row is gone)', OP_TIMEOUT_MS, () => host.runActivationPass('the spec'));
		expect(host.status()[0]).toMatchObject({ state: 'idle', detail: expect.stringContaining('has not installed') });

		// The flush is on the party's own tables, not in the package's memory: re-installing the
		// extension reaches the same rows, so the row written during `stop` is there.
		await within('re-insert the Extension row', OP_TIMEOUT_MS, () => signer.approve(
			{ partyId, action: 'reinstall notes' },
			(sign) => controlDb.insertExtension(NOTES.id, NOTES.schemaVersion, signer.publicKey, sign)
		));
		const reopened = await within('reopen', OP_TIMEOUT_MS, () => manager.open(NOTES));
		expect(await within('read both rows', OP_TIMEOUT_MS, () => noteBodies(reopened.database)))
			.toEqual(['written by the package', 'flushed on stop']);
	}, CASE_TIMEOUT_MS);
});
