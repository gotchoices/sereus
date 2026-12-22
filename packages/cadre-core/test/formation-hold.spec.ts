import { describe, it, expect } from 'vitest';
import { tokenHoldHorizonMs, type FormationHold } from '../src/formation-hold.js';
import { recordArrivalHoldMs } from '../src/link-budget.js';
import { T0, allRecordsHeld, holdHarness, settle } from './formation-hold-helpers.js';

const ALLOWANCE_MS = recordArrivalHoldMs();
const HORIZON_MS = tokenHoldHorizonMs();

/** When `hold()` resolved, on the manual clock — empty while it is still holding. */
function trackHold(hold: FormationHold, request: Parameters<FormationHold['hold']>[0], now: () => number): number[] {
  const endedAt: number[] = [];
  void hold.hold(request).then(() => endedAt.push(now()));
  return endedAt;
}

describe('FormationHold', () => {
  it('ends a token hold at the earlier of its allowance and the connection\'s provisional horizon', async () => {
    // A hold waiting for the invitation's OWN row is on a provisionally admitted connection: the
    // gate keeps the stranger window open only while this node can see an outstanding
    // invitation, and cuts the connection one relayed-request budget after it opened. A hold
    // that outlived that would cost the joiner a named refusal and give it an aborted stream.
    // So the near-horizon connection is clamped and the fresh one is not — the branch is which
    // of the two bounds wins, and both arms have to be real for the clamp to be worth having.
    const nearOpenedAt = T0 - (HORIZON_MS - 1_000);
    const near = holdHarness({ ...allRecordsHeld(), invite: false });
    const nearEnded = trackHold(near.hold, { token: 'early', connectionOpenedAtMs: nearOpenedAt }, near.clock.now);
    await settle();
    await near.clock.advance(999);
    expect(nearEnded).toEqual([]);
    await near.clock.advance(1);
    expect(nearEnded).toEqual([T0 + 1_000]);

    const far = holdHarness({ ...allRecordsHeld(), invite: false });
    const farEnded = trackHold(far.hold, { token: 'early', connectionOpenedAtMs: T0 }, far.clock.now);
    await settle();
    await far.clock.advance(ALLOWANCE_MS - 1);
    expect(farEnded).toEqual([]);
    await far.clock.advance(1);
    expect(farEnded).toEqual([T0 + ALLOWANCE_MS]);
  });

  it('re-walks on a wake, so one allowance covers a second gap and lifts the token clamp', async () => {
    // The walk ADVANCES: a session that held for the invitation's own row, on a machine then still
    // without the control database's starting blocks, is one session on one allowance, not two refusals. And the
    // token clamp has to lift with it — once the invitation's row is here the connection was
    // admitted outright and carries no provisional deadline, so a bound still pinned to the
    // horizon would cut short a hold that nothing is about to cut.
    const records = { ...allRecordsHeld(), invite: false, controlGenesis: false };
    const { hold, clock, walks, landRecord } = holdHarness(records);
    const ended = trackHold(hold, { token: 'early', connectionOpenedAtMs: T0 - (HORIZON_MS - 1_000) }, clock.now);
    await settle();
    expect(walks()).toBe(1);

    await clock.advance(500);
    records.invite = true;
    landRecord();
    // Past the feed's 250 ms debounce: the wake re-reads rather than waiting out the bound.
    await clock.advance(250);
    expect(walks()).toBe(2);

    // The bound the first walk computed, now lifted along with the gap it belonged to.
    await clock.advance(250);
    expect(ended).toEqual([]);

    await clock.advance(ALLOWANCE_MS - 1_000);
    expect(ended).toEqual([T0 + ALLOWANCE_MS]);
  });

  it('holds nothing over its cap, with no readiness walk and no slot taken', async () => {
    // The whole denial-of-service argument for the hold: an unknown token is indistinguishable
    // from a guessed one, so a flood of guesses must not fill the session pool with holds while
    // redemptions that could be answered at once still need slots. Over the cap the redemption
    // is not walked, not held, and answered by the normal path immediately.
    const { hold, clock, walks } = holdHarness({ ...allRecordsHeld(), invite: false }, 1);
    const firstEnded = trackHold(hold, { token: 'first' }, clock.now);
    await settle();
    expect(hold.heldCount).toBe(1);
    expect(walks()).toBe(1);

    const secondEnded = trackHold(hold, { token: 'second' }, clock.now);
    await settle();
    expect(secondEnded).toEqual([T0]);
    expect(walks()).toBe(1);
    expect(hold.heldCount).toBe(1);
    expect(firstEnded).toEqual([]);
  });

  it('ends every live hold when it stops, so teardown never waits one out', async () => {
    // `stop()` drops the store subscription, and a hold left behind it would wait on a feed
    // nobody feeds — sitting out its whole allowance while the node's teardown holds the stream
    // open with it.
    const { hold, clock } = holdHarness({ ...allRecordsHeld(), strand: false });
    const ended = trackHold(hold, { token: 'held' }, clock.now);
    await settle();
    expect(hold.heldCount).toBe(1);

    hold.stop();
    await settle();
    expect(ended).toEqual([T0]);
    expect(hold.heldCount).toBe(0);
  });
});
