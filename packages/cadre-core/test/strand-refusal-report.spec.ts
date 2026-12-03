/**
 * The refusal report's cool-off, which is the one part of its policy no caller can reach:
 * `StrandRevocationEnforcer` builds the store with the default five minutes and asks it
 * with the real clock, so only a direct test can show that a refusal still standing after
 * the cool-off is said again rather than suppressed forever.
 *
 * Which refusals are reported, and that a changed verdict reports again, are the enforcer's
 * contract and live in `strand-revocation-enforcer.spec.ts`.
 */

import { describe, it, expect } from 'vitest';
import { StrandRefusalReports, type StrandRefusal } from '../src/strand-refusal-report.js';

const STANDING: StrandRefusal = { verdict: 'unclaimed', partyMachine: true };

describe('StrandRefusalReports', () => {
  it('reports a standing refusal again once its cool-off has run out', () => {
    const reports = new StrandRefusalReports(60_000);

    expect(reports.shouldReport('sibling', STANDING, 1_000)).toBe(true);
    // Refused again every few seconds meanwhile — Optimystic opens a stream per request.
    expect(reports.shouldReport('sibling', STANDING, 30_000)).toBe(false);
    expect(reports.shouldReport('sibling', STANDING, 60_000)).toBe(false);

    expect(reports.shouldReport('sibling', STANDING, 61_000)).toBe(true);
    // Re-reporting replaces the peer's entry; it does not accumulate one per report.
    expect(reports.size).toBe(1);
  });
});
