/**
 * Results and errors. Operations return `CadreResult<T>` and do not throw for failures a
 * screen must handle; a thrown error is a defect.
 *
 * A `CadreError` carries a stable `kind` a UI renders through its own string catalog
 * (`cadre.errors.<kind>`, or `.<kind>.<reason>`), and `retryable`, which says whether
 * trying again can help. `message` is English text for logs, and the words to show when a
 * catalog has none. The shape is a subset of an app's own error type: an app whose error
 * kinds include these can pass a `CadreResult` along as its own.
 */

export type CadreErrorKind =
	/** Nobody can answer an invitation from this device: no address, and no machine of the party's that answers for it. */
	| 'unreachable'
	/** The cadre could not be read or written right now (a peer, the control network, a timeout). */
	| 'unavailable'
	/**
	 * A node code that cannot be used; `reason`: `not-node-code`, `newer-version`, `damaged`, or (a
	 * good code for a machine already known) `this-device`, `already-a-cadron`.
	 */
	| 'invalid-node-code'
	/** Claiming a node: no address answered. `reason`: the node's reach, `anywhere` or `home-network`. */
	| 'node-unreachable'
	/** Claiming a node: it answered and said no. `reason`: its refusal code, when it sent one. */
	| 'claim-refused'
	/** Claiming a node: reached, then the exchange or a local step failed. Safe to repeat. `reason` `busy`: a claim is already running. */
	| 'claim-failed'
	/** Removing a machine was refused. `reason`: `not-an-owner` (this device holds no owner key) or `self` (it is this device). */
	| 'removal-refused'
	/** An address that cannot be used: unparsable, or not ending in `/p2p/<peerId>`. */
	| 'invalid-address'
	/** This device cannot do that (no owner key held here, say). */
	| 'not-supported'
	/** Notifier settings that cannot be used. `reason`: `unknown-provider`, `not-https`, `missing-field`, `unreadable`. */
	| 'invalid-notifier'
	/** A notice could not be delivered to the notification service. `reason`: its HTTP status, or `network`. */
	| 'notifier-unreachable'
	/** What was asked for is not there (a machine no record names). */
	| 'not-found'
	/** The Sereus folder cannot be used. `reason`: `no-access` (never picked), `lost`, `reconnect` (the web asks again), `write-failed`. */
	| 'folder-unavailable'
	/**
	 * Text that is not a credential this call takes. `reason`: `not-a-credential`, `wrong-kind` (the
	 * kind found is in the message), `newer-version`, `damaged`, `expired`, `other-device`,
	 * `this-device`, `already-member`, `wrong-passphrase`, `passphrase-required`, `cost-too-high`.
	 */
	| 'invalid-credential'
	/** Joining: a machine of the cadre answered and refused. `reason`: its final code, or `reply-invalid`. */
	| 'join-refused'
	/** Joining: no machine of the cadre answered. */
	| 'join-unreachable'
	/** Joining was cancelled; the app is back in the party it left. */
	| 'join-cancelled'
	/** This app's own cadre records strands, and recording them in the other needs an owner grant, not an invitation. */
	| 'needs-owner-grant'
	/** The party this app left still has a strand move to finish. */
	| 'move-pending'
	/** The party this app left holds what the joined one lacks; `cause` lists it. */
	| 'former-not-empty'
	/** An owner-key or owner-grant call was refused. `reason`: `alone`, `not-an-owner`, `unknown`, `last-owner`, `self`, `slot-occupied`. */
	| 'owner-refused'
	/** Renting a node: `reason` is `RentNodeError`'s code, or `failed` (the provider's join failed). */
	| 'rent-refused'
	/** A hosting provider refused: `reason` is its error code, or `sign-in`. */
	| 'provider-error'
	/**
	 * A member backup that cannot be used. `reason`: `not-a-backup`, `wrong-passphrase`,
	 * `cost-too-high`, `version-unsupported`, `damaged`, `no-way-in` (neither a key nor a grant).
	 */
	| 'backup-invalid'
	/** Restoring: this device already holds a cadre with strands of its own. */
	| 'restore-not-empty'
	/** Anything else. */
	| 'unexpected';

