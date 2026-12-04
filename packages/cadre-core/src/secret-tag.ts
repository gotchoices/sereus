/**
 * secret-tag.ts — how a bearer secret is named in a log line or an error message.
 *
 * A formation token, and anything else that admits its holder by possession alone, must not
 * reach a debug stream or a thrown message: both travel further than the secret should (a
 * terminal's scrollback, an app's error reporting, a screen). But a formation session spans
 * several modules and a correlating value is what makes its lines readable together, so one
 * derived from the secret and not reversible to it takes the secret's place.
 *
 * {@link digest} is the same framed SHA-256 the control schema already uses to name a secret
 * without storing it: `JoinRequest.Id` is {@link secretDigest} of the invitation token
 * precisely so the bearer token never reaches a `Revocation` tombstone.
 *
 * `eslint.config.mjs`'s TOKEN_IN_LOG_GUARD keeps a new log line or thrown message from
 * reintroducing the leak by naming `token` in either; its own comment states what it misses.
 */

import { digest } from '@optimystic/quereus-plugin-crypto';

/**
 * The full non-reversible name of a bearer secret: the base64url framed SHA-256 `digest` of it.
 *
 * `ControlDatabase.pendingJoinId` is this function — a `JoinRequest.Id` IS the digest of the
 * invitation token — so the two can never drift apart.
 */
export function secretDigest(value: string): string {
	return digest([value], 'sha256', 'base64url') as string;
}

/**
 * A bearer secret's short name, for a log line or an error message: the first 8 characters of
 * {@link secretDigest}. Enough to tell one formation session's lines from another's, and a
 * prefix of the `JoinRequest.Id` of the same invitation — which is what lets an operator line a
 * debug log up against the row.
 */
export function secretTag(value: string): string {
	return secretDigest(value).slice(0, 8);
}

/**
 * An error raised with a bearer secret in hand, which keeps that secret out of every rendering
 * of itself while leaving it reachable to code.
 *
 * A `readonly token` constructor parameter makes the secret an own property of the error, and
 * both ways an error reaches a log read own properties: `debug`'s `%o` is `util.inspect` with
 * `showHidden`, which prints the non-enumerable ones too, and `JSON.stringify` prints the
 * enumerable ones — an `Error`'s `message` and `stack` are non-enumerable, so such an error
 * serializes to its token and little else. A getter over a private field is the one shape
 * neither reaches: `%o` renders it `[token]: [Getter]` without calling it, and
 * `JSON.stringify` omits it. This is not hypothetical: the formation listener logs a caught
 * provisioning failure with `%o` on its ordinary abort path, which is where these errors go.
 *
 * Subclasses pass a message that already names the secret by its {@link secretTag}.
 */
export abstract class BearerTokenError extends Error {
	readonly #token: string;

	constructor(message: string, token: string, options?: { cause?: unknown }) {
		super(message, options);
		this.#token = token;
	}

	/**
	 * The secret this error was raised over, for a caller that has to act on it. Never put it in
	 * a message or a log line — {@link secretTag} of it is what goes there.
	 */
	get token(): string {
		return this.#token;
	}
}
