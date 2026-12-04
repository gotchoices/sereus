import { describe, it, expect } from 'vitest';
import { format } from 'node:util';
import {
  FormationAbortedError,
  InvitationExhaustedError,
  MissingHostStrandError,
} from '../src/control-database.js';
import { secretTag } from '../src/secret-tag.js';

/**
 * A formation token is the whole credential a redemption presents, and an error raised with one
 * in hand travels further than the secret should: its message reaches an app's error reporting
 * and screens, and the error OBJECT reaches a debug line as `%o` (the formation listener logs a
 * caught provisioning failure that way on its ordinary abort path) or as JSON. All three
 * renderings have to name the token by its tag, which is why the token is held behind a getter
 * rather than an own property (`BearerTokenError`).
 *
 * Nothing pins the 22 debug lines that also carried the token; the `no-restricted-syntax`
 * TOKEN_IN_LOG_GUARD in eslint.config.mjs covers those, and asserting their wording here would
 * pin the wording rather than the property.
 */
describe('formation token redaction', () => {
  const token = 'invite-OqOTdFQ-WjkQaZ7lSJiAFA';

  it('keeps the token out of every rendering of an error raised with one in hand', () => {
    const errors = [
      new MissingHostStrandError('strand-x', token),
      new FormationAbortedError(token, 'redemption'),
      new InvitationExhaustedError(token, 1, 1),
    ];

    for (const error of errors) {
      // `%o` is `util.inspect` with `showHidden`, so it prints an own property even when it is
      // non-enumerable; `JSON.stringify` prints the enumerable ones, and an Error's own
      // `message`/`stack` are not among them.
      for (const rendered of [error.message, format('%o', error), JSON.stringify(error)]) {
        expect(rendered).not.toContain(token);
      }
      expect(error.message).toContain(secretTag(token));
      // Still reachable to the code that tags it for a log line.
      expect(error.token).toBe(token);
    }
  });
});
