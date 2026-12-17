/**
 * `createNotifierModel`: a `NotifierModel` over one small device-local value and the cadre's
 * machine list. Stack-free, so an app's mock can use it as is.
 *
 * Where the registration goes is the `NotifierBackend`'s: the party's `notifier` extension
 * (`sereus/notifier-backend.ts`), where the cadrons that send read it; or, without one (an app's
 * mock, or no sApp id given), this device only, where nothing is sent on its own and `test` still
 * works end to end.
 */
import type { CadreMachine } from './model.js';
import { cadronPresence } from './model.js';
import {
	describeNotifier, notifierHandover, notifierSettings, NOTIFIER_PROVIDERS, sendNotice,
	type Notice, type NotifierModel, type NotifierOffer, type NotifierSettings, type NotifierStatus,
} from './notifier.js';
import { cadreOk, type CadreResult } from './result.js';

/** Where a device's registration lives: this device for now, the control database later. */
export interface NotifierBackend {
	register(settings: NotifierSettings): Promise<CadreResult<void>>;
	unregister(): Promise<CadreResult<void>>;
	/**
	 * The person was here at `at` (epoch ms): the next notice waits for something newer. `present`:
	 * they are in the app now (marked again every few minutes while they stay), or have just left.
	 */
	seen(at: number, present: boolean): Promise<void>;
	/**
	 * Send a test notice through a machine of the party, proving that machine can reach the service;
	 * null when none can be asked (then the device sends it itself).
	 */
	test?(settings: NotifierSettings, notice: Notice): Promise<CadreResult<void> | null>;
	/** What the senders last did for this device, when the backend knows. */
	delivery(): Promise<{ lastSentAt: number | null; lastFailure: { at: number; message: string } | null }>;
	/**
	 * Resolves once this device's writes to where registrations live have reached the person's
	 * other machines (an extension's write queue has drained). Absent when the backend keeps
	 * nothing elsewhere.
	 */
	whenSaved?(): Promise<void>;
}

/** A device-local value: one small text. */
export interface NotifierSlot {
	load(): Promise<string | undefined>;
	save(text: string): Promise<void>;
}

/** How long `status` waits for what the senders did before showing the rest without it. */
const DELIVERY_MS = 3_000;

type State = {
	settings?: NotifierSettings;
	seenAt?: number;
	offers?: Partial<Record<NotifierOffer, number>>;
	lastTest?: { at: number; ok: boolean; message?: string };
};

export interface NotifierModelOptions {
	/** This device's notifier value (registration, presence, offers made). Absent: the session only. */
	slot?: NotifierSlot;
	/** The app's notice: its name, a fixed line, an `https` link that opens it. */
	notice: Notice;
	/** The cadre's machines, for whether one that stays awake is up; null when unknown. */
	machines?: () => Promise<CadreMachine[] | null>;
	/** Where the registration goes; the local one (this device's slot) when absent. */
	backend?: NotifierBackend;
	/** Presence marks are written at most this often while present (ms). */
	presenceEveryMs?: number;
	onChange?: () => void;
	/** Where failures that change nothing on screen are reported. Default `console`. */
	log?: { warn(...args: unknown[]): void };
}

