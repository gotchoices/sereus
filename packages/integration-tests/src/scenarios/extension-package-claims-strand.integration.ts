/**
 * A package the operator granted strand access claims a strand its machine holds as a storage
 * replica, writes the app's rows there, and goes back to being a storage replica when the app
 * moves to a newer schema (docs/cadre/extensions.md → "Strand access").
 *
 * One party of two machines on file-backed storage (an extension's write queue needs a durable
 * store). ALWAYS-ON (`server`, hosting storage replicas, the party's owner) loads one package,
 * granted the strands of one app. The PHONE founds a strand of that app on schema v1 and writes;
 * always-on runs it as a storage replica, with no `App` tables. Then:
 *
 * 1. The package claims the replica with v1 and writes a row through it; the phone reads it.
 * 2. The phone moves to v2. The strand records version 2, and always-on's v1 claim no longer
 *    applies: the strand goes back to being a storage replica rather than stopping.
 * 3. A claim with v1 is refused and leaves the replica as it was; a claim with v2 succeeds, and
 *    the package writes v2's new column.
 * 4. The same package, also granted the app's own extension, opens it with the definition it
 *    brings, reads the phone's row there and writes one the phone reads
 *    (docs/cadre/extensions.md → "Extension access").
 *
 *   yarn workspace @serfab/integration-tests exec vitest run extension-package-claims-strand
 */

import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import type { PrivateKey } from '@libp2p/interface';
import type { Database } from '@quereus/quereus';
import type { OpenNodeStorage } from '@optimystic/db-p2p';
import { fileNodeStorage } from '@optimystic/db-p2p-storage-fs';
import { generatePrivateKey } from '@optimystic/quereus-plugin-crypto';
import { CadreNode, EXTENSION_SCHEMA_VERSION_TAG, NODE_EXTENSION_API_VERSION } from '@serfab/cadre-core';
import type { ExtensionDefinition, NodeExtensionContext, NodeExtensionEntry, NodeExtensionStrands } from '@serfab/cadre-core';
import {
	admitMember,
	captureRawStorage,
	controlNodeConfig,
	createSignedSAppConfig,
	createTestOwnerKey,
	makeOwnOwner,
	waitForCohortOn,
	waitUntil,
} from '../harness/index.js';

const TASKS: ExtensionDefinition = {
	id: 'tasks',
	schemaVersion: 1,
	schema: `
		declare schema tasks {
			table Setting (
				Name text primary key,
				Value text
			) with tags ("${EXTENSION_SCHEMA_VERSION_TAG}" = 1);
		}
	`,
};

/** The app's own extension, which the package is granted beside the app's strands. */
const LEDGER: ExtensionDefinition = {
	id: 'ledger',
	schemaVersion: 1,
	schema: `
		declare schema ledger {
			table Entry (
				Id text primary key,
				Body text
			) with tags ("${EXTENSION_SCHEMA_VERSION_TAG}" = 1);
		}
	`,
};

const SCHEMA_V1 = `
table Data (
    Key text primary key,
    Val text
);
`;

/** v1 plus a nullable column, so it applies over rows v1 wrote. */
const SCHEMA_V2 = `
table Data (
    Key text primary key,
    Val text,
    Note text null
);
`;

const STARTUP_MS = 60_000;
/** A launch, a claim, a row crossing, or a version check noticing a newer schema (at least every 30 s). */
const CONVERGE_MS = 90_000;
const CASE_MS = 420_000;
const RECONCILE_MS = 2_000;
const STRAND_WATCH_MS = 1_000;

interface Machine {
	readonly label: string;
	readonly key: PrivateKey;
	readonly peerId: string;
	node?: CadreNode;
}

async function drawMachine(label: string): Promise<Machine> {
	const key = await generateKeyPair('Ed25519');
	return { label, key, peerId: peerIdFromPrivateKey(key).toString() };
}

