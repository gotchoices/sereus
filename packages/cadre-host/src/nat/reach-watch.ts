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
  /**
   * Restart one node whose child cannot be told anything — see {@link ReachWatch.reachlessChild}.
   * Answers whether the node was actually restarted; `false` leaves the rule to apply again
   * on a later pass, which is what a node whose join has not settled gets
   * (`HostedNodeSupervisor.restart`).
   */
  restart: (nodeId: string) => Promise<boolean>;
}

/**
 * Keeps each running node's own idea of where it is reachable equal to what the host would
 * hand it now. Handed the nodes, the desired value and each node's report, and owning only
 * the bookkeeping that keeps one pass from repeating the last one's work.
 *
 * A reach is replaceable on a running child (`PUT /public-reach`), so a changed router
 * mapping, forward, TLS front, dynamic-DNS name or external IP reaches the node without
 * restarting it.
 * At most one request per node is in flight. A difference found while one is in flight is
 * picked up when it settles — the re-read raises the watcher change that triggers the next
 * pass — or at the mapping table's 60-second backstop pass. A failed request is logged and
 * retried by that pass, so nothing here queues or retries on its own.
 *
 * A child that cannot be told anything is the one exception, and the only restart cadre-host
 * performs for an address: see {@link reachlessChild}.
 */
export class ReachWatch {
  private readonly send: PublicReachSender;
  private readonly reread: (nodeId: string) => void;
  private readonly restart: (nodeId: string) => Promise<boolean>;
  /** Node ids with a request in flight. */
  private readonly inFlight = new Set<string>();
  /** Node ids with a restart asked for and not yet answered. */
  private readonly restarting = new Set<string>();
  /**
   * For each node this watch has restarted for carrying no reach field, the child PROCESS it
   * restarted. A later reachless child of that node is therefore a DIFFERENT process — one
   * the installed `cadre-cli` produced — which no further restart would help.
   */
  private readonly restartedChild = new Map<string, string>();
  /** The complaint already made about each child PROCESS — see {@link firstComplaint}. */
  private readonly reported = new Map<string, string>();

  constructor(opts: ReachWatchOptions) {
    this.send = opts.send;
    this.reread = opts.reread;
    this.restart = opts.restart;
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
        this.reachlessChild(node);
        continue;
      }
      const want = desired(node);
      if (samePublicReach(report.publicReach, want)) continue;
      this.sendTo(node, want);
    }
  }

  /**
   * NOTE: no rate limit. A flapping router costs one loopback request per change, which is
   * cheap and leaves the node advertising whatever is true right now. If a router is ever
   * seen flapping fast enough for the requests to matter, coalesce per node over a short
   * window rather than adding a per-node interval, which would leave a node advertising a
   * dead address for the length of that window.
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
   * route existed — children are detached and outlive a manager update. Nothing can be
   * written into it, so it is restarted once: it comes back on the INSTALLED `cadre-cli`,
   * with the current reach in its environment. This is the only restart cadre-host performs
   * for an address.
   *
   * Once per node, which bounds it: a node restarted here comes back as a different process,
   * and a reachless child of THAT process means the installed `cadre-cli` is itself older
   * than the route. No restart changes that, so it costs one console line — said once per
   * child — and the node is left advertising whatever it started with.
   */
  private reachlessChild(node: ManagedNodeInfo): void {
    if (this.restarting.has(node.id)) return;
    const restarted = this.restartedChild.get(node.id);
    if (restarted !== undefined) {
      this.reportReachlessAfterRestart(node, restarted);
      return;
    }
    this.restarting.add(node.id);
    log('node %s answers /status with no public reach; restarting it onto the installed cadre-cli', node.id);
    void this.restart(node.id)
      .then((didRestart) => {
        // Not restarted means it was left as it is — its join has not settled, or its record
        // is gone. Nothing is recorded, so the next pass asks again, which is how a node
        // restarts once its record reads `joined`.
        if (didRestart) this.restartedChild.set(node.id, node.dockerId);
      })
      .catch((err: unknown) => { this.reportRestartFailure(node, err); })
      .finally(() => { this.restarting.delete(node.id); });
  }

  /**
   * A node whose child still answers with no reach field after the restart — so the
   * `cadre-cli` this host installs predates the field, and no restart will change that.
   * Said once per child process: `restarted` is the process that WAS restarted, so the
   * complaint belongs to whichever one followed it.
   */
  private reportReachlessAfterRestart(node: ManagedNodeInfo, restarted: string): void {
    if (node.dockerId === restarted) return;
    if (!this.firstComplaint(node, 'no-reach-field-after-restart')) return;
    console.error(
      `cadre-host cannot tell node ${node.id} which of its ports are reachable: its child answers /status `
      + 'with no public reach even after a restart, so the cadre-cli this host installs predates that field. '
      + 'The node advertises whatever addresses it started with, and its strands stay unreachable from '
      + 'another party, until cadre-host is updated (cadre-cli comes with it).',
    );
  }

  /** A restart that threw. Retried by the next pass, so one console line per child process. */
  private reportRestartFailure(node: ManagedNodeInfo, err: unknown): void {
    log('restarting node %s failed (retried by the next pass): %s', node.id, describeThrown(err));
    if (!this.firstComplaint(node, 'restart-failed')) return;
    console.error(
      `cadre-host could not restart node ${node.id}, whose child is too old to be told which of its ports `
      + `are reachable: ${describeThrown(err)}. It is asked again on every later pass.`,
    );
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
    // Keyed by node id rather than by child, since it names a child that is already gone. An
    // id that comes back is a fresh node, which owes nothing to the old one's restart.
    const listed = new Set(nodes.map((n) => n.id));
    for (const nodeId of this.restartedChild.keys()) {
      if (!listed.has(nodeId)) this.restartedChild.delete(nodeId);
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
      + 'Check the dynamic-DNS hostname, the forwarded ports and any TLS front declared for it in `cadre-host nat status`. '
      + 'A node started by an older cadre-host refuses every TLS front until it next starts. If neither explains it, this is a bug.';
  }
  return null;
}
