/**
 * Notifiers, the app's side: the model a settings screen reads (sereus `docs/cadre/notifier.md`).
 * The services, settings and notices themselves are `@serfab/cadre-notifier`'s, shared with the
 * cadrons that send; this package re-exports them, so an app needs only cadre-client.
 *
 * Registration is per device, at the person's option. The machines of the person's cadre send
 * the notices; this device registers, tests, and says when the person is in the app, so a notice
 * is not sent while they are looking and is sent once until they have been back.
 */
import type { NotifierProvider, NotifierProviderId, NotifierSettings } from '@serfab/cadre-notifier';
import type { CadreResult } from './result.js';

export * from '@serfab/cadre-notifier';

/** The moments an app offers to set notices up (story: offered once each). */
export type NotifierOffer = 'machine-added' | 'messages-waited';

/** This device's registration, as a settings screen shows it. */
export interface NotifierStatus {
	/** Registered on this device. */
	enabled: boolean;
	provider: NotifierProviderId | null;
	/** `describeNotifier` of the registration; null when not enabled. */
	description: string | null;
	/** When a notice was last sent for this device (epoch ms), as far as this device knows. */
	lastSentAt: number | null;
	/** The last notice that could not be sent, if after the last one sent. */
	lastFailure: { at: number; message: string } | null;
	/**
	 * The last change made here (notices turned on, changed or off) is still on its way to the person's
	 * other machines, which act on the one before until it arrives. False when they hold it, or nothing says.
	 */
	saving: boolean;
	/** The last change made here was refused on its way, so those machines still act on the one before: it has to be made again. */
	saveFailed: boolean;
	/**
	 * Whether any machine of the person's cadre that stays awake is up to send notices: `true`,
	 * `false` (none, or none heard from lately), or null while unknown.
	 */
	machineAwake: boolean | null;
}

/**
 * Notices for this device: which services there are, setting one up and testing it, what is
 * registered, and the person's presence (`present`), which keeps a notice from being sent while
 * they are looking and makes the next one wait until they have been back.
 */
export interface NotifierModel {
	providers(): readonly NotifierProvider[];
	/** Settings for a service from what the person entered (`notifierSettings`). */
	prepare(provider: NotifierProviderId, input?: Record<string, string | undefined>): CadreResult<NotifierSettings>;
	/** How to hand a generated secret to the service's app; null for services that supply theirs. */
	handover(settings: NotifierSettings): { subscribeLink: string | null; copyText: string } | null;
	/** Send a test notice straight from this device to the service. */
	test(settings: NotifierSettings): Promise<CadreResult<void>>;
	/** Register this device with these settings, replacing any it had. */
	save(settings: NotifierSettings): Promise<CadreResult<void>>;
	/** Stop notices for this device. */
	clear(): Promise<CadreResult<void>>;
	status(): Promise<CadreResult<NotifierStatus>>;
	/** The app came to the front (`true`) or left it (`false`). */
	present(present: boolean): void;
	/**
	 * Whether to make an offer now: not made before on this device, and notices not set up. The
	 * app decides when the moment has come (a machine added, messages that waited unannounced).
	 */
	shouldOffer(offer: NotifierOffer): Promise<boolean>;
	/** The offer was made (accepted or not): never make it again on this device. */
	offered(offer: NotifierOffer): Promise<void>;
}

/** What a notifier screen needs. */
export interface NotifierView {
	notifier: NotifierModel;
	changes: { notifier(onChange: () => void): () => void };
}
