import { describe, it, expect } from 'vitest';
import {
  formationDeadlines,
  resolveProvisionTimeoutMs,
  responderClampReserveMs
} from '../src/strand-formation-deadlines.js';
import { DEFAULT_APPROVAL_TIMEOUT_MS } from '../src/formation-approval.js';
import { tokenHoldHorizonMs } from '../src/formation-hold.js';

/** A declaration far faster than sereus supports, the default, and one far slower. */
const DECLARATIONS = [1, 100, 3500, 10_000];

describe('formationDeadlines', () => {
  it('keeps every layer strictly inside the one above it at any declared link', () => {
    // The ordering the listener and dialer comments call load-bearing — each layer can fail
    // and report before the layer above it gives up — was hand-set numbers before; now it is
    // arithmetic over one declaration, so it has to hold at a fast link, the default, and a
    // link far slower than sereus supports. The approval hook is the flat floor: the work
    // budget must outlast it so a dead hook is reported as such, not as a provisioning timeout.
    for (const linkRoundTripMs of DECLARATIONS) {
      const d = formationDeadlines(linkRoundTripMs);
      expect(DEFAULT_APPROVAL_TIMEOUT_MS).toBeLessThan(d.provisionWorkMs);
      expect(d.provisionWorkMs).toBeLessThan(d.provisionWorkMs + d.provisionGraceMs);
      expect(d.provisionWorkMs + d.provisionGraceMs).toBeLessThan(d.initiatorAwaitResponseMs);
      expect(d.initiatorAwaitResponseMs).toBeLessThan(d.sessionMs);
      // The responder's whole path, from handler start to the result frame written — now with
      // the record-arrival hold between the contact read and the validation reads.
      expect(d.awaitContactMs + d.holdMs + d.validationMs + d.provisionWorkMs + d.provisionGraceMs)
        .toBeLessThan(d.sessionMs);
      // The hold is a rung of the joiner's wait, not room borrowed from the travel margin:
      // without it in the sum, a responder that spent its allowance replies after the joiner
      // has given up.
      expect(d.initiatorAwaitResponseMs)
        .toBe(d.holdMs + d.provisionWorkMs + d.provisionGraceMs + d.responseTravelMarginMs);
    }
  });

  it('leaves a clamped responder budget room for its hold allowance and the reply', () => {
    // The two clamping formulas have to agree with the ladder: a responder whose configured
    // provisioning budget is clamped must still end provisioning, spend nothing more, and have
    // its reply land inside the joiner's own clamped await-response (`session - dial`) — even
    // when the session spent the whole hold allowance first. Pins the reserve against
    // double-counting `holdMs`, which is in the room AND in the required end and so cancels.
    for (const linkRoundTripMs of DECLARATIONS) {
      const d = formationDeadlines(linkRoundTripMs);
      const precedingMs = d.awaitContactMs + d.holdMs + d.validationMs;
      const clamped = resolveProvisionTimeoutMs(
        Number.MAX_SAFE_INTEGER, d.provisionWorkMs + d.provisionGraceMs,
        d.sessionMs, precedingMs, 'test', responderClampReserveMs(d, d.awaitContactMs)
      );
      expect(clamped + d.holdMs + d.responseTravelMarginMs).toBeLessThanOrEqual(d.sessionMs - d.dialMs);
      // And the derived default is not itself clamped: the defaults sit at the ceiling by
      // construction, so a deployment that configures nothing gets the whole ladder.
      expect(clamped).toBeGreaterThanOrEqual(d.provisionWorkMs + d.provisionGraceMs);
    }
  });

  it('fits a whole hold allowance inside a fresh connection provisional-admission horizon', () => {
    // A hold waiting for the invitation's own row is on a provisionally admitted connection
    // (`docs/network/deadlines.md` → "Relationships that must hold"). The clamp exists for a
    // connection that was already open a while; one that just opened must never be cut short,
    // or the common case of an early redemption would lose its hold at every declaration.
    for (const linkRoundTripMs of DECLARATIONS) {
      expect(formationDeadlines(linkRoundTripMs).holdMs).toBeLessThan(tokenHoldHorizonMs(linkRoundTripMs));
    }
  });
});
