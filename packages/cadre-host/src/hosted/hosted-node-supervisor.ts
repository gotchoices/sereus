import debug from 'debug';

import type { Orchestrator } from '@serfab/cadre-provider';

import { describeThrown } from '@serfab/cadre-core';
import type { ManagedNodeInfo, NodeStateListener } from '../orchestrator/types.js';
import type { HostedNodeService } from './hosted-node-service.js';
import type { HostedNodeStore } from './hosted-node-store.js';
import type { HostedNode, HostedNodeStatus } from './types.js';

const log = debug('cadre:host:hosted-node-supervisor');

/**
 * Unit of the doubling respawn backoff: the wait after `n` consecutive failed
 * attempts is `base * 2^n`, capped at {@link HOSTED_NODE_RESPAWN_BACKOFF_MAX_MS}.
 * So the first retry waits 10s (one attempt is already recorded by then), the
 * second 20s, and so on. A node with no recorded attempt is respawned
 * immediately.
 */
export const HOSTED_NODE_RESPAWN_BACKOFF_BASE_MS = 5_000;

/**
 * Ceiling on the doubling respawn backoff. 5 minutes.
 *
 * NOTE: not reachable at the current {@link HOSTED_NODE_RESPAWN_MAX_ATTEMPTS} of 5
 * — the longest wait actually served is the one before the 5th attempt,
 * `5s * 2^4` = 80s, and once that attempt fails or its node dies the supervisor
 * gives up rather than waiting again. The cap only starts clamping
 * once a record can reach 6 recorded attempts (`5s * 2^6` = 320s), so raising
 * the attempt cap without revisiting this one changes nothing.
 */
export const HOSTED_NODE_RESPAWN_BACKOFF_MAX_MS = 5 * 60_000;

/**
 * Consecutive respawn attempts after which the host stops trying and marks the
 * node `error` — a node that will not stay up is a host-side fault its cadre
 * cannot see, so surface it instead of spinning forever.
 *
 * Every attempt counts, whether its spawn failed or succeeded: a node that spawns
 * and then dies before {@link HOSTED_NODE_RESPAWN_HEALTHY_MS} refills the budget is
 * as much a crash loop as one that never spawns. Give-up happens on whichever
 * comes first — an attempt that throws with the cap reached, or a pass that finds
 * the node down with the cap already reached.
 *
 * The budget measures one host process: attempts a previous host recorded are
 * cleared rather than counted (`HostedNodeSupervisor.clearAttemptsFromPreviousHost`).
 */
export const HOSTED_NODE_RESPAWN_MAX_ATTEMPTS = 5;

/**
 * How long a respawned node must stay up before its attempt budget is refilled.
 * The last respawn produced something that survived, so the next crash starts
 * from a fresh budget rather than inheriting an old crash loop's count.
 */
export const HOSTED_NODE_RESPAWN_HEALTHY_MS = 10 * 60_000;

/** How often the supervisor sweep runs while cadre-host is up. 1 minute. */
export const HOSTED_NODE_RESPAWN_SWEEP_MS = 60_000;

/**
 * Statuses the supervisor considers. `spawning` is a join still in flight (its
 * own code path owns the child); `error` is a node the host gave up on, or whose
 * invitation failed, which comes back only by an explicit Retry or reset.
 */
const SUPERVISED_STATUSES: ReadonlySet<HostedNodeStatus> = new Set<HostedNodeStatus>([
  'unclaimed',
  'joining',
  'joined',
]);

/**
 * The orchestrator surface the supervisor needs: the shared `Orchestrator`
 * (for `isRunning` / `stopContainer`) plus cadre-host's own exit-event
 * subscription and node list, which are not part of that cross-package
 * interface. `HostProcessOrchestrator` satisfies this.
 */
export interface SupervisedOrchestrator extends Orchestrator {
  onStateChange(listener: NodeStateListener): () => void;
  listNodes(): ManagedNodeInfo[];
}

