import { describe, it, expect } from 'vitest';
import { BlockUnavailableError, type BlockUnavailableReason } from '@optimystic/db-core';
import { writeFailureRefusal } from '../src/member-redemption.js';

/**
 * `writeFailureRefusal` — the code all three redemption protocols answer a control-write failure
 * with (`strand-formation-manager.ts`, `cadre-invite-protocol.ts` and `owner-grant-protocol.ts`
 * classify theirs with this one function, so they cannot disagree).
 *
 * The pair below pins the ORDER of its two block-unavailability branches, which is the
 * specification: `control-data-unreachable` is for a block no second attempt here can make
 * readable, while the two unreachability reasons the write retry re-presents
 * (`isRetriableControlWriteFailure` → `reportsUnreachableCohort`) are a cohort that was merely
 * slow and must keep answering `conflict`. Testing block unavailability first would answer the new
 * code for all five, which is why both halves are asserted.
 *
 * Matched by TYPE, so the fixtures build the real upstream class rather than its sentence.
 */

/** The real failure arrives wrapped — `QuereusError` → `Error` → the typed link — so claims must reach any depth. */
function nested(failure: Error): Error {
  return new Error('Runtime error during insert', {
    cause: new Error('insert failed', { cause: failure }),
  });
}

function unavailable(reason: BlockUnavailableReason): Error {
  return nested(new BlockUnavailableError('NQ0F9kBlockIdFixture', reason));
}

describe('writeFailureRefusal', () => {
  it('answers control-data-unreachable for a block nothing on this machine can make readable', () => {
    for (const reason of ['named-by-log', 'claimed-elsewhere', 'unmaterializable'] as const) {
      expect(writeFailureRefusal(unavailable(reason)), reason).toMatchObject({ code: 'control-data-unreachable' });
    }
  });

  it('leaves the unreachability reasons a retry can improve on answering conflict', () => {
    for (const reason of ['peers-unreachable', 'cohort-unreachable'] as const) {
      expect(writeFailureRefusal(unavailable(reason)), reason).toMatchObject({ code: 'conflict' });
    }
  });
});
