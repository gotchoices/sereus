import { describe, it, expect } from 'vitest';
import {
  StrandPortLedger,
  assignStrandPorts,
  resolveStrandPortRange
} from '../src/strand-port-block.js';

/**
 * The rules `network.strandPortRange` amounts to, asserted directly — the split
 * `strand-listen-ports.spec.ts` keeps for its sibling module.
 *
 * What is pinned here is where the sharp edges are: a strand keeps the range port it already
 * has, a fresh strand takes the lowest port nothing else holds, a full range leaves the strand
 * where it was rather than moving it to nowhere, an enlarged range heals a strand that missed
 * out, two strands starting at once cannot be handed one port, and a range the control node's
 * own listener sits inside is refused before any strand tries to bind.
 */

const TCP_ENTRY = '/ip4/0.0.0.0/tcp/0';
const WS_ENTRY = '/ip4/0.0.0.0/tcp/0/ws';
const CIRCUIT_ENTRY = '/p2p-circuit';

/** `assignStrandPorts` with the arguments every case here shares. */
function assign(args: {
  entries?: readonly string[];
  remembered?: Record<string, number>;
  claimed?: readonly number[];
  range: { start: number; end: number };
}): Readonly<Record<string, number>> {
  return assignStrandPorts({
    strandId: 'strand-1',
    zeroedListenAddrs: args.entries ?? [TCP_ENTRY],
    remembered: args.remembered,
    claimed: new Set(args.claimed ?? []),
    range: args.range
  });
}

describe('assignStrandPorts', () => {
  it('asks again for a persisted port that lies in the range', () => {
    // The steady state, and the whole point: the strand keeps the port every other party's
    // address records already name.
    expect(assign({ remembered: { [TCP_ENTRY]: 7003 }, range: { start: 7000, end: 7010 } }))
      .toEqual({ [TCP_ENTRY]: 7003 });
  });

  it('gives a strand with nothing persisted the lowest port nothing else claims', () => {
    expect(assign({ claimed: [7000, 7001], range: { start: 7000, end: 7010 } }))
      .toEqual({ [TCP_ENTRY]: 7002 });
  });

  it('gives each of a strand’s two entries a port of its own', () => {
    expect(assign({ entries: [TCP_ENTRY, WS_ENTRY], range: { start: 7000, end: 7010 } }))
      .toEqual({ [TCP_ENTRY]: 7000, [WS_ENTRY]: 7001 });
  });

  it('reserves every persisted in-range port before assigning a fresh one', () => {
    // Without the two passes the TCP entry would take 7000 — the lowest free port — and the WS
    // entry would then find its own persisted port gone and move, churning an address for
    // nothing.
    expect(assign({
      entries: [TCP_ENTRY, WS_ENTRY],
      remembered: { [WS_ENTRY]: 7000 },
      range: { start: 7000, end: 7001 }
    })).toEqual({ [WS_ENTRY]: 7000, [TCP_ENTRY]: 7001 });
  });

  it('keeps a persisted port from outside a range that is full', () => {
    // Rule 3: the range has no room, so moving the strand would cost it its address and gain
    // nothing. It stays where the other parties look for it.
    expect(assign({ remembered: { [TCP_ENTRY]: 51386 }, claimed: [7000], range: { start: 7000, end: 7000 } }))
      .toEqual({ [TCP_ENTRY]: 51386 });
  });

  it('leaves an entry zeroed when the range is full and nothing is persisted for it', () => {
    // Rule 4: the strand still starts, on an operating-system port; it is simply not somewhere
    // a manager can open. A range with room for one of two entries is the same case.
    expect(assign({ claimed: [7000], range: { start: 7000, end: 7000 } })).toEqual({});
    expect(assign({ entries: [TCP_ENTRY, WS_ENTRY], range: { start: 7000, end: 7000 } }))
      .toEqual({ [TCP_ENTRY]: 7000 });
  });

  it('moves a persisted out-of-range port back in as soon as the range has room', () => {
    // Rule 2 before rule 3: a range the operator enlarged heals the strands that missed out.
    expect(assign({ remembered: { [TCP_ENTRY]: 51386 }, range: { start: 7000, end: 7010 } }))
      .toEqual({ [TCP_ENTRY]: 7000 });
  });

  it('does not hand out a persisted in-range port another strand holds', () => {
    // Two strands persisted one port — possible only after a range change plus a bind-failure
    // fallback. The second one re-assigns rather than bidding for a port that is taken.
    expect(assign({ remembered: { [TCP_ENTRY]: 7003 }, claimed: [7003], range: { start: 7000, end: 7010 } }))
      .toEqual({ [TCP_ENTRY]: 7000 });
  });

  it('assigns nothing to a circuit entry, so a relay-only node leaves the range unused', () => {
    expect(assign({ entries: [CIRCUIT_ENTRY], range: { start: 7000, end: 7010 } })).toEqual({});
    expect(assign({ entries: [], range: { start: 7000, end: 7010 } })).toEqual({});
  });
});