/** Constructor options. */
export interface HostedNodeSupervisorOptions {
  /** Lifecycle service — the supervisor drives its `respawn`. */
  service: HostedNodeService;
  /** Persistent record store — the candidate list and the give-up write. */
  store: HostedNodeStore;
  /** Orchestrator that owns the hosted child processes. */
  orchestrator: SupervisedOrchestrator;
  /** Clock override for tests. */
  now?: () => Date;
}

/**
 * HostedNodeSupervisor — owns the invariant *an `unclaimed`, `joining` or `joined`
 * node is expected to be running*.
 *
 * Nothing else re-spawns a hosted node: `/api/nodes` is read-only. So without
 * this class a crashed, OOM-killed, or reboot-killed node stays dead with its
 * record still reading `joined`, silently costing its cadre a node.
 *
 * One code path ({@link reconcile}) behind three triggers:
 *
 * - **host startup** — one pass after `orchestrator.init()`, which catches every
 *   node that died while the host was down;
 * - **exit signal** — the orchestrator's `onStateChange`, so a crash is noticed
 *   in milliseconds rather than at the next sweep;
 * - **periodic sweep** — the backstop for deaths no exit event covers (host was
 *   down, listener missed, orchestrator re-attached to an already-dead pid).
 *
 * Passes are serialized: `HostedNodeService.respawn` is not itself serialized, and
 * two overlapping respawns of one id both spawn a child while the second drops
 * the first's orchestrator handle (see its docstring). Every pass, and a deliberate
 * {@link restart}, runs on the service's respawn queue
 * (`HostedNodeService.serializeRespawns`), which the service's Retry shares.
 *
 * The supervisor reconciles records to handles, never handles to records: a
 * handle no record names (`hosted-nodes.json` lost, or a handle an older build
 * persisted) is logged at startup and left running, since stopping it could end
 * a node that is serving its cadre. `cadre-host node remove <id>` reclaims it.
 */
export class HostedNodeSupervisor {
  private readonly service: HostedNodeService;
  private readonly store: HostedNodeStore;
  private readonly orchestrator: SupervisedOrchestrator;
  private readonly now: () => Date;
  /**
   * When this host process started, read from the injected clock at construction.
   * `bin/host.ts` builds the supervisor once per host process, right after the
   * orchestrator and the service, which is what lets construction time stand in
   * for the host's start — a supervisor re-created inside one process would read
   * that process's own live attempt counts as a previous host's and clear them
   * (see {@link clearAttemptsFromPreviousHost}).
   */
  private readonly hostStartedAtMs: number;

  private timer?: ReturnType<typeof setInterval>;
  private unsubscribe?: () => void;
  /** At most one exit-triggered pass queued at a time (crash storms coalesce). */
  private exitPassQueued = false;
  /** Set by `stop()` so an in-flight pass abandons its remaining records. */
  private disposed = false;

  constructor(opts: HostedNodeSupervisorOptions) {
    this.service = opts.service;
    this.store = opts.store;
    this.orchestrator = opts.orchestrator;
    this.now = opts.now ?? (() => new Date());
    this.hostStartedAtMs = this.now().getTime();
    log('HostedNodeSupervisor initialized');
  }

  /**
   * One reconcile pass over the store. Serialized against every other pass, so
   * a caller may get a queued pass rather than an immediate one. Returns the ids
   * it respawned in *its own* pass.
   */
  reconcile(): Promise<string[]> {
    return this.service.serializeRespawns(() => this.reconcileOnce());
  }

