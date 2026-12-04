import { describe, it, expect } from 'vitest';
import {
  FormationAbortedError,
  InvitationExhaustedError,
  MissingHostStrandError,
} from '../src/control-database.js';
import { secretTag } from '../src/secret-tag.js';

/**
 * A formation token is the whole credential a redemption presents, and a thrown message
 * travels further than it should — into an app's error reporting and onto screens. These three
 * errors are the ones raised with a token in hand, so each must name it by its tag instead.
 *
 * Nothing pins the 22 debug lines that also carried the token; the `no-restricted-syntax`
 * TOKEN_IN_LOG_GUARD in eslint.config.mjs covers those, and asserting their wording here would
 * pin the wording rather than the property.
 */
describe('formation token redaction', () => {
  const token = 'invite-OqOTdFQ-WjkQaZ7lSJiAFA';

  it('keeps the token out of every message raised with one in hand, naming its tag instead', () => {
    const messages = [
      new MissingHostStrandError('strand-x', token).message,
      new FormationAbortedError(token, 'redemption').message,
      new InvitationExhaustedError(token, 1, 1).message,
    ];

    for (const message of messages) {
      expect(message).not.toContain(token);
      expect(message).toContain(secretTag(token));
    }
  });
});
