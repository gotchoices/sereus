/**
 * The notifier package an always-on machine loads (sereus `docs/cadre/extensions.md` → "Packages an
 * operator loads on a machine"): it tells a person's devices, through the notification service each
 * registered (`../extension.ts`), that something new arrived while they were away.
 *
 * cadre-host loads it on every node it runs unless its settings say otherwise. Elsewhere, name it
 * in the machine's configuration (`cadre start`'s `extensions`):
 *
 *     { "module": "@serfab/cadre-notifier/node" }
 *
 * It does nothing for a party until one of the party's owner devices turns notices on (installing
 * the `notifier` extension). It needs outbound HTTPS. Options, all optional:
 *   `{ "graceMs": 8000, "debounceMs": 2000 }`.
 *
 * ## What it does on an arrival
 *
 * 1. Waits `debounceMs` for more arrivals on strands of the same app, so a burst is one notice.
 * 2. Reads the party's registrations, presence marks and sent records, and plans (`planNotices`):
 *    nobody while one of the person's devices is in the app, a device once until it has been back.
 * 3. Before sending to a device, waits a delay of its own (up to `graceMs`, fixed per machine and
 *    device), then reads the sent records again: when the party has several always-on machines, the
 *    first to send records it and the others, seeing the record, do not send again. Two machines
 *    that cannot reach each other can both send; that duplicate is accepted.
 * 4. Sends, and records the notice (or the failure) for every registration with that address.
 * 5. An arrival held back only because a device looked present is planned again once that
 *    presence goes stale, in case the device could not say it left.
 *
 * ## What devices tell it directly
 *
 * It serves the notifier protocol (`../protocol.ts`): a device says when it comes to the app and
 * leaves it, which this machine holds in memory beside the durable `Seen` marks (the newer counts),
 * and asks for a test notice through this machine.
 *
 * An arrival carries no writer identity (sereus `report-change-event-carries-no-writer-identity`),
 * so "not your own write" is approximated by "none of your devices is in the app".
 */
import {
	NODE_EXTENSION_API_VERSION,
	describeThrown,
	type ExtensionDefinition,
	type NodeExtensionContext,
	type NodeExtensionStrandActivity,
} from '@serfab/cadre-core';
import {
	NOTIFIER_EXTENSION,
	registrationNotice,
	type RegistrationRow,
	type SeenRow,
	type SentRow,
} from '../extension.js';
import { NOTIFIER_PRESENT_TTL_MS, planNotices } from '../plan.js';
import { decodeNotifierRequest, encodeNotifierMessage, NOTIFIER_PROTOCOL } from '../protocol.js';
import { sendNotice, type NotifierSettings, type Notice } from '../service.js';
import { notifierFail, type NotifierError, type NotifierResult } from '../result.js';
import { privateResolution } from './resolve.js';

export { planNotices, NOTIFIER_PRESENT_TTL_MS, NOTIFIER_OWN_WRITE_MS, type NotifierPlan, type NotifierSkip } from '../plan.js';

export const hostApiVersion = NODE_EXTENSION_API_VERSION;
export const definition: ExtensionDefinition = NOTIFIER_EXTENSION;

interface Options {
	graceMs: number;
	debounceMs: number;
	/** How long a presence mark counts; for tests (the app's mark cadence is fixed to the default). */
	presentTtlMs: number;
}

function readOptions(raw: unknown): Options {
	const o = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof Options, unknown>>;
	const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : d);
	return { graceMs: num(o.graceMs, 8000), debounceMs: num(o.debounceMs, 2000), presentTtlMs: num(o.presentTtlMs, NOTIFIER_PRESENT_TTL_MS) };
}

/** A small stable hash, for this machine's own delay per device. */
function spread(text: string, range: number): number {
	let h = 2166136261;
	for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
	return range > 0 ? (h >>> 0) % range : 0;
}

/** How long after a presence goes stale an arrival it held back is planned again. */
const RECHECK_SLACK_MS = 5_000;

/**
 * One run per context. Everything a run holds lives in this call and ends when `ctx.signal`
 * aborts, so one module object can serve several nodes (cadre-host runs many in a process) and
 * start → stop → start needs nothing of the module (sereus `docs/cadre/extensions.md` → "A module
 * is started, stopped and started again"). No `stop` export: the signal is the stop.
 */