  /**
   * Stop a `joined` node's child and start it again, for the one change a child cannot be
   * told while it runs: a child from a `cadre-cli` older than `PUT /public-reach`, which
   * would otherwise keep the reach it started with for as long as it runs
   * (`NatService`'s `restartNode`). Answers whether the node was restarted.
   *
   * Serialized with the reconcile passes, so it never overlaps a respawn or a give-up of
   * the same record, and it re-reads the record first: a record that is gone, has no handle,
   * or whose node is not running is left alone (a node that is down is the crash path's).
   *
   * `joined` only, narrower than the statuses the reconcile passes supervise. An
   * `unclaimed` or `joining` child is mid-handshake — a phone is scanning its claim code or
   * redeeming an invitation — and stopping it would interrupt that for an address it will
   * be given again at its next spawn anyway. Its caller asks again on a later pass, which
   * is how such a node is restarted once its join settles.
   *
   * Does not spend the record's respawn budget. A restart whose respawn throws rejects; the
   * node is then down, and the exit event its stop raised has queued a reconcile pass that
   * takes it over through the crash path, with its counting.
   */
  restart(id: string): Promise<boolean> {
    return this.service.serializeRespawns(() => this.restartOnce(id));
  }

  /**
   * Subscribe to child exits, start the periodic sweep, and run the startup
   * pass. Idempotent — a second call while started is a no-op.
   */
  start(): void {
    if (this.timer) return;
    this.disposed = false;
    // Subscribe before the first pass so an exit during it is not missed.
    this.unsubscribe = this.orchestrator.onStateChange((info) => { this.onNodeState(info); });
    this.timer = setInterval(() => { this.sweep('timer'); }, HOSTED_NODE_RESPAWN_SWEEP_MS);
    this.timer.unref();
    this.logOrphanHandles();
    this.sweep('startup');
  }

  /**
   * Stop the timer and unsubscribe. A pass already in flight abandons its
   * remaining records rather than being awaited — every record it has not
   * reached is picked up by the next host start's startup pass.
   */
  stop(): void {
    this.disposed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    log('HostedNodeSupervisor stopped');
  }

  /**
   * Name every orchestrator handle that no record claims, once at startup. Not
   * reclaimed (see the class docstring): the admin ends it with
   * `cadre-host node remove <id>`.
   */
  private logOrphanHandles(): void {
    let known: Set<string>;
    try {
      known = new Set(this.store.list().map((n) => n.id));
    } catch (err) {
      log('orphan check could not list hosted nodes: %s', describeThrown(err));
      return;
    }
    for (const handle of this.orchestrator.listNodes()) {
      if (known.has(handle.id)) continue;
      console.error(
        `hosted node ${handle.id} (${handle.status}) has an orchestrator handle but no record in hosted-nodes.json; `
        + 'it is left as it is. Run `cadre-host node remove ' + handle.id + '` to stop it and delete its data.',
      );
    }
  }

  /** Fire-and-forget pass for the timer / exit / startup triggers. */
  private sweep(trigger: string): void {
    void this.reconcile()
      .then((ids) => {
        if (ids.length) log('%s sweep respawned %d hosted node(s): %o', trigger, ids.length, ids);
      })
      .catch((err) => {
        console.error(`hosted node respawn sweep failed: ${describeThrown(err)}`);
      });
  }

  /**
   * Exit-event trigger. Deliberately cheap: it does not map the handle back to a
   * record (that needs a store read per event), it just asks for a pass.
   */
  private onNodeState(info: ManagedNodeInfo): void {
    if (info.status !== 'stopped') return;
    if (this.exitPassQueued) return;
    this.exitPassQueued = true;
    void this.reconcile()
      .catch((err) => { console.error(`hosted node respawn sweep failed: ${describeThrown(err)}`); })
      .finally(() => { this.exitPassQueued = false; });
  }

  /** The unserialized body of one pass. */
  private async reconcileOnce(): Promise<string[]> {
    const respawned: string[] = [];
    let candidates: HostedNode[];
    try {
      candidates = this.store.list().filter((n) => SUPERVISED_STATUSES.has(n.status));
    } catch (err) {
      // A malformed hosted-nodes.json throws on every load; log rather than let an
      // unhandled rejection escape the timer.
      log('reconcile could not list hosted nodes: %s', describeThrown(err));
      return respawned;
    }

    for (const node of candidates) {
      if (this.disposed) break;
      try {
        const id = await this.reconcileOne(node);
        if (id) respawned.push(id);
      } catch (err) {
        // One bad record must never end the sweep — the others are still down.
        log('reconcile of hosted node %s failed: %s', node.id, describeThrown(err));
      }
    }
    return respawned;
  }

