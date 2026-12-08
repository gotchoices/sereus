/**
 * `ReachWatch` retries forever, complains once, and restarts the one child it cannot talk to.
 *
 * Whether a difference is sent at all, and that it stops once the node's report catches up,
 * are driven end-to-end in `nat-service.test.ts`. What is only visible here is what happens
 * when a child keeps refusing: the send is re-attempted on every pass, because a respawn or
 * a settings edit can clear the cause, but the operator-facing line must not be repeated —
 * the mapping table's backstop pass runs every 60 seconds for as long as that child does.
 * The restart is here for the same reason: what bounds it is per-child bookkeeping no
 * end-to-end pass shows.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PublicReach } from '@serfab/cadre-core';

import { ReachWatch } from '../reach-watch.js';
import { PublicReachRequestError, type ManagedNodeInfo } from '../../orchestrator/types.js';
import type { NodeSelfReport } from '../types.js';

const WANT: PublicReach = { hosts: ['/ip4/203.0.113.10'], ports: { 10003: 10003 } };

/** What every node here reports: reachable nowhere, so every pass finds a difference. */
const REPORTED: NodeSelfReport = { sharedWsPort: null, publicReach: { hosts: [], ports: {} } };

/** What a child from a `cadre-cli` older than `PUT /public-reach` reports: no field at all. */
const REACHLESS: NodeSelfReport = { sharedWsPort: null, publicReach: undefined };

function running(id: string, dockerId: string): ManagedNodeInfo {
  return {
    id,
    dockerId,
    partyId: 'party-1',
    nodeClass: 'server',
    status: 'running',
    spawnedAt: new Date(0).toISOString(),
    workdir: `/w/${id}`,
    ports: { health: 1, metrics: 2, p2p: 10003, ws: 10004 },
  };
}

/** A watch whose every send is refused with `refusal`, counting the attempts. */
function watcher(refusal: Error): { watch: ReachWatch; attempts: () => number } {
  let attempts = 0;
  const watch = new ReachWatch({
    send: () => { attempts += 1; return Promise.reject(refusal); },
    reread: () => {},
    restart: () => Promise.resolve(false),
  });
  return { watch, attempts: () => attempts };
}

/** A watch recording the nodes it asked to restart, each answered with `didRestart`. */
function restartWatcher(didRestart: boolean): { watch: ReachWatch; restarts: string[] } {
  const restarts: string[] = [];
  const watch = new ReachWatch({
    send: () => Promise.resolve(),
    reread: () => {},
    restart: (nodeId) => { restarts.push(nodeId); return Promise.resolve(didRestart); },
  });
  return { watch, restarts };
}

/** Let one pass's fire-and-forget request settle before the next pass runs. */
function settle(): Promise<void> {
  return new Promise<void>((r) => { setTimeout(r, 0); });
}

/** Three passes, each one's rejected send left to settle before the next runs. */
async function threePasses(watch: ReachWatch, nodes: ManagedNodeInfo[]): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    watch.check(nodes, () => WANT, () => REPORTED);
    await settle();
  }
}

describe('ReachWatch', () => {
  let errors: string[];

  beforeEach(() => {
    errors = [];
    vi.spyOn(console, 'error').mockImplementation((msg: unknown) => { errors.push(String(msg)); });
  });

  afterEach(() => { vi.restoreAllMocks(); });

  it('keeps asking a child that refuses the value, and tells the operator once', async () => {
    const { watch, attempts } = watcher(new PublicReachRequestError('answered 401', 401));

    await threePasses(watch, [running('a', 'pid:tok')]);

    expect(attempts()).toBe(3);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('startup token');
  });

  // The record is per child process, so a node that comes back from a respawn is a child the
  // operator has not been told about yet.
  it('tells the operator again about the child a respawn left in that node place', async () => {
    const { watch, attempts } = watcher(new PublicReachRequestError('answered 400', 400));

    await threePasses(watch, [running('a', 'pid:first')]);
    await threePasses(watch, [running('a', 'pid:second')]);

    expect(attempts()).toBe(6);
    expect(errors).toHaveLength(2);
  });

  // A child that answers nothing is the ordinary transient case: the next pass may well
  // succeed, so it stays in the debug log however often it happens.
  it('says nothing on the console about a child that answered nothing', async () => {
    const { watch, attempts } = watcher(new Error('fetch failed'));

    await threePasses(watch, [running('a', 'pid:tok')]);

    expect(attempts()).toBe(3);
    expect(errors).toEqual([]);
  });

  it('restarts a child that reports no reach at all, once, and then reports what replaced it', async () => {
    const { watch, restarts } = restartWatcher(true);
    // One child too old to be told anything, one answering with a reach of its own.
    const reported = (nodeId: string): NodeSelfReport => (nodeId === 'old' ? REACHLESS : REPORTED);

    watch.check([running('old', 'pid:first'), running('current', 'pid:c')], () => WANT, reported);
    await settle();
    expect(restarts).toEqual(['old']);

    // A different process stands in that node's place now and is no better, so the cadre-cli
    // this host installs predates the field: another restart would only loop.
    watch.check([running('old', 'pid:second'), running('current', 'pid:c')], () => WANT, reported);
    await settle();
    expect(restarts).toEqual(['old']);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('even after a restart');
  });

  // What an `unclaimed` or `joining` node gets: left as it is until its join settles, which
  // only a later pass can notice.
  it('asks again for a node the supervisor left as it was', async () => {
    const { watch, restarts } = restartWatcher(false);

    for (let i = 0; i < 2; i += 1) {
      watch.check([running('a', 'pid:tok')], () => WANT, () => REACHLESS);
      await settle();
    }

    expect(restarts).toEqual(['a', 'a']);
    expect(errors).toEqual([]);
  });
});
