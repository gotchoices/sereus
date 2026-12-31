/**
 * The notifier package an always-on machine loads, over a real Quereus database with the
 * extension's schema applied, and `fetch` and name lookup stood in for: the package sends only to
 * public https hosts, so a local server cannot stand in for the notification service.
 * The node's context is a stand-in: what the package does with a real party's control network is
 * the extension mechanism's own concern (cadre-core `node-extension-fixture.spec.ts`).
 *
 * What it protects: one notice per arrival burst, none while a device is in the app, a device told
 * once until it has been back, and every send (or failure) recorded in the notice task's row,
 * where the devices read it. Two cadrons whose views differ: `two-cadrons.spec.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Database } from '@quereus/quereus';
import type { NodeExtensionContext, NodeExtensionStrandActivity } from '@serfab/cadre-core';
import { decodeNotifierReply, encodeNotifierMessage, NOTIFIER_EXTENSION, NOTIFIER_PROTOCOL, noticeDelivery, noticeSentDetail, type DoneRow, type NotifierRequest } from '../src/index.js';
import * as pkg from '../src/node/index.js';

// Every name resolves to a public documentation address (TEST-NET-3).
vi.mock('node:dns/promises', () => ({ lookup: async () => [{ address: '203.0.113.7', family: 4 }] }));

interface Received { path: string; headers: Record<string, string>; body: string }

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

/** The stand-in services, by host; `fetch` answers for them. */
const services = new Map<string, { status: number; received: Received[] }>();
beforeEach(() => {
	services.clear();
	vi.stubGlobal('fetch', async (url: string, init: { headers?: Record<string, string>; body?: string }) => {
		const u = new URL(url);
		const svc = services.get(u.host);
		if (!svc) throw new Error(`no service at ${u.host}`);
		svc.received.push({ path: u.pathname, headers: Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])), body: init.body ?? '' });
		return new Response('{}', { status: svc.status });
	});
	cleanups.push(() => { vi.unstubAllGlobals(); });
});

function service(status = 200): { base: string; received: Received[] } {
	const base = `svc${services.size + 1}.example.com`;
	const received: Received[] = [];
	services.set(base, { status, received });
	return { base, received };
}

async function extensionDb(): Promise<Database> {
	const db = new Database();
	await db.exec(NOTIFIER_EXTENSION.schema);
	await db.exec('apply schema notifier');
	cleanups.push(() => db.close());
	return db;
}

type Call = (request: NotifierRequest, from: string) => Promise<ReturnType<typeof decodeNotifierReply>>;

function context(db: Database, options: Record<string, number> = {}): { ctx: NodeExtensionContext; arrive(a: Partial<NodeExtensionStrandActivity>): void; call: Call; logs: string[] } {
	const handlers = new Map<string, (request: Uint8Array, from: { peerId: string }) => Promise<Uint8Array | undefined> | Uint8Array | undefined>();
	const listeners = new Set<(a: NodeExtensionStrandActivity) => void>();
	const local = new Map<string, string>();
	const abort = new AbortController();
	const logs: string[] = [];
	cleanups.push(() => { abort.abort(); });
	const ctx = {
		extensionId: 'notifier',
		partyId: 'party',
		peerId: '12D3KooWcadron',
		options: { slotMs: 0, debounceMs: 50, ...options },
		database: db,
		// Only the read the package makes: whether the last read was served from this machine's own view.
		offline: { queueState: () => ({ readsServedLocally: false }) },
		local: {
			get: async (k: string) => local.get(k),
			set: async (k: string, v: string) => { local.set(k, v); },
			delete: async (k: string) => { local.delete(k); },
			list: async () => [...local.keys()],
		},
		onStrandActivity: (fn: (a: NodeExtensionStrandActivity) => void) => { listeners.add(fn); return () => listeners.delete(fn); },
		registerProtocol: async (name: string, handler: (request: Uint8Array, from: { peerId: string }) => Promise<Uint8Array | undefined>) => { handlers.set(name, handler); },
		// A party of this one cadron: nobody else to message.
		siblings: () => [],
		log: (...a: unknown[]) => logs.push(a.map(String).join(' ')),
		warn: (...a: unknown[]) => logs.push(`WARN ${a.map(String).join(' ')}`),
		signal: abort.signal,
	} as unknown as NodeExtensionContext;
	return {
		ctx, logs,
		call: async (request, from) => decodeNotifierReply((await handlers.get(NOTIFIER_PROTOCOL)!(encodeNotifierMessage(request), { peerId: from }))!),
		arrive: (a) => { for (const fn of listeners) fn({ strandId: 's1', sAppId: 'chat', at: new Date(), ...a } as NodeExtensionStrandActivity); },
	};
}

const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));

