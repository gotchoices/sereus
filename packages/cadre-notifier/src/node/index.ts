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
 *   `{ "slotMs": 4000, "debounceMs": 2000 }`.
 *
 * ## What it does on an arrival
 *
 * 1. Waits `debounceMs` for more arrivals on strands of the same app, so a burst is one notice.
 * 2. Reads the party's registrations and presence marks, and plans (`planNotices`): nobody while
 *    one of the person's devices is in the app, and only devices whose last visit is older than
 *    the arrival.
 * 3. Unless a notice was already sent for the device's last visit, hands it to the party's task
 *    runner (`@serfab/cadre-task`) as a task every machine derives with the same key
 *    (`noticeTaskKey`: the address, the app and a round counted from the task rows), so one
 *    machine sends it. Two machines that cannot reach each other can both send; that duplicate
 *    is accepted.
 * 4. The machine whose turn it is plans again, and sends unless the device has not been back since
 *    the last notice (`noticeSentVisit`), so a device is told once until it has been back. It
 *    records the outcome, and the visit a sent notice follows, in the task's row.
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
import { nextRound, type DoneRow, type TaskResult, type TaskType } from '@serfab/cadre-task';
import { startExtensionTaskRunner } from '@serfab/cadre-task/node';
import {
	NOTICE_NOT_NEEDED,
	NOTICE_TASK_TYPE,
	NOTIFIER_EXTENSION,
	noticeSentDetail,
	noticeSentVisit,
	noticeTaskKey,
	noticeTaskPrefix,
	registrationNotice,
	type RegistrationRow,
	type SeenRow,
} from '../extension.js';
import { NOTIFIER_PRESENT_TTL_MS, noticeVisit, planNotices, type VisitMark } from '../plan.js';
import { decodeNotifierRequest, encodeNotifierMessage, NOTIFIER_PROTOCOL } from '../protocol.js';
import { sendNotice, type NotifierSettings, type Notice } from '../service.js';
import { notifierFail, type NotifierError, type NotifierResult } from '../result.js';
import { privateResolution } from './resolve.js';

export { planNotices, noticeVisit, NOTIFIER_PRESENT_TTL_MS, NOTIFIER_OWN_WRITE_MS, type NotifierPlan, type NotifierSkip, type VisitMark } from '../plan.js';

export const hostApiVersion = NODE_EXTENSION_API_VERSION;
export const definition: ExtensionDefinition = NOTIFIER_EXTENSION;

interface Options {
	/** The wait per rank among the party's machines before one sends (cadre-task's slot). */
	slotMs: number;
	debounceMs: number;
	/** How long a presence mark counts; for tests (the app's mark cadence is fixed to the default). */
	presentTtlMs: number;
}

function readOptions(raw: unknown): Options {
	const o = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof Options, unknown>>;
	const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : d);
	return { slotMs: num(o.slotMs, 4000), debounceMs: num(o.debounceMs, 2000), presentTtlMs: num(o.presentTtlMs, NOTIFIER_PRESENT_TTL_MS) };
}

/** How long after a presence goes stale an arrival it held back is planned again. */
const RECHECK_SLACK_MS = 5_000;
/** How long one machine's send counts before the next machine may send instead: the send's own bound, with room. */
const NOTICE_ATTEMPT_MS = 30_000;
/** How long a notice is worth sending after the arrival it reports. */
const NOTICE_DEADLINE_MS = 60 * 60_000;

/** What a notice task carries: which registration it is for, and the arrival. */
interface NoticePayload {
	readonly device: string;
	readonly sAppId: string;
	readonly at: number;
}

/**
 * One run per context. Everything a run holds lives in this call and ends when `ctx.signal`
 * aborts, so one module object can serve several nodes (cadre-host runs many in a process) and
 * start → stop → start needs nothing of the module (sereus `docs/cadre/extensions.md` → "A module
 * is started, stopped and started again"). No `stop` export: the signal is the stop.
 */