describe('StrandPortLedger', () => {
  it('shows a claim to another strand at once, and never to the claimant', () => {
    // "At once" is the requirement: the claim is taken synchronously at assignment, which is what
    // stops two concurrent launches being handed one port before either has bound anything.
    const ledger = new StrandPortLedger();
    ledger.claim('strand-a', [7000, 7001]);

    expect([...ledger.claimedByOthers('strand-b')].sort()).toEqual([7000, 7001]);
    expect([...ledger.claimedByOthers('strand-a')]).toEqual([]);
    expect([...ledger.claims()].sort()).toEqual([7000, 7001]);
  });

  it('forgets a released strand’s ports, and replaces a re-claimed strand’s', () => {
    const ledger = new StrandPortLedger();
    ledger.claim('strand-a', [7000]);
    ledger.claim('strand-a', [7005]);
    expect([...ledger.claimedByOthers('strand-b')]).toEqual([7005]);

    ledger.release('strand-a');
    expect([...ledger.claimedByOthers('strand-b')]).toEqual([]);
  });
});

describe('resolveStrandPortRange', () => {
  it('is undefined when the operator configured no range', () => {
    expect(resolveStrandPortRange(undefined)).toBeUndefined();
    expect(resolveStrandPortRange({ listenAddrs: ['/ip4/0.0.0.0/tcp/4001'] })).toBeUndefined();
  });

  it('accepts a range that misses every configured listen port, circuit entries included', () => {
    // The relay's port inside a `/p2p-circuit` entry is not a bind of this machine's, so a range
    // containing it is fine.
    expect(resolveStrandPortRange({
      strandPortRange: { start: 7000, end: 7010 },
      listenAddrs: ['/ip4/0.0.0.0/tcp/4001', '/dns4/relay.example.com/tcp/7005/p2p-circuit']
    })).toEqual({ start: 7000, end: 7010 });
  });

  it('refuses a range containing a port network.listenAddrs names, naming both', () => {
    expect(() => resolveStrandPortRange({
      strandPortRange: { start: 4000, end: 4010 },
      listenAddrs: ['/ip4/0.0.0.0/tcp/4002/ws']
    })).toThrow(/network\.strandPortRange.*4002.*\/ip4\/0\.0\.0\.0\/tcp\/4002\/ws/s);
  });

  it('refuses an inverted range, naming the field', () => {
    expect(() => resolveStrandPortRange({ strandPortRange: { start: 7010, end: 7000 } }))
      .toThrow(/network\.strandPortRange is inverted/);
  });

  it('refuses an end outside 1..65535 and a fractional port, naming the field', () => {
    for (const range of [{ start: 0, end: 10 }, { start: 7000, end: 70000 }, { start: 7000.5, end: 7010 }]) {
      expect(() => resolveStrandPortRange({ strandPortRange: range }))
        .toThrow(/network\.strandPortRange must name two whole ports/);
    }
  });
});