export function createNotifierModel(opts: NotifierModelOptions): NotifierModel {
	const log = opts.log ?? console;
	let cached: State | null = null;
	let memory = '';
	const slot: NotifierSlot = opts.slot ?? { load: async () => memory || undefined, save: async (t) => { memory = t; } };
	const read = async (): Promise<State> => {
		if (cached) return cached;
		try {
			cached = JSON.parse((await slot.load()) ?? '{}') as State;
		} catch (err) {
			log.warn('[notifier] saved state unreadable, starting afresh:', err);
			cached = {};
		}
		return cached;
	};
	const write = async (change: (s: State) => void): Promise<void> => {
		const s = { ...(await read()) };
		change(s);
		cached = s;
		await slot.save(JSON.stringify(s));
		opts.onChange?.();
	};
	const backend: NotifierBackend = opts.backend ?? {
		register: async (settings) => { await write((s) => { s.settings = settings; }); return cadreOk(); },
		unregister: async () => { await write((s) => { delete s.settings; }); return cadreOk(); },
		seen: async (at) => { await write((s) => { s.seenAt = at; }); },
		delivery: async () => ({ lastSentAt: null, lastFailure: null }),
	};
	const presenceEveryMs = opts.presenceEveryMs ?? 2 * 60_000;
	let presentSince: number | null = null;
	let lastMark = 0;
	const mark = (): void => {
		const now = Date.now();
		if (now - lastMark < presenceEveryMs) return;
		lastMark = now;
		void backend.seen(now, presentSince !== null).catch((err: unknown) => log.warn('[notifier] presence not marked:', err));
	};
	let ticker: unknown = null;
	const tick = (): void => {
		if (presentSince === null) return;
		mark();
		ticker = setTimeout(tick, presenceEveryMs);
	};

	/**
	 * A change is on its way to the person's other machines: set by save and clear, cleared when the
	 * backend says it arrived. A later change restarts it; only the latest one clears it.
	 */
	let saving = false;
	let savingRound = 0;
	const followSaving = (): void => {
		if (!backend.whenSaved) return;
		const round = ++savingRound;
		saving = true;
		opts.onChange?.();
		void backend.whenSaved()
			.catch((err: unknown) => log.warn('[notifier] could not follow the change to the other machines:', err))
			.finally(() => {
				if (round !== savingRound) return;
				saving = false;
				opts.onChange?.();
			});
	};

	return {
		providers: () => NOTIFIER_PROVIDERS,
		prepare: (provider, input) => notifierSettings(provider, input),
		handover: (settings) => notifierHandover(settings, opts.notice.title),
		async test(settings) {
			const notice = { ...opts.notice, text: `Test: ${opts.notice.text}` };
			const result = (await backend.test?.(settings, notice)) ?? await sendNotice(settings, notice);
			await write((s) => { s.lastTest = { at: Date.now(), ok: result.ok, ...(result.ok ? {} : { message: result.error.message }) }; });
			return result;
		},
		async save(settings) {
			const done = await backend.register(settings);
			if (done.ok && opts.backend) await write((s) => { s.settings = settings; });
			if (done.ok) followSaving();
			return done;
		},
		async clear() {
			const done = await backend.unregister();
			if (done.ok && opts.backend) await write((s) => { delete s.settings; });
			if (done.ok) followSaving();
			return done;
		},
		async status(): Promise<CadreResult<NotifierStatus>> {
			const s = await read();
			// What the senders did is a read of the party's tables, which can be slow while the device
			// catches up: the screen shows the registration at once and the rest when it is known.
			const unknown = { lastSentAt: null, lastFailure: null };
			let timer: unknown;
			const delivery = await Promise.race([
				backend.delivery().catch((err: unknown) => { log.warn('[notifier] delivery not read:', err); return unknown; }),
				new Promise<typeof unknown>((resolve) => { timer = setTimeout(() => resolve(unknown), DELIVERY_MS); }),
			]).finally(() => clearTimeout(timer));
			let machineAwake: boolean | null = null;
			try {
				const machines = await opts.machines?.();
				if (machines) {
					machineAwake = machines.some((m) => !m.thisDevice && m.alwaysOn !== false
						&& ['connected', 'recent'].includes(cadronPresence(m)));
				}
			} catch (err) {
				log.warn('[notifier] machine list not read:', err);
			}
			const lastFailure = delivery.lastFailure && (!delivery.lastSentAt || delivery.lastFailure.at > delivery.lastSentAt)
				? delivery.lastFailure : null;
			return cadreOk({
				enabled: !!s.settings,
				provider: s.settings?.provider ?? null,
				description: s.settings ? describeNotifier(s.settings) : null,
				lastSentAt: delivery.lastSentAt,
				lastFailure,
				machineAwake,
				saving,
			});
		},
		present(present) {
			if (present) {
				if (presentSince !== null) return;
				presentSince = Date.now();
				lastMark = 0;
				tick();
			} else {
				if (presentSince === null) return;
				presentSince = null;
				if (ticker) clearTimeout(ticker);
				ticker = null;
				lastMark = 0;
				mark();
			}
		},
		async shouldOffer(offer) {
			const s = await read();
			return !s.settings && !s.offers?.[offer];
		},
		async offered(offer) {
			await write((s) => { s.offers = { ...s.offers, [offer]: Date.now() }; });
		},
	};
}