/** The package always-on's operator loads: it only keeps its context, for the test to drive. */
function tasksPackage(run: { context?: NodeExtensionContext }, appId: string): NodeExtensionEntry {
	return {
		module: '@example/tasks',
		exports: {
			hostApiVersion: NODE_EXTENSION_API_VERSION,
			definition: TASKS,
			start(context) {
				run.context = context;
			},
		},
		strandAccess: [appId],
		extensionAccess: [LEDGER.id],
	};
}

async function entryIds(db: Database): Promise<string[]> {
	const ids: string[] = [];
	for await (const row of db.eval('select Id from ledger.Entry order by Id')) {
		ids.push(row.Id as string);
	}
	return ids;
}

async function readRows(db: Database): Promise<Map<string, string>> {
	const rows = new Map<string, string>();
	for await (const row of db.eval('select Key, Val from App.Data')) {
		rows.set(row.Key as string, row.Val as string);
	}
	return rows;
}

/** The strand as the package sees it: whether a schema is attached, and which. */
function claimedOf(strands: NodeExtensionStrands, strandId: string): number | 'replica' | 'absent' {
	const strand = strands.list().find((candidate) => candidate.strandId === strandId);
	return strand === undefined ? 'absent' : strand.claimed?.schemaVersion ?? 'replica';
}

