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
  /** The complaint already made about each child PROCESS — see {@link firstComplaint}. */
  private readonly reported = new Map<string, string>();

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
      this.sendTo(node, want);
    }
  }

  /**
   * NOTE: no rate limit, unlike the restart `AddressWatch` asks for. A flapping router costs
   * one loopback request per change, which is cheap and leaves the node advertising whatever
   * is true right now; the restart it replaced had to be limited because it cost the node its
   * connections. If a router is ever seen flapping fast enough for the requests to matter,
   * coalesce per node over a short window rather than reinstating a per-node interval.
   */
  private sendTo(node: ManagedNodeInfo, reach: PublicReach): void {
    this.inFlight.add(node.id);
    log('telling node %s it is reachable at %j', node.id, reach);
    void this.send(node.id, reach)
      .then(() => { this.reread(node.id); })
      .catch((err: unknown) => { this.reportSendFailure(node, err); })
      .finally(() => { this.inFlight.delete(node.id); });
  }

  /**
   * A failed request, worded by what it says about retrying. A status no retry can fix has to
   * reach an operator; everything else — a 503 from a child started removed, a child that
   * answered nothing — is retried by the next pass and belongs in the debug log.
   */
  private reportSendFailure(node: ManagedNodeInfo, err: unknown): void {
    // Nothing here stops retrying — the next pass re-derives the value and asks again, which
    // is right even for these, since a respawn or a settings edit can clear them. It is only
    // the console line that is said once, and the debug log still records every attempt.
    const message = err instanceof PublicReachRequestError ? permanentRefusal(node.id, err) : null;
    if (message !== null && this.firstComplaint(node, message)) {
      console.error(message);
      return;
    }
    log('telling node %s where it is reachable failed (retried by the next pass): %s', node.id, describeThrown(err));
  }

  /**
   * A child whose `/status` carries no reach field is running a `cadre-cli` from before the
   * route existed — children outlive a manager update. Debug rather than console: it is a
   * consequence of a manager update, and the node's next respawn settles it.
   */
  private reportReachlessChild(node: ManagedNodeInfo): void {
    if (!this.firstComplaint(node, 'no-reach-field')) return;
    log('node %s answers /status with no public reach; it runs a cadre-cli from before that '
      + 'field existed and is not told which of its ports are reachable until it respawns', node.id);
  }

  /**
   * Whether `complaint` is being made about this child for the FIRST time, so a caller can
   * say it once rather than on every pass — a 60-second backstop pass would otherwise repeat
   * it for as long as that child runs. Keyed by child PROCESS, so a respawn is complained
   * about again, and by the complaint itself, so a child that starts failing differently is
   * not silenced by an earlier one.
   */
  private firstComplaint(node: ManagedNodeInfo, complaint: string): boolean {
    if (this.reported.get(node.dockerId) === complaint) return false;
    this.reported.set(node.dockerId, complaint);
    return true;
  }

  /** A terminated node, or a respawned one, owes nothing to the record kept for its old child. */
  private forgetMissing(nodes: ManagedNodeInfo[]): void {
    const live = new Set(nodes.map((n) => n.dockerId));
    for (const dockerId of this.reported.keys()) {
      if (!live.has(dockerId)) this.reported.delete(dockerId);
    }
  }
}

/**
 * What to tell an operator about a status no retry will clear, or null when the next pass
 * may well succeed. Both of these are a disagreement between the manager and the child that
 * only a restart or a code fix settles, so both are worth one line on the console.
 */
function permanentRefusal(nodeId: string, err: PublicReachRequestError): string | null {
  const lead = `cadre-host could not tell node ${nodeId} which of its ports are reachable: ${err.message}.`;
  if (err.status === 401) {
    return `${lead} Its record holds a startup token its child does not; the node keeps whatever reach it `
      + `started with until it is restarted (\`cadre-host node remove ${nodeId}\` and re-join if it persists).`;
  }
  if (err.status === 400) {
    return `${lead} The child refused the value as malformed, so it keeps whatever reach it started with. `
      + 'Check the dynamic-DNS hostname and the forwarded ports in `cadre-host nat status`; this is a bug if they look right.';
  }
  return null;
}
