import debug from 'debug';

import { describeThrown } from '@serfab/cadre-core';
import type { ManagedNodeInfo } from '../orchestrator/types.js';

const log = debug('cadre:host:nat-address-watch');

/**
 * The shortest gap between two address restarts of one node. Bounds a flapping
 * router (a mapping that keeps failing and coming back) to one restart per node
 * per window; a difference found inside the window waits for the first check
 * after it ends.
 */
export const NAT_ADDRESS_RESTART_MIN_INTERVAL_MS = 10 * 60_000;

/** Asked to restart one node so it starts announcing its current public addresses. */
export type NodeAddressesStaleListener = (nodeId: string) => void | Promise<void>;

/**
 * Where a node would be told it is reachable if it were spawned now — every address-shaped
 * value a child learns only at start, in one record.
 *
 * One record rather than one argument per value, so that a value added to the spawn cannot
 * be added without this check seeing it: a child that keeps a stale copy of any of them is
 * a child advertising an address nobody can dial, or missing one that works.
 */
export interface ExpectedNodeAddresses {
  /** `CADRE_APPEND_ANNOUNCE_ADDRS`: the public multiaddrs the node's control node announces. */
  announcedAddrs: string[];
}

/**
 * Notices a running node whose announced addresses differ from what the host would hand out
 * now, and asks its listeners to restart that node. A child reads them only at start, so a
 * restart is how a changed mapping, forward, DDNS hostname, external IP or network mode
 * reaches them.
 *
 * Where the node is reachable is NOT here: `ReachWatch` replaces that on the running child
 * instead, since `PUT /public-reach` can.
 */
export class AddressWatch {
  private readonly listeners = new Set<NodeAddressesStaleListener>();
  /** When each node was last asked to restart (ms since epoch). */
  private readonly lastRestartAt = new Map<string, number>();

  constructor(private readonly now: () => number) {}

  /** Register a restart listener. Returns an unsubscribe fn. */
  subscribe(listener: NodeAddressesStaleListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /**
   * Compare every running node's spawn-time addresses with `expected(node)`, as a set, and
   * ask for a restart of each node that differs and was not restarted within
   * {@link NAT_ADDRESS_RESTART_MIN_INTERVAL_MS} — so a flapping router costs at most one
   * restart per node per window.
   */
  check(nodes: ManagedNodeInfo[], expected: (node: ManagedNodeInfo) => ExpectedNodeAddresses): void {
    this.forgetMissing(nodes);
    if (this.listeners.size === 0) return;
    for (const node of nodes) {
      if (node.status !== 'running') continue;
      const stale = staleFields(node, expected(node));
      if (!stale) continue;
      if (this.restartedRecently(node.id)) {
        log('node %s has stale %s; restart deferred by the rate limit', node.id, stale);
        continue;
      }
      this.lastRestartAt.set(node.id, this.now());
      log('node %s has stale %s; asking for a restart', node.id, stale);
      this.notify(node.id);
    }
  }

  /** A terminated node's id may come back as a fresh node, which owes nothing to the old window. */
  private forgetMissing(nodes: ManagedNodeInfo[]): void {
    const listed = new Set(nodes.map((n) => n.id));
    for (const id of this.lastRestartAt.keys()) {
      if (!listed.has(id)) this.lastRestartAt.delete(id);
    }
  }

  private restartedRecently(nodeId: string): boolean {
    const last = this.lastRestartAt.get(nodeId);
    return last !== undefined && this.now() - last < NAT_ADDRESS_RESTART_MIN_INTERVAL_MS;
  }

  /** Fire-and-forget: a restart takes seconds and must not hold up the NAT pass that found it. */
  private notify(nodeId: string): void {
    for (const listener of this.listeners) {
      try {
        void Promise.resolve(listener(nodeId)).catch((err: unknown) => { logRestartFailure(nodeId, err); });
      } catch (err) {
        logRestartFailure(nodeId, err);
      }
    }
  }
}

/**
 * Which of a running node's spawn-time address values no longer match what the host would
 * hand out, as a phrase for the log, or `null` when they match. Naming the difference is
 * what tells an operator reading the log what the restart came from, and is why this stays a
 * phrase rather than a boolean while {@link ExpectedNodeAddresses} holds one field.
 */
function staleFields(node: ManagedNodeInfo, expected: ExpectedNodeAddresses): string | null {
  return sameAddressSet(node.announcedAddrs, expected.announcedAddrs) ? null : 'announced addresses';
}

function sameAddressSet(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((addr) => right.has(addr));
}

function logRestartFailure(nodeId: string, err: unknown): void {
  log('address restart of node %s failed: %s', nodeId, describeThrown(err));
}