  private async restartOnce(id: string): Promise<boolean> {
    if (this.disposed) return false;
    const node = this.store.get(id);
    if (!node?.dockerId || node.status !== 'joined') return false;
    if (!(await this.orchestrator.isRunning(node.dockerId))) return false;
    await this.orchestrator.stopContainer(node.dockerId);
    const result = await this.service.respawn(id, { countAttempt: false });
    log('restarted hosted node %s: %s', id, result.outcome);
    return true;
  }

  /** Reconcile one record. Returns its id when this pass respawned it. */
  private async reconcileOne(node: HostedNode): Promise<string | undefined> {
    // No handle means nothing was ever spawned — `join` owns that record until
    // it writes one, and replaying it here would race that join.
    if (!node.dockerId) return undefined;

    if (await this.orchestrator.isRunning(node.dockerId)) {
      this.refillBudgetIfHealthy(node);
      return undefined;
    }
    // The node is down. Both checks below read the attempt count, so a count the
    // previous host process recorded is cleared first — it is not evidence about
    // this one.
    const current = this.clearAttemptsFromPreviousHost(node);
    // The budget is spent, and the last attempt did not stay up long enough to
    // refill it. Checked here and not only when `respawn` throws: a spawn that
    // succeeds and then dies at once (a crash on boot, a port clash) never
    // throws, so a catch-only check would respawn it forever.
    const attempts = current.respawn?.attempts ?? 0;
    if (attempts >= HOSTED_NODE_RESPAWN_MAX_ATTEMPTS) {
      await this.giveUp(current.id, attempts, 'the node did not stay running after its last respawn');
      return undefined;
    }
    if (!this.backoffElapsed(current)) {
      log('hosted node %s is down but still inside its respawn backoff', current.id);
      return undefined;
    }
    return this.attemptRespawn(current);
  }

  /**
   * Clear an attempt count that a *previous* host process recorded, returning the
   * view the rest of the pass must reconcile against.
   *
   * The budget measures one host process. A count stamped before
   * {@link hostStartedAtMs} describes a crash loop the previous host process was
   * watching: the restart killed every child, so the "did not stay running" the
   * give-up check would read into it was the restart and not the node, and the
   * backoff it would serve is measured from an attempt no longer running. Clearing
   * both costs a host restart nothing — the node is respawned in the startup pass
   * on a full budget, and that respawn counts as attempt 1.
   *
   * A node that crash-loops on its own while the host stays up is unaffected: its
   * attempts are stamped after the host started.
   *
   * NOTE: accepted tradeoff — a host that is itself crash-looping therefore
   * restarts its nodes once per host start without bound. That is a host-level
   * fault, bounded by how often the host restarts, and the right trade against
   * stranding an always-on node on `error` after a few quick reboots. Revisit if a
   * crash-looping host is ever seen spawning children faster than it dies.
   */
  private clearAttemptsFromPreviousHost(node: HostedNode): HostedNode {
    if (!this.attemptsPredateHost(node)) return node;
    // Re-read before writing, for the reason `refillBudgetIfHealthy` gives: `node`
    // is the snapshot this pass started from, now older than the `isRunning` await,
    // and `store.put` replaces the whole row.
    const stored = this.store.get(node.id);
    // Removed mid-pass — a `put` here would bring the record back. The rest of the
    // pass runs against the cleared snapshot and `respawn` throws on the missing
    // record, which is the removal path's own ending.
    if (!stored) return withoutAttemptHistory(node);
    if (!this.attemptsPredateHost(stored)) return stored;
    const cleared = withoutAttemptHistory(stored);
    try {
      this.store.put(cleared);
      log('hosted node %s carried %d respawn attempt(s) from a previous host process — budget cleared',
        node.id, stored.respawn?.attempts ?? 0);
    } catch (err) {
      // Carry on against the cleared view rather than the stale count: `respawn`
      // re-reads the record and increments whatever is on disk, so the node gets
      // one attempt instead of none, and the give-up check below sees a budget
      // this host has not spent.
      log('failed to clear carried-over respawn attempts for %s: %s', node.id, describeThrown(err));
    }
    return cleared;
  }

