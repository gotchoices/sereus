import { format } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { Database } from '@quereus/quereus';
import { ed25519 } from '@noble/curves/ed25519.js';
import { buildExtensionApprovalMessage, type NodeExtensionContext, type NodeExtensionStrand } from '@serfab/cadre-core';
import {
	APP_CODE_ACTION,
	APP_CODE_EXTENSION,
	APP_CODE_EXTENSION_ID,
	appCodeApprovalFields,
	appCodeTexts,
	appTaskKey,
	appTaskTypeName,
	type AppCode,
} from '@serfab/cadre-task/app-code';
import { start } from '../src/node/index.js';

const PARTY = 'party-1';
const MACHINE = 'machine-1';
const OWNER = ed25519.keygen();
const OWNER_KEY = Buffer.from(OWNER.publicKey).toString('base64url');

const LEDGER_SCHEMA = 'table Entry (Id text primary key, At integer, Posted integer null);';
const LEDGER_EXTENSION = {
	id: 'ledger',
	schemaVersion: 1,
	schema: `declare schema ledger { table Note (Id text primary key, Body text) with tags ("sereus.extensionSchemaVersion" = 1); }`,
};

/** A bundle that records each entry, notes it in the app's extension, and asks for a second step pinned to its machine. */
const BUNDLE = `
register({
	post: async (input, host) => {
		const [strand] = input.strands;
		await host.strandSql(strand, 'update App.Entry set Posted = 1 where Id = ?', [input.key]);
		await host.extensionSql('insert into ledger.Note (Id, Body) values (?, ?)', [input.key, 'posted on ' + input.machine]);
		return { record: [{ type: 'confirm', key: 'confirm:' + input.key, deadline: input.deadline, eligible: [input.machine], payload: { entry: input.key } }] };
	},
	confirm: async (input, host) => {
		const { handle, publicKey } = await host.keyCreate();
		await host.extensionSql('insert into ledger.Note (Id, Body) values (?, ?)', [input.key, 'signed ' + publicKey.length]);
		await host.keyDelete(handle);
		return null;
	},
});
`;

const CODE: AppCode = {
	manifest: {
		appId: 'app.ledger',
		types: [
			{ name: 'post', handler: 'post', attemptMs: 10_000 },
			{ name: 'confirm', handler: 'confirm', attemptMs: 10_000 },
		],
		triggers: [{ type: 'post', watch: ['App.Entry'], select: 'select Id as key, At + 600000 as deadline from App.Entry where Posted is null' }],
		strand: { tables: { 'App.Entry': ['read', 'update'] } },
		extension: { tables: { 'ledger.Note': ['read', 'insert'] } },
		signers: ['made'],
	},
	version: 1,
	bundle: BUNDLE,
	sApp: { id: 'app.ledger', version: '1.0.0', schemaVersion: 1, schema: LEDGER_SCHEMA },
	extension: LEDGER_EXTENSION,
};

interface Party {
	readonly code: Database;
	readonly strand: Database;
	readonly ledger: Database;
	readonly warnings: string[];
	readonly abort: AbortController;
	readonly claims: string[];
}

const parties: Party[] = [];

afterEach(async () => {
	for (const p of parties.splice(0)) {
		p.abort.abort();
		await new Promise((resolve) => setTimeout(resolve, 100));
		await Promise.all([p.code.close(), p.strand.close(), p.ledger.close()]);
	}
});

async function schemaDatabase(schema: string, name: string): Promise<Database> {
	const db = new Database();
	await db.exec(schema);
	await db.exec(`apply schema ${name}`);
	return db;
}