export async function start(ctx: NodeExtensionContext): Promise<void> {
	const options = readOptions(ctx.options);
	const me = await senderId(ctx);
	if (ctx.signal.aborted) return;
	const db = ctx.database;
	const timers = new Set<ReturnType<typeof setTimeout>>();
	let stopped = false;
	/** Send to a public host only, as resolved here, ending with the run. */
	const send = (settings: NotifierSettings, notice: Notice) => sendNotice(settings, notice, { signal: ctx.signal, checkHost: privateResolution });

	const sleep = (ms: number) => new Promise<void>((resolve) => {
		const t = setTimeout(() => { timers.delete(t); resolve(); }, ms);
		timers.add(t);
	});
	const rows = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => {
		const out: T[] = [];
		for await (const row of db.eval(sql, params as never)) out.push(row as unknown as T);
		return out;
	};
	/** What devices told this machine directly, by device and app; newer than their `Seen` row when so. */
	const reported = new Map<string, SeenRow>();
	const read = async () => ({
		registrations: (await rows<RegistrationRow>('select * from notifier.Registration')).map((r) => ({ ...r, At: Number(r.At) })),
		seen: (await rows<SeenRow>('select * from notifier.Seen')).map((r) => ({ ...r, At: Number(r.At), Present: Number(r.Present) })),
		sent: (await rows<SentRow>('select * from notifier.Sent')).map((r) => ({ ...r, At: Number(r.At), Ok: Number(r.Ok) })),
	});

	// An arrival held back while a device looked present, planned again when that presence goes
	// stale: the device's "left" mark often arrives only at its next start.
	const rechecks = new Map<string, ReturnType<typeof setTimeout>>();
	const recheck = (sAppId: string | undefined, at: number, when: number) => {
		const key = sAppId ?? '';
		const prior = rechecks.get(key);
		if (prior) { clearTimeout(prior); timers.delete(prior); }
		const timer = setTimeout(() => {
			timers.delete(timer);
			rechecks.delete(key);
			if (stopped) return;
			evaluate(sAppId, at).catch((err) => ctx.warn('notifier evaluation failed: %s', describeThrown(err)));
		}, Math.max(0, when - Date.now()) + RECHECK_SLACK_MS);
		timers.add(timer);
		rechecks.set(key, timer);
	};

	const evaluate = async (sAppId: string | undefined, at: number): Promise<void> => {
		const state = await read();
		// What the decision saw. With the extension's gate closed (a party machine out of reach)
		// a read is served from this machine's own view without a refresh, and can miss a row the
		// device wrote: say so, since an empty plan otherwise logs nothing at all (sereus#95).
		ctx.log('evaluating an arrival: %d registration(s), reads served locally: %s',
			state.registrations.length, ctx.offline.queueState().readsServedLocally);
		const plan = planNotices({ ...state, reported: [...reported.values()], ...(sAppId !== undefined ? { sAppId } : {}), at, now: Date.now(), presentTtlMs: options.presentTtlMs });
		for (const s of plan.skipped) ctx.log('notice skipped for %s (%s): %s', s.device.slice(-8), s.sAppId, s.why);
		if (plan.recheckAt !== undefined) recheck(sAppId, at, plan.recheckAt);
		await Promise.all(plan.notify.map(async (reg) => {
			await sleep(spread(`${me}|${reg.Device}|${reg.SAppId}`, options.graceMs));
			if (stopped) return;
			// Another machine of the party may have sent it meanwhile.
			const again = await read();
			const replan = planNotices({ ...again, reported: [...reported.values()], sAppId: reg.SAppId, at, now: Date.now(), presentTtlMs: options.presentTtlMs });
			if (!replan.notify.some((r) => r.Device === reg.Device && r.SAppId === reg.SAppId)) {
				ctx.log('notice for %s already sent by another machine', reg.Device.slice(-8));
				return;
			}
			const { settings, notice } = registrationNotice(reg);
			const result = await send(settings, notice);
			if (stopped) return;
			const when = Date.now();
			const error = result.ok ? null : result.error.message;
			if (result.ok) ctx.log('notice sent to %s (%s)', reg.Device.slice(-8), reg.SAppId);
			else ctx.warn('notice to %s failed: %s', reg.Device.slice(-8), failureDetail(result.error));
			// Recorded for every registration with this address: they were all told by this one notice.
			const sharing = again.registrations.filter((r) => r.Config === reg.Config && r.SAppId === reg.SAppId);
			for (const r of sharing) {
				await db.exec(
					'insert or replace into notifier.Sent (Sender, Device, SAppId, At, Ok, Error) values (?, ?, ?, ?, ?, ?)',
					[me, r.Device, r.SAppId, when, result.ok ? 1 : 0, error],
				);
			}
		}));
	};

	// Arrivals close together, per app, become one evaluation.
	const waiting = new Map<string, { at: number; timer: ReturnType<typeof setTimeout> }>();
	const onArrival = (activity: NodeExtensionStrandActivity) => {
		if (stopped) return;
		const key = activity.sAppId ?? '';
		const at = activity.at.getTime();
		const prior = waiting.get(key);
		if (prior) { clearTimeout(prior.timer); timers.delete(prior.timer); }
		const timer = setTimeout(() => {
			timers.delete(timer);
			const entry = waiting.get(key);
			waiting.delete(key);
			if (stopped || !entry) return;
			evaluate(activity.sAppId, entry.at).catch((err) => ctx.warn('notifier evaluation failed: %s', describeThrown(err)));
		}, options.debounceMs);
		timers.add(timer);
		waiting.set(key, { at: Math.max(at, prior?.at ?? 0), timer });
	};
	const off = ctx.onStrandActivity(onArrival);

	const stopRun = () => {
		if (stopped) return;
		stopped = true;
		off();
		for (const t of timers) clearTimeout(t);
		timers.clear();
		waiting.clear();
		rechecks.clear();
		reported.clear();
	};
	ctx.signal.addEventListener('abort', stopRun, { once: true });

	await ctx.registerProtocol(NOTIFIER_PROTOCOL, async (bytes, from) => {
		const request = decodeNotifierRequest(bytes);
		if (!request) {
			return encodeNotifierMessage({ ok: false, error: { kind: 'invalid-notifier', retryable: false, message: 'Not a request this machine knows', reason: 'unknown-request' } });
		}
		if (request.kind === 'presence') {
			reported.set(`${from.peerId}\u0000${request.sAppId}`, { Device: from.peerId, SAppId: request.sAppId, At: Date.now(), Present: request.present ? 1 : 0 });
			ctx.log('%s %s (%s)', from.peerId.slice(-8), request.present ? 'is in the app' : 'left the app', request.sAppId);
			// The device is reachable now, so a read refreshes this machine's view of the tables.
			// Once the device is away the extension's gate closes, and a read is served from that
			// view without a refresh: a registration the device wrote is seen only if a read
			// refreshed after it landed (sereus#95). Not awaited: the reply does not wait on it.
			void read().catch((err) => ctx.log('refreshing on presence failed: %s', describeThrown(err)));
			return encodeNotifierMessage({ ok: true, value: undefined });
		}
		const result = await send(request.settings, request.notice);
		if (result.ok) ctx.log('test notice for %s: sent', from.peerId.slice(-8));
		else ctx.warn('test notice for %s not sent: %s', from.peerId.slice(-8), failureDetail(result.error));
		return encodeNotifierMessage(remoteTestReply(result));
	});
	if (!stopped) ctx.log('notifier running (sender %s)', me);
}

/** This machine's name in the `Sent` rows; not a secret, just distinct from the party's other machines. */
async function senderId(ctx: NodeExtensionContext): Promise<string> {
	const kept = await ctx.local.get('sender');
	if (kept) return kept;
	const made = `s${[...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
	await ctx.local.set('sender', made);
	return made;
}

/** A failure for this machine's log: its message, and what was thrown when something was. */
function failureDetail(error: NotifierError): string {
	return error.cause === undefined ? error.message : `${error.message} (${describeThrown(error.cause)})`;
}

/**
 * A test's outcome as the asking device sees it: sent, or one generic refusal. The status, error
 * text or refusal reason would tell a party member what answers at an address this machine can
 * reach and they may not (logged here instead).
 */
function remoteTestReply(result: NotifierResult<void>): NotifierResult<void> {
	if (result.ok) return result;
	return notifierFail('notifier-unreachable', 'The notification service did not accept the notice', { reason: 'not-accepted', retryable: false });
}