async function register(db: Database, device: string, config: string, at: number) {
	await db.exec(
		'insert or replace into notifier.Registration (Device, SAppId, Provider, Config, Title, Body, Link, At) values (?, ?, ?, ?, ?, ?, ?, ?)',
		[device, 'chat', 'ntfy', config, 'Sereus Chat', 'Something new arrived', 'https://sereus.org/chat/open', at],
	);
}
async function seen(db: Database, device: string, at: number, present: boolean) {
	await db.exec('insert or replace into notifier.Seen (Device, SAppId, At, Present) values (?, ?, ?, ?)', [device, 'chat', at, present ? 1 : 0]);
}
/** The notice tasks' result rows, once there are `count` (the service hears a notice before it is recorded). */
async function sent(db: Database, count = 1): Promise<DoneRow[]> {
	for (let i = 0; ; i++) {
		const out: DoneRow[] = [];
		for await (const r of db.eval('select * from notifier.TaskDone')) out.push({ ...(r as unknown as DoneRow), At: Number(r.At) });
		if (out.length >= count || i > 50) return out;
		await settle(20);
	}
}

/** Worker rows of machines that are not running: a cadron switched off, or removed from the party. */
async function deadCadrons(db: Database, count: number) {
	for (let i = 0; i < count; i++) {
		await db.exec('insert into notifier.TaskWorker (Machine, AlwaysOn, Types, At) values (?, 1, ?, 1)', [`dead${i}`, '["notice"]']);
	}
}

