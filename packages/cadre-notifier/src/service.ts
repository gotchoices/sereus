/**
 * Notification services: the ones this package knows, the one-string settings a registration
 * keeps, the request each service is sent, and sending it. Used on both sides: a device sets a
 * service up and tests it, and a cadron sends the notices.
 *
 * A notice carries the app's name, a fixed line and a link that opens the app; never who wrote,
 * what they wrote, or which strand. Whatever service the person names can read it.
 */
import { noticeTarget, type NoticeTarget } from './address.js';
import { notifierFail, notifierOk, type NotifierResult } from './result.js';

/** A notification service, by id: the ones below, or one a later release adds. */
export type NotifierProviderId = 'ntfy' | 'webhook' | (string & {});

/** A value the person supplies when setting a service up. */
export interface NotifierField {
	key: string;
	/** English label; an app's catalog may override it (`notifier.field.<provider>.<key>`). */
	label: string;
	kind: 'url' | 'text' | 'secret';
	optional?: boolean;
	placeholder?: string;
}

/** What setting up a service asks of the person, and how its secret is made. */
export interface NotifierProvider {
	id: NotifierProviderId;
	name: string;
	/**
	 * - `generated`: this app makes the secret (a topic) and hands it to the service's app, by a
	 *   subscribe link where the service has one, or for the person to copy;
	 * - `supplied`: the service makes it, and the person copies in what it gives (`fields`).
	 */
	secret: 'generated' | 'supplied';
	/** For `generated`: the public server used unless the person names their own. */
	defaultServer?: string;
	/** What the person types or pastes (for `generated`, only optional overrides). */
	fields: readonly NotifierField[];
	/** Where to get the service's app. */
	getApp?: { android?: string; ios?: string; web?: string };
}

export const NOTIFIER_PROVIDERS: readonly NotifierProvider[] = [
	{
		id: 'ntfy',
		name: 'ntfy',
		secret: 'generated',
		defaultServer: 'https://ntfy.sh',
		fields: [
			{ key: 'server', label: 'Server (leave empty for ntfy.sh)', kind: 'url', optional: true, placeholder: 'https://ntfy.sh' },
			{ key: 'token', label: 'Access token (only for a protected server)', kind: 'secret', optional: true },
		],
		getApp: {
			android: 'https://play.google.com/store/apps/details?id=io.heckel.ntfy',
			ios: 'https://apps.apple.com/app/ntfy/id1625396347',
			web: 'https://ntfy.sh/app',
		},
	},
	{
		id: 'webhook',
		name: 'Web address',
		secret: 'supplied',
		fields: [{ key: 'url', label: 'The web address your service gave you', kind: 'url', placeholder: 'https://…' }],
	},
];

export function notifierProvider(id: NotifierProviderId): NotifierProvider | undefined {
	return NOTIFIER_PROVIDERS.find((p) => p.id === id);
}

/**
 * A registration's settings: the service and one string holding everything it needs, in the
 * style of Apprise URLs, so services can be added without changing what is stored:
 * - ntfy: `ntfys://[token@]host/topic`;
 * - webhook: `jsons://host/path?query`, the JSON POST target.
 *
 * Only these `https` forms are sent to: plain http (`ntfy://`, `json://`) is refused, so a
 * party member cannot point a machine at a service on its own network (`./address.ts`).
 *
 * The string holds secrets (a topic is one): never log it, and show it only through `describe`.
 */
export interface NotifierSettings {
	provider: NotifierProviderId;
	config: string;
}

type Parsed =
	| { provider: 'ntfy'; host: string; topic: string; token?: string }
	| { provider: 'webhook'; url: string };

/** The settings as their parts, or why they cannot be used. */
export function parseNotifierConfig(settings: NotifierSettings): NotifierResult<Parsed> {
	const { provider, config } = settings;
	const m = /^([a-z]+):\/\/(.+)$/.exec(config);
	if (!m) return notifierFail('invalid-notifier', 'Notifier settings are not readable', { reason: 'unreadable' });
	const [, scheme, rest] = m as unknown as [string, string, string];
	if (provider === 'ntfy') {
		if (scheme === 'ntfy') return notPlainHttp();
		if (scheme !== 'ntfys') return notifierFail('invalid-notifier', 'Not ntfy settings', { reason: 'unreadable' });
		const at = rest.lastIndexOf('@');
		const token = at >= 0 ? decodeURIComponent(rest.slice(0, at)) : undefined;
		const [host, ...path] = (at >= 0 ? rest.slice(at + 1) : rest).split('/');
		const topic = path.join('/');
		if (!host || !/^[A-Za-z0-9_-]{1,64}$/.test(topic)) return notifierFail('invalid-notifier', 'ntfy settings name no usable topic', { reason: 'unreadable' });
		return notifierOk({ provider: 'ntfy', host, topic, ...(token ? { token } : {}) });
	}
	if (provider === 'webhook') {
		if (scheme === 'json') return notPlainHttp();
		if (scheme !== 'jsons') return notifierFail('invalid-notifier', 'Not web address settings', { reason: 'unreadable' });
		return notifierOk({ provider: 'webhook', url: `https://${rest}` });
	}
	return notifierFail('invalid-notifier', `No notification service '${provider}'`, { reason: 'unknown-provider' });
}

