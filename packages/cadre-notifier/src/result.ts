/**
 * Results, in the shape of cadre-client's `CadreResult` (a subset of its error kinds), so an app
 * passes them along as its own. Operations return a result for failures a screen must handle; a
 * thrown error is a defect.
 */

export type NotifierErrorKind =
	/** Settings that cannot be used. `reason`: `unknown-provider`, `not-https`, `missing-field`, `unreadable`. */
	| 'invalid-notifier'
	/** A notice could not be delivered to the notification service. `reason`: its HTTP status, or `network`. */
	| 'notifier-unreachable';

export interface NotifierError {
	kind: NotifierErrorKind;
	retryable: boolean;
	/** English text for logs, and the words to show when an app's catalog has none. */
	message: string;
	reason?: string;
	cause?: unknown;
}

export type NotifierResult<T> = { ok: true; value: T } | { ok: false; error: NotifierError };

export function notifierOk<T>(value: T): NotifierResult<T>;
export function notifierOk(): NotifierResult<void>;
export function notifierOk<T>(value?: T): NotifierResult<T | undefined> {
	return { ok: true, value };
}

export function notifierFail<T = never>(
	kind: NotifierErrorKind, message: string, opts: { retryable?: boolean; reason?: string; cause?: unknown } = {},
): NotifierResult<T> {
	return {
		ok: false,
		error: { kind, message, retryable: opts.retryable ?? kind === 'notifier-unreachable', ...(opts.reason ? { reason: opts.reason } : {}), cause: opts.cause },
	};
}
