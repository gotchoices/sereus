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

async function register(db: Database) {
	await db.exec(
		'insert into notifier.Registration (Device, SAppId, Provider, Config, Title, Body, Link, At) values (?, ?, ?, ?, ?, ?, ?, ?)',
		['phone', 'chat', 'ntfy', CONFIG, 'Sereus Chat', 'Something new arrived', 'https://sereus.org/chat/open', Date.now() - 120_000],
	);
}

/** Two cadrons, the phone registered, each cadron's copy of the phone's `Seen` as given. */
async function party(seenA: number, seenB: number) {
	const [dbA, dbB] = [await extensionDb(), await extensionDb()];
	await register(dbA);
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

/** A small fast generator, so a seed replays the same run. */
function random(seed: number): () => number {
	let x = seed >>> 0;
	return () => {
		x = (x + 0x6d2b79f5) >>> 0;
		let t = x;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
}

const PEERS = { A: '12D3KooWcadronA', B: '12D3KooWcadronB' } as const;
type Name = keyof typeof PEERS;

/**
 * A seeded run of visits and arrivals on two cadrons, with a cadron stopping or starting again
 * and replication pausing between steps. A visit reaches each running cadron by a presence
 * message, by its `Seen` row, or not at all; a cadron that starts again forgets the presence it
 * was told. After each arrival:
 * - **at most one notice**, unless a cadron may lack the last notice's result: it started again,
 *   or was down when a notice went, while replication was paused;
 * - **a notice** when there was a visit since the last notice, every running cadron knows it,
 *   and no running cadron was told the device is still in the app;
 * - **no notice** when there was no visit since the last notice, with the same exception.
 */
async function simulateNotices(seed: number, steps: number): Promise<void> {
	const rand = random(seed);
	const first = Date.now() - 60_000;
	const dbs: Record<Name, Database> = { A: await extensionDb(), B: await extensionDb() };
	await register(dbs.A);
	for (const db of Object.values(dbs)) await seen(db, first);
	replicate(dbs.A, dbs.B);
	await settle(100);
	const up = new Map<Name, Cadron>();
	for (const n of ['A', 'B'] as const) up.set(n, await cadron(PEERS[n], dbs[n]));
	await settle(100);
	/** The latest visit each cadron knows of, by presence (forgotten on a restart) and by `Seen`. */
	const knows: Record<Name, { presence: number; seen: number }> = { A: { presence: 0, seen: first }, B: { presence: 0, seen: first } };
	const steps_: string[] = [];
	let lastVisit = first;
	let visitSinceNotice = true;
	/** Cadrons told the device is in the app and not since that it left. */
	const believesPresent = new Set<Name>();
	let stale = false;
	let lastSender: Name | undefined;
	const why = () => `seed ${seed}\n${steps_.join('\n')}\n${[...up.values()].flatMap((c) => c.logs.slice(-25)).join('\n')}`;

	const visit = async () => {
		lastVisit = Date.now();
		visitSinceNotice = true;
		const stays = rand() < 0.2;
		for (const [n, c] of up) {
			const how = rand();
			if (how < 0.5) {
				await c.call({ kind: 'presence', sAppId: 'chat', present: true, at: lastVisit }, 'phone');
				if (!stays) await c.call({ kind: 'presence', sAppId: 'chat', present: false, at: lastVisit }, 'phone');
				knows[n].presence = lastVisit;
				if (stays) believesPresent.add(n); else believesPresent.delete(n);
			} else if (how < 0.8 && !stays) {
				await seen(dbs[n], lastVisit);
				knows[n].seen = lastVisit;
			}
		}
		steps_.push(`visit${stays ? ' (stays)' : ''}: ${JSON.stringify(knows)}`);
	};

	const arrival = async () => {
		const before = received.length;
		const sentBefore = new Map([...up].map(([n, c]) => [n, c.logs.filter((l) => l.includes('notice sent')).length]));
		const at = Date.now() + 20_000;
		for (const c of up.values()) c.arrive(at);
		await settle(TURNS_MS);
		const sent = received.length - before;
		const everyoneKnows = [...up.keys()].every((n) => Math.max(knows[n].presence, knows[n].seen) >= lastVisit);
		steps_.push(`arrival: ${sent} notice(s); visit since notice ${visitSinceNotice}, known to all ${everyoneKnows}, thought present by ${[...believesPresent].join(',') || 'none'}, stale ${stale}`);
		if (!stale) expect(sent, `more than one notice: ${why()}`).toBeLessThanOrEqual(1);
		const thoughtPresent = [...up.keys()].some((n) => believesPresent.has(n));
		if (visitSinceNotice && everyoneKnows && !thoughtPresent && up.size > 0) expect(sent, `no notice: ${why()}`).toBeGreaterThan(0);
		if (!visitSinceNotice && !stale) expect(sent, `a notice with no visit since the last: ${why()}`).toBe(0);
		if (sent > 0) {
			lastSender = [...up].find(([n, c]) => c.logs.filter((l) => l.includes('notice sent')).length > (sentBefore.get(n) ?? 0))?.[0];
			visitSinceNotice = false;
			if (replication.paused && up.size < 2) stale = true;
		}
	};

	const restart = async (n: Name) => {
		up.get(n)?.stop();
		await settle(50);
		up.set(n, await cadron(PEERS[n], dbs[n]));
		knows[n].presence = 0;
		believesPresent.delete(n);
		if (replication.paused) stale = true;
		await settle(100);
		steps_.push(`${n} starts again`);
	};

	for (let i = 0; i < steps; i++) {
		const pick = rand();
		// Half the time the cadron that stops is the one that sent the last notice.
		const n: Name = pick >= 0.65 && pick < 0.82 && lastSender && rand() < 0.5 ? lastSender : rand() < 0.5 ? 'A' : 'B';
		if (pick < 0.3) await visit();
		else if (pick < 0.65) await arrival();
		else if (pick < 0.72) await restart(n);
		else if (pick < 0.82) {
			if (up.has(n) && up.size > 1) {
				up.get(n)!.stop();
				up.delete(n);
				steps_.push(`${n} stops`);
			} else if (!up.has(n)) {
				await restart(n);
			}
		} else {
			replication.paused = !replication.paused;
			if (!replication.paused) {
				await settle(200);
				stale = false;
			}
			steps_.push(`replication ${replication.paused ? 'paused' : 'resumed'}`);
		}
	}
}

describe('the notifier on two cadrons, through seeded runs of visits and arrivals', () => {
	const STEPS = 14;
	const seeds = process.env.NOTIFIER_SIM_SEED
		? [Number(process.env.NOTIFIER_SIM_SEED)]
		: Array.from({ length: Number(process.env.NOTIFIER_SIM_SEEDS ?? 3) }, (_, i) => i + 1);
	for (const seed of seeds) {
		it(`seed ${seed}`, async () => { await simulateNotices(seed, STEPS); }, STEPS * (TURNS_MS + 1_000));
	}
});