function notPlainHttp<T>(): NotifierResult<T> {
	return notifierFail('invalid-notifier', 'The notification service must be reached over https', { reason: 'not-https' });
}

/** The address a notice for these settings is sent to. */
function noticeUrl(v: Parsed): string {
	return v.provider === 'ntfy' ? `https://${v.host}/${v.topic}` : v.url;
}

/** Where `url` sends a notice, or why it may not be sent there (`./address.ts`). */
function checkTarget(url: string): NotifierResult<NoticeTarget> {
	const target = noticeTarget(url);
	if (target.ok) return notifierOk(target.value);
	if (target.problem === 'private-address') {
		return notifierFail('invalid-notifier', 'The notification service must be on the public internet, not a local or private address', { reason: 'private-address' });
	}
	return notifierFail('invalid-notifier', target.problem === 'not-https' ? 'The notification service must be reached over https' : 'Not a web address', { reason: target.problem });
}

/**
 * About 128 random bits as a topic name: `sereus-` and 26 base32 characters. It is the secret of
 * a topic-style service: anyone who knows it can read the notices and send to it.
 */
export function generateTopic(prefix = 'sereus'): string {
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
	let bits = 0, value = 0, out = '';
	for (const byte of bytes) {
		value = (value << 8) | byte;
		bits += 8;
		while (bits >= 5) { out += alphabet[(value >>> (bits - 5)) & 31]; bits -= 5; }
	}
	if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
	return `${prefix}-${out}`;
}

/**
 * Settings for a service from what the person entered: for ntfy, a fresh topic on their server
 * (or ntfy.sh) unless `input.topic` keeps an existing one; for a web address, the URL they pasted.
 */
export function notifierSettings(provider: NotifierProviderId, input: Record<string, string | undefined> = {}): NotifierResult<NotifierSettings> {
	const descriptor = notifierProvider(provider);
	if (!descriptor) return notifierFail('invalid-notifier', `No notification service '${provider}'`, { reason: 'unknown-provider' });
	if (provider === 'ntfy') {
		const server = (input.server?.trim() || descriptor.defaultServer!).replace(/\/+$/, '');
		const m = /^https:\/\/([^/\s]+)$/.exec(server);
		if (!m) return notifierFail('invalid-notifier', 'The server must be an https web address', { reason: 'not-https' });
		const token = input.token?.trim();
		const topic = input.topic?.trim() || generateTopic();
		return checkedSettings({ provider, config: `ntfys://${token ? `${encodeURIComponent(token)}@` : ''}${m[1]}/${topic}` });
	}
	if (provider === 'webhook') {
		const url = input.url?.trim();
		if (!url) return notifierFail('invalid-notifier', 'No web address given', { reason: 'missing-field' });
		const m = /^https:\/\/(\S+)$/.exec(url);
		if (!m) return notifierFail('invalid-notifier', 'The web address must start with https://', { reason: 'not-https' });
		return checkedSettings({ provider, config: `jsons://${m[1]}` });
	}
	return notifierFail('invalid-notifier', `No notification service '${provider}'`, { reason: 'unknown-provider' });
}

/** `settings`, when they parse and name a host a notice may go to. */
function checkedSettings(settings: NotifierSettings): NotifierResult<NotifierSettings> {
	const parsed = parseNotifierConfig(settings);
	if (!parsed.ok) return parsed;
	const target = checkTarget(noticeUrl(parsed.value));
	return target.ok ? notifierOk(settings) : target;
}

/**
 * How the person hands a generated secret to the service's app: a link that subscribes it where
 * the service has one (ntfy on Android: `ntfy://host/topic?display=…`), and the text to copy
 * otherwise (the topic, with its server when that is not the default). Null for `supplied`.
 */
export function notifierHandover(settings: NotifierSettings, appName: string): { subscribeLink: string | null; copyText: string } | null {
	const parsed = parseNotifierConfig(settings);
	if (!parsed.ok || parsed.value.provider !== 'ntfy') return null;
	const { host, topic } = parsed.value;
	const defaultHost = /^https:\/\/(.+)$/.exec(notifierProvider('ntfy')!.defaultServer!)![1];
	return { subscribeLink: `ntfy://${host}/${topic}?display=${encodeURIComponent(appName)}`, copyText: host === defaultHost ? topic : `https://${host}/${topic}` };
}

