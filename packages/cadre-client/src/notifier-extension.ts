/**
 * The notifier as a control-database extension (sereus `docs/design/notifier.md`,
 * `docs/cadre/extensions.md`): the tables a party's devices and its always-on machines share, and
 * the rule the machines apply to decide which notices to send. Stack-free: the app's backend
 * (`sereus/notifier-backend.ts`) and the package an always-on machine loads (`notifier-node/`)
 * both build on it.
 *
 * ## The tables, one writer per row
 *
 * - `Registration` — one row per device and app that asked for notices, written only by that
 *   device: the service settings (a secret), and the notice the app wants sent.
 * - `Seen` — one row per device and app, written only by that device: when it was last in the app,
 *   and whether it is in the app now.
 * - `Sent` — one row per sending machine, device and app, written only by that machine: when it
 *   last sent that device a notice, and whether it went.
 *
 * Nothing is written by two machines, so nothing conflicts (extensions.md → "Give each row one
 * writer"). Readers combine rows: the last notice a device was sent is the latest over all senders.
 */
import type { Notice, NotifierProviderId, NotifierSettings } from './notifier.js';

/** The extension id: its Quereus schema name. */
export const NOTIFIER_EXTENSION_ID = 'notifier';
/** Raised with every change to {@link NOTIFIER_EXTENSION_SCHEMA}. */
export const NOTIFIER_EXTENSION_SCHEMA_VERSION = 1;
/**
 * cadre-core's `EXTENSION_SCHEMA_VERSION_TAG`, repeated so this module loads no cadre-core; a
 * cadre-client test pins the two equal.
 */
export const NOTIFIER_SCHEMA_VERSION_TAG = 'sereus.extensionSchemaVersion';

export const NOTIFIER_EXTENSION_SCHEMA = `
declare schema notifier {
	table Registration (
		Device text,
		SAppId text,
		Provider text not null,
		Config text not null,
		Title text not null,
		Body text not null,
		Link text not null,
		At integer not null,
		primary key (Device, SAppId)
	) with tags ("${NOTIFIER_SCHEMA_VERSION_TAG}" = ${NOTIFIER_EXTENSION_SCHEMA_VERSION});
	table Seen (
		Device text,
		SAppId text,
		At integer not null,
		Present integer not null,
		primary key (Device, SAppId)
	);
	table Sent (
		Sender text,
		Device text,
		SAppId text,
		At integer not null,
		Ok integer not null,
		Error text null,
		primary key (Sender, Device, SAppId)
	);
}
`;

/** cadre-core's `ExtensionDefinition`, as a plain value (this module loads no cadre-core). */
export const NOTIFIER_EXTENSION = {
	id: NOTIFIER_EXTENSION_ID,
	schemaVersion: NOTIFIER_EXTENSION_SCHEMA_VERSION,
	schema: NOTIFIER_EXTENSION_SCHEMA,
} as const;

export interface RegistrationRow {
	Device: string;
	SAppId: string;
	Provider: NotifierProviderId;
	Config: string;
	Title: string;
	Body: string;
	Link: string;
	At: number;
}
export interface SeenRow {
	Device: string;
	SAppId: string;
	At: number;
	Present: number;
}
export interface SentRow {
	Sender: string;
	Device: string;
	SAppId: string;
	At: number;
	Ok: number;
	Error: string | null;
}

/** A registration's settings and notice, as the senders use them. */
export function registrationNotice(row: RegistrationRow): { settings: NotifierSettings; notice: Notice } {
	return {
		settings: { provider: row.Provider, config: row.Config },
		notice: { title: row.Title, text: row.Body, link: row.Link },
	};
}

/**
 * How long a device counts as in the app after its last presence mark. It marks every 2 minutes
 * while there (`notifier-model.ts`), so this allows one missed mark. A device's "left" mark is a
 * queued write that often waits for the app's next start (the system suspends the app first), so
 * this is also how long after leaving a person may wait for a notice.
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
 * - Nobody is told while any of the person's devices is in that app: the arrival is likely their own
 *   write, and they are looking anyway. (An arrival carries no writer identity, so this is the
 *   stand-in for "not your own write".)
 * - A device is told once, then not again until it has been back in the app: notified only when
 *   nothing has been sent to it since its last visit, and the arrival is newer than that visit.
 * - An arrival just after a device's last mark is taken as that device's own write.
 * - Two registrations with one address get one notice.
 */
export function planNotices(input: {
	registrations: readonly RegistrationRow[];
	seen: readonly SeenRow[];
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
	const seenBy = new Map(input.seen.map((s) => [key(s.Device, s.SAppId), s] as const));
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
	for (const s of input.seen) {
		if (!apps.has(s.SAppId) || !s.Present || input.now - s.At > presentTtl) continue;
		presentUntil.set(s.SAppId, Math.max(presentUntil.get(s.SAppId) ?? 0, s.At + presentTtl));
	}
	const present = new Set(presentUntil.keys());
	const addresses = new Set<string>();
	for (const r of relevant) {
		const skip = (why: NotifierSkip) => plan.skipped.push({ device: r.Device, sAppId: r.SAppId, why });
		if (present.has(r.SAppId)) {
			skip('someone-present');
			const until = presentUntil.get(r.SAppId)!;
			plan.recheckAt = Math.min(plan.recheckAt ?? until, until);
			continue;
		}
		const seenAt = seenBy.get(key(r.Device, r.SAppId))?.At ?? r.At;
		const anyMark = input.seen.filter((s) => s.SAppId === r.SAppId).reduce((m, s) => Math.max(m, s.At), 0);
		if (input.at <= anyMark + ownWrite && input.at >= anyMark) { skip('own-write'); continue; }
		if (input.at <= seenAt) { skip('not-new'); continue; }
		if ((lastSent.get(key(r.Device, r.SAppId)) ?? 0) > seenAt) { skip('already-notified'); continue; }
		if (addresses.has(r.Config)) { skip('same-address'); continue; }
		addresses.add(r.Config);
		plan.notify.push(r);
	}
	return plan;
}
