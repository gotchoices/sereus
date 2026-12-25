/**
 * Two cadrons of one party, each running the package over its own Quereus database, with a loop
 * that copies the task tables and the registrations between them, standing in for replication,
 * and the package context's messages between them, which the task runner uses.
 * `Seen` is not copied: each test sets each cadron's view of it. A device writes `Seen` just before
 * it goes away, so cadrons' copies of it lag by different amounts, sometimes for the whole time the
 * device is away (sereus#95). Every send here takes longer than a slot, as an HTTPS request to a
 * real service can.
 *
 * What it protects: one notice when the cadrons' views of the device's visits differ, or their rows
 * reach each other later than a slot, and a notice when only one cadron knows the device has been
 * back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Database } from '@quereus/quereus';
import type { NodeExtensionContext, NodeExtensionStrandActivity } from '@serfab/cadre-core';
import { decodeNotifierReply, encodeNotifierMessage, NOTIFIER_EXTENSION, NOTIFIER_PROTOCOL, type NotifierRequest } from '../src/index.js';
import * as pkg from '../src/node/index.js';

// Every name resolves to a public documentation address (TEST-NET-3).
vi.mock('node:dns/promises', () => ({ lookup: async () => [{ address: '203.0.113.7', family: 4 }] }));

const SLOT_MS = 200;
/** How long the service takes to answer: longer than a slot. */
const SEND_MS = 2 * SLOT_MS;
const CONFIG = 'ntfys://svc.example.com/topic';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

const received: string[] = [];
beforeEach(() => {
	received.length = 0;
	vi.stubGlobal('fetch', async (url: string) => {
		received.push(new URL(url).pathname);
		await settle(SEND_MS);
		return new Response('{}', { status: 200 });
	});
	cleanups.push(() => { vi.unstubAllGlobals(); });
});

const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function extensionDb(): Promise<Database> {
	const db = new Database();
	await db.exec(NOTIFIER_EXTENSION.schema);
	await db.exec('apply schema notifier');
	cleanups.push(() => db.close());
	return db;
}

async function all(db: Database, sql: string): Promise<Record<string, unknown>[]> {
	const out: Record<string, unknown>[] = [];
	for await (const r of db.eval(sql)) out.push({ ...(r as Record<string, unknown>) });
	return out;
}

/** The tables replication copies here: everything the cadrons write, and the registrations. */
const COPIED = ['TaskWorker', 'TaskRecord', 'TaskAttempt', 'TaskDone', 'Registration'];

/** Replication between the two databases: `paused` stands for rows slower than every turn. */
const replication = { paused: false };

function replicate(a: Database, b: Database): void {
	let stopped = false;
	const copy = async (from: Database, to: Database) => {
		for (const table of COPIED) {
			for (const row of await all(from, `select * from notifier.${table}`)) {
				const cols = Object.keys(row);
				await to.exec(`insert or replace into notifier.${table} (${cols.join(', ')}) values (${cols.map(() => '?').join(', ')})`, cols.map((c) => row[c]) as never);
			}
		}
	};
	const loop = async () => {
		while (!stopped) {
			if (!replication.paused) {
				await copy(a, b);
				await copy(b, a);
			}
			await settle(10);
		}
	};
	void loop();
	cleanups.push(() => { stopped = true; replication.paused = false; });
}

type Handler = (request: Uint8Array, from: { peerId: string }) => Promise<Uint8Array | undefined>;
/** The running cadrons' protocol handlers, by peer id and protocol name: the messages between them. */
const network = new Map<string, Map<string, Handler>>();
beforeEach(() => { network.clear(); });

interface Cadron {
	arrive(at: number): void;
	call(request: NotifierRequest, from: string): Promise<ReturnType<typeof decodeNotifierReply>>;
	stop(): void;
	logs: string[];
}

async function cadron(peerId: string, db: Database): Promise<Cadron> {
	const handlers = new Map<string, Handler>();
	network.set(peerId, handlers);
	const listeners = new Set<(a: NodeExtensionStrandActivity) => void>();
	const local = new Map<string, string>();
	const abort = new AbortController();
	const logs: string[] = [];
	cleanups.push(() => { abort.abort(); });
	abort.signal.addEventListener('abort', () => { network.delete(peerId); });
	const ctx = {
		extensionId: 'notifier',
		partyId: 'party',
		peerId,
		options: { slotMs: SLOT_MS, debounceMs: 50 },
		database: db,
		offline: { queueState: () => ({ readsServedLocally: false }) },
		local: {
			get: async (k: string) => local.get(k),
			set: async (k: string, v: string) => { local.set(k, v); },
			delete: async (k: string) => { local.delete(k); },
			list: async () => [...local.keys()],
		},
		onStrandActivity: (fn: (a: NodeExtensionStrandActivity) => void) => { listeners.add(fn); return () => listeners.delete(fn); },
		registerProtocol: async (name: string, handler: Handler) => { handlers.set(name, handler); },
		siblings: () => [...network.keys()].filter((p) => p !== peerId),
		call: async (to: string, name: string, request: Uint8Array) => {
			const reply = await network.get(to)?.get(name)?.(request, { peerId });
			if (!reply) throw new Error(`${to} does not answer ${name}`);
			return reply;
		},
		log: (...a: unknown[]) => logs.push(`${peerId.slice(-8)}: ${a.map(String).join(' ')}`),
		warn: (...a: unknown[]) => logs.push(`${peerId.slice(-8)}: WARN ${a.map(String).join(' ')}`),
		signal: abort.signal,
	} as unknown as NodeExtensionContext;
	await pkg.start(ctx);
	return {
		logs,
		arrive: (at) => { for (const fn of listeners) fn({ strandId: 's1', sAppId: 'chat', at: new Date(at) } as NodeExtensionStrandActivity); },
		call: async (request, from) => decodeNotifierReply((await handlers.get(NOTIFIER_PROTOCOL)!(encodeNotifierMessage(request), { peerId: from }))!),
		stop: () => abort.abort(),
	};
}