describe('the notifier package', () => {
	it('sends one notice for a burst, then none until the device has been back', async () => {
		const { base, received } = service();
		const db = await extensionDb();
		const { ctx, arrive } = context(db);
		const visit = Date.now() - 60_000;
		await register(db, 'phone', `ntfys://${base}/sereus-topic`, visit);
		await seen(db, 'phone', visit, false);
		await pkg.start(ctx);

		arrive({}); arrive({}); arrive({});
		await settle();
		expect(received).toHaveLength(1);
		expect(received[0]!.path).toBe('/sereus-topic');
		expect(received[0]!.headers['click']).toBe('https://sereus.org/chat/open');
		expect(received[0]!.body).toBe('Something new arrived');
		const rows = await sent(db);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ Machine: '12D3KooWcadron', Outcome: 'done', Detail: noticeSentDetail(visit) });
		expect(noticeDelivery(rows).lastSentAt).toBe(rows[0]!.At);

		// Not again until the device has been back.
		arrive({});
		await settle();
		expect(received).toHaveLength(1);

		// The person opened the app and left; a later arrival is told again.
		// (The arrival is dated past the window in which it would count as the device's own write.)
		await seen(db, 'phone', Date.now(), false);
		arrive({ at: new Date(Date.now() + 20_000) });
		await settle();
		expect(received).toHaveLength(2);
	});

	it('tells nobody while one of the devices is in the app, and ignores other apps', async () => {
		const { base, received } = service();
		const db = await extensionDb();
		const { ctx, arrive } = context(db);
		await register(db, 'phone', `ntfys://${base}/a`, Date.now() - 60_000);
		await seen(db, 'tablet', Date.now() - 60_000, true);
		await pkg.start(ctx);
		arrive({});
		arrive({ sAppId: 'health' });
		await settle();
		expect(received).toEqual([]);
	});

	it("tells a device once its presence goes stale, when its 'left' mark never arrived", async () => {
		const { base, received } = service();
		const db = await extensionDb();
		// RECHECK_SLACK_MS (5 s) is added to the stale time.
		const { ctx, arrive } = context(db, { presentTtlMs: 1_000 });
		await register(db, 'phone', `ntfys://${base}/a`, Date.now() - 60_000);
		await seen(db, 'phone', Date.now() - 500, true);
		await pkg.start(ctx);
		arrive({ at: new Date(Date.now() + 20_000) });
		await settle();
		expect(received).toEqual([]);
		await settle(6_500);
		expect(received).toHaveLength(1);
	}, 15_000);

	it('a presence message reads the tables, so the view is refreshed while the device is reachable', async () => {
		const db = await extensionDb();
		const { ctx, call } = context(db);
		await pkg.start(ctx);
		const reads: string[] = [];
		const evalSql = db.eval.bind(db);
		db.eval = ((sql: string, ...rest: unknown[]) => { reads.push(sql); return (evalSql as (...a: unknown[]) => unknown)(sql, ...rest); }) as typeof db.eval;
		await call({ kind: 'presence', sAppId: 'chat', present: true, at: Date.now() }, 'phone');
		await settle(50);
		expect(reads.some((sql) => /from notifier\.Registration/.test(sql))).toBe(true);
	});

	it('a device that says it left is told at once, though its durable mark still says present', async () => {
		const { base, received } = service();
		const db = await extensionDb();
		const { ctx, arrive, call } = context(db);
		await register(db, 'phone', `ntfys://${base}/a`, Date.now() - 60_000);
		await seen(db, 'phone', Date.now() - 60_000, true);
		await pkg.start(ctx);
		expect(await call({ kind: 'presence', sAppId: 'chat', present: false, at: Date.now() }, 'phone')).toEqual({ ok: true, value: undefined });
		arrive({ at: new Date(Date.now() + 20_000) });
		await settle();
		expect(received).toHaveLength(1);
	});

	it('a device from before presence carried its time is still heard, timed by its arrival', async () => {
		const { base, received } = service();
		const db = await extensionDb();
		const { ctx, arrive, call } = context(db);
		await register(db, 'phone', `ntfys://${base}/a`, Date.now() - 60_000);
		await seen(db, 'phone', Date.now() - 60_000, true);
		await pkg.start(ctx);
		expect(await call({ kind: 'presence', sAppId: 'chat', present: false }, 'phone')).toEqual({ ok: true, value: undefined });
		arrive({ at: new Date(Date.now() + 20_000) });
		await settle();
		expect(received).toHaveLength(1);
	});

	it('a device that says it is in the app is not told', async () => {
		const { base, received } = service();
		const db = await extensionDb();
		const { ctx, arrive, call } = context(db);
		await register(db, 'phone', `ntfys://${base}/a`, Date.now() - 60_000);
		await seen(db, 'phone', Date.now() - 60_000, false);
		await pkg.start(ctx);
		await call({ kind: 'presence', sAppId: 'chat', present: true, at: Date.now() }, 'tablet');
		arrive({ at: new Date(Date.now() + 20_000) });
		await settle();
		expect(received).toEqual([]);
	});

	it('sends a test notice for a device, and says when the service refused it', async () => {
		const ok = service();
		const refusing = service(500);
		const db = await extensionDb();
		const { ctx, call } = context(db);
		await pkg.start(ctx);
		const notice = { title: 'Sereus Chat', text: 'Test: New messages', link: 'https://sereus.org/chat/open' };
		expect(await call({ kind: 'test', settings: { provider: 'ntfy', config: `ntfys://${ok.base}/t` }, notice }, 'phone')).toEqual({ ok: true, value: undefined });
		expect(ok.received[0]!.body).toBe('Test: New messages');
		const refused = await call({ kind: 'test', settings: { provider: 'ntfy', config: `ntfys://${refusing.base}/t` }, notice }, 'phone');
		expect(refused, 'the caller learns nothing of what answered').toMatchObject({ ok: false, error: { kind: 'notifier-unreachable', reason: 'not-accepted' } });
		expect(await sent(db, 0), 'a test is not a notice').toEqual([]);
	});

	it('tries a failed notice again on the next arrival while another cadron is down', async () => {
		const { base, received } = service(500);
		const db = await extensionDb();
		await deadCadrons(db, 1);
		const { ctx, arrive } = context(db);
		await register(db, 'phone', `ntfys://${base}/a`, Date.now() - 60_000);
		await pkg.start(ctx);
		arrive({});
		expect((await sent(db, 2)).map((r) => r.Outcome).sort()).toEqual(['abandoned', 'failed']);
		services.get(base)!.status = 200;
		arrive({});
		await settle();
		expect(received).toHaveLength(2);
		expect(noticeDelivery(await sent(db, 3)).lastSentAt).not.toBeNull();
	});

	it('a notice another device made unneeded does not use up the visit', async () => {
		const { base, received } = service();
		const db = await extensionDb();
		// Enough machines ranked ahead that this one's turn comes after the tablet speaks up.
		await deadCadrons(db, 40);
		const { ctx, arrive, call } = context(db, { slotMs: 50 });
		await register(db, 'phone', `ntfys://${base}/a`, Date.now() - 60_000);
		await pkg.start(ctx);
		arrive({ at: new Date(Date.now() + 20_000) });
		await settle(70);
		await call({ kind: 'presence', sAppId: 'chat', present: true, at: Date.now() }, 'tablet');
		await settle(2_500);
		expect(received).toEqual([]);
		await call({ kind: 'presence', sAppId: 'chat', present: false, at: Date.now() }, 'tablet');
		arrive({ at: new Date(Date.now() + 60_000) });
		await settle(2_700);
		expect(received).toHaveLength(1);
	}, 15_000);

	it('records a failed send where the device reads it, and tries again on the next arrival', async () => {
		const { base, received } = service(500);
		const db = await extensionDb();
		const { ctx, arrive, logs } = context(db);
		await register(db, 'phone', `ntfys://${base}/a`, Date.now() - 60_000);
		await pkg.start(ctx);
		arrive({});
		await settle();
		const rows = await sent(db, 2);
		expect(rows.map((r) => r.Outcome).sort(), 'the only machine failed it, then gave it up').toEqual(['abandoned', 'failed']);
		expect(noticeDelivery(rows).lastFailure?.message).toBeTruthy();
		expect(logs.some((l) => l.startsWith('WARN'))).toBe(true);
		arrive({});
		await settle();
		expect(received).toHaveLength(2);
	});
});
