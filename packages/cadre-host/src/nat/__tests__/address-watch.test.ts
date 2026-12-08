/**
 * `AddressWatch` compares each spawn-time value as a SET, not as a list.
 *
 * Whether a difference asks for a restart, and the rate limit that bounds how often, are
 * driven end-to-end in `nat-service.test.ts`. What is only visible here is the comparison
 * itself: the announced addresses come out of `buildPublicAddresses` in a fixed order today,
 * so a list comparison would pass every test and still restart every node the day that order
 * changes.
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
  it('asks for nothing when the same addresses come back in another order', () => {
    const { watch, restarted } = watcher();
    const node = running('a', { announcedAddrs: ADDRS });

    watch.check([node], () => ({ announcedAddrs: [...ADDRS].reverse() }));

    expect(restarted).toEqual([]);
  });
});