describe('A package granted an app\'s strands and extension', () => {
	it('claims a storage replica, writes through it, and falls back to a replica on a newer schema', async () => {
		const partyId = `ext-claims-strand-${Date.now()}`;
		const ownerKey = createTestOwnerKey();
		const author = generatePrivateKey('ed25519', 'base64url') as string;
		const v1 = createSignedSAppConfig(SCHEMA_V1, '1.0.0', 1, author);
		const v2 = createSignedSAppConfig(SCHEMA_V2, '1.1.0', 2, author);
		const home = mkdtempSync(join(tmpdir(), 'sereus-ext-claims-strand-'));
		const opened: OpenNodeStorage[] = [];
		const run: { context?: NodeExtensionContext } = {};
		const [alwaysOn, phone] = await Promise.all([drawMachine('always-on'), drawMachine('phone')]);
		const storage = (m: Machine) => captureRawStorage((scope) => {
			const opening = fileNodeStorage(join(home, m.label, scope));
			opened.push(opening);
			return opening;
		}).open;
		try {
			alwaysOn.node = new CadreNode(controlNodeConfig({
				partyId, privateKey: alwaysOn.key, nodeClass: 'server', hostUnclaimedStrands: true,
				pinnedOwnerKeys: [ownerKey.publicKey], reconcileMs: RECONCILE_MS, strandWatchMs: STRAND_WATCH_MS,
				storageProvider: storage(alwaysOn), extensions: [tasksPackage(run, v1.id)],
			}));
			await alwaysOn.node.start();
			await makeOwnOwner(alwaysOn.node, 'ext-claims-strand-owner', ownerKey);
			phone.node = new CadreNode(controlNodeConfig({
				partyId, privateKey: phone.key, nodeClass: 'device', pinnedOwnerKeys: [ownerKey.publicKey],
				reconcileMs: RECONCILE_MS, strandWatchMs: STRAND_WATCH_MS, storageProvider: storage(phone),
			}));
			await phone.node.start();
			await phone.node.enableSeedListener();
			await admitMember(alwaysOn.node, { node: phone.node, peerId: phone.peerId, key: phone.key }, STARTUP_MS);
			for (const m of [alwaysOn, phone]) {
				await waitForCohortOn(m.node!.getControlNode()!, 2, {
					label: m.label, timeoutMs: STARTUP_MS, intervalMs: 250,
					description: `${m.label}'s control cohort spans both machines`,
				});
			}
			await alwaysOn.node.installExtension(TASKS);
			await waitUntil(() => run.context !== undefined, { timeoutMs: CONVERGE_MS, intervalMs: 250, description: 'the package runs on always-on' });
			const strands = run.context!.strands!;

			// ── The phone founds the strand on v1; always-on holds it as a storage replica ──
			const strandId = `strand-ext-claims-${Date.now()}`;
			const strandRow = { Id: strandId, MemberPrivateKey: null, Type: 'o' as const, FounderOwnerKey: null, FounderPeerId: null };
			const phoneStrand = await phone.node.addStrand({ strandRow, sAppConfig: v1, founder: true });
			await phoneStrand.database!.getDatabase().exec(`insert into App.Data (Key, Val) values ('from-phone', 'v1')`);
			await alwaysOn.node.publishStrand(strandId);
			await waitUntil(() => claimedOf(strands, strandId) === 'replica', {
				timeoutMs: CONVERGE_MS, intervalMs: 250, description: 'the package sees the strand as a storage replica',
			});
			await expect(strands.database(strandId)).rejects.toThrow(/claim it first/);

			// ── 1. Claim with v1, write, and the phone reads it ──
			await strands.claim(strandId, v1);
			expect(claimedOf(strands, strandId)).toBe(1);
			const claimedDb = await strands.database(strandId);
			await claimedDb.exec(`insert into App.Data (Key, Val) values ('from-package', 'v1')`);
			await waitUntil(async () => (await readRows(claimedDb)).has('from-phone'), {
				timeoutMs: CONVERGE_MS, intervalMs: 500, description: "the package reads the phone's row",
			});
			await waitUntil(async () => (await readRows(phone.node!.getStrand(strandId)!.database!.getDatabase())).has('from-package'), {
				timeoutMs: CONVERGE_MS, intervalMs: 500, description: "the phone reads the package's row",
			});

			// ── 2. The phone moves to v2; always-on falls back to a storage replica ──
			await phone.node.stopStrand(strandId);
			const upgraded = await phone.node.addStrand({ strandRow, sAppConfig: v2 });
			expect(upgraded.status).toBe('active');
			await waitUntil(() => claimedOf(strands, strandId) === 'replica' && alwaysOn.node!.getStrand(strandId)?.database !== undefined, {
				timeoutMs: CONVERGE_MS, intervalMs: 500, description: "always-on's v1 claim gives way to a running storage replica",
			});

			// ── 3. v1 is refused and leaves the replica; v2 is claimed and writes its new column ──
			await expect(strands.claim(strandId, v1)).rejects.toMatchObject({ name: 'AppSchemaOutdatedError' });
			expect(claimedOf(strands, strandId)).toBe('replica');
			await strands.claim(strandId, v2);
			expect(claimedOf(strands, strandId)).toBe(2);
			await (await strands.database(strandId)).exec(`insert into App.Data (Key, Val, Note) values ('from-package-v2', 'v2', 'noted')`);
			await waitUntil(async () => (await readRows(upgraded.database!.getDatabase())).has('from-package-v2'), {
				timeoutMs: CONVERGE_MS, intervalMs: 500, description: "the phone reads the package's v2 row",
			});

			// ── 4. The app's own extension, through the extension grant ──
			await expect(run.context!.extensions!.open({ ...LEDGER, id: 'other' })).rejects.toThrow(/not granted/);
			await alwaysOn.node.installExtension(LEDGER);
			const phoneLedger = await phone.node.openExtension(LEDGER);
			await phoneLedger.database.exec(`insert into ledger.Entry (Id, Body) values ('from-phone', 'kept')`);
			const packageLedger = await run.context!.extensions!.open(LEDGER);
			await waitUntil(async () => (await entryIds(packageLedger)).includes('from-phone'), {
				timeoutMs: CONVERGE_MS, intervalMs: 500, description: "the package reads the phone's extension row",
			});
			await packageLedger.exec(`insert into ledger.Entry (Id, Body) values ('from-package', 'kept')`);
			await waitUntil(async () => (await entryIds(phoneLedger.database)).includes('from-package'), {
				timeoutMs: CONVERGE_MS, intervalMs: 500, description: "the phone reads the package's extension row",
			});
		} finally {
			await Promise.allSettled([phone.node?.stop(), alwaysOn.node?.stop()]);
			await Promise.allSettled(opened.map((opening) => opening.close()));
			rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
		}
	}, CASE_MS);
});