async function publish(code: Database, app: AppCode, sign: (message: Uint8Array) => Uint8Array = (m) => ed25519.sign(m, OWNER.secretKey)): Promise<void> {
	const texts = appCodeTexts(app);
	const signature = Buffer.from(sign(buildExtensionApprovalMessage(APP_CODE_EXTENSION_ID, APP_CODE_ACTION, PARTY, appCodeApprovalFields(texts)))).toString('base64url');
	await code.exec(
		`insert into ${APP_CODE_EXTENSION_ID}.AppCode (AppId, Version, Manifest, Bundle, SApp, Extension, OwnerKey, Signature, At) values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		[texts.AppId, texts.Version, texts.Manifest, texts.Bundle, texts.SApp, texts.Extension, OWNER_KEY, signature, 1],
	);
}

/** A party of one machine: the app-code package started over faked strand and extension grants. */
async function party(publishFirst: (code: Database) => Promise<void>): Promise<Party> {
	const code = await schemaDatabase(APP_CODE_EXTENSION.schema, APP_CODE_EXTENSION_ID);
	const strand = await schemaDatabase(`declare schema App { ${LEDGER_SCHEMA} }`, 'App');
	const ledger = await schemaDatabase(LEDGER_EXTENSION.schema, 'ledger');
	await publishFirst(code);
	const warnings: string[] = [];
	const claims: string[] = [];
	const abort = new AbortController();
	const local = new Map<string, string>();
	const strandRow: { claimed?: NodeExtensionStrand['claimed'] } = {};
	const context = {
		extensionId: APP_CODE_EXTENSION_ID,
		partyId: PARTY,
		peerId: MACHINE,
		options: { slotMs: 2000 },
		database: code,
		ownerKeys: async () => new Set([OWNER_KEY]),
		local: { get: async (k: string) => local.get(k), set: async (k: string, v: string) => { local.set(k, v); }, delete: async (k: string) => { local.delete(k); } },
		onStrandActivity: () => () => undefined,
		strands: {
			list: () => [{ strandId: 's1', sAppId: 'app.ledger', ...strandRow }],
			claim: async (strandId: string, sApp: { schemaVersion: number; version: string }) => {
				claims.push(`${strandId}@${sApp.schemaVersion}`);
				strandRow.claimed = { version: sApp.version, schemaVersion: sApp.schemaVersion };
			},
			database: async () => strand,
		},
		extensions: { open: async () => ledger },
		registerProtocol: async () => undefined,
		siblings: () => [],
		onSiblingsChanged: () => () => undefined,
		call: async () => { throw new Error('a party of one calls no one'); },
		log: () => undefined,
		warn: (message: string, ...args: unknown[]) => warnings.push(format(message, ...args)),
		signal: abort.signal,
	} as unknown as NodeExtensionContext;
	await start(context);
	const p = { code, strand, ledger, warnings, abort, claims };
	parties.push(p);
	return p;
}

async function rows(db: Database, sql: string): Promise<Record<string, unknown>[]> {
	const out: Record<string, unknown>[] = [];
	for await (const row of db.eval(sql)) out.push(row);
	return out;
}

async function eventually(check: () => Promise<boolean>, what: string, timeoutMs = 15_000): Promise<void> {
	const until = Date.now() + timeoutMs;
	while (Date.now() < until) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error(`timed out waiting until ${what}`);
}

describe('the app-code package on a machine', () => {
	it('claims the app\'s strand, derives a task from a trigger, runs it in the sandbox, and does the step it recorded', async () => {
		const p = await party((code) => publish(code, CODE));
		expect(p.claims).toEqual(['s1@1']);
		await p.strand.exec("insert into App.Entry (Id, At) values ('e1', ?)", [Date.now()]);

		await eventually(async () => (await rows(p.ledger, 'select Id from ledger.Note')).length === 2, 'both steps wrote their note');
		expect(await rows(p.strand, 'select Id, Posted from App.Entry')).toEqual([{ Id: 'e1', Posted: 1 }]);
		expect(await rows(p.ledger, 'select Id, Body from ledger.Note order by Id')).toEqual([
			{ Id: 'confirm:e1', Body: 'signed 32' },
			{ Id: 'e1', Body: `posted on ${MACHINE}` },
		]);
		const recorded = await rows(p.code, `select Type, Key, Eligible from ${APP_CODE_EXTENSION_ID}.TaskRecord`);
		expect(recorded).toEqual([{ Type: appTaskTypeName('app.ledger', 1, 'confirm'), Key: appTaskKey('app.ledger', 'confirm:e1'), Eligible: JSON.stringify([MACHINE]) }]);
		const workers = await rows(p.code, `select Types from ${APP_CODE_EXTENSION_ID}.TaskWorker`);
		expect(JSON.parse(workers[0]!.Types as string)).toEqual([appTaskTypeName('app.ledger', 1, 'confirm'), appTaskTypeName('app.ledger', 1, 'post')]);
	}, 30_000);

	it('runs no code an owner did not approve, and says why', async () => {
		const stranger = ed25519.keygen();
		const p = await party((code) => publish(code, CODE, (m) => ed25519.sign(m, stranger.secretKey)));
		expect(p.claims).toEqual([]);
		expect(p.warnings).toEqual([expect.stringMatching(/app\.ledger code version 1 is not run: its owner approval does not match its texts/)]);
		const workers = await rows(p.code, `select Types from ${APP_CODE_EXTENSION_ID}.TaskWorker`);
		expect(JSON.parse(workers[0]!.Types as string)).toEqual([]);
	});

	it('picks up a newer version as it arrives, and keeps the older one\'s types for tasks begun under it', async () => {
		const p = await party((code) => publish(code, CODE));
		await publish(p.code, { ...CODE, version: 2 });
		await eventually(async () => {
			const [worker] = await rows(p.code, `select Types from ${APP_CODE_EXTENSION_ID}.TaskWorker`);
			return (JSON.parse(worker!.Types as string) as string[]).includes(appTaskTypeName('app.ledger', 2, 'post'));
		}, 'the machine runs version 2');
		const [worker] = await rows(p.code, `select Types from ${APP_CODE_EXTENSION_ID}.TaskWorker`);
		expect(JSON.parse(worker!.Types as string)).toContain(appTaskTypeName('app.ledger', 1, 'post'));
	});
});
