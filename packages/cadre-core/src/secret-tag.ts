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