export async function start(ctx: NodeExtensionContext): Promise<void> {
	const options = readOptions(ctx.options);
	const db = ctx.database;
	const timers = new Set<ReturnType<typeof setTimeout>>();
	let stopped = false;
	/** Send to a public host only, as resolved here, ending with the run. */
	const send = (settings: NotifierSettings, notice: Notice) => sendNotice(settings, notice, { signal: ctx.signal, checkHost: privateResolution });

	const rows = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => {
		const out: T[] = [];
		for await (const row of db.eval(sql, params as never)) out.push(row as unknown as T);
		return out;
	};
	/**
	 * What devices told this machine directly, by device and app; newer than their `Seen` row when
	 * so. `At` is when it arrived here (presence is timed by this machine's clock, as `planNotices`
	 * takes it); `visit` is when the device says it happened, by its own clock, as visits are.
	 */
	const reported = new Map<string, { mark: SeenRow; visit: VisitMark }>();
	const read = async () => ({
		registrations: (await rows<RegistrationRow>('select * from notifier.Registration')).map((r) => ({ ...r, At: Number(r.At) })),
		seen: (await rows<SeenRow>('select * from notifier.Seen')).map((r) => ({ ...r, At: Number(r.At), Present: Number(r.Present) })),
	});
	const plan = (state: Awaited<ReturnType<typeof read>>, sAppId: string | undefined, at: number) =>
		planNotices({ ...state, reported: [...reported.values()].map((r) => r.mark), ...(sAppId !== undefined ? { sAppId } : {}), at, now: Date.now(), presentTtlMs: options.presentTtlMs });
	/**
	 * The task results of every notice to one address for one app, with those another cadron sent
	 * by message that this one's rows do not hold yet: that cadron may stop before its rows arrive.
	 * The runner is started below; this is called only once it has been.
	 */
	const noticeResults = (config: string, sAppId: string): Promise<DoneRow[]> => runner.results(noticeTaskPrefix(config, sAppId));

	/** The device's last visit, from its `Seen` rows and what it told this machine. */
	const visitOf = (reg: RegistrationRow, state: Awaited<ReturnType<typeof read>>): number =>
		noticeVisit(reg, state.registrations, [...state.seen, ...[...reported.values()].map((r) => r.visit)]);
	/** Whether a notice already went to this registration's address since the device's last visit. */
	const toldSinceVisit = (results: readonly DoneRow[], visit: number): boolean => {
		const sentFor = noticeSentVisit(results);
		return sentFor !== undefined && visit <= sentFor;
	};

	/**
	 * The machine whose turn it is: plan again, since the person may have come back meanwhile, and
	 * check that no notice went since the device's last visit, by this machine's view of both. Then
	 * send, recording the visit the notice follows.
	 */
	const handleNotice = async (payload: NoticePayload): Promise<TaskResult> => {
		const state = await read();
		const now = plan(state, payload.sAppId, payload.at);
		const reg = now.notify.find((r) => r.Device === payload.device && r.SAppId === payload.sAppId);
		const notNeeded = (why: string): TaskResult => {
			ctx.log('notice skipped for %s (%s) at its turn: %s', payload.device.slice(-8), payload.sAppId, why);
			return { outcome: 'done', detail: `${NOTICE_NOT_NEEDED}: ${why}` };
		};
		if (!reg) {
			return notNeeded(now.skipped.find((s) => s.device === payload.device && s.sAppId === payload.sAppId)?.why ?? 'unregistered');
		}
		const visit = visitOf(reg, state);
		if (toldSinceVisit(await noticeResults(reg.Config, reg.SAppId), visit)) {
			return notNeeded('already-notified');
		}
		const { settings, notice } = registrationNotice(reg);
		const result = await send(settings, notice);
		if (result.ok) {
			ctx.log('notice sent to %s (%s)', reg.Device.slice(-8), reg.SAppId);
			return { outcome: 'done', detail: noticeSentDetail(visit) };
		}
		ctx.warn('notice to %s failed: %s', reg.Device.slice(-8), failureDetail(result.error));
		return { outcome: 'failed', detail: result.error.message };
	};
	const noticeType: TaskType<NoticePayload> = {
		name: NOTICE_TASK_TYPE,
		attemptMs: NOTICE_ATTEMPT_MS,
		handle: (task) => handleNotice(task.payload),
	};
	const runner = await startExtensionTaskRunner(ctx, { types: [noticeType], slotMs: options.slotMs });
	if (ctx.signal.aborted) return;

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

	/**
	 * Plan, and hand each notice due to the runner under the key every machine computes for it. A
	 * machine that sees a notice already went since the device's last visit derives nothing; another
	 * machine that sees a later visit derives it, and its turn comes a slot later at most.
	 */
	const evaluate = async (sAppId: string | undefined, at: number): Promise<void> => {
		const state = await read();
		// What the decision saw. With the extension's gate closed (no other party machine in reach)
		// a read is served from this machine's own view without a refresh, and can miss a row the
		// device wrote: say so, since an empty plan otherwise logs nothing at all (sereus#95).
		ctx.log('evaluating an arrival: %d registration(s), reads served locally: %s',
			state.registrations.length, ctx.offline.queueState().readsServedLocally);
		const planned = plan(state, sAppId, at);
		for (const s of planned.skipped) ctx.log('notice skipped for %s (%s): %s', s.device.slice(-8), s.sAppId, s.why);
		if (planned.recheckAt !== undefined) recheck(sAppId, at, planned.recheckAt);
		for (const reg of planned.notify) {
			const results = await noticeResults(reg.Config, reg.SAppId);
			if (toldSinceVisit(results, visitOf(reg, state))) {
				ctx.log('notice for %s already sent since its last visit', reg.Device.slice(-8));
				continue;
			}
			const key = noticeTaskKey(reg.Config, reg.SAppId, nextRound(results, noticeTaskPrefix(reg.Config, reg.SAppId)));
			runner.derive({ type: NOTICE_TASK_TYPE, key, payload: { device: reg.Device, sAppId: reg.SAppId, at }, deadline: at + NOTICE_DEADLINE_MS });
		}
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
			const arrived = Date.now();
			reported.set(`${from.peerId}\u0000${request.sAppId}`, {
				mark: { Device: from.peerId, SAppId: request.sAppId, At: arrived, Present: request.present ? 1 : 0 },
				visit: { Device: from.peerId, SAppId: request.sAppId, At: request.at ?? arrived },
			});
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
	if (!stopped) ctx.log('notifier running (machine %s)', ctx.peerId.slice(-8));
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