/** The settings in words, secrets shortened: `ntfy · ntfy.sh · sereus-7k3q…`. */
export function describeNotifier(settings: NotifierSettings): string {
	const parsed = parseNotifierConfig(settings);
	if (!parsed.ok) return settings.provider;
	const v = parsed.value;
	if (v.provider === 'ntfy') return `ntfy · ${v.host} · ${v.topic.slice(0, 11)}…`;
	return `${notifierProvider('webhook')!.name} · ${/^https:\/\/([^/?#]+)/.exec(v.url)?.[1] ?? '…'}`;
}

/** What a notice says. Content-free by design: an app name, a fixed line and a link. */
export interface Notice {
	title: string;
	text: string;
	/** An `https` link that opens the app, or a page saying how to get it. */
	link: string;
}

/** The HTTP request a service is sent for one notice. */
export interface NoticeRequest {
	url: string;
	method: 'POST';
	headers: Record<string, string>;
	body: string;
}

/** The request for `notice` to the service `settings` names. */
export function noticeRequest(settings: NotifierSettings, notice: Notice): NotifierResult<NoticeRequest> {
	const parsed = parseNotifierConfig(settings);
	if (!parsed.ok) return parsed;
	const v = parsed.value;
	if (v.provider === 'ntfy') {
		return notifierOk({
			url: noticeUrl(v),
			method: 'POST',
			// ntfy reads these headers; the title must be header-safe: accents are stripped and any
			// other non-ASCII character dropped.
			headers: {
				'Title': notice.title.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7e]/g, ''),
				'Click': notice.link,
				'Tags': 'speech_balloon',
				...(v.token ? { 'Authorization': `Bearer ${v.token}` } : {}),
			},
			body: notice.text,
		});
	}
	return notifierOk({
		url: noticeUrl(v),
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ title: notice.title, message: notice.text, click: notice.link }),
	});
}

/** How long one request to a notification service may take. */
export const NOTICE_SEND_TIMEOUT_MS = 10_000;

export interface SendNoticeOptions {
	/** Ends the send early (the sender is stopping); combined with {@link NOTICE_SEND_TIMEOUT_MS}. */
	signal?: AbortSignal;
	/**
	 * Judges a host name before anything is sent to it: why not (logged, never shown to a remote
	 * caller), or undefined to go ahead. A machine that can resolve names refuses one that
	 * resolves to a private address (`./node`); the scheme and IP literals are judged here
	 * whatever it does.
	 */
	checkHost?(hostname: string, signal: AbortSignal): Promise<string | undefined>;
}

/**
 * Send one notice: from this device (a test, before any machine sends for it), or from a machine
 * of the party. Only to an `https` address on a public host, never following a redirect (which
 * could lead anywhere), and given up after {@link NOTICE_SEND_TIMEOUT_MS}.
 */
export async function sendNotice(settings: NotifierSettings, notice: Notice, options: SendNoticeOptions = {}): Promise<NotifierResult<void>> {
	const request = noticeRequest(settings, notice);
	if (!request.ok) return request;
	const { url, ...init } = request.value;
	const target = checkTarget(url);
	if (!target.ok) return target;
	const deadline = sendDeadline(options.signal);
	try {
		if (options.checkHost && !target.value.literal) {
			const refused = await options.checkHost(target.value.hostname, deadline.signal);
			if (refused) return notifierFail('invalid-notifier', `The notification service's address is refused: ${refused}`, { reason: 'private-address' });
		}
		const res = await fetch(url, { ...init, redirect: 'error', signal: deadline.signal });
		if (!res.ok) return notifierFail('notifier-unreachable', `The notification service answered ${res.status}`, { reason: String(res.status), retryable: res.status >= 500 || res.status === 429 });
		return notifierOk();
	} catch (cause) {
		return notifierFail('notifier-unreachable', 'The notification service could not be reached', { reason: 'network', cause });
	} finally {
		deadline.done();
	}
}

/**
 * A signal that aborts at {@link NOTICE_SEND_TIMEOUT_MS} or when `outer` does. By hand, not
 * `AbortSignal.any`/`timeout`, which not every app runtime has.
 */
function sendDeadline(outer: AbortSignal | undefined): { signal: AbortSignal; done(): void } {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(new Error(`No answer within ${NOTICE_SEND_TIMEOUT_MS} ms`)), NOTICE_SEND_TIMEOUT_MS);
	const onOuter = () => controller.abort(outer?.reason);
	if (outer?.aborted) onOuter();
	else outer?.addEventListener('abort', onOuter, { once: true });
	return {
		signal: controller.signal,
		done: () => { clearTimeout(timer); outer?.removeEventListener('abort', onOuter); },
	};
}
