import debug from 'debug';

import { describeThrown, samePublicReach, type PublicReach } from '@serfab/cadre-core';
import { PublicReachRequestError, type ManagedNodeInfo } from '../orchestrator/types.js';
import type { NodeSelfReport } from './types.js';

const log = debug('cadre:host:nat-reach-watch');

/** Put a public reach in force on one running node's child — `NatNodeSource.putPublicReach`. */
export type PublicReachSender = (nodeId: string, reach: PublicReach) => Promise<void>;

export interface ReachWatchOptions {
  send: PublicReachSender;
  /**
   * Ask for a fresh `/status` read of one node once it took a new reach, so its report
   * catches up at once instead of at the watcher's next cadence. Fire-and-forget.
   */
  reread: (nodeId: string) => void;
}

/**
 * Keeps each running node's own idea of where it is reachable equal to what the host would
 * hand it now. Shaped like `AddressWatch` beside it — handed the nodes, the desired value
 * and each node's report — and owning only the in-flight bookkeeping.
 *
 * The difference from `AddressWatch` is the remedy: a reach is replaceable on a running
 * child (`PUT /public-reach`), so a changed router mapping, forward, dynamic-DNS name or
 * external IP reaches the node without restarting it.
 *
 * At most one request per node is in flight. A difference found while one is in flight is
 * picked up when it settles — the re-read raises the watcher change that triggers the next
 * pass — or at the mapping table's 60-second backstop pass. A failed request is logged and
 * retried by that pass, so nothing here queues or retries on its own.
 */
export class ReachWatch {
  private readonly send: PublicReachSender;
  private readonly reread: (nodeId: string) => void;
  /** Node ids with a request in flight. */
  private readonly inFlight = new Set<string>();
  /** `dockerId`s already reported as answering `/status` with no reach at all. */
  private readonly reachlessChildren = new Set<string>();

  constructor(opts: ReachWatchOptions) {
    this.send = opts.send;
    this.reread = opts.reread;
  }

  /**
   * Compare every RUNNING node's reported reach with `desired(node)` and send the desired
   * value to each node that differs. A stopped node is neither compared nor sent to: it
   * holds nothing, and its next spawn takes its reach from its environment.
   */
  check(
    nodes: ManagedNodeInfo[],
    desired: (node: ManagedNodeInfo) => PublicReach,
    reported: (nodeId: string) => NodeSelfReport | undefined,
  ): void {
    this.forgetMissing(nodes);
    for (const node of nodes) {
      if (node.status !== 'running' || this.inFlight.has(node.id)) continue;
      const report = reported(node.id);
      // No answer yet is what a node that is still starting looks like: its first answer
      // raises the watcher change that brings the next pass here.
      if (!report) continue;
      if (!report.publicReach) {
        this.reportReachlessChild(node);
        continue;
      }
      const want = desired(node);
      if (samePublicReach(report.publicReach, want)) continue;
      this.sendTo(node.id, want);
    }
  }

  /**
   * NOTE: no rate limit, unlike the restart `AddressWatch` asks for. A flapping router costs
   * one loopback request per change, which is cheap and leaves the node advertising whatever
   * is true right now; the restart it replaced had to be limited because it cost the node its
   * connections. If a router is ever seen flapping fast enough for the requests to matter,
   * coalesce per node over a short window rather than reinstating a per-node interval.
   */
  private sendTo(nodeId: string, reach: PublicReach): void {
    this.inFlight.add(nodeId);
    log('telling node %s it is reachable at %j', nodeId, reach);
    void this.send(nodeId, reach)
      .then(() => { this.reread(nodeId); })
      .catch((err: unknown) => { logSendFailure(nodeId, err); })
      .finally(() => { this.inFlight.delete(nodeId); });
  }

  /**
   * A child whose `/status` carries no reach field is running a `cadre-cli` from before the
   * route existed — children outlive a manager update. Reported once per child PROCESS
   * rather than once per pass: a 60-second backstop pass would otherwise fill the log for
   * as long as that child runs.
   */
  private reportReachlessChild(node: ManagedNodeInfo): void {
    if (this.reachlessChildren.has(node.dockerId)) return;
    this.reachlessChildren.add(node.dockerId);
    log('node %s answers /status with no public reach; it runs a cadre-cli from before that '
      + 'field existed and is not told which of its ports are reachable until it respawns', node.id);
  }

  /** A terminated node, or a respawned one, owes nothing to the record kept for its old child. */
  private forgetMissing(nodes: ManagedNodeInfo[]): void {
    const live = new Set(nodes.map((n) => n.dockerId));
    for (const dockerId of this.reachlessChildren) {
      if (!live.has(dockerId)) this.reachlessChildren.delete(dockerId);
    }
  }
}

/**
 * A failed request, worded by what it says about retrying. A 401 means the token on the
 * node's record is not the one its child holds, which no retry fixes and an operator has to
 * see; everything else — a 503 from a child started removed, a child that answered nothing —
 * is retried by the next pass and belongs in the debug log.
 */
function logSendFailure(nodeId: string, err: unknown): void {
  if (err instanceof PublicReachRequestError && err.status === 401) {
    console.error(
      `cadre-host could not tell node ${nodeId} which of its ports are reachable: ${err.message}. `
      + 'Its record holds a startup token its child does not; the node keeps whatever reach it '
      + `started with until it is restarted (\`cadre-host node remove ${nodeId}\` and re-join if it persists).`,
    );
    return;
  }
  log('telling node %s where it is reachable failed (retried by the next pass): %s', nodeId, describeThrown(err));
}