  /**
   * Whether a record carries attempts recorded before this host process started.
   * An unparsable timestamp cannot be placed either side of that start, so it is
   * treated as this host's — being wrong the other way would erase real attempt
   * history, and `backoffElapsed` already keeps such a record from wedging.
   *
   * NOTE: both sides of the comparison are wall-clock readings. A machine whose
   * clock is corrected forward after boot (no battery-backed RTC, NTP landing
   * after cadre-host starts) can take {@link hostStartedAtMs} from *behind* the
   * previous host's `lastAttemptAt`, and the carried-over count is then kept as
   * this host's — the behaviour this clearing exists to remove. If that is ever
   * seen, stamp each attempt with an id for the host process that made it and
   * compare identity instead of time, which needs no clock at all.
   */
  private attemptsPredateHost(node: HostedNode): boolean {
    const respawn = node.respawn;
    if (!respawn || respawn.attempts === 0) return false;
    const last = Date.parse(respawn.lastAttemptAt);
    if (Number.isNaN(last)) return false;
    return last < this.hostStartedAtMs;
  }

  /**
   * Whether enough time has passed since the last attempt. A record with no
   * attempt history (or an unparsable timestamp — never wedge a node on bad
   * data) is eligible immediately.
   */
  private backoffElapsed(node: HostedNode): boolean {
    const respawn = node.respawn;
    if (!respawn) return true;
    const last = Date.parse(respawn.lastAttemptAt);
    if (Number.isNaN(last)) return true;
    const delay = Math.min(
      HOSTED_NODE_RESPAWN_BACKOFF_BASE_MS * 2 ** respawn.attempts,
      HOSTED_NODE_RESPAWN_BACKOFF_MAX_MS,
    );
    return this.now().getTime() - last >= delay;
  }

  /**
   * Clear the attempt count once a respawned node has been up long enough to
   * count as healthy, so the next crash gets a full budget instead of inheriting
   * the previous crash loop's.
   */
  private refillBudgetIfHealthy(node: HostedNode): void {
    if (!this.budgetRefillDue(node)) return;
    // Re-read before writing: `node` comes from the snapshot this pass started
    // from, which can be several awaits old, and `store.put` replaces the whole
    // row — writing the stale copy back would undo a claim or a removal that
    // landed mid-pass.
    const current = this.store.get(node.id);
    if (!current?.respawn || !this.budgetRefillDue(current)) return;
    try {
      this.store.put({ ...current, respawn: { ...current.respawn, attempts: 0 } });
      log('hosted node %s is healthy again — respawn budget refilled', node.id);
    } catch (err) {
      // Costs one attempt off the next crash's budget, nothing more.
      log('failed to refill respawn budget for %s: %s', node.id, describeThrown(err));
    }
  }

  /**
   * Whether a record carries a crash-loop count old enough to clear. An
   * unparsable timestamp is treated as not-due — unlike the backoff check,
   * being wrong here would erase real attempt history rather than free a node.
   */
  private budgetRefillDue(node: HostedNode): boolean {
    const respawn = node.respawn;
    if (!respawn || respawn.attempts === 0) return false;
    const last = Date.parse(respawn.lastAttemptAt);
    if (Number.isNaN(last)) return false;
    return this.now().getTime() - last > HOSTED_NODE_RESPAWN_HEALTHY_MS;
  }

