/**
 * AddressWatch compares TWO spawn-time values per node, not one.
 *
 * A child is told where it is reachable in two ways: the public multiaddrs its control node
 * announces, and the port-less host every node inside it — strand nodes included — expands
 * against the port it bound itself. It reads both only at start. For as long as the check
 * compared only the first, a change that moved only the second reached nothing already
 * running: the two can come out byte-identical across a `lan` ↔ `public` switch, because a
 * router forward commonly uses the same port number on both sides.
 */

import { describe, expect, it } from 'vitest';

import { AddressWatch, type ExpectedNodeAddresses } from '../address-watch.js';
import type { ManagedNodeInfo } from '../../orchestrator/types.js';

const ADDRS = ['/ip4/203.0.113.10/tcp/10002', '/ip4/203.0.113.10/tcp/10003/ws'];

function running(id: string, spawnedWith: ExpectedNodeAddresses): ManagedNodeInfo {
  return {
    id,
    dockerId: `1:${id}`,
    partyId: 'party',
    nodeClass: 'server',
    status: 'running',
    spawnedAt: '2026-01-01T00:00:00Z',
    workdir: `/w/${id}`,
    ports: { health: 1, metrics: 2, p2p: 10002, ws: 10003 },
    announcedAddrs: spawnedWith.announcedAddrs,
    declaredHosts: spawnedWith.declaredHosts,
  };
}

/** The watch with a listener attached, recording the ids it is asked to restart. */
function watcher(): { watch: AddressWatch; restarted: string[] } {
  const watch = new AddressWatch(() => Date.parse('2026-01-01T00:00:00Z'));
  const restarted: string[] = [];
  watch.subscribe((id) => { restarted.push(id); });
  return { watch, restarted };
}

describe('AddressWatch', () => {
  it('asks for a restart when only the declared hosts differ', () => {
    const { watch, restarted } = watcher();
    const node = running('a', { announcedAddrs: ADDRS, declaredHosts: [] });

    watch.check([node], () => ({ announcedAddrs: ADDRS, declaredHosts: ['/ip4/203.0.113.10'] }));

    expect(restarted).toEqual(['a']);
  });

  it('asks for nothing when both expectations match', () => {
    const { watch, restarted } = watcher();
    const expected: ExpectedNodeAddresses = { announcedAddrs: ADDRS, declaredHosts: ['/ip4/203.0.113.10'] };
    const node = running('a', expected);

    // Order must not count: both are compared as sets.
    watch.check([node], () => ({ announcedAddrs: [...ADDRS].reverse(), declaredHosts: expected.declaredHosts }));

    expect(restarted).toEqual([]);
  });
});
