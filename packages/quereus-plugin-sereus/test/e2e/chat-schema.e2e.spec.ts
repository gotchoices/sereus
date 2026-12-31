import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { Database, type SqlValue } from '@quereus/quereus';
import { fileNodeStorage } from '@optimystic/db-p2p-storage-fs';
import type { OpenNodeStorage } from '@optimystic/db-p2p';
import { generatePrivateKey, getPublicKey } from '@optimystic/quereus-plugin-crypto';
import { connectToStrand } from '../../src/connect.js';
import type { SereusPluginResult } from '../../src/types.js';
import { extractDeclareSchemaBody } from '../../../../test-harness/qsql-body.js';

/**
 * End-to-end suite for the reference chat schemas in `schemas/`.
 *
 * WHY THIS TEST WRITES ROWS. Applying DDL does not plan a table's CHECK
 * constraints, so a call to a function that does not exist, a name that binds to
 * the wrong table, and a wrong signature curve all LOAD perfectly and only fail
 * when somebody writes a row. `schemas/chat.qsql` shipped for a long time with all
 * three, plus bootstrap branches that made it impossible to seat the first participant,
 * because nothing in the product ever loaded it and no test ever wrote through it.
 * A load-only guard would have stayed green through every one of those defects but
 * the missing primary-key column. So this suite drives real writes through every
 * constraint, signing with real ed25519 keys.
 *
 * WHY THE SWEEP EXISTS. Positive-path tests only prove the constraints that are
 * there; they say nothing about the writes no constraint covers. The schema
 * shipped with six wide-open write paths — unauthenticated message edits and
 * deletes, key registration in anyone's name, invitation burning, attachment and
 * response forgery — and every one survived because nothing ever ATTEMPTED the
 * operation. So the sweep attempts an unauthenticated insert, update and delete
 * against every table the schema declares and asserts each is refused by a named
 * constraint. A future table (or a removed one) fails the sweep's coverage check
 * the moment it arrives, before anyone has to notice its missing rules the hard
 * way. No cell is allow-listed as "expected to succeed" — if a change ever seems
 * to want one, that is a signal to re-examine the schema, not to add the entry.
 *
 * Signatures are produced through SQL (`select sign(digest(...), ?, 'ed25519')`),
 * never hand-built in JavaScript, so the engine's `digest` is the only definition of
 * the field framing. `SIGNED_TABLES` repeats which columns each digest covers; if it
 * and the schema disagree about a table, `seedChat`'s insert into that table is refused.
 *
 * Runs on the `local` transactor (real libp2p node + a real directory of file storage + the
 * optimystic local transactor) so it exercises the real apply/DML path in-process,
 * with no cohort and no peer round trips — the same shape as
 * `strand-schema.e2e.spec.ts`.
 *
 * NOTE: single-writer by design. It never opens a second peer, so nothing here proves
 * that two concurrent redeemers of one invitation, or two concurrent first keys, are
 * serialized. That does not matter while `schemas/chat.qsql` has no runtime consumer;
 * if an app ever loads it, add a concurrent-writer case before trusting it.
 */

// Repo-root `schemas/` relative to this source file. vitest runs the `.ts` under
// packages/quereus-plugin-sereus/test/e2e/, so four levels up reaches the repo root
// (e2e/ -> test/ -> quereus-plugin-sereus/ -> packages/ -> root).
const CHAT_QSQL_URL = new URL('../../../../schemas/chat.qsql', import.meta.url);
const CHAT_SIMPLE_QSQL_URL = new URL('../../../../schemas/chat-simple.qsql', import.meta.url);

/**
 * `composeStrand` wraps whatever it is handed in `declare schema App { ... }`, so
 * `chat.qsql`'s own `declare schema Chat { ... }` wrapper has to come off first.
 * The extraction is comment/string-aware (shared with the strand drift guard) —
 * a naive `indexOf('{')` would anchor on a brace inside the file's comment header.
 */
async function loadChatSchemaBody(): Promise<string> {
	const source = await fs.readFile(CHAT_QSQL_URL, 'utf-8');
	return extractDeclareSchemaBody(source, 'Chat');
}

/** `chat-simple.qsql` is a bare table list with no `declare schema` wrapper. */
async function loadChatSimpleSchema(): Promise<string> {
	return await fs.readFile(CHAT_SIMPLE_QSQL_URL, 'utf-8');
}

/**
 * Every table `schemas/chat.qsql` declares, read from the file itself so the
 * sweep's coverage check tracks the schema rather than a hand-maintained list.
 * Anchored to line starts: `table` inside a comment never begins a line here.
 */
