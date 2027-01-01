import { describe, expect, it } from 'vitest';
import { Database } from '@quereus/quereus';
import type { ExtensionApproval } from '@serfab/cadre-core';
import {
	APP_CODE_ACTION,
	APP_CODE_EXTENSION,
	appCodeApprovalFields,
	appCodeProblems,
	appTaskTypeName,
	manifestProblems,
	parseAppTaskTypeName,
	publishAppCode,
	recordAppTask,
	type AppCode,
	type AppManifest,
} from '../src/app-code.js';

const MANIFEST: AppManifest = {
	appId: 'app.ledger',
	types: [{ name: 'post-entry', handler: 'postEntry', attemptMs: 30_000 }],
	triggers: [{ type: 'post-entry', watch: ['App.Entry'], select: 'select Id as key, At + 600000 as deadline from App.Entry' }],
	strand: { tables: { 'App.Entry': ['read', 'insert'] } },
	signers: ['made'],
};

const CODE: AppCode = {
	manifest: MANIFEST,
	version: 3,
	bundle: 'register({ postEntry: async (input, host) => ({ outcome: "done" }) });',
	sApp: { id: 'app.ledger', version: '1.0.0', schemaVersion: 1, schema: 'table Entry (Id text primary key, At integer);' },
};

describe('a manifest', () => {
	it('passes when every part names what exists', () => {
		expect(manifestProblems(MANIFEST)).toEqual([]);
		expect(appCodeProblems(CODE)).toEqual([]);
	});

	it('names each problem', () => {
		const problems = manifestProblems({
			appId: 'app.ledger',
			types: [{ name: 'Post', handler: '', attemptMs: 0 }, { name: 'Post', handler: 'x', attemptMs: 1 }],
			triggers: [{ type: 'missing', watch: [], select: ' ' }],
			strand: { tables: { 'App.Entry': ['drop' as 'read'] } },
			signers: ['identity' as 'made'],
			limits: { timeMs: -1 },
		});
		expect(problems).toEqual(expect.arrayContaining([
			expect.stringMatching(/types\[0\]\.name/),
			expect.stringMatching(/types\[0\]\.handler/),
			expect.stringMatching(/types\[0\]\.attemptMs/),
			expect.stringMatching(/types\[1\]: a second type is named Post/),
			expect.stringMatching(/triggers\[0\]: no task type is named missing/),
			expect.stringMatching(/triggers\[0\]: watch names no table/),
			expect.stringMatching(/triggers\[0\]: select is missing/),
			expect.stringMatching(/no action is named drop/),
			expect.stringMatching(/no signer is named identity/),
			expect.stringMatching(/limits\.timeMs/),
		]));
	});

	it('needs the schema for what it exposes, and the schema of its own app', () => {
		expect(appCodeProblems({ ...CODE, sApp: undefined })).toEqual([expect.stringMatching(/strand exposure needs the app's strand schema/)]);
		expect(appCodeProblems({ ...CODE, sApp: { ...CODE.sApp!, id: 'app.chat' } })).toEqual([expect.stringMatching(/app app\.chat's/)]);
		expect(appCodeProblems({ ...CODE, manifest: { ...MANIFEST, extension: { tables: {} } } })).toEqual([expect.stringMatching(/extension definition/)]);
		expect(appCodeProblems({ ...CODE, version: 0 })).toEqual([expect.stringMatching(/version/)]);
	});
});

describe('task type names', () => {
	it('carry the app and the code version, and read back', () => {
		const name = appTaskTypeName('app.ledger', 3, 'post-entry');
		expect(parseAppTaskTypeName(name)).toEqual({ appId: 'app.ledger', version: 3, type: 'post-entry' });
		expect(parseAppTaskTypeName('notice')).toBeUndefined();
	});
});

describe('publishing code from a device', () => {
	async function codeDatabase(): Promise<Database> {
		const db = new Database();
		await db.exec(APP_CODE_EXTENSION.schema);
		await db.exec(`apply schema ${APP_CODE_EXTENSION.id}`);
		return db;
	}

	it('stores the row an owner approved over the hash of each stored text', async () => {
		const db = await codeDatabase();
		const asked: Array<{ action: string; fields: readonly string[] }> = [];
		const signOwner = async (action: string, fields: readonly string[]): Promise<ExtensionApproval> => {
			asked.push({ action, fields });
			return { ownerKey: 'owner-key', signature: 'signature' };
		};
		const row = await publishAppCode({ database: db, signOwner }, CODE, () => 42);

		expect(asked).toEqual([{ action: APP_CODE_ACTION, fields: appCodeApprovalFields(row) }]);
		expect(asked[0]!.fields.slice(0, 2)).toEqual(['app.ledger', '3']);
		const stored = await db.get(`select * from cadretask.AppCode where AppId = ? and Version = ?`, ['app.ledger', 3]);
		expect(stored).toMatchObject({ Manifest: JSON.stringify(MANIFEST), Bundle: CODE.bundle, SApp: JSON.stringify(CODE.sApp), Extension: null, OwnerKey: 'owner-key', Signature: 'signature', At: 42 });
		await db.close();
	});

	it('refuses code with a problem before asking the owner, and a version published twice', async () => {
		const db = await codeDatabase();
		let asked = 0;
		const handle = { database: db, signOwner: async (): Promise<ExtensionApproval> => { asked++; return { ownerKey: 'k', signature: 's' }; } };
		await expect(publishAppCode(handle, { ...CODE, bundle: '' })).rejects.toThrow(/bundle is empty/);
		expect(asked).toBe(0);
		await publishAppCode(handle, CODE);
		await expect(publishAppCode(handle, CODE)).rejects.toThrow();
		await db.close();
	});
});

describe('recording a task for sandboxed code', () => {
	it('writes it under the app\'s versioned type and key', async () => {
		const db = new Database();
		await db.exec(APP_CODE_EXTENSION.schema);
		await db.exec(`apply schema ${APP_CODE_EXTENSION.id}`);
		await recordAppTask({ database: db }, 'phone', 'app.ledger', 3, { type: 'post-entry', key: 'pay:1', payload: { amount: 5 }, deadline: 1000, eligible: ['m1'] }, () => 7);
		expect(await db.get('select * from cadretask.TaskRecord')).toMatchObject({
			Key: 'app.ledger/pay:1', Type: 'app.ledger@3:post-entry', Affinity: 'app.ledger/pay:1', Payload: '{"amount":5}', NotBefore: 7, Deadline: 1000, Eligible: '["m1"]', RecordedBy: 'phone', At: 7,
		});
		await db.close();
	});
});

