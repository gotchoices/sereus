/**
 * Which registrations a cadron notifies for an arrival (sereus `docs/design/notifier.md` → "When a
 * notice is sent"). Pure: the package (`./node/index.ts`) reads the tables and what devices told
 * it directly, and hands both in.
 */
import type { RegistrationRow, SeenRow, SentRow } from './extension.js';

/**
 * How long a device counts as in the app after its last presence mark. It marks every 2 minutes
 * while there (cadre-client's notifier model), so this allows one missed mark. A device that left
 * tells the cadrons it is connected to at once (`./protocol.ts`); for one that could not, this is
 * how long after leaving the person may wait for a notice.
 */
export const NOTIFIER_PRESENT_TTL_MS = 5 * 60_000;
/**
 * An arrival this close after a device's last mark is taken as that device's own doing: a write it
 * made just before leaving reaches the machine after the leave mark.
 */
export const NOTIFIER_OWN_WRITE_MS = 15_000;

/** Why a registration got no notice for an arrival, for logs and tests. */
export type NotifierSkip = 'other-app' | 'someone-present' | 'own-write' | 'already-notified' | 'not-new' | 'same-address';

export interface NotifierPlan {
	/** The registrations to notify now, one per distinct service address. */
	notify: RegistrationRow[];
	/** Every other registration of the party, and why it was left out. */
	skipped: Array<{ device: string; sAppId: string; why: NotifierSkip }>;
	/**
	 * When something was held back only because a device looked present: the time that presence
	 * goes stale, when the arrival should be planned again (a device that has since been back is
	 * then not told).
	 */
	recheckAt?: number;
}

/**
 * Which registrations to notify for an arrival at `at` on a strand of `sAppId` (undefined when the
 * machine does not know the strand's app: every registration then counts).
 *
 * - Presence is the newer, per device and app, of its `Seen` row and what it last told this
 *   machine directly (`reported`).
 * - Nobody is told while any of the person's devices is in that app: the arrival is likely their own
 *   write, and they are looking anyway. (An arrival carries no writer identity, so this is the
 *   stand-in for "not your own write".) `recheckAt` says when to plan it again.
 * - A device is told once, then not again until it has been back in the app: notified only when
 *   nothing has been sent to it since its last visit, and the arrival is newer than that visit.
 * - An arrival just after a device's last mark is taken as that device's own write.
 * - Two registrations with one address get one notice.
 */
export function planNotices(input: {
	registrations: readonly RegistrationRow[];
	seen: readonly SeenRow[];
	/** What devices told this machine directly; same shape as `Seen`. */
	reported?: readonly SeenRow[];
	sent: readonly SentRow[];
	sAppId?: string;
	at: number;
	now: number;
	presentTtlMs?: number;
	ownWriteMs?: number;
}): NotifierPlan {
	const presentTtl = input.presentTtlMs ?? NOTIFIER_PRESENT_TTL_MS;
	const ownWrite = input.ownWriteMs ?? NOTIFIER_OWN_WRITE_MS;
	const key = (device: string, sAppId: string) => `${device}\u0000${sAppId}`;
	const seenBy = new Map<string, SeenRow>();
	for (const s of [...input.seen, ...(input.reported ?? [])]) {
		const k = key(s.Device, s.SAppId);
		const prior = seenBy.get(k);
		if (!prior || s.At >= prior.At) seenBy.set(k, s);
	}
	const seen = [...seenBy.values()];
	const lastSent = new Map<string, number>();
	for (const s of input.sent) {
		if (!s.Ok) continue;
		const k = key(s.Device, s.SAppId);
		lastSent.set(k, Math.max(lastSent.get(k) ?? 0, s.At));
	}
	const plan: NotifierPlan = { notify: [], skipped: [] };
	const relevant = input.registrations.filter((r) => {
		if (input.sAppId === undefined || r.SAppId === input.sAppId) return true;
		plan.skipped.push({ device: r.Device, sAppId: r.SAppId, why: 'other-app' });
		return false;
	});
	const apps = new Set(relevant.map((r) => r.SAppId));
	const presentUntil = new Map<string, number>();
	for (const s of seen) {
		if (!apps.has(s.SAppId) || !s.Present || input.now - s.At > presentTtl) continue;
		presentUntil.set(s.SAppId, Math.max(presentUntil.get(s.SAppId) ?? 0, s.At + presentTtl));
	}
	const addresses = new Set<string>();
	for (const r of relevant) {
		const skip = (why: NotifierSkip) => plan.skipped.push({ device: r.Device, sAppId: r.SAppId, why });
		const until = presentUntil.get(r.SAppId);
		if (until !== undefined) {
			skip('someone-present');
			plan.recheckAt = Math.min(plan.recheckAt ?? until, until);
			continue;
		}
		const seenAt = seenBy.get(key(r.Device, r.SAppId))?.At ?? r.At;
		const anyMark = seen.filter((s) => s.SAppId === r.SAppId).reduce((m, s) => Math.max(m, s.At), 0);
		if (input.at <= anyMark + ownWrite && input.at >= anyMark) { skip('own-write'); continue; }
		if (input.at <= seenAt) { skip('not-new'); continue; }
		if ((lastSent.get(key(r.Device, r.SAppId)) ?? 0) > seenAt) { skip('already-notified'); continue; }
		if (addresses.has(r.Config)) { skip('same-address'); continue; }
		addresses.add(r.Config);
		plan.notify.push(r);
	}
	return plan;
}
