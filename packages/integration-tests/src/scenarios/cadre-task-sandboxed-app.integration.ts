/**
 * An app's task code, published from the party's owner device and run in the sandbox by an
 * always-on machine whose operator installed nothing of the app
 * (docs/cadre/app-code.md).
 *
 * One party of two machines on file-backed storage. ALWAYS-ON (`server`, hosting storage replicas,
 * the party's owner) loads `@serfab/cadre-task-sandbox/node`, granted the app's strands and its
 * extension. The PHONE founds a strand of the app; always-on holds it as a storage replica. Then:
 *
 * 1. The owner installs cadre-task's extension and the app's, and publishes the app's code: a
 *    trigger on the strand's `Entry` table and a handler that marks the entry posted and notes it
 *    in the app's extension.
 * 2. Always-on claims the strand with the code's schema.
 * 3. The phone writes an entry. Always-on's trigger derives a task, its sandboxed handler runs,
 *    and the phone reads the entry posted and the note in the app's extension.
 *
 *   yarn workspace @serfab/integration-tests exec vitest run cadre-task-sandboxed-app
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
import { CadreNode, EXTENSION_SCHEMA_VERSION_TAG } from '@serfab/cadre-core';
import type { ExtensionDefinition, NodeExtensionModule } from '@serfab/cadre-core';
import { APP_CODE_EXTENSION, publishAppCode, type AppCode } from '@serfab/cadre-task/app-code';
import * as appCodePackage from '@serfab/cadre-task-sandbox/node';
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

const LEDGER: ExtensionDefinition = {
	id: 'ledger',
	schemaVersion: 1,
	schema: `
		declare schema ledger {
			table Note (
				Id text primary key,
				Body text
			) with tags ("${EXTENSION_SCHEMA_VERSION_TAG}" = 1);
		}
	`,
};

const STRAND_SCHEMA = `
table Entry (
    Id text primary key,
    At integer,
    Posted integer null
);
`;

const BUNDLE = `
register({
	post: async (input, host) => {
		for (const strand of input.strands) {
			await host.strandSql(strand, 'update App.Entry set Posted = 1 where Id = ?', [input.key]);
		}
		await host.extensionSql('insert into ledger.Note (Id, Body) values (?, ?)', [input.key, 'posted by ' + input.machine]);
		return null;
	},
});
`;

const STARTUP_MS = 60_000;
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

async function rows(db: Database, sql: string): Promise<Record<string, unknown>[]> {
	const out: Record<string, unknown>[] = [];
	for await (const row of db.eval(sql)) out.push(row);
	return out;
}

describe('An app\'s sandboxed task code', () => {
	it('runs on an always-on machine that installed nothing of the app, from a trigger on the phone\'s write', async () => {
		const partyId = `sandboxed-app-${Date.now()}`;
		const ownerKey = createTestOwnerKey();
		const author = generatePrivateKey('ed25519', 'base64url') as string;
		const sApp = createSignedSAppConfig(STRAND_SCHEMA, '1.0.0', 1, author);
		const code: AppCode = {
			manifest: {
				appId: sApp.id,
				types: [{ name: 'post', handler: 'post', attemptMs: 30_000 }],
				triggers: [{ type: 'post', watch: ['App.Entry'], select: 'select Id as key, At + 600000 as deadline from App.Entry where Posted is null' }],
				strand: { tables: { 'App.Entry': ['read', 'update'] } },
				extension: { tables: { 'ledger.Note': ['read', 'insert'] } },
			},
			version: 1,
			bundle: BUNDLE,
			sApp,
			extension: LEDGER,
		};
		const home = mkdtempSync(join(tmpdir(), 'sereus-sandboxed-app-'));
		const opened: OpenNodeStorage[] = [];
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
				storageProvider: storage(alwaysOn),
				extensions: [{
					module: '@serfab/cadre-task-sandbox/node',
					exports: appCodePackage as NodeExtensionModule,
					strandAccess: [sApp.id],
					extensionAccess: [LEDGER.id],
				}],
			}));
			await alwaysOn.node.start();
			await makeOwnOwner(alwaysOn.node, 'sandboxed-app-owner', ownerKey);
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

			// ── The phone founds the strand; always-on holds it as a storage replica ──
			const strandId = `strand-sandboxed-${Date.now()}`;
			const strandRow = { Id: strandId, MemberPrivateKey: null, Type: 'o' as const, FounderOwnerKey: null, FounderPeerId: null };
			const phoneStrand = await phone.node.addStrand({ strandRow, sAppConfig: sApp, founder: true });
			await alwaysOn.node.publishStrand(strandId);

			// ── 1. The owner installs the two extensions and publishes the code ──
			const codeHandle = await alwaysOn.node.installExtension(APP_CODE_EXTENSION);
			await alwaysOn.node.installExtension(LEDGER);
			await publishAppCode(codeHandle, code);

			// ── 2. Always-on claims the strand with the code's schema ──
			await waitUntil(() => alwaysOn.node!.getStrand(strandId)?.sAppInfo !== undefined, {
				timeoutMs: CONVERGE_MS, intervalMs: 500, description: 'always-on claims the strand with the code\'s schema',
			});

			// ── 3. The phone writes an entry; always-on's sandboxed handler posts it ──
			const phoneDb = phoneStrand.database!.getDatabase();
			await phoneDb.exec('insert into App.Entry (Id, At) values (?, ?)', ['e1', Date.now()]);
			await waitUntil(async () => (await rows(phoneDb, "select Posted from App.Entry where Id = 'e1'"))[0]?.Posted === 1, {
				timeoutMs: CONVERGE_MS, intervalMs: 500, description: 'the phone reads the entry posted by the handler',
			});
			const phoneLedger = await phone.node.openExtension(LEDGER);
			await waitUntil(async () => (await rows(phoneLedger.database, 'select Id from ledger.Note')).length > 0, {
				timeoutMs: CONVERGE_MS, intervalMs: 500, description: 'the phone reads the handler\'s note in the app\'s extension',
			});
			expect(await rows(phoneLedger.database, 'select Id, Body from ledger.Note')).toEqual([{ Id: 'e1', Body: `posted by ${alwaysOn.peerId}` }]);
		} finally {
			await Promise.allSettled([phone.node?.stop(), alwaysOn.node?.stop()]);
			await Promise.allSettled(opened.map((opening) => opening.close()));
			rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
		}
	}, CASE_MS);
});