const KINDS: Record<CadreErrorKind, true> = {
	'unreachable': true, 'unavailable': true, 'invalid-node-code': true, 'node-unreachable': true,
	'claim-refused': true, 'claim-failed': true, 'removal-refused': true, 'invalid-address': true, 'not-supported': true,
	'invalid-notifier': true, 'notifier-unreachable': true, 'not-found': true, 'folder-unavailable': true,
	'invalid-credential': true, 'join-refused': true, 'join-unreachable': true, 'join-cancelled': true, 'needs-owner-grant': true,
	'move-pending': true, 'former-not-empty': true, 'owner-refused': true, 'rent-refused': true, 'provider-error': true, 'backup-invalid': true, 'restore-not-empty': true,
	'unexpected': true,
};
/** Every kind, for catalogs and tools that must cover them all. */
export const CADRE_ERROR_KINDS = Object.keys(KINDS) as readonly CadreErrorKind[];

export interface CadreError {
	kind: CadreErrorKind;
	retryable: boolean;
	message: string;
	/** A finer, stable code within the kind (a claim refusal, a node's reach), for the UI to choose words. */
	reason?: string;
	/** The underlying error, for logs. */
	cause?: unknown;
}

export type CadreResult<T> = { ok: true; value: T } | { ok: false; error: CadreError };

const RETRYABLE: ReadonlySet<CadreErrorKind> = new Set<CadreErrorKind>(['unreachable', 'unavailable', 'node-unreachable', 'claim-failed', 'notifier-unreachable', 'join-unreachable']);

export function cadreOk<T>(value: T): CadreResult<T>;
export function cadreOk(): CadreResult<void>;
export function cadreOk<T>(value?: T): CadreResult<T | undefined> {
	return { ok: true, value };
}

export function cadreFail<T = never>(
	kind: CadreErrorKind, message: string, opts: { retryable?: boolean; reason?: string; cause?: unknown } = {},
): CadreResult<T> {
	return {
		ok: false,
		error: { kind, message, retryable: opts.retryable ?? RETRYABLE.has(kind), ...(opts.reason ? { reason: opts.reason } : {}), cause: opts.cause },
	};
}

/** Thrown inside the client to leave an operation with a known kind; `cadreAttempt` turns it into a failed result. */
export class CadreFailure extends Error {
	readonly cadreError: CadreError;
	constructor(kind: CadreErrorKind, message: string, opts: { retryable?: boolean; reason?: string; cause?: unknown } = {}) {
		super(message);
		this.name = 'CadreFailure';
		const failed = cadreFail(kind, message, opts);
		this.cadreError = (failed as { ok: false; error: CadreError }).error;
		Object.setPrototypeOf(this, CadreFailure.prototype);
	}
}

const UNAVAILABLE = /timed out|super-majority|not reachable|no peers|abort/i;

/**
 * A caught value as text. An Error's message unchanged; anything else (a React Native WebSocket
 * failure rejects with its error event, libp2p sometimes with a plain object) by its `message`,
 * `reason` or `type` field, so it never reads `[object Object]`. cadre-core's `describeThrown` does
 * the same; this entry point loads no cadre-core.
 */
export function describeThrown(value: unknown): string {
	if (value instanceof Error) return value.message;
	if (typeof value === 'object' && value !== null) {
		const fields = value as { message?: unknown; reason?: unknown; type?: unknown };
		for (const field of [fields.message, fields.reason, fields.type]) {
			if (typeof field === 'string' && field) return field;
		}
		try {
			return JSON.stringify(value);
		} catch {
			return Object.prototype.toString.call(value);
		}
	}
	return `${value as string}`;
}

/** Run one operation: its value, or its failure as a result. Never throws. */
export async function cadreAttempt<T>(operation: () => Promise<T>): Promise<CadreResult<T>> {
	try {
		return { ok: true, value: await operation() };
	} catch (err) {
		if (err instanceof CadreFailure) return { ok: false, error: err.cadreError };
		const message = describeThrown(err);
		const name = err instanceof Error ? err.name : '';
		return cadreFail(UNAVAILABLE.test(`${name} ${message}`) ? 'unavailable' : 'unexpected', message, { cause: err });
	}
}

/** A result's value, or its failure thrown again, inside a `cadreAttempt`. */
export function cadreValue<T>(result: CadreResult<T>): T {
	if (result.ok) return result.value;
	throw new CadreFailure(result.error.kind, result.error.message, result.error);
}

/** Reject with a clear error if `p` has not settled within `ms`. `p` is left to settle. */
export function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
		p.then(
			value => { clearTimeout(timer); resolve(value); },
			err => { clearTimeout(timer); reject(err); },
		);
	});
}