  /**
   * One respawn attempt, with the give-up check on failure. (The check for an
   * attempt that spawned but then died lives in {@link reconcileOne}.)
   */
  private async attemptRespawn(node: HostedNode): Promise<string | undefined> {
    try {
      const result = await this.service.respawn(node.id);
      switch (result.outcome) {
        case 'abandoned':
          // The node was removed (or given up on) while the spawn was in flight
          // and the ending won. Nothing threw, so no attempt is persisted and the
          // give-up path is never entered — correct: this is not a failed attempt.
          log('respawn of hosted node %s was abandoned (record went %s mid-spawn)', node.id, result.status ?? 'missing');
          return undefined;
        case 'respawned':
          log('respawned hosted node %s → %s', node.id, result.node.dockerId);
          return node.id;
      }
    } catch (err) {
      const message = describeThrown(err);
      // `respawn` persists the incremented counter; re-read it rather than
      // recomputing, so a give-up decision is made on what is actually on disk.
      const attempts = this.store.get(node.id)?.respawn?.attempts ?? 0;
      log('respawn attempt %d for hosted node %s failed: %s', attempts, node.id, message);
      if (attempts >= HOSTED_NODE_RESPAWN_MAX_ATTEMPTS) {
        await this.giveUp(node.id, attempts, message);
      }
      return undefined;
    }
  }

  /**
   * Stop trying: mark the node `error` and stop whatever child the record
   * still names.
   *
   * The record is written BEFORE the stop for the same reason `remove` does
   * it in that order — the stop fires `onStateChange`, and a pass triggered by
   * it must not see "node gone, record still `joined`" and start respawning
   * again.
   *
   * The child is stopped but NOT removed: `removeContainer` deletes the workdir,
   * and the workdir holds the identity key the node's cadre approved. A later
   * `remove()` (or `reset()`) on an `error` record reclaims it.
   *
   * NOTE: an `error`-after-give-up record therefore keeps its workdir until
   * someone removes it. If stale `error` workdirs ever pile up on real hosts,
   * extend the reap sweep in `hosted-node-service.ts` to cover them.
   */
  private async giveUp(id: string, attempts: number, lastError: string): Promise<void> {
    const node = this.store.get(id);
    if (!node) return;
    // The record may have been removed or given up on while the failing attempt
    // was in flight — a `remove` mid-pass is exactly why `respawn` threw. A stop
    // here would fire against a child `remove` already reclaimed.
    if (!SUPERVISED_STATUSES.has(node.status)) {
      log('hosted node %s went %s before give-up — leaving it alone', id, node.status);
      return;
    }
    this.store.put({
      ...node,
      status: 'error',
      error: `respawn gave up after ${attempts} attempts: ${lastError}`,
      updatedAt: this.now().toISOString(),
    });
    log('gave up respawning hosted node %s after %d attempts: %s', id, attempts, lastError);
    this.service.emit({ kind: 'changed', id });
    if (node.dockerId) {
      try {
        await this.orchestrator.stopContainer(node.dockerId);
      } catch (err) {
        // The record names a live handle in the ordinary case — a failed respawn
        // restores the handle it dropped, and a respawn that spawned but failed
        // to record writes the new one onto the record. Still guarded: a handle
        // can be lost to a host restart (state.json gone, or the child already
        // reaped), and the child is dead either way, which is why we are here.
        log('failed to stop container %s while giving up: %s', node.dockerId, describeThrown(err));
      }
    }
  }
}

/**
 * The record with its whole respawn history dropped, not merely its count zeroed:
 * the backoff check reads `lastAttemptAt` whatever the count, so a stamp a previous
 * host left would still hold the node for one base wait — and the point of clearing
 * is that the record reconciles exactly like a node that has never crashed.
 */
function withoutAttemptHistory(node: HostedNode): HostedNode {
  const { respawn: _respawn, ...rest } = node;
  return rest;
}
