/**
 * `createNotifierModel`: a `NotifierModel` over one small device-local value and the cadre's
 * machine list. Stack-free, so an app's mock can use it as is.
 *
 * Where the registration goes is the `NotifierBackend`'s: the party's `notifier` extension
 * (`sereus/notifier-backend.ts`), where the cadrons that send read it; or, without one (an app's
 * mock, or no sApp id given), this device only, where nothing is sent on its own and `test` still
 * works end to end.
 */
import { writesHeld, type ActionProgress } from './actions.js';
import type { CadreMachine } from './model.js';
import { machinePresence } from './model.js';
import type { Readable } from './store.js';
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
	/** Call `listener` when a `register` or `unregister` that had succeeded here is refused on its way to the party's machines. */
	onChangeRefused?(listener: () => void): void;
	/** What the senders last did for this device, when the backend knows. */
	delivery(): Promise<{ lastSentAt: number | null; lastFailure: { at: number; message: string } | null }>;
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
	/** How the last change to the registration stands with the party's machines; absent once they hold it. */
	change?: 'saving' | 'refused';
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
	/**
	 * The record the backend's writes count toward (its extension's `extension-writes`), which `status`
	 * reads `saving` from. Absent: a change is saved once the backend has taken it.
	 */
	writes?: Readable<ActionProgress | undefined>;
	/** Presence marks are written at most this often while present (ms). */
	presenceEveryMs?: number;
	onChange?: () => void;
	/** Where failures that change nothing on screen are reported. Default `console`. */
	log?: { warn(...args: unknown[]): void };
}

export function createNotifierModel(opts: NotifierModelOptions): NotifierModel {
	const log = opts.log ?? console;
	let state: State = {};
	/** The read of the slot; null before it, and after one that failed, so that the next use tries again. */
	let loading: Promise<void> | null = null;
	let memory = '';
	const slot: NotifierSlot = opts.slot ?? { load: async () => memory || undefined, save: async (t) => { memory = t; } };
	const load = async (): Promise<void> => {
		try {
			state = JSON.parse((await slot.load()) ?? '{}') as State;
		} catch (err) {
			log.warn('[notifier] saved state unreadable, going on without it:', err);
			loading = null; // the first read is as the client is built, when a phone may still be locked
		}
	};
	const read = async (): Promise<State> => {
		await (loading ??= load());
		return state;
	};
	/** Change the state, already read. It stands changed when this returns; the promise covers saving it. */
	const keep = async (change: (s: State) => void): Promise<void> => {
		const s = { ...state };
		change(s);
		state = s;
		loading ??= Promise.resolve(); // newer than what the slot holds: not to be read over
		await slot.save(JSON.stringify(s));
		opts.onChange?.();
	};
	const write = async (change: (s: State) => void): Promise<void> => {
		await read();
		await keep(change);
	};
	const backend: NotifierBackend = opts.backend ?? {
		register: async (settings) => { await write((s) => { s.settings = settings; }); return cadreOk(); },
		unregister: async () => { await write((s) => { delete s.settings; }); return cadreOk(); },
		seen: async (at) => { await write((s) => { s.seenAt = at; }); },
		delivery: async () => ({ lastSentAt: null, lastFailure: null }),
	};
	/** Keep a change the backend has taken. */
	const changed = async (change: (s: State) => void): Promise<void> => {
		if (opts.backend) await write((s) => { change(s); s.change = 'saving'; });
	};
	/** The change on its way has moved, if there is one: presence marks move the same record every few minutes. */
	const changeMoved = async (to: State['change']): Promise<void> => {
		await read();
		// Read and replaced with no wait between: a refused write is acknowledged next, and then its record reads held.
		if (state.change !== 'saving') return;
		if (to === 'saving') opts.onChange?.();
		else await keep((s) => { s.change = to; });
	};
	const follow = (to: State['change']): void => {
		void changeMoved(to).catch((err: unknown) => log.warn('[notifier] how far a change has got was not kept:', err));
	};
	opts.writes?.subscribe((record) => follow(writesHeld(record) ? undefined : 'saving'));
	opts.backend?.onChangeRefused?.(() => follow('refused'));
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
			if (done.ok) await changed((s) => { s.settings = settings; });
			return done;
		},
		async clear() {
			const done = await backend.unregister();
			if (done.ok) await changed((s) => { delete s.settings; });
			return done;
		},
		async status(): Promise<CadreResult<NotifierStatus>> {
			await read();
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
						&& ['connected', 'recent'].includes(machinePresence(m)));
				}
			} catch (err) {
				log.warn('[notifier] machine list not read:', err);
			}
			const lastFailure = delivery.lastFailure && (!delivery.lastSentAt || delivery.lastFailure.at > delivery.lastSentAt)
				? delivery.lastFailure : null;
			const s = state; // as it stands now, not before the waits above
			return cadreOk({
				enabled: !!s.settings,
				provider: s.settings?.provider ?? null,
				description: s.settings ? describeNotifier(s.settings) : null,
				lastSentAt: delivery.lastSentAt,
				lastFailure,
				saving: s.change === 'saving' && writesHeld(opts.writes?.get()) === false,
				saveFailed: s.change === 'refused',
				machineAwake,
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