async function seen(db: Database, at: number) {
	await db.exec('insert or replace into notifier.Seen (Device, SAppId, At, Present) values (?, ?, ?, 0)', ['phone', 'chat', at]);
}

/** Two cadrons, the phone registered, each cadron's copy of the phone's `Seen` as given. */
async function party(seenA: number, seenB: number) {
	const [dbA, dbB] = [await extensionDb(), await extensionDb()];
	await dbA.exec(
		'insert into notifier.Registration (Device, SAppId, Provider, Config, Title, Body, Link, At) values (?, ?, ?, ?, ?, ?, ?, ?)',
		['phone', 'chat', 'ntfy', CONFIG, 'Sereus Chat', 'Something new arrived', 'https://sereus.org/chat/open', Date.now() - 120_000],
	);
	await seen(dbA, seenA);
	await seen(dbB, seenB);
	replicate(dbA, dbB);
	await settle(100);
	const a = await cadron('12D3KooWcadronA', dbA);
	const b = await cadron('12D3KooWcadronB', dbB);
	await settle(100); // each cadron's TaskWorker row reaches the other
	const both = { arrive: (at: number) => { a.arrive(at); b.arrive(at); } };
	return { a, b, both, logs: () => [...a.logs, ...b.logs].join('\n') };
}

/** Long enough for both cadrons' turns and a send. */
const TURNS_MS = 2 * SLOT_MS + SEND_MS + 1_000;

describe('the notifier on two cadrons', () => {
	it('one notice when both cadrons see the same visit', async () => {
		const visit = Date.now() - 60_000;
		const { both, logs } = await party(visit, visit);
		both.arrive(Date.now() + 20_000);
		await settle(TURNS_MS);
		expect(received, logs()).toHaveLength(1);
	});

	it("one notice when one cadron's copy of the device's visit lags", async () => {
		const { both, logs } = await party(Date.now() - 10_000, Date.now() - 60_000);
		both.arrive(Date.now() + 20_000);
		await settle(TURNS_MS);
		expect(received, logs()).toHaveLength(1);
	});

	it("one notice when the cadrons' rows reach each other later than a slot", async () => {
		const visit = Date.now() - 60_000;
		const { both, logs } = await party(visit, visit);
		replication.paused = true;
		both.arrive(Date.now() + 20_000);
		await settle(TURNS_MS);
		expect(received, logs()).toHaveLength(1);
	});

	it('a notice when only one cadron knows the device has been back since the last one', async () => {
		const first = Date.now() - 60_000;
		const { b, both, logs } = await party(first, first);
		both.arrive(Date.now() + 20_000);
		await settle(TURNS_MS);
		expect(received, `first notice\n${logs()}`).toHaveLength(1);

		// The person opens the app and leaves. The device tells B, which it is connected to; its new
		// Seen row reaches neither cadron. A still sees the visit the first notice went for.
		await b.call({ kind: 'presence', sAppId: 'chat', present: true, at: Date.now() }, 'phone');
		await b.call({ kind: 'presence', sAppId: 'chat', present: false, at: Date.now() }, 'phone');
		both.arrive(Date.now() + 40_000);
		await settle(TURNS_MS);
		expect(received, logs()).toHaveLength(2);

		// Not again until it has been back, by either cadron's view.
		both.arrive(Date.now() + 60_000);
		await settle(TURNS_MS);
		expect(received, logs()).toHaveLength(2);
	}, 15_000);

	it('the other cadron sends when the one that sent last is down', async () => {
		const first = Date.now() - 60_000;
		const { a, b, both, logs } = await party(first, first);
		both.arrive(Date.now() + 20_000);
		await settle(TURNS_MS);
		expect(received, `first notice\n${logs()}`).toHaveLength(1);

		a.stop();
		await b.call({ kind: 'presence', sAppId: 'chat', present: false, at: Date.now() }, 'phone');
		b.arrive(Date.now() + 40_000);
		await settle(TURNS_MS);
		expect(received, logs()).toHaveLength(2);
	}, 15_000);

	it('the other cadron sends when the one that sent last stops before its rows reach it', async () => {
		const first = Date.now() - 60_000;
		const { a, b, both, logs } = await party(first, first);
		replication.paused = true;
		both.arrive(Date.now() + 20_000);
		await settle(TURNS_MS);
		expect(received, `first notice\n${logs()}`).toHaveLength(1);

		const [sender, other] = a.logs.some((l) => l.includes('notice sent')) ? [a, b] : [b, a];
		sender.stop();
		await other.call({ kind: 'presence', sAppId: 'chat', present: false, at: Date.now() }, 'phone');
		other.arrive(Date.now() + 40_000);
		await settle(TURNS_MS);
		expect(received, logs()).toHaveLength(2);
	}, 15_000);
});
