/**
 * The notifier's request/response protocol between a person's devices and the cadrons that send
 * their notices, served by the package (`./node`) as `/sereus/ext/notifier/notifier/1.0.0`. Only
 * the party's own machines can open it, and the cadron knows the caller by its peer id, so a
 * request never names its device.
 *
 * - `presence`: the device came to the app or left it, and when by its own clock (`at`, the time
 *   its `Seen` row carries). Held in memory by the cadron, newer than the durable `Seen` mark the
 *   device could not write in time (a phone leaving is suspended before a queued write goes out).
 *   One round trip, so it fits in the moments a phone has. A device from before `at` sends none;
 *   the cadron then takes the time the request arrived, by its own clock.
 * - `test`: send a test notice through this cadron, to settings not yet saved: proves the cadron
 *   can reach the service, not only the device.
 *
 * One JSON request per stream; the reply is JSON and the close ends it.
 */
import type { Notice, NotifierSettings } from './service.js';
import type { NotifierError, NotifierResult } from './result.js';

/** The protocol's name for `registerProtocol` and cadre-core's `extensionProtocolId`. */
export const NOTIFIER_PROTOCOL = 'notifier/1.0.0';

export type NotifierRequest =
	| { kind: 'presence'; sAppId: string; present: boolean; at?: number }
	| { kind: 'test'; settings: NotifierSettings; notice: Notice };

/** The reply: done, or why not (an error without its cause, which does not cross the wire). */
export type NotifierReply = NotifierResult<void>;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeNotifierMessage(message: NotifierRequest | NotifierReply): Uint8Array {
	if ('ok' in message && !message.ok) {
		const { cause: _cause, ...error } = message.error;
		return encoder.encode(JSON.stringify({ ok: false, error }));
	}
	return encoder.encode(JSON.stringify(message));
}

const text = (v: unknown, max = 2048): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;

/** A request as sent, or null when it is not one this version knows. */
export function decodeNotifierRequest(bytes: Uint8Array): NotifierRequest | null {
	let m: Record<string, unknown>;
	try { m = JSON.parse(decoder.decode(bytes)) as Record<string, unknown>; } catch { return null; }
	if (!m || typeof m !== 'object') return null;
	if (m.kind === 'presence' && text(m.sAppId, 200) && typeof m.present === 'boolean') {
		if (m.at === undefined) return { kind: 'presence', sAppId: m.sAppId, present: m.present };
		if (typeof m.at === 'number' && Number.isFinite(m.at)) return { kind: 'presence', sAppId: m.sAppId, present: m.present, at: m.at };
	}
	if (m.kind === 'test') {
		const s = m.settings as Record<string, unknown> | undefined;
		const n = m.notice as Record<string, unknown> | undefined;
		if (s && n && text(s.provider, 64) && text(s.config) && text(n.title, 200) && text(n.text, 1000) && text(n.link)) {
			return { kind: 'test', settings: { provider: s.provider, config: s.config }, notice: { title: n.title, text: n.text, link: n.link } };
		}
	}
	return null;
}

/** A reply as sent; an unreadable one reads as a failure. */
export function decodeNotifierReply(bytes: Uint8Array): NotifierReply {
	try {
		const m = JSON.parse(decoder.decode(bytes)) as { ok?: unknown; error?: Partial<NotifierError> };
		if (m.ok === true) return { ok: true, value: undefined };
		if (m.ok === false && m.error && typeof m.error.message === 'string') {
			return {
				ok: false,
				error: {
					kind: m.error.kind === 'invalid-notifier' ? 'invalid-notifier' : 'notifier-unreachable',
					retryable: !!m.error.retryable,
					message: m.error.message,
					...(typeof m.error.reason === 'string' ? { reason: m.error.reason } : {}),
				},
			};
		}
	} catch { /* below */ }
	return { ok: false, error: { kind: 'notifier-unreachable', retryable: true, message: 'The machine gave no readable answer', reason: 'bad-reply' } };
}