async function declaredTables(): Promise<string[]> {
	const source = await fs.readFile(CHAT_QSQL_URL, 'utf-8');
	return [...source.matchAll(/^\s*table\s+(\w+)\s*\(/gm)].map((m) => m[1]!);
}

interface KeyPair {
	/** ed25519 private seed, base64url. Never stored in the strand. */
	privateKey: string;
	/** ed25519 public key, base64url. This is the value stored in a Key column. */
	publicKey: string;
}

function newKeyPair(): KeyPair {
	const privateKey = generatePrivateKey('ed25519', 'base64url') as string;
	return {
		privateKey,
		publicKey: getPublicKey(privateKey, 'ed25519', 'base64url', 'base64url') as string,
	};
}

async function evalOne(db: Database, sql: string, params: SqlValue[] = []): Promise<Record<string, SqlValue>> {
	for await (const row of db.eval(sql, params)) {
		return row as Record<string, SqlValue>;
	}
	throw new Error(`query returned no rows: ${sql}`);
}

async function selectAll(db: Database, sql: string): Promise<Record<string, SqlValue>[]> {
	const rows: Record<string, SqlValue>[] = [];
	for await (const row of db.eval(sql)) {
		rows.push(row as Record<string, SqlValue>);
	}
	return rows;
}

async function selectCount(db: Database, sql: string, params: SqlValue[] = []): Promise<number> {
	const row = await evalOne(db, sql, params);
	return row.c as number;
}

/**
 * What each table's `SignatureValid` digest covers after the table name: the purpose,
 * then these columns in this order.
 */
const SIGNED_TABLES = {
	Invitation: { purpose: 'add', covered: ['Key', 'OneTime', 'CanInvite'] },
	UsedInvitation: { purpose: 'redeem', covered: ['Key', 'ParticipantId'] },
	Participant: { purpose: 'set', covered: ['Id', 'Name', 'CanInvite', 'Revision'] },
	ParticipantKey: { purpose: 'add', covered: ['ParticipantId', 'Key'] },
	Message: { purpose: 'add', covered: ['Id', 'Timestamp', 'ParticipantId', 'Content'] },
	Attachment: { purpose: 'add', covered: ['MessageId', 'Sequence', 'Timestamp', 'Type', 'Filename', 'Content'] },
	Response: { purpose: 'add', covered: ['OriginalId', 'ResponseId'] },
} as const;

type SignedTable = keyof typeof SIGNED_TABLES;
/** The columns a table's signature covers, which is every column but the signature and its key. */
type SignedRow<T extends SignedTable> = Record<(typeof SIGNED_TABLES)[T]['covered'][number], SqlValue>;

/** `digest(...)` over a table's covered columns, each written as `field(column)`. */
function digestSql(table: SignedTable, field: (column: string) => string): string {
	const { purpose, covered } = SIGNED_TABLES[table];
	return `digest('Chat.${table}', '${purpose}', ${covered.map(field).join(', ')})`;
}

async function signRow<T extends SignedTable>(
	db: Database,
	table: T,
	row: SignedRow<T>,
	privateKey: string,
): Promise<string> {
	const values = SIGNED_TABLES[table].covered.map(column => (row as Record<string, SqlValue>)[column]!);
	const signed = await evalOne(db, `select sign(${digestSql(table, () => '?')}, ?, 'ed25519') as Sig`, [...values, privateKey]);
	return signed.Sig as string;
}

/**
 * Sign `row` with `signer` and insert it with its proof. `now` is the mutation context
 * `Message` and `Attachment` require; the other tables declare none.
 */
async function insertSigned<T extends SignedTable>(
	db: Database,
	table: T,
	row: SignedRow<T>,
	signer: KeyPair,
	now?: string,
): Promise<void> {
	const signature = await signRow(db, table, row, signer.privateKey);
	// `UsedInvitation` has no SignerKey: its signer is the invitation, named by `Key`.
	const stored: Record<string, SqlValue> = table === 'UsedInvitation'
		? { ...row, Signature: signature }
		: { ...row, SignerKey: signer.publicKey, Signature: signature };
	const columns = Object.keys(stored);
	await db.exec(
		`insert into App.${table} (${columns.join(', ')})
			${now === undefined ? '' : 'with context now = ?'}
			values (${columns.map(() => '?').join(', ')})`,
		[...(now === undefined ? [] : [now]), ...Object.values(stored)],
	);
}

/**
 * Canonicalise an epoch-ms instant to the exact `datetime` string the engine stores,
 * by round-tripping through its own `datetime(?)` scalar. `Message.TimeValid`
 * compares a `datetime` column against the `context.now` value, so both sides must
 * come from the same transform. (Local copy of cadre-core's `canonicalDatetime` —
 * cadre-core depends on THIS package, so the import cannot go the other way.)
 */
async function canonicalNow(db: Database, epochMs: number): Promise<string> {
	const row = await evalOne(db, 'select datetime(?) as Canonical', [epochMs]);
	return row.Canonical as string;
}

/**
 * Assert that `run()` is REFUSED, and that the refusal is the named CHECK
 * constraint firing.
 *
 * Naming the constraint is what makes a negative case load-bearing: a bare
 * `rejects.toThrow()` also passes when the statement never reached the engine at
 * all — a typo in a column name, a `with context` clause in a position the parser
 * rejects — and would keep passing after the constraint it was meant to prove was
 * deleted outright.
 */
async function expectRefusedBy(run: () => Promise<unknown>, constraint: string): Promise<void> {
	let message: string | null = null;
	try {
		await run();
	} catch (err) {
		message = err instanceof Error ? err.message : String(err);
	}
	expect(message, `expected a ${constraint} refusal, but the statement succeeded`).not.toBeNull();
	expect(message).toContain(`CHECK constraint failed: ${constraint}`);
}

/** Run `fn` inside one explicit transaction, rolling back on failure. */
async function inTransaction(db: Database, fn: () => Promise<void>): Promise<void> {
	await db.beginTransaction();
	try {
		await fn();
		await db.commit();
	} catch (error) {
		try {
			await db.rollback();
		} catch {
			// A failed commit() already tore the transaction down; rollback is then a no-op.
		}
		throw error;
	}
}

/**
 * Seat a participant with `invite`. Participant and UsedInvitation go in ONE
 * transaction: each table's constraint requires the other's row, so neither can be
 * written first on its own.
 */
async function joinWith(db: Database, invite: KeyPair, id: string, name: string, canInvite: boolean): Promise<void> {
	await inTransaction(db, async () => {
		await insertSigned(db, 'Participant', { Id: id, Name: name, CanInvite: canInvite, Revision: 0 }, invite);
		await insertSigned(db, 'UsedInvitation', { Key: invite.publicKey, ParticipantId: id }, invite);
	});
}

/** Write `row` over the participant's stored row, signed by `signer`. */
async function rename(db: Database, row: SignedRow<'Participant'>, signer: KeyPair): Promise<void> {
	const signature = await signRow(db, 'Participant', row, signer.privateKey);
	await db.exec(
		'update App.Participant set Name = ?, Revision = ?, SignerKey = ?, Signature = ? where Id = ?',
		[row.Name, row.Revision, signer.publicKey, signature, row.Id],
	);
}

/** What `seedChat` leaves behind, for the caller to sign follow-on writes with. */
interface SeededChat {
	/** The founding participant 'm1''s registered signing key. */
	founderKey: KeyPair;
	/** The spent bootstrap invitation 'm1' joined under. */
	invite1: KeyPair;
	/** A founder-minted one-time invitation, still UNSPENT. */
	invite2: KeyPair;
	/** Canonical `datetime` both sides of every TimeValid comparison use. */
	now: string;
	/** The epoch-ms instant `now` was derived from, for deriving offsets. */
	nowMs: number;
}

/**
 * Seed a freshly connected chat strand with one populated row per table:
 * the bootstrap invitation, the founding participant 'm1' with its first key,
 * messages 0..2, an attachment on message 0, a response (0 -> 1), and a second
 * one-time invitation left unspent. Shared between the lifecycle test (which
 * continues the story from here) and the sweep (which needs populated tables —
 * an update or delete against an empty table matches no rows and fires nothing).
 */
async function seedChat(chatDb: Database): Promise<SeededChat> {
	const founderKey = newKeyPair();
	const invite1 = newKeyPair();
	const invite2 = newKeyPair();

	// The first invitation signs itself: no participant exists yet to sign it. A CHECK
	// sees the row it is judging, so this only passes because `Invitation.InsertValid`
	// tests the COMMITTED invitation count against zero rather than asking
	// `not exists (select 1 from Invitation)`, which is false even for row one.
	await insertSigned(chatDb, 'Invitation', { Key: invite1.publicKey, OneTime: true, CanInvite: true }, invite1);

	await joinWith(chatDb, invite1, 'm1', 'Alice', true);

	// A participant's FIRST key is vouched for by the invitation they joined under
	// (`ParticipantKey.InsertValid`, first branch).
	await insertSigned(chatDb, 'ParticipantKey', { ParticipantId: 'm1', Key: founderKey.publicKey }, invite1);

	const nowMs = Date.now();
	const now = await canonicalNow(chatDb, nowMs);
	for (const [id, content] of [[0, 'hello'], [1, 'replying'], [2, 'third']] as const) {
		await insertSigned(chatDb, 'Message', { Id: id, Timestamp: now, ParticipantId: 'm1', Content: content }, founderKey, now);
	}

	await insertSigned(chatDb, 'Attachment', {
		MessageId: 0, Sequence: 0, Timestamp: now, Type: 'text/plain', Filename: 'note.txt', Content: new Uint8Array([1, 2, 3]),
	}, founderKey, now);
	await insertSigned(chatDb, 'Response', { OriginalId: 0, ResponseId: 1 }, founderKey);

	// A second, participant-signed invitation, left unspent.
	await insertSigned(chatDb, 'Invitation', { Key: invite2.publicKey, OneTime: true, CanInvite: false }, founderKey);

	return { founderKey, invite1, invite2, now, nowMs };
}

/** Whether each stored row of `table` verifies, from its own columns. */
async function storedRowsVerify(db: Database, table: SignedTable): Promise<SqlValue[]> {
	const rows = await selectAll(
		db, `select verify(${digestSql(table, column => column)}, Signature, SignerKey, 'ed25519') as Valid from App.${table}`,
	);
	return rows.map(row => row.Valid!);
}

/**
 * Run the `MessageProof` view's own query over message 0 with some columns replaced by
 * the given SQL expressions, by shadowing the two tables it reads. This judges the view
 * the schema ships, not a copy of its digest.
 */
async function proveAlteredMessage(db: Database, altered: Record<string, string>): Promise<Record<string, SqlValue>> {
	const view = db.schemaManager.getSchema('App')?.getView('MessageProof');
	expect(view, 'the MessageProof view').toBeDefined();
	const viewQuery = view!.sql.replace(/^create\s+view\s+.*?\s+as\s+/is, '');
	const columns = [...SIGNED_TABLES.Message.covered, 'SignerKey', 'Signature'].map(c => `${altered[c] ?? c} as ${c}`);
	return await evalOne(
		db,
		`with Message as (select ${columns.join(', ')} from App.Message where Id = 0),
			ParticipantKey as (select * from App.ParticipantKey)
			${viewQuery}`,
	);
}

describe('Chat reference schemas (write-through e2e)', () => {
	let storageDir: string;
	let db: Database | null = null;
	let result: SereusPluginResult | null = null;
	let storage: OpenNodeStorage | null = null;

	beforeEach(async () => {
		storageDir = path.join(os.tmpdir(), 'sereus-chat-schema-e2e', randomUUID());
		await fs.mkdir(storageDir, { recursive: true });
	});

	afterEach(async () => {
		try {
			await disconnect();
		} catch (err) {
			console.error('disconnect error in afterEach:', err);
		}
		await fs.rm(storageDir, { recursive: true, force: true });
	});

	/**
	 * Close whatever is open. The connection closes no store it was handed, and the
	 * directory's write log and lock are released only when the storage closes, which is
	 * what lets a reconnect read the directory afresh and the cleanup remove it.
	 */
	async function disconnect(): Promise<void> {
		try {
			await result?.shutdown();
		} finally {
			result = null;
			try {
				await db?.close();
			} finally {
				db = null;
				await storage?.close();
				storage = null;
			}
		}
	}

	/** Open a strand whose sApp schema is the given `.qsql` body. */
	async function connectWithSchema(schema: string, strandId: string = randomUUID()): Promise<Database> {
		storage = fileNodeStorage(storageDir);
		db = new Database();
		result = await connectToStrand(db, {
			strandId,
			transactor: 'local',
			storage,
			schema,
			schemaVersion: 1,
		});
		return db;
	}

	it('applies schemas/chat-simple.qsql cleanly', async () => {
		const chatDb = await connectWithSchema(await loadChatSimpleSchema());

		expect(await selectCount(chatDb, 'select count(*) as c from App.Participant')).toBe(0);
		expect(await selectCount(chatDb, 'select count(*) as c from App.Message')).toBe(0);
	});

	it('applies schemas/chat.qsql cleanly, with every declared table present', async () => {
		const chatDb = await connectWithSchema(await loadChatSchemaBody());

		// Every table the file declares. `Attachment` is the one that used to fail the
		// whole load — its primary key named a `Sequence` column that did not exist.
		for (const table of ['Invitation', 'UsedInvitation', 'Participant', 'ParticipantKey', 'Message', 'Attachment', 'Response']) {
			expect(await selectCount(chatDb, `select count(*) as c from App.${table}`)).toBe(0);
		}
	});

	it('runs the full chat lifecycle: bootstrap, sign, post, invite, join, and refuse', async () => {
		const chatDb = await connectWithSchema(await loadChatSchemaBody());
		const { founderKey, invite1, invite2, now, nowMs } = await seedChat(chatDb);

		expect(await selectCount(chatDb, 'select count(*) as c from App.Invitation')).toBe(2);
		expect(await selectCount(chatDb, 'select count(*) as c from App.Participant')).toBe(1);
		expect(await selectCount(chatDb, 'select count(*) as c from App.UsedInvitation')).toBe(1);
		expect(await selectCount(chatDb, 'select count(*) as c from App.Message')).toBe(3);

		// An hour off the collective clock — outside every `± 5 min` TimeValid window.
		const staleNow = await canonicalNow(chatDb, nowMs - 60 * 60 * 1000);

		// ── A signed self-rename ──────────────────────────────────────────────────
		const alicia = { Id: 'm1', Name: 'Alicia', CanInvite: true, Revision: 1 };
		await rename(chatDb, alicia, founderKey);
		const renamed = await evalOne(chatDb, 'select Name from App.Participant where Id = ?', ['m1']);
		expect(renamed.Name).toBe('Alicia');

		// The signature is stored where every member can read it, so the same rename can
		// be written again by anyone. `Revision` has moved on, and refuses it.
		await expectRefusedBy(() => rename(chatDb, alicia, founderKey), 'UpdateValid');

		// A rename that names the founder's key but was signed with another is refused —
		// proof the verify(...) gate is doing work rather than passing everything.
		const impostor = newKeyPair();
		await expectRefusedBy(
			() => rename(
				chatDb,
				{ Id: 'm1', Name: 'Mallory', CanInvite: true, Revision: 2 },
				{ privateKey: impostor.privateKey, publicKey: founderKey.publicKey },
			),
			'SignatureValid',
		);

		// ── Message refusals ──────────────────────────────────────────────────────
		// Id = 5 over a gap is refused by the gapless IdValid rule, even though the
		// signature is perfectly good.
		await expectRefusedBy(
			() => insertSigned(chatDb, 'Message', { Id: 5, Timestamp: now, ParticipantId: 'm1', Content: 'skipped ahead' }, founderKey, now),
			'IdValid',
		);
		// A message whose timestamp is an hour off the collective clock is refused, even
		// though its Id is next in sequence and its signature covers that timestamp.
		await expectRefusedBy(
			() => insertSigned(chatDb, 'Message', { Id: 3, Timestamp: staleNow, ParticipantId: 'm1', Content: 'time traveller' }, founderKey, now),
			'TimeValid',
		);
		expect(await selectCount(chatDb, 'select count(*) as c from App.Message')).toBe(3);

		// ── Attachment refusals, and the digest-over-NULL positive ────────────────
		// `SignatureValid` runs at the write, ahead of every deferred constraint, so each
		// refusal here and below needs a good signature to reach the rule it is about.
		// `MessageExists` is declared AHEAD of `AttachmentAuthorized`, so it reports the
		// specific rule, not a generic authorization failure.
		const textAttachment = { Timestamp: now, Type: 'text/plain', Filename: null };
		await expectRefusedBy(
			() => insertSigned(chatDb, 'Attachment', { ...textAttachment, MessageId: 99, Sequence: 0, Content: new Uint8Array([1]) }, founderKey, now),
			'MessageExists',
		);
		await expectRefusedBy(
			() => insertSigned(
				chatDb,
				'Attachment',
				{ ...textAttachment, MessageId: 0, Sequence: 1, Timestamp: staleNow, Content: new Uint8Array([1]) },
				founderKey,
				now,
			),
			'TimeValid',
		);
		// A signed attachment with a NULL Filename is ACCEPTED: `digest` tags SQL NULL
		// as its own canonical field rather than propagating it, so the signer's bound
		// null and the constraint's new.Filename agree. This is the one field framing the
		// seeded attachment cannot cover.
		await insertSigned(
			chatDb,
			'Attachment',
			{ ...textAttachment, MessageId: 1, Sequence: 0, Content: new Uint8Array([4, 5, 6]) },
			founderKey,
			now,
		);
		expect(await selectCount(chatDb, 'select count(*) as c from App.Attachment')).toBe(2);

		// ── Response refusals ─────────────────────────────────────────────────────
		// Both ends of a Response must name a real message; the referential rules are
		// declared ahead of ResponseAuthorized and win the report.
		await expectRefusedBy(
			() => insertSigned(chatDb, 'Response', { OriginalId: 99, ResponseId: 2 }, founderKey),
			'OriginalExists',
		);
		await expectRefusedBy(
			() => insertSigned(chatDb, 'Response', { OriginalId: 0, ResponseId: 42 }, founderKey),
			'ResponseExists',
		);

		// ── Additional device keys ────────────────────────────────────────────────
		// A second key for 'm1', signed by a key the participant ALREADY holds
		// (`ParticipantKey.InsertValid`, second branch), is accepted.
		await insertSigned(chatDb, 'ParticipantKey', { ParticipantId: 'm1', Key: newKeyPair().publicKey }, founderKey);
		expect(await selectCount(chatDb, "select count(*) as c from App.ParticipantKey where ParticipantId = 'm1'")).toBe(2);

		// A brand-new key vouching for ITSELF is refused: the second branch reads the
		// existing key from `committed.ParticipantKey`, where the in-flight row is not yet
		// visible.
		const selfVoucher = newKeyPair();
		await expectRefusedBy(
			() => insertSigned(chatDb, 'ParticipantKey', { ParticipantId: 'm1', Key: selfVoucher.publicKey }, selfVoucher),
			'InsertValid',
		);

		// A spent invitation secret is NOT a permanent credential: the first-key
		// branch is closed once any key is committed for the participant, so invite1
		// cannot add 'm1' a further key.
		await expectRefusedBy(
			() => insertSigned(chatDb, 'ParticipantKey', { ParticipantId: 'm1', Key: newKeyPair().publicKey }, invite1),
			'InsertValid',
		);

		// ── An invitation signed by a non-participant is refused ──────────────────
		await expectRefusedBy(
			() => insertSigned(chatDb, 'Invitation', { Key: newKeyPair().publicKey, OneTime: true, CanInvite: false }, impostor),
			'InsertValid',
		);
		expect(await selectCount(chatDb, 'select count(*) as c from App.Invitation')).toBe(2);

		// ── The second participant joins ──────────────────────────────────────────
		// The joiner's row is signed with the INVITATION's private key — possession of
		// the invite secret is what admits them — and so is the redemption itself.
		await joinWith(chatDb, invite2, 'm2', 'Bob', false);
		expect(await selectCount(chatDb, 'select count(*) as c from App.Participant')).toBe(2);

		// 'm2' has no key yet. If another invitation could be redeemed for 'm2' now, whoever
		// minted it could register 'm2''s first key and write in its name.
		const hijack = newKeyPair();
		await insertSigned(chatDb, 'Invitation', { Key: hijack.publicKey, OneTime: true, CanInvite: false }, founderKey);
		await expect(insertSigned(chatDb, 'UsedInvitation', { Key: hijack.publicKey, ParticipantId: 'm2' }, hijack))
			.rejects.toThrow('UNIQUE constraint failed: UsedInvitation.ParticipantId');

		// 'm2''s first key, vouched for by the invitation it joined under.
		const m2Key = newKeyPair();
		await insertSigned(chatDb, 'ParticipantKey', { ParticipantId: 'm2', Key: m2Key.publicKey }, invite2);

		// ── Cross-participant forgery ─────────────────────────────────────────────
		// 'm2' holds a perfectly good REGISTERED key — and still cannot write in
		// 'm1''s name. This is the case the sweep cannot express (its attacker key is
		// unregistered): each authorization constraint must bind the signer to the
		// AUTHOR, not merely to "some participant". A constraint that degraded to the
		// latter would pass the sweep and every author-signed positive above.
		await expectRefusedBy(
			() => insertSigned(chatDb, 'Message', { Id: 3, Timestamp: now, ParticipantId: 'm1', Content: 'forged as alice' }, m2Key, now),
			'MessageAuthorized',
		);
		await expectRefusedBy(
			() => insertSigned(chatDb, 'Attachment', { ...textAttachment, MessageId: 0, Sequence: 5, Content: new Uint8Array([7]) }, m2Key, now),
			'AttachmentAuthorized',
		);
		await expectRefusedBy(
			() => insertSigned(chatDb, 'Response', { OriginalId: 0, ResponseId: 2 }, m2Key),
			'ResponseAuthorized',
		);

		// ── A one-time invitation cannot be redeemed twice ────────────────────────
		// `invite2` is OneTime and already spent by 'm2'. `UsedInvitation.ValidUsage` must
		// compare its redemption count against a limit; the bare `count(1)` it used to
		// carry is truthy on every redemption, which made a one-time invite reusable
		// forever.
		await expectRefusedBy(() => joinWith(chatDb, invite2, 'm3', 'Carol', false), 'ValidUsage');
		expect(await selectCount(chatDb, 'select count(*) as c from App.Participant')).toBe(2);
		expect(await selectCount(chatDb, 'select count(*) as c from App.UsedInvitation')).toBe(2);

		// Minting an invitation at all requires the INVITING participant to hold
		// `CanInvite` (`Invitation.InsertValid` joins through
		// `Participant M ... and M.CanInvite`). 'm2' joined through a
		// `CanInvite = false` invitation, so it holds none and is refused even for an
		// invitation that would itself grant nothing.
		await expectRefusedBy(
			() => insertSigned(chatDb, 'Invitation', { Key: newKeyPair().publicKey, OneTime: true, CanInvite: false }, m2Key),
			'InsertValid',
		);

		// ── Participants are never deleted ────────────────────────────────────────
		await expectRefusedBy(
			() => chatDb.exec('delete from App.Participant where Id = ?', ['m2']),
			'CantDelete',
		);
		expect(await selectCount(chatDb, 'select count(*) as c from App.Participant')).toBe(2);
	});

	it('verifies a stored row from its columns alone, and fails it when any of them changes', async () => {
		const schema = await loadChatSchemaBody();
		const strandId = randomUUID();
		await seedChat(await connectWithSchema(schema, strandId));
		await disconnect();
		const chatDb = await connectWithSchema(schema, strandId);

		expect(await selectAll(chatDb, 'select * from App.MessageProof order by Id')).toEqual(
			[0, 1, 2].map(Id => ({ Id, SignatureValid: true, KeyRegistered: true })),
		);
		// The column types `Message` does not have: booleans, and a blob.
		expect(await storedRowsVerify(chatDb, 'Invitation')).toEqual([true, true]);
		expect(await storedRowsVerify(chatDb, 'Attachment')).toEqual([true]);

		// Stored rows cannot be edited, so the view's own query is run over a copy of
		// message 0 instead. The unaltered copy is the control.
		expect(await proveAlteredMessage(chatDb, {})).toEqual({ Id: 0, SignatureValid: true, KeyRegistered: true });
		const alterations = {
			Id: 'Id + 1',
			Timestamp: "datetime(Timestamp, '+1 second')",
			ParticipantId: "'m2'",
			Content: "Content || '!'",
			SignerKey: `'${newKeyPair().publicKey}'`,
			Signature: '(select Signature from App.Message where Id = 1)',
		};
		for (const [column, altered] of Object.entries(alterations)) {
			const proof = await proveAlteredMessage(chatDb, { [column]: altered });
			expect(proof.SignatureValid, `SignatureValid with ${column} altered`).toBe(false);
		}
	});

	it('refuses an unauthenticated insert, update and delete on every declared table', async () => {
		const chatDb = await connectWithSchema(await loadChatSchemaBody());
		const seed = await seedChat(chatDb);

		// The attacker holds a real key pair and signs everything correctly — with a
		// key no participant has registered. "Unauthenticated" means unauthorized by the
		// schema, not malformed: a bad signature would be refused by `SignatureValid`
		// before the authorization constraint each insert cell is about.
		const attacker = newKeyPair();

		interface SweepCell {
			constraint: string;
			run: () => Promise<void>;
		}
		// Every cell must be refused BY A NAMED CONSTRAINT. There is deliberately no
		// "expected to succeed" escape hatch: if a future change makes one of these
		// cells acceptable, re-examine the schema before touching this test.
		//
		// `Message` and `Attachment` updates must supply `now`: `TimeValid` reads the NOT
		// NULL context variable, so without it the statement is refused for the missing
		// variable before InsertOnly ever runs. Deletes carry no new row and need none.
		const cells: Record<string, Record<'insert' | 'update' | 'delete', SweepCell>> = {
			Invitation: {
				insert: {
					// Self-signed, as the first invitation is — but one is already committed.
					constraint: 'InsertValid',
					run: () => insertSigned(chatDb, 'Invitation', { Key: attacker.publicKey, OneTime: true, CanInvite: true }, attacker),
				},
				update: {
					constraint: 'InsertOnly',
					run: () => chatDb.exec('update App.Invitation set CanInvite = true where Key = ?', [seed.invite2.publicKey]),
				},
				delete: {
					constraint: 'InsertOnly',
					run: () => chatDb.exec('delete from App.Invitation where Key = ?', [seed.invite2.publicKey]),
				},
			},
			UsedInvitation: {
				insert: {
					// Burning the unspent invite2 against an existing participant: ValidUsage
					// and ParticipantValid would both pass, so only the invitation holder's
					// missing consent refuses it. The one table where that is the signature
					// check itself, because the signer is the row's own Key.
					constraint: 'SignatureValid',
					run: () => insertSigned(chatDb, 'UsedInvitation', { Key: seed.invite2.publicKey, ParticipantId: 'm1' }, attacker),
				},
				update: {
					constraint: 'InsertOnly',
					run: () => chatDb.exec("update App.UsedInvitation set ParticipantId = 'intruder' where Key = ?", [seed.invite1.publicKey]),
				},
				delete: {
					constraint: 'InsertOnly',
					run: () => chatDb.exec('delete from App.UsedInvitation where Key = ?', [seed.invite1.publicKey]),
				},
			},
			Participant: {
				insert: {
					constraint: 'InsertValid',
					run: () => insertSigned(chatDb, 'Participant', { Id: 'intruder', Name: 'Eve', CanInvite: true, Revision: 0 }, attacker),
				},
				update: {
					constraint: 'UpdateValid',
					run: () => rename(chatDb, { Id: 'm1', Name: 'tampered', CanInvite: true, Revision: 1 }, attacker),
				},
				delete: {
					constraint: 'CantDelete',
					run: () => chatDb.exec("delete from App.Participant where Id = 'm1'"),
				},
			},
			ParticipantKey: {
				insert: {
					// The hole that used to defeat the whole signature scheme: registering
					// the attacker's key in 'm1''s name.
					constraint: 'InsertValid',
					run: () => insertSigned(chatDb, 'ParticipantKey', { ParticipantId: 'm1', Key: attacker.publicKey }, attacker),
				},
				update: {
					constraint: 'InsertOnly',
					run: () => chatDb.exec("update App.ParticipantKey set Key = ? where ParticipantId = 'm1'", [attacker.publicKey]),
				},
				delete: {
					constraint: 'InsertOnly',
					run: () => chatDb.exec("delete from App.ParticipantKey where ParticipantId = 'm1'"),
				},
			},
			Message: {
				insert: {
					// Gapless next Id, in-window timestamp, correctly signed — by a key no
					// participant registered.
					constraint: 'MessageAuthorized',
					run: () => insertSigned(
						chatDb, 'Message', { Id: 3, Timestamp: seed.now, ParticipantId: 'm1', Content: 'forged' }, attacker, seed.now,
					),
				},
				update: {
					constraint: 'InsertOnly',
					run: () => chatDb.exec("update App.Message set Content = 'tampered' where Id = 0 with context now = ?", [seed.now]),
				},
				delete: {
					constraint: 'InsertOnly',
					run: () => chatDb.exec('delete from App.Message where Id = 2'),
				},
			},
			Attachment: {
				insert: {
					constraint: 'AttachmentAuthorized',
					run: () => insertSigned(chatDb, 'Attachment', {
						MessageId: 0, Sequence: 5, Timestamp: seed.now, Type: 'text/plain', Filename: null, Content: new Uint8Array([9]),
					}, attacker, seed.now),
				},
				update: {
					constraint: 'InsertOnly',
					run: () => chatDb.exec(
						"update App.Attachment set Type = 'image/png' where MessageId = 0 and Sequence = 0 with context now = ?",
						[seed.now],
					),
				},
				delete: {
					constraint: 'InsertOnly',
					run: () => chatDb.exec('delete from App.Attachment where MessageId = 0 and Sequence = 0'),
				},
			},
			Response: {
				insert: {
					// Both ends name real messages, so the referential rules pass and the
					// refusal is the missing authorship.
					constraint: 'ResponseAuthorized',
					run: () => insertSigned(chatDb, 'Response', { OriginalId: 0, ResponseId: 2 }, attacker),
				},
				update: {
					constraint: 'InsertOnly',
					run: () => chatDb.exec('update App.Response set OriginalId = 1 where ResponseId = 1'),
				},
				delete: {
					constraint: 'InsertOnly',
					run: () => chatDb.exec('delete from App.Response where ResponseId = 1'),
				},
			},
		};

		// Coverage check, both directions: a table the schema declares but the sweep
		// does not cover fails here the moment it lands, and a stale cell for a
		// removed (or regex-missed) table fails equally loudly.
		const tables = await declaredTables();
		expect(Object.keys(cells).sort(), 'sweep cells out of sync with the tables schemas/chat.qsql declares — every table needs an unauthenticated insert/update/delete cell, each refused by a named constraint').toEqual([...tables].sort());

		const countBefore: Record<string, number> = {};
		for (const table of tables) {
			countBefore[table] = await selectCount(chatDb, `select count(*) as c from App.${table}`);
		}

		// Once every cell is refused, cell order cannot matter — no accepted write is
		// left to mutate the state a later cell reads. (On the unfixed schema it did:
		// an accepted Message delete changed which constraint refused a later
		// Response insert.) Running the full grid in a fixed order is itself the
		// assertion that no cell leaks state into another.
		for (const table of tables) {
			for (const op of ['insert', 'update', 'delete'] as const) {
				const cell = cells[table]![op];
				await expectRefusedBy(cell.run, cell.constraint);
			}
		}

		// `insert or replace` over a stored row runs no update or delete check, so the grid
		// above says nothing about it. Every stored row is validly signed and authorized,
		// which leaves only the rule against replacing it: `NoReplace`, or the engine's own
		// refusal for a table with an insert check that reads that table.
		for (const table of tables) {
			const hasContext = table === 'Message' || table === 'Attachment';
			await expect(
				chatDb.exec(
					`insert or replace into App.${table} ${hasContext ? 'with context now = ?' : ''} select * from App.${table}`,
					hasContext ? [seed.now] : [],
				),
				`replacing the stored rows of ${table}`,
			).rejects.toThrow(/CHECK constraint failed: NoReplace|cannot insert with 'or replace'/);
		}

		// Nothing anywhere changed: no row added, removed — or altered in place, which
		// a count alone cannot see.
		for (const table of tables) {
			expect(await selectCount(chatDb, `select count(*) as c from App.${table}`), `row count of ${table} changed under the sweep`).toBe(countBefore[table]);
		}
		const msg0 = await evalOne(chatDb, 'select Content from App.Message where Id = 0');
		expect(msg0.Content).toBe('hello');
	});
});
