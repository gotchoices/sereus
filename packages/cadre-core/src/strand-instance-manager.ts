import debug from 'debug';
import type { Libp2p, PrivateKey } from '@libp2p/interface';
import type { ICohortReachability } from '@optimystic/db-core';
import { createLibp2pNode, type IRawStorage } from '@optimystic/db-p2p';
import { checkAppSchema, appSchemaRefusalOf, STRAND_BLOB_PATH_MODE } from '@serfab/quereus-plugin-sereus';
import { cachedNodeStorage, releaseReadCacheLease, type CachedNodeStorage } from './node-storage-cache.js';
import { StrandDatabase, type StrandDatabaseOffline } from './strand-database.js';
import type { StrandCommitDurability, StrandCommitHeld } from './strand-commit-durability.js';
import type { StrandOfflineConfig, StrandOfflineListeners, StrandOfflineMode } from './strand-offline.js';
import type { StrandAppSchemaListeners } from './strand-app-schema-report.js';
import { PeerJoinBackfill, type PeerJoinBackfillConfig } from './peer-join-backfill.js';
import { StrandActivityDetector, type StrandActivityDetected } from './strand-activity-detector.js';
import { StrandLocalWrites } from './strand-local-write.js';
import { WebrtcUpgradeService } from './webrtc-upgrade.js';
import { strandNetworkStatePersistence, type StrandNetworkStateStore } from './strand-network-state.js';
import {
  StrandRevocationEnforcer,
  createRevocationConnectionGater,
  readStrandRevocationRows,
  type StrandRevocationEnforcementConfig
} from './strand-revocation-enforcer.js';
import type { StrandPartyMachineRefusalEvent } from './strand-refusal-report.js';
import {
  StrandAdmissionService,
  StrandAdmissionPresenter,
  type StrandAdmissionStalledEvent
} from './strand-admission-protocol.js';
import {
  StrandMembershipReconciler,
  type PendingMembershipInviteSource,
  type StrandMembershipReconciliationConfig
} from './strand-membership-reconciler.js';
import { removeMemberPeer } from './strand-membership-writer.js';
import {
  StrandSeatUnobtainableError,
  type StrandSeat,
  type StrandSeatOutcome,
  type StrandSeatUnobtainableReason
} from './strand-seat-outcome.js';
import type { PartyStrandPeer, PartyStrandPeerSource } from './strand-party-peers.js';
import { StrandPartyMachines, cohortGateWaitingForMachines, watchRemovedMachinesInSeed } from './strand-party-machines.js';
import { strandMemberKeyPair } from './strand-member-key.js';
import type { Ed25519KeyPair } from './ed25519-key.js';
import { assertSchemaSignature } from './schema-verification.js';
import { assertStrandScopeKey } from './storage-scope.js';
import {
  StrandFirstSyncGate,
  StrandAwaitingFirstSyncError,
  DEFAULT_STRAND_FIRST_SYNC_TIMEOUT_MS,
  type StrandFirstSyncConfig,
  type StrandSyncPhase
} from './strand-first-sync-gate.js';
import type {
  StrandInstance,
  StrandRow,
  StorageConfig,
  NetworkConfig,
  LatencyHint,
  SAppConfig,
  SAppInfo,
  Libp2pNodeWithRepo
} from './types.js';
import { DEFAULT_CONNECTION_MONITOR, resolveStrandClusterSize, strandClusterPolicy } from './types.js';
import { strandNodeAddrs } from './strand-network-config.js';
import { boundTransportAddrs, vouchPublicAddrs, type PublicReach } from './public-address.js';
import {
  applyRememberedListenPorts,
  boundDirectPorts,
  boundListenPorts,
  isListenAddrBindFailure,
  sameListenPorts,
  type RememberedListenPorts,
  type StrandPortReport
} from './strand-listen-ports.js';
import { STRAND_LISTEN_PORTS_VERSION, type StrandListenPortStore } from './strand-listen-port-store.js';
import { listenTransportNodeOptions } from './relay-addrs.js';
import { nodeTransportsOption } from './node-transports.js';
import { resolveRelayServer } from './relay-server.js';
import type { NodeRoles } from './node-roles.js';
import { strandCohortTopicOption, type StrandReactivityConfig } from './strand-reactivity.js';
import { superviseRelayReservation, type RelayReservationSupervisor } from './relay-reservation.js';
import { strandRedialTimings, superviseStrandPeerRedial, type StrandPeerRedial } from './strand-peer-redial.js';
import { groupAddrsByPeerId } from './peer-addr-book.js';
import { isCohortUnreachableRead, isNoCoordinatorResolved } from './control-read-retry.js';
import { declaredCohortReadDeadlineMs, peerJoinPushBudget, recordArrivalHoldMs, relayReservationBudgetMs, resolveLinkRoundTripMs, webrtcUpgradeDialBudgetMs } from './link-budget.js';
import { resolveNodeConnectionLimits } from './connection-limits.js';
import { describeThrown } from './describe-thrown.js';

const log = debug('sereus:cadre:strand-manager');

/**
 * How often a launch that could not build its database, because no machine that can answer for
 * the strand's blocks was reachable, retries the build on its running libp2p node
 * (`StrandInstanceManager.deferUnreachableJoin`). Each attempt composes a fresh database and
 * re-reads the schema catalog over the network, so it is spaced well above the first-sync
 * gate's probe cadence.
 *
 * NOTE: the 5 s dates from when each attempt also rebuilt the libp2p node. A joiner whose seed
 * peer answered just after a failed attempt waits up to this long to become writable; if that
 * wait shows up in a measured join, try a shorter first retry.
 */
export const UNREACHABLE_JOIN_RETRY_MS = 5_000;

/**
 * How one database build of a runtime ended ({@link StrandInstanceManager.buildStrandDatabase}):
 * published or held by the first-sync gate; failed only because no machine that can answer for
 * the strand's blocks was reachable yet; or overtaken by a release of the runtime it was
 * building on.
 *
 * `'awaiting-peer'` rather than "awaiting seed": the peer a launch waits for is a seed for a
 * joining storage replica, but for a client (`roles.strandCohortMember: false`) it is any
 * serving machine, which it may reach by a dial rather than through a seed.
 */
type StrandDatabaseBuild = 'built' | 'awaiting-peer' | 'released';

const timing = debug('sereus:cadre:timing');

/**
 * An sApp claim of a storage replica ({@link StrandInstanceManager.attachSApp}) that the retained
 * launch config carries and that has not been applied to the strand yet.
 */
interface UnappliedAttach {
  /** The claiming sApp's config, as the retained launch config holds it. */
  sAppConfig: SAppConfig;
  /** The instance's latency hint before the claim, for a fallback to the replica to put back. */
  latencyHint: LatencyHint;
}

/** One caller blocked in {@link StrandInstanceManager.whenWritable}. */
interface WritableWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
}

/**
 * Whether a tracked instance is launched but the database is still withheld from the app: the
 * runtime is up (`libp2pNode` set) while `database` is unset. All three
 * {@link StrandSyncPhase}s read as this, and the predicate deliberately does not tell them
 * apart — in every one of them the app holds no handle and a
 * {@link StrandInstanceManager.whenWritable} waiter is still waiting, which is the only question
 * this predicate answers. WHICH of the three a strand is in, because the remedies differ, is
 * {@link StrandInstanceManager.syncPhase}.
 *
 * It is the state regardless of what `status` says — the hibernation manager's idle timer
 * can flip a long-withheld joiner to `'idle'` without changing it.
 *
 * NOTE: `status` is therefore not the source of truth for "gated": a joiner that reaches
 * nobody for `idleTimeout` (5 min at the interactive hint) reads `'idle'`, then
 * `'hibernating'`, while still holding no database. Harmless today — every decision the
 * runtime makes goes through this predicate, {@link StrandInstanceManager.publishToApp}
 * announces on the idle-flipped instance exactly as on a `'syncing'` one, and an app that
 * shows "waiting for the other member" on `'syncing'` merely sees "idle" instead after
 * five minutes. If an app ever needs the gated LABEL to survive the idle flip, make the
 * hibernation manager's idle transition preserve `'syncing'` rather than adding a flag.
 */
export function isAwaitingFirstSync(instance: StrandInstance): boolean {
  return instance.libp2pNode !== undefined && instance.database === undefined;
}

/**
 * Why the party has no seat in `instance`'s strand, when the membership loop has decided it has
 * none ({@link StrandInstance.seat}): the strand is readable and every write to it is refused.
 * `undefined` for a seated strand and for every strand where no seat is ever decided — an open
 * strand, a founder, a launch the loop is not armed for — which is the overwhelmingly common
 * case and the one that must stay writable.
 */
export function unobtainableSeatReason(instance: StrandInstance): StrandSeatUnobtainableReason | undefined {
  return instance.seat?.outcome === 'unobtainable' ? instance.seat.reason : undefined;
}

/**
 * Whether `instance` holds a database the app can read with no seat to write with — the one
 * state in which {@link StrandInstanceManager.whenWritable} rejects AT ONCE instead of
 * resolving, so a caller that wants a writable strand must still go through it even though
 * {@link isAwaitingFirstSync} answers false once the database goes out.
 *
 * A HIBERNATING instance is excluded by the database test, and that is the point of the
 * function: it carries the seat its last run established ({@link StrandInstance.seat}) but holds
 * no database, so a writable wait on one would sit out the whole first-sync budget and then
 * report a sync timeout for a strand nothing is syncing. A hibernating strand is returned as it
 * always was; a wake rebuilds the loop, which decides the seat afresh.
 */
export function publishedWithoutSeat(instance: StrandInstance): boolean {
  return instance.database !== undefined && unobtainableSeatReason(instance) !== undefined;
}

/** A seat as a log line names it. */
function describeSeat(seat: StrandSeat): string {
  return seat.outcome === 'seated' ? 'seated' : `unseated (${seat.reason})`;
}

/**
 * Whether a seat decision on a database the app ALREADY holds is worth announcing through
 * {@link StartStrandConfig.onWritable}. The loop reports once per pass and an idle pass re-arms
 * on the flat poll interval, so the same answer arrives every interval for as long as the strand
 * runs: only a CHANGE of outcome or reason is news.
 *
 * A FIRST `'seated'` is not news either. The strand was reported writable when its database was
 * published, and `strand:writable` is defined as the follow-up to a launch that was gated, never
 * a second announcement of a strand the app is already writing to. What is news is a seat that
 * turns obtainable after an `'unobtainable'` report — a manager admitted the party's key by hand,
 * or a sibling redeemed under the pending key — because the app was told it could not write and
 * now it can.
 *
 * NOTE: a reason can be REPLACED by a vaguer one a poll interval later, which counts as news and
 * sends a second event. A dropped dead invitation reports `'invitation-dead'`, and the next pass,
 * finding no member row and nothing staged, reports `'not-admitted'`; a seal met under a pending
 * key reports `'strand-sealed'` and then `'needs-another-party'`, whose remedy (ask the host to
 * invite again) a sealed strand cannot grant. Each report is the loop's honest current answer, so
 * the first event an app receives is the diagnostic one and `instance.seat` holds the latest, not
 * the most specific. If an app ever needs the specific reason to persist, keep the first
 * `'unobtainable'` reason of a run beside the current one rather than making the loop re-derive it.
 */
function seatReportIsNews(previous: StrandSeat | undefined, seat: StrandSeat): boolean {
  if (previous?.outcome === seat.outcome && previous.reason === seat.reason) return false;
  return seat.outcome === 'unobtainable' || previous?.outcome === 'unobtainable';
}

/**
 * The status a LIVE instance (runtime rebuilt or woken) should report: `'active'` once its
 * database is handed to the app, `'syncing'` while it is withheld — by the first-sync gate, or
 * for this party's seat ({@link isAwaitingFirstSync}). Every site that would otherwise write
 * `'active'` after a build or a wake goes through this, so a joiner whose database the app does
 * not hold never reads as writable.
 */
export function liveStrandStatus(instance: StrandInstance): 'active' | 'syncing' {
  return instance.database ? 'active' : 'syncing';
}

/**
 * Whether a launch arms the closed-strand membership reconciler
 * (`strand-membership-reconciler.ts`): a closed strand carrying the party's own membership key,
 * with the loop enabled. Factored out because the publish hold below is the same gate plus one
 * term, and the two must not drift — a hold nothing can release would withhold a database for
 * good.
 *
 * A type predicate, so the caller that builds the loop reads the key off the narrowed config
 * rather than re-asserting it.
 */
function armsMembershipReconciler(
  config: StartStrandConfig
): config is StartStrandConfig & { partyMemberPrivateKey: string } {
  return config.strandRow.Type === 'c'
    && config.partyMemberPrivateKey !== undefined
    && config.membershipReconciliation?.enabled !== false;
}

/**
 * Whether this launch's database must be withheld from the app until the membership loop has
 * decided the party's seat: the loop is armed AND a formation invitation is still staged, so
 * this machine's own redemption is outstanding. See
 * {@link StrandInstanceManager.membershipPublishHolds} for what the hold is and why.
 *
 * Synchronous and narrow, because `publishDatabase` must stay synchronous: it asks the retained
 * launch config, never the reconciler, since a launch that is never gated publishes before the
 * reconciler is constructed.
 */
function holdsPublishForMembership(config: StartStrandConfig): boolean {
  return armsMembershipReconciler(config) && config.pendingMembershipInvite?.get() !== undefined;
}

/**
 * The keys this launch can prove a claim on the strand with, for the admission presenter
 * (`strand-admission-protocol.ts`): the party's own membership key, a staged formation
 * invitation, or both.
 *
 * Both are offered rather than one guessed, because the two cover different halves of the same
 * sequence: a joining party's own key has no `Strand.Member` row anywhere yet, and once the join
 * is finished the invitation is spent.
 *
 * A staged invitation comes FIRST, and the presenter stops at the first proof a peer grants. An
 * invitation is staged only while a join is outstanding, and during a join the membership-key
 * proof is CERTAIN to be refused — so ordering by which proof can actually place beats ordering
 * by which party shape is more common. A seated party holding a stale staged invitation pays one
 * extra attempt, which only happens between a join landing and its invitation being dropped.
 */
function admissionProvingKeys(config: StartStrandConfig): readonly Ed25519KeyPair[] {
  const keys: Ed25519KeyPair[] = [];
  const invite = config.pendingMembershipInvite?.get();
  if (invite) {
    keys.push({ privateKeyB64: invite.invitePrivateKey, publicKeyB64: invite.inviteKey });
  }
  if (config.partyMemberPrivateKey !== undefined) {
    keys.push(strandMemberKeyPair(config.partyMemberPrivateKey));
  }
  return keys;
}

/** The answer when no tracker of the party's machines is built for a strand. */
const EMPTY_PEER_IDS: ReadonlySet<string> = new Set();

/**
 * The `isNetworkMember` predicate one strand's libp2p node is built with, or `undefined` when
 * neither exclusion applies — which is what leaves an open strand with no predicate, and so
 * with Optimystic's own "any peer that advertises the protocols" classification.
 *
 * Two exclusions, ANDed, each absent independently:
 *
 *  - **No claim on a closed strand** ({@link StrandRevocationEnforcer.isAdmitted}). This is the
 *    same verdict the per-stream gate answers with, and it belongs here for a reason the gate
 *    cannot cover: a cohort replica is data this node PUSHES to a peer it chose, so a gate that
 *    only refuses what a peer ASKS for would still place the strand's blocks on a stranger.
 *  - **A machine removed from this party** ({@link StrandPartyMachines.removed}), for the
 *    offline queue. Independent of the first: a removed sibling may still hold a live binding
 *    this machine has not caught up on, and the party's own record of the removal is the
 *    earlier evidence.
 *
 * Synchronous, reading both sources live on every classification, per the predicate's contract
 * (it runs inside each cohort assembly's per-peer loop). Self needs no special case: the gate
 * Optimystic wraps this in always admits this node's own peer id.
 *
 * NOTE: live reading means a peer admitted only by an admission GRANT leaves this node's cohorts
 * when that grant lapses, so block placement can move under a joiner whose durable binding has
 * not arrived here yet. What renews the grant is an offer, and after the peer's join is done
 * (the `onDone` wiring below) an offer is prompted only by a connection that is new or replaced
 * — so a grant that lapses under a connection which has stayed up is NOT renewed, and the peer
 * is cut rather than renewed until something reconnects it. Accepted, and unchanged by
 * `a-woken-closed-strand-machine-refuses-on-evidence-it-does-not-have`: the binding beats the
 * grant's 30 minutes on a strand no wider than its cluster size, and above that size
 * `debt-replication-proof-above-cohort-size` is the ticket and "a bound peer refused on a
 * connection old enough for its grant to have lapsed" is the condition to revisit on.
 *
 * NOTE: excluding an unclaimed peer from this node's cohorts is also what makes a refusal
 * self-sustaining — this node cannot read from the one machine holding the binding it is
 * missing, so no re-read of the membership rows can clear it and only a presented proof can
 * (`a-woken-closed-strand-machine-refuses-on-evidence-it-does-not-have`). Deliberate: a cohort
 * replica is data this node PUSHES, and placing the strand's blocks on a peer it holds no
 * evidence for is the thing the allowlist exists to stop.
 */
function strandNetworkMember(
  revocationEnforcer: Pick<StrandRevocationEnforcer, 'isAdmitted'> | undefined,
  partyMachines: StrandPartyMachines | undefined
): ((peerId: string) => boolean) | undefined {
  if (!revocationEnforcer && !partyMachines) {
    return undefined;
  }
  return (peerId: string): boolean =>
    (!revocationEnforcer || revocationEnforcer.isAdmitted(peerId))
    && (!partyMachines || !partyMachines.removed().has(peerId));
}

/**
 * Configuration for starting a strand instance
 */
export interface StartStrandConfig {
  strandRow: StrandRow;
  /**
   * sApp configuration provided by the hosting application. Absent for a **storage
   * replica** — a strand this node stores and serves without the app installed
   * (`CadreNodeConfig.hostUnclaimedStrands`): no schema signature check, no `App`
   * schema, no `sAppInfo` on the instance, and the default latency hint. A replica is
   * always a joiner; `StrandDatabase` refuses to found one. An app that later claims the
   * strand upgrades the running replica in place ({@link StrandInstanceManager.attachSApp}).
   */
  sAppConfig?: SAppConfig;
  storage?: StorageConfig;
  network?: NetworkConfig;
  /**
   * What this node does, resolved once by the owning {@link CadreNode} (`node-roles.ts`).
   * Retained with the launch config, so a strand woken from hibernation is rebuilt with the
   * same roles. Read here for the FRET tier, Ring Zulu, the relay-server default, the
   * cohort-topic host profile, the blob hold policy, and — `strandCohortMember` — whether the
   * strand node stores the strand's blocks or is built as a client that reads and writes
   * through the machines that do (`buildStrandRuntime`; `startStrand` resolves no store for a
   * client).
   */
  roles: NodeRoles;
  defaultLatencyHint: LatencyHint;
  privateKey?: PrivateKey;
  /**
   * Cohort-derived discovery seed (multiaddr strings). Defaults to [] when omitted.
   *
   * Expected to carry no WebRTC address for a machine that has another — the caller filters it
   * (`CadreNode.resolveCohortSeed`). This list becomes the libp2p node's `bootstrapNodes`, whose
   * once-per-start dial is by peer id and therefore sorted by libp2p, which puts a
   * `/p2p-circuit/webrtc` address first; a dial queued on one holds every other dial of that
   * machine behind it for the 23 s ICE takes to fail (`peer-dial.ts` → `withoutWebrtcAddrs`).
   */
  bootstrapNodes?: string[];
  /**
   * Require a valid author signature on the sApp schema before bring-up.
   * Defaults to true (fail closed) when omitted; set false only for dev/test
   * with unsigned demo schemas. Mirrors {@link CadreNodeConfig.requireSignedSchemas}.
   */
  requireSignedSchemas?: boolean;
  /**
   * Whether this node founds the strand (vs. joins it). Forwarded to the
   * StrandDatabase so the founder bootstrap (Header, founding Member/Manager)
   * runs once at bring-up. Joiners leave this unset and write nothing. Callers
   * resolve it BEFORE calling `startStrand` (`CadreNode.launchStrand` derives it
   * from the row's `FounderPeerId` when no explicit flag is given — see
   * {@link StrandConfig.founder}); a founder request that arrives while the
   * instance is already tracked goes through {@link StrandInstanceManager.foundExistingStrand},
   * never through a repeat `startStrand`.
   */
  founder?: boolean;
  /**
   * THIS party's own strand membership private key (base64 protobuf) for a closed
   * strand — the identity the founder bootstrap derives `Member.Key` /
   * `Manager.MemberKey` from. Resolved by the caller (`CadreNode.launchStrand`: an
   * explicit attach-time key, else the control-layer `StrandPartyKey` row, healed by
   * mint-on-launch for the founding machine) and retained with the launch config, so a
   * hibernation wake rebuilds under the same identity. Deliberately NOT the strand
   * row's shared `MemberPrivateKey` (see `StrandDatabaseConfig.partyMemberPrivateKey`).
   * Absent for open strands, and for joiners with no persisted party key.
   */
  partyMemberPrivateKey?: string;
  /**
   * Number of nodes Optimystic is told this strand's replication cluster should
   * have. Same rule as {@link CadreNodeConfig.strandClusterSize}, which CadreNode
   * forwards here: every node on the strand should use the same value, and it is
   * frozen when the strand's libp2p node is created. Defaults to
   * `DEFAULT_STRAND_CLUSTER_SIZE` (4); values below `MIN_CLUSTER_SIZE` (2) are
   * rejected by `resolveStrandClusterSize`. Strand-only — the
   * control network's breadth is the fixed `CONTROL_REPLICATION_BREADTH`.
   */
  clusterSize?: number;
  /**
   * Machines that SERVE THIS STRAND (this node included), for the strand node's
   * block-repair corroboration yardstick — see `resolveRepairYardstick`. It must be
   * an authenticated per-strand count: the machines that actually run a node for this
   * strand, not the machines that exist.
   *
   * **The party's enrolled-machine count is NOT this number and must never be passed
   * here.** A strand launches only on machines whose embedding app registered its sApp
   * config (`CadreNode.addStrand`), so a closed strand shared by two machines of a
   * three-machine party is served by two. Passing three over-declares, and
   * over-declaring is the unsafe direction: at a declaration of 3 or more Optimystic
   * pins the repair corroboration floor at two corroborating peers, which a cohort
   * that can only ever field one peer can never reach — so the strand can never repair
   * a block (`cluster-fetch:no-quorum`, surfacing as reads failing with `Missing
   * block`). That regression is why this field was renamed off "enrolledMachines":
   * `bug-strand-yardstick-counts-party-machines`.
   *
   * **Nothing feeds it in production today.** No authenticated per-strand serving count
   * exists yet, so `CadreNode` passes nothing and the strand node runs the frozen
   * `STRAND_CLUSTER_POLICY` — declaring no yardstick, which leaves the known,
   * upstream-tracked single-voter exposure
   * (`backlog/debt-read-repair-single-voter-corroboration`). Building the count is
   * `backlog/feat-strand-yardstick-from-serving-machines`; this field and its
   * threading are the seam it plugs into.
   *
   * Volatile when a source does exist: re-resolve it on every resume beside the cohort
   * seed, since machines join and leave a strand while it hibernates. Omitting it means
   * "this node does not know", which declares nothing.
   */
  servingMachines?: number;
  /**
   * Tuning for the strand peer-join block catch-up ({@link PeerJoinBackfill}),
   * forwarded from {@link CadreNodeConfig.strandBackfill}. When the strand's
   * libp2p node connects (or reconnects) to a peer, every block in the strand's
   * own raw store that the peer is not known to hold is pushed to it. Runs only on strands
   * with per-strand storage; `{ enabled: false }` restores the pre-existing
   * no-backfill behaviour.
   */
  backfill?: PeerJoinBackfillConfig;
  /**
   * Whether this strand's libp2p node is built with Optimystic's change notifications,
   * forwarded from {@link CadreNodeConfig.strandReactivity} and resolved per strand by
   * `strandCohortTopicOption`. Retained with the launch config, so a hibernation wake
   * rebuilds the node with the same setting.
   */
  reactivity?: StrandReactivityConfig;
  /**
   * Tuning for the CLOSED-strand revoked-peer gate
   * ({@link StrandRevocationEnforcer}), forwarded from
   * {@link CadreNodeConfig.strandRevocationEnforcement}. Armed only for
   * `strandRow.Type === 'c'` (an open strand has no membership rows to derive a
   * deny set from); `{ enabled: false }` restores the pre-existing behaviour
   * (a removed party's peers keep being served).
   */
  revocationEnforcement?: StrandRevocationEnforcementConfig;

  /**
   * The staged formation membership invitation for THIS strand — the seam the
   * bring-up membership reconciler (`strand-membership-reconciler.ts`) reads to
   * redeem the party's `Strand.Member` seat, and clears once the invitation is
   * spent, burned, or dead. `CadreNode.launchStrand` wires it over its in-memory
   * `pendingMembershipInvites` map; read lazily per pass, so a re-formation that
   * replaces the entry between passes is picked up. Only consulted for closed
   * strands launched with a {@link partyMemberPrivateKey}; harmless otherwise.
   */
  pendingMembershipInvite?: PendingMembershipInviteSource;

  /**
   * Tuning for the CLOSED-strand membership reconciler, forwarded from
   * {@link CadreNodeConfig.strandMembershipReconciliation}. Armed only for
   * closed strands launched with a {@link partyMemberPrivateKey};
   * `{ enabled: false }` disarms the loop (test fixtures that hand-drive the
   * membership writers). Its `pollIntervalMs` is the reconciler's IDLE cadence
   * and the cap of its unfinished-join retry ladder, not a flat retry interval;
   * default `DEFAULT_MEMBERSHIP_RECONCILE_INTERVAL_MS`.
   */
  membershipReconciliation?: StrandMembershipReconciliationConfig;

  /**
   * The party's machines in THIS strand, as the control database records them
   * (`strand-party-peers.ts`): `CadreNode.launchStrand` wires it for every strand, open or
   * closed, party key or not. Bring-up publishes this machine's own `StrandPeer` row through it
   * in the background, once the strand's libp2p node exists (launch and hibernation resume
   * alike, since the row is this machine's statement of a peer id that is the same across
   * both). On a closed strand the membership reconciler reads the party's other machines
   * through it to bind them (`strand-membership-reconciler.ts` → "Binding the party's other
   * machines"); on a node offering offline mode ({@link offline}) the queue's gate reads them
   * as the machines a queued transaction waits for (`strand-party-machines.ts`). An open
   * strand's row serves only that wait. Retained with the launch config.
   */
  partyPeers?: PartyStrandPeerSource;

  /**
   * Called when the membership reconciler finds the party's PENDING membership key seated as a
   * `Strand.Member` in this strand (`strand-membership-reconciler.ts` → "Redeeming under the
   * pending key"): it redeemed the host's fresh invitation under that key, or another party's
   * manager admitted the key by hand. `CadreNode` wires it to its party key rotation driver,
   * which then finishes the move on an owner machine the key is sealed to
   * (`strand-party-key-rotation.ts`). Called on every pass that sees the seat until the control
   * record is swapped, so the receiver refuses cheaply when it cannot drive. Retained with the
   * launch config.
   */
  onPartyKeySeated?: (strandId: string) => void;

  /**
   * Called when a read of the party's machines finds one removed from the cadre in
   * {@link bootstrapNodes}, on a node tracking them ({@link offline} with {@link partyPeers}), and
   * once per such machine ({@link watchRemovedMachinesInSeed}). The node refuses that peer but
   * cannot drop it from its frozen seed, so its queue stays held until a new node is built from a
   * fresh seed: `CadreNode` quiesces and resumes the runtime. May be called during a build or a
   * rebuild, so the receiver serializes. Retained with the launch config.
   */
  onRemovedMachineInSeed?: (strandId: string) => void;

  /**
   * Called when THIS node's own peer id turns up in the strand's revoked set —
   * this node's party was removed from the closed strand, or left it. Fires once
   * per removal (re-armed if the party is re-admitted; a resume also rebuilds the
   * enforcer and may legitimately re-fire), and only for closed strands with the
   * gate armed. `CadreNode`
   * wires it to its `strand:revoked` event; nothing is stopped or torn down on
   * this node's behalf — what to do about it is the app's call.
   */
  onSelfRevoked?: (strandId: string) => void;

  /**
   * Called when a closed strand's per-stream gate refuses a peer that this party's OWN
   * control database names as a machine of the strand — a sibling whose binding has not
   * reached this machine, or one whose only binding is under a key the party has replaced.
   * It is the refusal an app must not report to its user as a network outage, which is
   * what every refusal otherwise looks like. `CadreNode` wires it to its
   * `strand:refusing-party-machine` event; nothing is retried or torn down on its
   * account.
   *
   * De-duplicated per (peer id, verdict) with a cool-off, so a sibling that keeps dialling
   * is reported once (`strand-refusal-report.ts`). Reported only on a node that tracks the
   * party's machines for this strand, which today means {@link offline} with
   * {@link partyPeers}. Retained with the launch config.
   */
  onPartyMachineRefused?: (refusal: StrandPartyMachineRefusalEvent) => void;

  /**
   * Called when one of the strand's other machines has refused this machine's admission
   * proof until its retry ladder ran out — this machine is not being admitted THERE, the
   * opposite direction to {@link onPartyMachineRefused}. Once per ladder, and the
   * presenter goes on retrying: `CadreNode` wires it to its `strand:admission-stalled`
   * event, and nothing is retried or torn down on its account. Only a closed strand with
   * enforcement armed presents a proof at all. Retained with the launch config.
   */
  onAdmissionStalled?: (stall: StrandAdmissionStalledEvent) => void;

  /**
   * Called when the membership reconciler reports a blocked re-join — this node holds a
   * staged membership invitation for the strand that its writes cannot redeem, which is
   * what a REMOVED party handed a fresh invitation hits (see "Reporting a blocked
   * re-join" in `strand-membership-reconciler.ts` for the two triggers, one of them a
   * suspicion rather than a verdict). At most once per re-arm of the loop — a further
   * invitation staged while the loop is still running does not reset the report — and
   * only for closed strands with a party key. `CadreNode` wires it to its `strand:rejoin-blocked`
   * event; nothing is stopped or torn down — a remaining manager admitting this party's
   * key directly is the remedy, and the loop finishes the join by itself once that lands.
   */
  onRejoinBlocked?: (strandId: string) => void;

  /**
   * Tuning for the JOINING machine's first-sync write gate (`strand-first-sync-gate.ts`),
   * forwarded from {@link CadreNodeConfig.strandFirstSync}: the probe backstop while a
   * non-founder launch is `'syncing'`, and the default budget {@link whenWritable} waits
   * before rejecting. Founders and machines that already hold the Header are never gated.
   */
  firstSync?: StrandFirstSyncConfig;

  /**
   * Called when a launch that came up `'syncing'` (see {@link firstSync}) becomes
   * writable: the strand's `Strand.Header` arrived from a peer — or a founder request
   * ran the bootstrap against the gated database — and `instance.database` is now set.
   * Never called for a launch that was writable when `startStrand`/`resumeStrand`
   * resolved. `CadreNode` wires it to its `strand:writable` event. Retained with the
   * launch config, so a hibernation resume that comes up gated announces too.
   *
   * `seat` is the party's seat in a CLOSED strand as the membership loop decided it
   * ({@link StrandInstance.seat}), and is what `CadreNode` branches on: a seated or undecided
   * strand is writable, an `'unobtainable'` one is readable with every write refused. Also
   * called, with no database changing hands, when a later pass turns an `'unobtainable'` seat
   * `'seated'` on a database the app already holds, since the strand becomes writable in the
   * app's eyes for the first time. Only a change of seat is announced that way
   * ({@link seatReportIsNews}): the loop re-reports its standing answer every poll interval.
   */
  onWritable?: (strandId: string, seat?: StrandSeat) => void;

  /**
   * Called on ENTRY to each wait a launch's database can be withheld in
   * ({@link StrandSyncPhase}), including the first — so a caller that did not wait for the
   * launch to become writable (`awaitFirstSync: false`) learns where it stands without polling
   * {@link StrandInstanceManager.syncPhase}. `CadreNode` wires it to its `strand:syncing` event.
   * Retained with the launch config, so a hibernation resume that comes up withheld reports too.
   *
   * Only a CHANGE is reported ({@link StrandInstanceManager.reportSyncPhase}): a deferred build
   * that retries every 5 s for an hour reports `'awaiting-member'` once, not seven hundred times.
   * The stream ends at {@link onWritable} — which `CadreNode` reports as `strand:writable` or
   * `strand:seat-unobtainable` — and begins again if a hibernation wake's rebuild is withheld.
   *
   * Called INSIDE a database build or a publish, so keep handlers short and do not re-enter the
   * manager from one.
   */
  onSyncPhase?: (strandId: string, phase: StrandSyncPhase) => void;

  /**
   * Called synchronously inside every commit on the strand's database that wrote something,
   * with who holds it — the app's commits and cadre-core's own membership writes alike.
   * `CadreNode` wires it to its `strand:commit-durability` event. Retained with the launch
   * config and passed to every database built for the launch, so a hibernation wake's rebuilt
   * database reports too. A throw is logged and does not affect the commit.
   */
  onCommitDurability?: (commit: StrandCommitDurability) => void;

  /**
   * Called when a commit reported `followed` below full replication becomes held by every member
   * of its cohort, while the database that made it is still open. `CadreNode` wires it to its
   * `strand:commit-held` event. Retained and isolated like {@link onCommitDurability}.
   */
  onCommitHeld?: (event: StrandCommitHeld) => void;

  /**
   * Called after each founder bootstrap that completed on one of the launch's databases
   * (`StrandDatabaseConfig.onFounderBootstrapped`), and waited for. Not called for a runtime that
   * was stopped meanwhile. Must not reject.
   */
  onFounderBootstrapped?: (strandId: string) => Promise<void>;

  /**
   * Called each time every member of a block's cohort has come to hold it, for blocks this machine
   * committed to fewer. Which members those are is not said. Never called on a client, which records
   * no missing copies.
   */
  onBlocksArrived?: (strandId: string) => void;

  /**
   * Called when data this machine did not write lands on this strand — one coalesced report per
   * window of storage change events (`strand-activity-detector.ts`). `CadreNode` wires it to its
   * `strand:activity-detected` event and to the push fan-out, which is how a node given push
   * credentials wakes the party's sleeping phones with no code from the embedder. Absent, or a
   * strand node with no storage of its own (a client), and no detector is built at all. Retained
   * and isolated like {@link onCommitDurability}, so a hibernation resume reports too.
   */
  onActivityDetected?: (detected: StrandActivityDetected) => void;

  /**
   * Offline mode for this strand (docs/strands/writes.md → "Offline mode"), forwarded from
   * `CadreNodeConfig.strandOffline`, with where each database built for the launch reports its
   * queue (`CadreNode` emits them as events). Absent: no database gets an offline queue. The mode
   * itself is the manager's, per strand ({@link StrandInstanceManager.setOfflineMode}).
   */
  offline?: StrandOfflineConfig & StrandOfflineListeners;

  /**
   * Where each database built for the launch reports an `App` schema apply it held back, and a
   * higher App schema version another member recorded (`CadreNode` emits the first as events and
   * stops the strand on the second). Retained and isolated like {@link onCommitDurability}.
   */
  appSchema?: StrandAppSchemaListeners;

  /**
   * Re-announce this strand's delegate peer id (`delegatePeerId` — the strand
   * node's own transport peer id) to ONE relay (`relayAddr`, a direct dial addr
   * with a trailing `/p2p/<relayPeerId>`), unthrottled. Awaited before every
   * relay-reservation RE-drive of that relay — never before the first attempt,
   * which the launch/resume seed pass has already announced for.
   *
   * Why: a party control node running the relay server admits the strand node on
   * an in-memory delegate grant that a relay restart drops, so a re-drive that did
   * not re-announce first would be denied at the relay's gate. `CadreNode` wires
   * its own control-mesh announce here; a throw or rejection is logged by the
   * supervisor and the re-drive still runs. Retained with the launch config, so a
   * hibernation wake's rebuilt supervisors carry it too.
   */
  announceDelegateToRelay?: (strandId: string, relayAddr: string, delegatePeerId: string) => Promise<void>;

  /**
   * The node-local strand network state (`strand-network-state.ts`): this strand's
   * slice of it is handed to db-p2p as `persistence`, so the strand node saves its
   * FRET routing table (with each peer's signed address record) on every connection
   * and re-imports it when it is next built. Absent ⇒ nothing is saved and the node
   * starts with an empty table. `CadreNode` passes its store. Retained with the launch
   * config, so a hibernation wake rebuilds the node over the same state.
   */
  networkState?: StrandNetworkStateStore;

  /**
   * The node-local strand listen ports (`strand-listen-port-store.ts`): the direct ports
   * this strand's node last bound, asked for again when it is next built so every address
   * another party holds for it keeps naming the place it is at. Absent ⇒ nothing is
   * remembered and each build takes whatever port the operating system hands it.
   * `CadreNode` passes its store. Retained with the launch config, so a hibernation wake
   * rebinds the port the quiesced node had.
   */
  listenPorts?: StrandListenPortStore;
}

/**
 * Volatile inputs re-resolved when resuming a quiesced strand — the ones that can
 * have moved since it last ran, and that the rebuilt libp2p node freezes again. Each
 * one omitted keeps the value the retained launch config already holds, so a resume
 * that passes nothing rebuilds the strand exactly as it last ran.
 */
export interface ResumeStrandOverrides {
  /**
   * Freshly-resolved cohort discovery seed (multiaddr strings). Grows as peers are
   * learned since the strand first launched. Same WebRTC expectation as
   * {@link StartStrandConfig.bootstrapNodes}.
   */
  bootstrapNodes?: string[];
  /**
   * Freshly-read count of the machines serving this strand, for the repair yardstick
   * (see {@link StartStrandConfig.servingMachines} — including why the party's
   * enrolled-machine count is not it). Moves whenever a machine starts or stops
   * serving the strand, which a hibernating strand does not otherwise notice. Nothing
   * passes it today. Omitting it here does NOT mean "unknown" the way omitting it from
   * {@link StartStrandConfig} does — it retains the last value; see `resumeStrand`.
   */
  servingMachines?: number;
  /**
   * The party's membership key for a closed strand as the control record names it now
   * (`StrandPartyKey.PrivateKey`), re-read by `CadreNode.resumeStrandRuntime` because a party
   * key rotation can finish while the strand hibernates. Omitted, the retained key stands.
   */
  partyMemberPrivateKey?: string;
}

/** A {@link StrandInstanceManager.resumeStrand} or {@link StrandInstanceManager.quiesceStrand} of one strand. */
type RuntimeTransition =
  | { kind: 'resume'; operation: Promise<StrandInstance> }
  | { kind: 'quiesce'; operation: Promise<void> };

/**
 * A first {@link StrandInstanceManager.startStrand} of one strand still in flight — see
 * `launches`. The config travels with the promise because a caller joining the launch has no
 * other record of what founder-ness the launch in flight is running under.
 */
interface StrandLaunch {
  readonly instance: Promise<StrandInstance>;
  readonly config: StartStrandConfig;
}

/**
 * Open one strand's storage and lease a read cache over its blocks.
 *
 * Called only from {@link StrandInstanceManager.startStrand}, which owns the result for the
 * instance's lifetime — see `strandStorages` — and which has already asserted the id is usable
 * as a scope key. Do not move that assertion here: the id also becomes a libp2p protocol prefix,
 * on a launch with no storage configured too, so it must be checked before anything else runs.
 *
 * Called ONCE per strand launch — `startStrand` keeps the result for the instance's lifetime —
 * so the lease, and with it the warm cache, survives every runtime rebuild the instance goes
 * through.
 *
 * @param storage - The node's storage configuration, or undefined when none was configured
 * @param strandId - The strand whose scope to open
 * @returns The storage to build the node with and this strand's cache lease, or undefined
 */
async function resolveStrandStorage(
  storage: StorageConfig | undefined,
  strandId: string
): Promise<CachedNodeStorage | undefined> {
  if (!storage) {
    return undefined;
  }
  return cachedNodeStorage(await storage.open(strandId), strandId);
}

/**
 * Verify an sApp's schema signature (fail-closed unless `requireSignedSchemas` is
 * false) and project the config onto the instance's `sAppInfo`.
 */
function verifiedSAppInfo(strandId: string, sAppConfig: SAppConfig, requireSignedSchemas: boolean | undefined): SAppInfo {
  assertSchemaSignature(sAppConfig, { requireSignature: requireSignedSchemas ?? true });
  log('Strand %s sApp schema signature verified (author: %s)', strandId, sAppConfig.id);
  return {
    id: sAppConfig.id,
    version: sAppConfig.version,
    schemaVersion: sAppConfig.schemaVersion,
    schema: sAppConfig.schema,
    signature: sAppConfig.signature
  };
}

/** Log wording for what a launch runs: the sApp and its version, or a storage replica. */
function describeSApp(sAppConfig: SAppConfig | undefined): string {
  return sAppConfig ? `sApp: ${sAppConfig.id} v${sAppConfig.version}` : 'storage replica';
}

/**
 * Manages individual strand instances - creates and destroys isolated libp2p nodes
 * for each strand the cadre participates in.
 */
export class StrandInstanceManager {
  private instances: Map<string, StrandInstance> = new Map();
  /**
   * Retained launch config per strand, captured in `startStrand` and cleared in
   * `stopStrand`. `resumeStrand` reuses it to rebuild a quiesced strand's runtime
   * without the caller re-threading storage/network/node-class/key/sApp config.
   */
  private launchConfigs: Map<string, StartStrandConfig> = new Map();
  /**
   * The per-strand peer-join block catch-up, keyed by strand id. Private (not on
   * the public {@link StrandInstance}) because it is runtime plumbing with the
   * same lifetime as the strand's libp2p node: created in `buildStrandRuntime`,
   * stopped and dropped in `releaseRuntime` — so quiesce → resume rebuilds it
   * with a fresh caught-up-peer memo, which is intended (a resumed node may have
   * missed writes).
   */
  private backfills: Map<string, PeerJoinBackfill> = new Map();
  /**
   * The per-strand arrival detector (`strand-activity-detector.ts`), keyed by strand id: reports
   * that data this machine did not write landed on a strand it stores, which is what lets a node
   * holding push credentials wake the party's phones on its own. Same lifecycle rationale as
   * {@link backfills} — created in `buildStrandRuntime`, disarmed and dropped in
   * `releaseRuntime`, so a hibernating strand leaves no listener on a stopped node and a resume
   * builds a fresh one. ARMED later than it is created, at stage 1 of {@link publishDatabase}:
   * see that method and the module comment.
   */
  private activityDetectors: Map<string, StrandActivityDetector> = new Map();
  /**
   * The per-runtime in-flight write marker (`strand-local-write.ts`), keyed by strand id: how many
   * writes THIS runtime is making through its own database right now, which is what tells its
   * {@link activityDetectors} entry an arrival apart from a membership write of its own. One
   * marker per runtime rather than one per strand id, so two nodes holding the same strand in one
   * process — every integration scenario — do not mask each other's arrivals. Created in
   * `buildStrandRuntime` before the database phase, handed to that phase's database and to the
   * detector, and dropped in {@link releaseRuntime} with them.
   */
  private localWrites: Map<string, StrandLocalWrites> = new Map();
  /**
   * The per-strand revoked-peer enforcer (closed strands only), keyed by strand
   * id. Same lifecycle rationale as {@link backfills}: created in
   * `buildStrandRuntime`, started in {@link startDatabaseBackedLoops}, stopped and dropped
   * in `releaseRuntime`, so quiesce → resume rebuilds it with a fresh (initially
   * empty, fail-open) snapshot.
   */
  private revocationEnforcers: Map<string, StrandRevocationEnforcer> = new Map();
  /**
   * The per-strand inbound admission-proof handler (closed strands only), keyed by strand id.
   * Registered on the strand's libp2p node in `buildStrandRuntime` as soon as the node exists,
   * unregistered and dropped in `releaseRuntime` — so a quiesce → resume registers it on the
   * new node rather than leaving a handler against a transport that is gone.
   */
  private admissionServices: Map<string, StrandAdmissionService> = new Map();
  /**
   * The per-strand admission-proof presenter (closed strands holding a provable key), keyed by
   * strand id. Started in `buildStrandRuntime` right after the node and BEFORE the database
   * phase, stopped by the membership reconciler's done latch or by `releaseRuntime` — so a
   * resume re-presents from scratch, which it must: the grants it earned were cleared with the
   * enforcer that held them.
   */
  private admissionPresenters: Map<string, StrandAdmissionPresenter> = new Map();
  /**
   * The per-strand membership reconciler (closed strands launched with a party
   * key only), keyed by strand id. Same lifecycle rationale as {@link backfills}:
   * created in `buildStrandRuntime`, stopped and dropped in `releaseRuntime`, so
   * quiesce → resume rebuilds it and re-runs the idempotent join ladder (redeem a
   * staged invitation, write this machine's own `MemberPeer` binding) from scratch.
   */
  private membershipReconcilers: Map<string, StrandMembershipReconciler> = new Map();
  /**
   * The per-strand first-sync gate (`strand-first-sync-gate.ts`), keyed by strand id:
   * holds a launch's `StrandDatabase` while it is NOT yet published on the instance.
   * Present from the moment the database object exists in `buildStrandRuntime` until
   * {@link publishDatabase} retires the gate — so it doubles as the rollback handle
   * for a failed `initialize()` — and, for a joiner that holds no `Strand.Header` yet,
   * for as long as the launch stays `'syncing'`. Same lifecycle as {@link backfills}:
   * stopped (its database closed) and dropped in `releaseRuntime`, so a quiesce →
   * resume rebuild re-probes over the same store. An entry, a
   * {@link membershipPublishHolds} entry and `instance.database` are mutually exclusive.
   */
  private firstSyncGates: Map<string, StrandFirstSyncGate> = new Map();
  /**
   * The database of a launch that is synced but NOT yet handed to the app, because the
   * membership reconciler has not decided the party's seat ({@link holdsPublishForMembership}),
   * keyed by strand id. Present from stage 1 of {@link publishDatabase} until stage 2
   * ({@link publishToApp}), which the loop's own `onMembershipDecided` report, wired in
   * {@link armMembershipReconciler}, is what reaches through {@link recordSeatDecision}. Either
   * decision releases it: an unobtainable seat makes the strand readable rather than writable,
   * which the app is told ({@link StrandInstance.seat}) instead of being made to wait for an
   * answer that will not change.
   *
   * Why the hold exists: the loop's redemption of a joiner's staged invitation and the app's
   * first transaction compete for the strand's one serialized `Database`, and an app
   * transaction open at that moment refuses the redemption outright (the reconciler's writes
   * pass `joinOpenTransaction: false`). Withholding the database means the app holds no handle
   * to compete with, so `addStrand` resolving means the party's SEAT is in place rather than
   * outstanding (docs/strands/first-sync.md). The machine bindings that follow the seat are
   * not covered: the loop reports its decision as soon as the seat is decided and writes them
   * with the app already writing, because an admission proof signed by the seated key carries
   * the machine until they replicate (docs/strands/admission.md → "Who the strand's machines
   * will talk to").
   *
   * An entry, `instance.database` and a {@link firstSyncGates} entry are mutually exclusive:
   * stage 1 moves the handle from the gate to here, stage 2 from here to the instance. Every
   * INTERNAL reader of the live database therefore has to see this map too ({@link liveDatabase},
   * the enforcer's closure in `buildStrandRuntime`, the reconciler's `getDatabase` dep), and
   * {@link releaseRuntime} closes a held database as it does a gated or a published one.
   */
  private membershipPublishHolds: Map<string, StrandDatabase> = new Map();
  /**
   * Callers blocked in {@link whenWritable}, keyed by strand id. Resolved by
   * {@link publishToApp}, rejected by {@link stopStrand}; each waiter also carries
   * its own timeout. Deliberately NOT cleared by `releaseRuntime`: a waiter outlives a
   * quiesce → resume cycle, since the rebuild is what may finally publish the database.
   */
  private writableWaiters: Map<string, Set<WritableWaiter>> = new Map();
  /**
   * The per-strand relay-reservation supervisors — ONE PER CONFIGURED RELAY, each
   * over the node's own bare `/p2p-circuit` listener for that relay
   * (`strand-network-config.ts`) — keyed by strand id. Same lifecycle rationale as
   * {@link backfills}: started in `buildStrandRuntime` right after the libp2p node
   * exists, stopped FIRST and dropped in `releaseRuntime` (before the database
   * closes and the node stops, so no re-drive dials a node being torn down), so
   * quiesce → resume rebuilds them over the new node. What makes a strand node's
   * lost relay slot come back on its own — the control node has the same loop in
   * `CadreNode.reserveRelays`.
   */
  private relaySupervisors: Map<string, RelayReservationSupervisor[]> = new Map();
  /**
   * The per-strand redial of the strand's other members (`strand-peer-redial.ts`), keyed by
   * strand id. Same lifecycle as {@link relaySupervisors}: started in `buildStrandRuntime` once
   * the libp2p node exists, stopped first in `releaseRuntime`, so a hibernating strand dials
   * nobody and a resume redials over the new node.
   */
  private peerRedials: Map<string, StrandPeerRedial> = new Map();
  /**
   * The per-strand background WebRTC upgrade of relayed connections (`webrtc-upgrade.ts`), keyed
   * by strand id. Same lifecycle as {@link peerRedials}: started in `buildStrandRuntime` once
   * the libp2p node exists, stopped first in `releaseRuntime`, so a hibernating strand dials no
   * upgrade and a resume judges the new node's connections with no backoff carried over.
   */
  private webrtcUpgrades: Map<string, WebrtcUpgradeService> = new Map();
  /**
   * The party's other machines known to hold each strand (`strand-party-machines.ts`), keyed
   * by strand id, on a node offering offline mode for a launch with a party-machine seam. Same
   * lifecycle as {@link peerRedials}: built in `buildStrandRuntime` before the libp2p node (the
   * node's redial loop, the database's offline gate and its commit record read it), stopped and dropped in
   * `releaseRuntime`, so a resume reads the control database afresh. Refreshed by
   * {@link notifyPartyPeersChanged}.
   */
  private partyMachines: Map<string, StrandPartyMachines> = new Map();
  /**
   * Per strand, the removed machines' peer ids a rebuild was asked for
   * ({@link watchRemovedMachinesInSeed}). Outlives a runtime, which is its point: it is what stops
   * a rebuilt node whose seed still names one from asking again. Dropped with the launch config.
   */
  private seedRemovalsAnnounced: Map<string, Set<string>> = new Map();
  /**
   * The storage per strand id — the instance's OWN, opened once in `startStrand` with a
   * read cache leased over its blocks, and held until `stopStrand` releases that lease.
   * Private for the same reason `backfills` is: runtime plumbing, not part of the
   * public {@link StrandInstance}.
   *
   * Deliberately NOT touched by `releaseRuntime`: that is what lets a quiesce →
   * resume cycle rebuild the libp2p node over the SAME storage, keeping its
   * read cache warm (and, on an in-memory backend, keeping the strand's
   * blocks at all). An entry exists iff `instances` does AND the launch config
   * configured storage.
   *
   * NOTE: a hibernating strand therefore keeps its storage handle — and its share of the
   * process-wide cache pool — resident for as long as the instance is tracked. That
   * is the point (a warm wake), and the pool evicts under pressure, so the cost is
   * one map entry per hibernating strand today. If a device ever hibernates strands
   * by the hundred, revisit: dropping the storage at quiesce and paying for a cold
   * wake becomes the better trade.
   */
  private strandStorages: Map<string, CachedNodeStorage> = new Map();
  /**
   * The first {@link startStrand} in flight per strand id, present from before its storage is
   * opened until its instance is recorded and its runtime built (or its launch has failed).
   *
   * Needed because opening a scope's storage is asynchronous: without this, two concurrent
   * `addStrand` calls for one strand would both pass the `instances` check, both open the scope,
   * and the second would overwrite the first's record — leaving a built runtime that nothing can
   * stop. A second caller joins the launch in flight instead, which is what the tracked-instance
   * early return already does once the record exists.
   *
   * Carries the launch's own config beside its promise because `launchConfigs` is not written
   * until the launch has opened the scope, so it is the only thing a joining caller can compare
   * its own founder flag against.
   *
   * Not {@link runtimeBuilds}, which starts only once the instance IS recorded, and not
   * {@link transitions}, which is about a tracked instance's quiesce/resume.
   */
  private launches: Map<string, StrandLaunch> = new Map();
  /**
   * The runtime build in flight per strand id (`buildStrandRuntime`, from `startStrand` or
   * `resumeStrand`, or a deferred join's database retry), present until it settles. The
   * instance is tracked for the whole build, with its database not yet constructed or not yet
   * initialized, so a caller that must act on the FINISHED runtime ({@link attachSApp},
   * {@link whenRuntimeBuilt}) waits on this instead. A failed build's rejection belongs to the
   * call that started it.
   */
  private runtimeBuilds: Map<string, Promise<unknown>> = new Map();
  /**
   * The latest resume or quiesce requested per strand id, present until it settles. Each one
   * starts only once the one requested before it has settled, so a wake that lands during a
   * quiesce rebuilds after it, and a quiesce requested during a rebuild releases what that
   * rebuild finished. The WHOLE operation, not its entry in {@link runtimeBuilds}: that settles
   * before a resume's own catch records `'error'`, so a joiner awaiting it could read a stale
   * status.
   */
  private transitions: Map<string, RuntimeTransition> = new Map();
  /**
   * The pending database retry per strand id of a launch whose database could not be built
   * because no machine that can answer for the strand's blocks was reachable yet
   * ({@link deferUnreachableJoin}). Cleared by
   * {@link releaseRuntime}, so a stop or a quiesce cancels it.
   */
  private unreachableJoinRetries: Map<string, unknown> = new Map();
  /**
   * The {@link StrandSyncPhase} last REPORTED for a strand, keyed by strand id — the
   * de-duplication memory of {@link reportSyncPhase} and nothing else; {@link syncPhase} is the
   * live answer. Dropped when the database reaches the app ({@link publishToApp}) and when a
   * runtime is released ({@link releaseRuntime}), so a wake that is withheld again reports its
   * phase afresh instead of comparing against the phase of a run that has ended.
   */
  private syncPhases: Map<string, StrandSyncPhase> = new Map();
  /**
   * Per strand id, the sApp claim ({@link attachSApp}) whose schema the retained launch config
   * carries but no apply has landed yet: the claim found no live database, or its live apply failed
   * for a reason that may pass. Lets a build that refuses that schema fall back to the replica
   * ({@link revertRefusedAttach}). Deleted when a database applies the schema, by that fallback,
   * and when {@link stopStrand} begins.
   */
  private unappliedAttaches: Map<string, UnappliedAttach> = new Map();
  /**
   * The offline mode set per strand id ({@link setOfflineMode}); a strand absent here runs in its
   * launch's `initialMode`. Never cleared: the mode belongs to the strand, not to one database, so
   * it outlives hibernation, every rebuild and a stop, for as long as the process runs.
   */
  private offlineModes: Map<string, StrandOfflineMode> = new Map();
  /**
   * The transaction ids each strand's offline queue listed when its database last closed
   * ({@link releaseRuntime}), for a leave from a hibernating strand, whose queue is then only in
   * its journal ({@link queuedTransactionIds}). Exact while the strand hibernates: nothing drains
   * a journal without a database. Deleted with the instance: on {@link stopStrand}, and when a
   * {@link startStrand} fails.
   */
  private closedQueues: Map<string, readonly string[]> = new Map();
  /**
   * Per RUNNING strand, the direct listen ports its node actually bound
   * ({@link recordBoundListenPorts}), for {@link strandPortReport}. Dropped by `releaseRuntime`,
   * so a stopped or hibernating strand reports no bound port — which is the fact: its node is
   * not listening.
   */
  private readonly strandBoundPorts = new Map<string, readonly number[]>();
  private stopping = false;

  /**
   * @param publicReach where this MACHINE is reachable from outside, read at the moment each
   * strand node vouches rather than captured per build — a manager can replace it while a
   * strand is being built, and the newest value is the one that must be advertised
   * (`public-address.ts`, `CadreNode.setPublicReach`). Defaults to "no declared host", which
   * is what a manager-less test gets and what the self-vouching arm needs nothing for.
   */
  constructor(private readonly publicReach: () => PublicReach = () => ({ hosts: [] })) {
    log('StrandInstanceManager created');
  }

  /**
   * Get all current strand instances
   */
  getInstances(): Map<string, StrandInstance> {
    return new Map(this.instances);
  }

  /**
   * Get a specific strand instance
   */
  getInstance(strandId: string): StrandInstance | undefined {
    return this.instances.get(strandId);
  }

  /**
   * Check if a strand is currently running
   */
  hasStrand(strandId: string): boolean {
    return this.instances.has(strandId);
  }

  /** The sApp config the tracked strand's next build applies (its retained launch config's), or `undefined` for a replica or an untracked strand. */
  launchedSAppConfig(strandId: string): SAppConfig | undefined {
    return this.launchConfigs.get(strandId)?.sAppConfig;
  }

  /**
   * Start a new strand instance.
   *
   * A failed launch leaves NOTHING tracked: the instance and its retained launch
   * config are both dropped before the error is rethrown, so the strand id is
   * free for a genuine retry. This matches the pre-registration failure path
   * (a rejected schema signature, which throws before anything is recorded) —
   * both failure modes of this call leave the same residue: none. Callers learn
   * of the failure from the rejected promise (and, on the control-discovered
   * path, from CadreNode's `strand:error` event), not from an error record left
   * behind in `instances`.
   *
   * The strand's storage is opened HERE, once, and held for the instance's
   * lifetime (see `strandStorages`) — `buildStrandRuntime` only reads it, so a
   * hibernation wake never re-enters the embedder's opener.
   */
  async startStrand(config: StartStrandConfig): Promise<StrandInstance> {
    const strandId = config.strandRow.Id;

    if (this.stopping) {
      throw new Error('StrandInstanceManager is stopping');
    }

    const tracked = this.instances.get(strandId);
    if (tracked) {
      this.warnIfFounderRequestDropped(config, strandId, this.launchConfigs.get(strandId));
      log('Strand %s already running', strandId);
      return tracked;
    }

    // A launch of this strand that has not finished recording its instance yet. Opening a
    // scope's storage is asynchronous, so there IS an await between the check above and the
    // `instances.set` below, and two concurrent `addStrand` calls for one strand would
    // otherwise each build a whole runtime and the second would overwrite the first's record.
    // Joining the launch in flight is the same answer the early return above gives.
    const inFlight = this.launches.get(strandId);
    if (inFlight) {
      // Against the launch's OWN config, not `launchConfigs`: that entry is not written until
      // the launch has opened the scope, so comparing with it here would report every
      // founder-joining-a-founder race as a dropped bootstrap.
      this.warnIfFounderRequestDropped(config, strandId, inFlight.config);
      log('Strand %s is already being launched', strandId);
      return await inFlight.instance;
    }

    const launch: StrandLaunch = { instance: this.launchStrandInstance(config), config };
    this.launches.set(strandId, launch);
    try {
      return await launch.instance;
    } finally {
      if (this.launches.get(strandId) === launch) {
        this.launches.delete(strandId);
      }
    }
  }

  /**
   * Callers resolve founder-ness BEFORE reaching {@link startStrand} (CadreNode.launchStrand) and
   * honor a founder request on a tracked instance via `foundExistingStrand` — so a founder flag
   * arriving at one of that method's early returns against a non-founder `existing` config is a
   * dropped bootstrap, and must never again be silent.
   *
   * `existing` is whatever config the strand is already running or launching under: the retained
   * one for a tracked instance, the in-flight launch's own for a joining caller.
   */
  private warnIfFounderRequestDropped(
    config: StartStrandConfig,
    strandId: string,
    existing: StartStrandConfig | undefined
  ): void {
    if (config.founder === true && existing?.founder !== true) {
      log('startStrand: strand %s is already running or launching but was NOT launched as ' +
        'founder — this early return DROPS the founder request; use foundExistingStrand', strandId);
    }
  }

  /** The body of a first {@link startStrand} for a strand: open its storage, record it, build it. */
  private async launchStrandInstance(config: StartStrandConfig): Promise<StrandInstance> {
    const { strandRow, sAppConfig } = config;
    const strandId = strandRow.Id;

    log('Starting strand instance: %s (%s)', strandId, describeSApp(sAppConfig));
    const tTotal = performance.now();

    // The id becomes two names below: the storage scope key the embedder's opener
    // turns into a directory or database name, and `networkName` in buildStrandRuntime,
    // from which the libp2p protocol prefix `/optimystic/strand-<id>` is built. A
    // replicated strand row carries whatever id the founding node wrote, so neither is
    // safe unchecked. Asserted HERE, BEFORE the open below, rather than in
    // `resolveStrandStorage`: that function returns early when no storage is configured —
    // a node with no storage still reaches buildStrandRuntime and still mints the protocol
    // prefix — so `InvalidStrandIdError` must precede the open on every path.
    assertStrandScopeKey(strandId);

    const sAppInfo = sAppConfig ? verifiedSAppInfo(strandId, sAppConfig, config.requireSignedSchemas) : undefined;

    // Open this strand's storage ONCE, before anything is recorded, so an opener that
    // throws or rejects fails the launch alongside the schema-signature check, leaving
    // nothing tracked.
    //
    // For EVERY role, a client included: a client serves no blocks, but it keeps its own
    // blob records, blob pieces, owed-blob ledger and clock high-water mark, and its pieces
    // may be the only copy of a blob its own host put. `blocks` is required on both roles,
    // so one value serves either, and the unused block store costs nothing because every
    // backend's constructor is lazy.
    const strandStorage = await resolveStrandStorage(config.storage, strandId);
    if (strandStorage) {
      log('Strand %s using the configured storage', strandId);
    }

    // Determine latency hint: sApp config > default
    const latencyHint = sAppConfig?.latencyHint ?? config.defaultLatencyHint;

    const instance: StrandInstance = {
      strandId,
      status: 'starting',
      sAppInfo,
      memberPrivateKey: strandRow.MemberPrivateKey ?? undefined,
      connectedPeers: 0,
      lastActivity: new Date(),
      latencyHint
    };

    this.instances.set(strandId, instance);
    this.launchConfigs.set(strandId, config);
    if (strandStorage) {
      this.strandStorages.set(strandId, strandStorage);
    }

    try {
      await this.trackRuntimeBuild(strandId, this.buildStrandRuntime(instance, config));
      timing('[startStrand:%s] total: %dms', strandId, Math.round(performance.now() - tTotal));
      log('Strand %s started successfully (%s)', strandId, describeSApp(sAppConfig));
      return instance;
    } catch (error) {
      // Status/error first — the (now discarded) record is still what `log` reports on.
      instance.status = 'error';
      instance.error = describeThrown(error);
      log('Failed to start strand %s: %s', strandId, instance.error);
      // Drop the dead record so this strand id can be launched again. Keep the
      // `launchConfigs` has an entry iff `instances` does invariant — resumeStrand
      // reads both, and a config without an instance would strand the config.
      this.instances.delete(strandId);
      this.launchConfigs.delete(strandId);
      this.seedRemovalsAnnounced.delete(strandId);
      // The cleanup above remembered the half-built database's queue; an untracked strand keeps none.
      this.closedQueues.delete(strandId);
      // The storage this launch opened goes with it: nothing owns it any more, and a
      // retained lease would keep the cache claimed for a scope that no longer runs.
      await this.disposeStrandStorage(strandId);
      throw error;
    }
  }

  /** Hold `build` in {@link runtimeBuilds} until it settles, and settle as it does. */
  private async trackRuntimeBuild<T>(strandId: string, build: Promise<T>): Promise<T> {
    this.runtimeBuilds.set(strandId, build);
    try {
      return await build;
    } finally {
      if (this.runtimeBuilds.get(strandId) === build) {
        this.runtimeBuilds.delete(strandId);
      }
    }
  }

  /**
   * Wait until no runtime build of `strandId` is in flight. Never rejects: a failed build
   * is reported by the call that started it, and the caller re-reads the instance after.
   *
   * NOTE: after a failed launch the re-read sees the instance gone only because
   * `startStrand`'s catch deletes it synchronously, and its continuation is queued before
   * this waiter's. If that cleanup ever awaits before `instances.delete`, a waiter can act
   * on the dying record; move the cleanup inside the tracked promise then.
   */
  private async settleRuntimeBuilds(strandId: string): Promise<void> {
    for (let build = this.runtimeBuilds.get(strandId); build; build = this.runtimeBuilds.get(strandId)) {
      await build.catch((error: unknown) => {
        log('Strand %s: the runtime build waited on failed (reported by its launcher): %o', strandId, error);
      });
    }
  }

  /**
   * Build (or rebuild) the libp2p node + StrandDatabase for an instance and
   * attach them, transitioning it to `active`. Shared by `startStrand` (fresh
   * launch) and `resumeStrand` (rehydrating a quiesced instance). Reads all
   * volatile inputs (bootstrapNodes, servingMachines, network, roles,
   * privateKey, sApp config) from `config`, so the caller controls the
   * cohort-derived values. Storage is the
   * one input it does NOT re-read from `config`: that belongs to the instance and
   * comes from `strandStorages`, so a rebuild reaches the same location through the
   * same leased cache and never re-enters the embedder's opener.
   *
   * A database that cannot be built because no machine that can answer for the strand's blocks
   * was reachable does not fail the build: the runtime comes up `'syncing'` without it and the
   * database phase alone is retried on the same node ({@link deferUnreachableJoin}).
   */
  private async buildStrandRuntime(instance: StrandInstance, config: StartStrandConfig): Promise<void> {
    const strandId = instance.strandId;

    // Refuse a bad `linkRoundTripMs` before any strand bring-up, for the reason
    // `CadreNode.start()` does: every budget derived from it here is behind a condition
    // (backfill disabled, no relay addrs), so a zero or NaN declaration would otherwise
    // surface later inside a path that logs and carries on. `link-budget.ts`.
    resolveLinkRoundTripMs(config.network?.linkRoundTripMs);

    // Whether this strand node stores and signs the strand's blocks, or is a CLIENT that reads
    // and writes through the machines that do (`NodeRoles.strandCohortMember`). The one place
    // the role is turned into a node: everything below that differs on a client follows from
    // this binding. A client is handed storage like any other role — it keeps its own blob
    // records and pieces — so this flag, not the presence of a store, is what the options below
    // and `backfillArms` read.
    const servesBlocks = config.roles.strandCohortMember;
    // The storage the instance OWNS (opened once in `startStrand`), not a fresh open:
    // a rebuild must reach the same location through the same warm cache.
    const strandStorage = this.strandStorages.get(strandId);
    // Whether this runtime arms the peer-join block catch-up (below, after the database
    // phase). Decided once because the node options read it too: they turn Optimystic's
    // rebalance reaction off exactly where the catch-up runs. Off on a client, which holds no
    // blocks to push — and off with no storage at all, since the catch-up reads the store.
    const backfillArms = servesBlocks && strandStorage !== undefined && config.backfill?.enabled !== false;

    // db-p2p namespaces every one of the node's protocol ids by network name
    // (`/optimystic/<networkName>/...`), so anything dialing this node's own
    // services must derive its prefix from the SAME string the node was built
    // with — hence one binding for both, not two literals that can drift.
    const networkName = `strand-${strandId}`;
    const protocolPrefix = `/optimystic/${networkName}`;

    // Whether this node runs the circuit-relay server, and its init — the same
    // resolution the control node takes from the same config (`relay-server.ts`).
    const relayServer = resolveRelayServer(config.network, config.roles);
    // The strand-node VIEW of the machine's one `NetworkConfig`, not the control
    // node's resolution: fixed direct listen ports become ephemeral (two nodes cannot
    // bind one port), the announce config is dropped (it names the control node's
    // address), and every configured relay becomes one bare `/p2p-circuit` SEARCH
    // listener plus a dial addr in `relayAddrs` for the per-relay supervisor started
    // below — the same route the control node takes, because the configured
    // `<relay>/p2p-circuit` shape loses its address on a relay restart, a hangup, or
    // libp2p's own reservation refresh and recovers from none of them. See
    // `strand-network-config.ts` for all three, and `relay-reservation.ts`.
    //
    // `relayAddrs` is destructured OFF: it is not a `createLibp2pNode` option, and
    // spreading it would hand db-p2p a key it does not know. `listenTransports` is split out
    // for the same reason — `wsPort` is db-p2p's switch but the WebRTC ICE servers beside it
    // are read only by `network.defaultTransports` (`listenTransportNodeOptions` drops them).
    // The machine's public reach is deliberately NOT among them: an advertised address can
    // only be derived once this node has bound its ports, and the reach can be replaced while
    // this build runs, so it is read from {@link publicReach} after the node starts
    // (`vouchPublicAddrs` below) rather than resolved here.
    const {
      relayAddrs: relayDialAddrs = [],
      listenAddrs,
      ...listenTransports
    } = strandNodeAddrs(config.network);

    // Bound once, before anything is built — so, like the round-trip check above, a
    // rejected clusterSize fails the build with nothing to release. The breadth is also
    // the ceiling on the repair yardstick and the revocation enforcer's wide-strand
    // test below, and all three must be derived from the same resolution.
    const strandClusterSize = resolveStrandClusterSize(config.clusterSize);

    // The CLOSED-strand revoked-peer gate (see strand-revocation-enforcer.ts).
    // Constructed BEFORE the libp2p node because the node's options embed its
    // predicates; its deny set starts empty (admit everything — fail-open, same
    // posture as bring-up everywhere here) and is first populated once a publish
    // makes a database readable and starts it. Registered in the map immediately so the
    // failure rollback (releaseRuntime) tears it down like every other runtime
    // component, and so every publish path finds it. Open strands skip it
    // entirely: their Member/MemberPeer tables are empty by schema
    // (`OnlyClosed`), so there is nothing to derive a deny set from.
    //
    // Stage 1 of `publishDatabase` starts this enforcer as soon as the database is readable,
    // which on a joiner holding its seat is before the app has it — hence
    // {@link StrandInstanceManager.loopDatabase} rather than `instance.database`.
    const liveDatabase = (): StrandDatabase => {
      const database = this.loopDatabase(instance);
      if (!database) {
        throw new Error(`strand ${strandId} has no live database`);
      }
      return database;
    };
    const revocationEnforcer =
      config.strandRow.Type === 'c' && config.revocationEnforcement?.enabled !== false
        ? new StrandRevocationEnforcer({
            label: strandId,
            readRows: () => readStrandRevocationRows(liveDatabase().getDatabase()),
            // The five tables `readStrandRevocationRows` reads: the two membership tables the
            // admitted and revoked peer sets come from, and the three invitation tables whose
            // join decides which invitation keys an admission proof can still be placed
            // against. The invitation tables are watched because the machine that ISSUED an
            // invitation is the one a joiner dials seconds later — it must hear its own commit
            // rather than wait out the backstop. Called by `start()`, which a publish
            // runs as soon as the database is readable — through the hold, or the instance.
            watchChanges: (onChange, options) => liveDatabase().watchTables(
              ['Strand.Member', 'Strand.MemberPeer', 'Strand.Invite', 'Strand.ConsumedInvite', 'Strand.CancelledInvite'],
              onChange,
              options
            ),
            cohortBreadth: strandClusterSize,
            // Read per sweep, never captured: this closure is built BEFORE the
            // libp2p node exists (its options embed the enforcer's predicates),
            // and `releaseRuntime` clears the field again on quiesce. Undefined
            // therefore means "no transport right now", which the enforcer
            // treats as "nothing to tear down".
            getNetwork: () => instance.libp2pNode,
            onSelfRevoked: () => config.onSelfRevoked?.(strandId),
            // Read per refusal, never captured, for the same reason as `getNetwork`: the
            // tracker below is built after this enforcer and dropped on quiesce. In memory
            // and synchronous, so a refused peer can never make this machine read anything.
            // Absent on a node that does not track the party's machines, which leaves the
            // refusal a log line (`docs/strands/admission.md` → "Limits and accepted
            // tradeoffs").
            partyStrandPeerIds: () => this.partyMachines.get(strandId)?.liveStrandPeerIds() ?? EMPTY_PEER_IDS,
            onPartyMachineRefused: (refusal) => config.onPartyMachineRefused?.({ strandId, ...refusal }),
            // The membership reconciler below stops on a self-revocation ("stop rather than
            // fight"); a sibling binding this machine back in is what restarts it. Looked up
            // at call time: the reconciler is built after the enforcer, and dropped with it.
            onSelfRestored: () => this.rearmMembershipReconciler(strandId, 'this machine is no longer revoked')
          }, config.revocationEnforcement)
        : undefined;
    if (revocationEnforcer) {
      this.revocationEnforcers.set(strandId, revocationEnforcer);
    }

    // Closed strands compose revoked-peer denial onto the caller's gater and arm
    // the fail-closed per-stream gate; open strands keep the raw configured gater
    // (their peers are legitimately cross-party and nothing is ever revoked).
    //
    // The per-stream gate is the ALLOWLIST, and the only one of the four hooks that
    // is: it answers `isAdmitted`, so a closed strand's database and blob protocols
    // serve a peer only when this machine holds a claim for it, has just taken its
    // admission proof, or has not yet read its own membership rows. The connection
    // gater's three hooks stay revoked-only — `createRevocationConnectionGater`'s
    // doc argues each one, and the short version is that refusing an unplaced peer's
    // CONNECTION would refuse the proof that places it.
    const revocationGateOptions = revocationEnforcer
      ? {
          connectionGater: createRevocationConnectionGater(revocationEnforcer, config.network?.connectionGater),
          authorizeInboundStream: (remotePeerId: string, protocol: string) =>
            revocationEnforcer.authorizeStream(remotePeerId, protocol)
        }
      : config.network?.connectionGater
        ? { connectionGater: config.network.connectionGater }
        : {};

    const reactivityOption = strandCohortTopicOption(config.reactivity, strandId, config.roles.reactivity);
    if (reactivityOption.cohortTopic) {
      log('strand %s: change notifications on, as %s', strandId, config.roles.reactivity);
    }

    // The party's other machines holding this strand, for the offline queue's gate, each commit's
    // durability record and the redial loop below (`strand-party-machines.ts`). Only a node offering offline mode pays
    // for the control reads, which leaves out the always-on programs. Built BEFORE the libp2p
    // node, and its first read started now, so a queue restored at launch waits on rows that
    // were asked for before the node existed. Registered in the map at once, so the failure
    // rollback (releaseRuntime) stops it like every other runtime component.
    const partyMachines = config.offline && config.partyPeers
      ? new StrandPartyMachines({ label: strandId, source: config.partyPeers })
      : undefined;
    if (partyMachines) {
      this.partyMachines.set(strandId, partyMachines);
      this.watchSeedForRemovedMachines(strandId, config, partyMachines);
      partyMachines.refresh();
    }

    const networkMember = strandNetworkMember(revocationEnforcer, partyMachines);

    try {
      // The port each zeroed entry of the destructure above asks for: the one this strand's node
      // bound last time (`strand-listen-ports.ts`), so the strand comes back where every other
      // party already looks for it. The retry below is armed only by `applied`, so a strand with
      // nothing to ask for pays nothing for this.
      //
      // NOTE: `undefined` when the operator configured neither `network.listenAddrs` nor a
      // relay — `strandNodeAddrs` emits no list there, the node inherits db-p2p's own default
      // listener, and an entry cadre-core never emitted has no key to remember a port under.
      // Such a node still takes a fresh port on every build. `cadre init` and the Docker image
      // both write a listen address, so the uncovered config is hand-written only; substituting
      // `DEFAULT_DIRECT_LISTEN_ADDR` here would close it at the cost of changing what every
      // such node is built with (`docs/network/strand-addressing.md` → "Limits and accepted
      // tradeoffs").
      const rememberedPorts = listenAddrs
        && applyRememberedListenPorts(listenAddrs, config.listenPorts?.load(strandId)?.ports);

      let t0 = performance.now();
      // Taken as a builder rather than a single call so the listen entries can be replaced
      // for one retry: a remembered port another process has taken fails the build on its
      // listen address, and the fallback is the zeroed entries (see `createStrandNode`).
      const buildNode = (entries: string[] | undefined) => createLibp2pNode({
        port: 0, // Random port
        bootstrapNodes: config.bootstrapNodes ?? [],
        networkName,
        // Who may be chosen to HOLD or COORDINATE this strand's blocks
        // (`../optimystic/packages/db-p2p/src/network-membership-gate.ts`). Two independent
        // exclusions, composed below in `strandNetworkMember`, and absent entirely when neither
        // applies (which is what leaves an open strand with no predicate at all):
        //
        //  - On a CLOSED strand, a peer this machine holds no claim for. Without this the
        //    per-stream gate would refuse a stranger's requests while this node still placed the
        //    strand's data on it — cohort replicas go to peers the node CHOSE, not to peers that
        //    asked. Read live, including through the launch window, where `isAdmitted` admits
        //    everyone because this machine holds no evidence yet.
        //  - A machine removed from this party, ahead of whatever this node remembers of it, so a
        //    queue stops waiting for it.
        //
        // NOTE: a machine can state any id in its own `StrandPeer` row before its removal, and that
        // id is then refused here, leaving that peer out of this node's cohorts. One id per
        // (strand, machine), in a row a machine the party trusted then signed, and an id a live
        // sibling recorded is never read as removed. If a peer is ever seen left out of cohorts
        // this way, the row needs a proof that the id it states is the machine's own.
        ...(networkMember && { isNetworkMember: networkMember }),
        // A client registers none of the four storage protocol services, so every other machine
        // classifies it from its identify list as not serving and leaves it out of every cohort,
        // its own view of itself included; its reads and writes go to a coordinator among the
        // strand's serving machines (`../optimystic/docs/internals.md` → "Client nodes"). The
        // serving-only options Optimystic would ignore on a client stay off it below:
        // `arachnode` is behind this flag, and `rebalance` is behind `backfillArms`, which
        // `servesBlocks` already made false. `storage` is NOT one of them — a client reads its
        // `kv` and `pieces`, and leaves the `blocks` beside them untouched.
        servesBlocks,
        // Absent when the embedder configured no storage, so Optimystic's own in-memory default
        // applies AND it still logs the `node-wiring` warning naming what a restart then loses.
        // Passing `memoryNodeStorage()` here would suppress that warning.
        ...(strandStorage && { storage: strandStorage.storage }),
        // What the operator gave this network, unchanged — the same figure the control node
        // gets, not a share of it (see `StorageConfig.allotmentBytes`, and the `NOTE:` at
        // `cadre-node.ts`'s own `storageAllotment` for what a machine can then hold).
        ...(config.storage?.allotmentBytes !== undefined
          && { storageAllotment: { bytes: config.storage.allotmentBytes } }),
        fretProfile: config.roles.overlayTier,
        // Whether this node keeps the blobs its cohorts make it responsible for, or only the ones
        // it put, pinned or read (`NodeRoles.blobHold`; `docs/cadre/node-storage.md` → "Holding
        // the network's blobs"). Strand nodes only: the control node is built without a `blobs`
        // option at all, because no Sereus schema declares a `blobref` column on the control
        // network and nothing announces a blob into it, so the setting would read on nothing.
        // `paths` turns on putting and reading a blob BY FILE PATH, so a large value never crosses
        // the JavaScript bridge. Why that mode, and why the same constant reaches every site that
        // configures one of a strand's blob services, is on `STRAND_BLOB_PATH_MODE`.
        blobs: { hold: config.roles.blobHold, paths: STRAND_BLOB_PATH_MODE },
        relay: relayServer.enabled,
        // NOTE: unlike the control node, a strand node has no unauthorized-reservation budget,
        // so with the per-connection cap off any peer that reaches this node can hold one of
        // `maxReservations` slots and forward uncapped through it. Closed-strand admission is now
        // an allowlist and reservations were deliberately LEFT OUT of it: a wrongly-denied
        // reservation is not self-healing, and what a stranger gets from one is forwarding
        // capacity rather than rows (its database streams are still refused). So a reservation is
        // still decided on revocation alone. If strand relays are ever abused for bandwidth, give
        // strand nodes a budget or a capped init of their own — not an allowlist on this hook.
        ...(relayServer.enabled && { relayServerInit: relayServer.init }),
        clusterSize: strandClusterSize,
        // Deliberately NOT CONTROL_CLUSTER_POLICY: a strand is application data with its own
        // breadth reasoning, and the shape match with the control policy is a coincidence.
        //
        // The builder declares this node's block-repair corroboration yardstick from the
        // count of machines SERVING this strand, capped at the breadth above (a block
        // never lives on more machines than the cohort is wide). Given no count — the
        // production path today, since no per-strand serving count exists yet — it
        // returns the frozen STRAND_CLUSTER_POLICY itself, declaring nothing. Resolved
        // HERE rather than at `startStrand`, so a wake from hibernation would pick up a
        // serving set that changed while the strand slept.
        // The read deadline is settled by the same helper the control node uses, because the
        // two networks ride one link: the host's own, else derived from its declared
        // `linkRoundTripMs`, else nothing, and the base policy's COHORT_READ_DEADLINE_MS stands.
        clusterPolicy: strandClusterPolicy(strandClusterSize, {
          servingMachines: config.servingMachines,
          cohortQueryTimeoutMs: declaredCohortReadDeadlineMs(config.network)
        }),
        // A client builds no Arachnode at all, so the option is not stated for one.
        ...(servesBlocks && {
          arachnode: {
            // Follows `alwaysOn`, for the control node's reason (`cadre-node.ts`): the storage
            // rings Ring Zulu hints at are unimplemented, so there is no second role to set.
            enableRingZulu: config.roles.alwaysOn
          }
        }),
        // One join catch-up per node. On an always-on node Optimystic's rebalance growth
        // arm pushes a joiner every block whose cohort it entered, one request per block, and
        // it never hears of the peer-join catch-up's pushes, so each block would go twice. The
        // catch-up pushes every block to every peer it serves, the growth arm's targets
        // included. With the catch-up disabled, the reaction stays on as the only one.
        //
        // A peer that leaves the cohort and comes back is still re-pushed what it missed while
        // away: the catch-up re-runs on each reconnect (`peer-join-backfill.ts`).
        //
        // NOTE: this also leaves the node at its bootstrap Arachnode ring (no ring shifts) and
        // never marks a shed block reclaimable; neither is used today. If storage nodes ever
        // need ring shifts or storage reclamation, drop this: the catch-up already reports its
        // accepted pushes to the rebalance monitor (`reportBlockHeld`); measure whether the
        // growth arm still re-sends.
        ...(backfillArms && { rebalance: { enabled: false } }),
        ...(config.privateKey && { privateKey: config.privateKey }),
        // Built per runtime, not per launch: the adapter stops saving once the strand's
        // state is forgotten, and a rebuilt runtime is what starts it saving again.
        //
        // NOTE: the saved state also restores which peers db-p2p saw serving the strand,
        // and it counts them in the cohort until FRET finds them unreachable. A node built
        // while every other member is offline therefore fails its first writes ("Failed to
        // get super-majority") — for 4-6 s on loopback, the window a running node already
        // sees when a member drops. If apps report failed sends after relaunching alone on
        // a slow relayed link, retry the write in the app or raise it upstream (db-p2p's
        // remembered-serving fallback); dropping `persistence` brings back the split
        // restart.
        ...(config.networkState && { persistence: strandNetworkStatePersistence(config.networkState, strandId) }),
        // Every list cadre hands over admits a path-bearing `/ws/http-path` address, which the
        // stock WebSocket transport refuses (`http-path-transport.ts`) — the dial side of one
        // machine serving several strands on one port; a node that supplied no list at all keeps
        // db-p2p's and cannot. On top of that, with relays configured the node is built with
        // libp2p's relay discovery off, so the supervisors below are the only thing that fills the
        // bare `/p2p-circuit` slots: otherwise a cohort seed running the relay server takes one as
        // soon as it connects (`relay-reservation.ts`, "WHY LIBP2P'S RELAY DISCOVERY IS SWITCHED
        // OFF").
        // The fourth argument is the strands' alone: with `network.strandWsPort` set, this node's
        // WebSocket listener registers a path on the machine's one shared server instead of binding
        // a port of its own, and publishes `…/ws/http-path/<peer id>`
        // (`strand-shared-ws-port.ts`). The control node is never wrapped — it binds the ports the
        // operator configured.
        ...nodeTransportsOption(config.network, listenTransports, relayDialAddrs.length > 0,
          config.network?.strandWsListener),
        ...(config.network?.noiseCrypto && { noiseCrypto: config.network.noiseCrypto }),
        // Unconditional, and the same default the control node takes: every node of
        // every party runs the monitor over its connection to a slow phone, so the
        // widened ping deadline has to reach the strand nodes too (see
        // DEFAULT_CONNECTION_MONITOR).
        connectionMonitor: config.network?.connectionMonitor ?? DEFAULT_CONNECTION_MONITOR,
        // The same declared link the control node states, and for the same reason: a strand
        // node is also the listener for every other member's strand node, and Optimystic
        // derives that listener's limit from this (`link-budget.ts`).
        linkRoundTripMs: resolveLinkRoundTripMs(config.network?.linkRoundTripMs),
        // The same dial limits as the control node: a strand node dials the same machines,
        // through the same relays and gates. The same admission counts too, from the same
        // `network.connectionCounts` — but raised against THIS node's own relay server, which
        // resolves separately from the control node's (`connection-limits.ts`).
        ...resolveNodeConnectionLimits(config.network, relayServer),
        // Listen entries plus the WebSocket transport switch they imply — a strand node
        // announces nothing the operator configured (`strand-network-config.ts`), and
        // spreads AFTER `transports` above because the switch is a no-op whenever a
        // transport list was passed. The bare `/p2p-circuit` entries (one per relay) open
        // no connection here; each registers a pending reservation that the matching
        // supervisor below fills. That is what gives a NAT'd strand node a reachable relay
        // slot — and works against a party-run relay because the launch path announced
        // this strand's derived peerId to it first (delegate admission; see cadre-node.ts).
        // `entries` is the zeroed list with any remembered port substituted back in; an
        // explicitly EMPTY list (a device that names no listener of its own) is passed
        // through as such, while `undefined` omits the option and inherits db-p2p's default.
        ...(entries && { listenAddrs: entries }),
        ...listenTransportNodeOptions(listenTransports),
        // The raw configured gater (open strands), or the revocation-composed
        // gater plus the fail-closed per-stream revoked-peer gate (closed
        // strands) — resolved above, before the try.
        ...revocationGateOptions,
        // `{}` unless the operator enabled change notifications for this strand (`strand-reactivity.ts`).
        ...reactivityOption
      });
      const node = await this.createStrandNode(strandId, buildNode, listenAddrs, rememberedPorts) as Libp2pNodeWithRepo;
      timing('[buildStrandRuntime:%s] createLibp2pNode: %dms', strandId, Math.round(performance.now() - t0));

      instance.libp2pNode = node;

      // The node has bound its ports now, so the addresses this machine is reachable at
      // can be published: the public address an interface of it holds, plus every declared
      // host carried onto the port the operating system just gave this node. Without this
      // a strand node on a VPS advertises its private addresses only, and another party
      // has nothing it can dial (`public-address.ts`). Before the admission exchange and
      // the relay supervisors below, so the first peer this node speaks to is told a usable
      // address.
      vouchPublicAddrs(node, this.publicReach(), `strand ${strandId}`);

      // The ports it just bound, remembered for the next build of this strand and cached for the
      // report a manager reads — off the same bound addresses the vouch above reads, which is why
      // the two sit together. This is what keeps a declared host's advertised address, and every
      // record FRET forwarded, naming the same place after a restart.
      this.recordBoundListenPorts(strandId, node, listenAddrs, config.listenPorts);

      // The in-band admission exchange, both halves, before anything reads or writes the
      // strand (`strand-admission-protocol.ts`). Closed strands only. The handler needs no
      // database: until the enforcer's first successful read it answers `'unavailable'`,
      // which is harmless — a machine that holds no evidence admits every peer anyway
      // (the launch window). The presenter starts here, before `buildStrandDatabase`, and that
      // ordering is the point: a joiner's proof has to reach the machines it is about to
      // read from before it reads from them.
      if (revocationEnforcer) {
        await this.startAdmissionExchange(strandId, node, config, revocationEnforcer, relayDialAddrs);
      }

      // This machine's statement of its peer id in the strand, for the party's control
      // database (`StrandPeer`): a background write that never fails or delays the launch.
      // The seam defers it while a write could fork the party and retries it on cohort
      // growth and from every membership reconciler pass, so a refusal here is not final.
      //
      // Written by EVERY machine, client or serving, and for an open strand as well as a closed
      // one: in a closed strand the row is how a sibling and the party key replacement bind this
      // machine, which a client needs as much as a server, and an open strand's row is what a
      // sibling's offline queue waits for (docs/strands/membership.md → "Binding the party's
      // machines"). Whether this machine serves is the row's role column, which
      // `CadreNode.publishStrandPeer` fills from the node's own role; the one reader that must
      // skip a client filters on it (`strand-party-machines.ts`).
      if (config.partyPeers) {
        void config.partyPeers.publishOwn(node.peerId.toString()).catch((error) => {
          log('Strand %s: publishing this machine\'s StrandPeer row threw (retried later): %o', strandId, error);
        });
      }

      // One reservation supervisor PER RELAY, started now so the first attempts
      // overlap the database bring-up below (the relay is never in a strand's
      // Optimystic cohort — its protocol ids are namespaced `/optimystic/strand-<id>/…`
      // — so an open relay connection cannot disturb that bring-up). Their first
      // attempts are awaited before the strand goes `active`, below. Registered in the
      // map immediately so the failure rollback (releaseRuntime) stops them like every
      // other runtime component.
      this.relaySupervisors.set(strandId, this.startRelaySupervisors(strandId, node, relayDialAddrs, config));
      // Redials the strand's other members whenever none is connected, on the budget the
      // declared link gives a relayed dial — what reconnects two restarted phones on a slow
      // link, where FRET's own redial cannot (`strand-peer-redial.ts`). The relays are
      // excluded by peer id: the node is connected to them throughout, and they are no member.
      // The party's machines holding the strand are dialed too, at the addresses the
      // strand-addr RPC put in the address book, so a sibling's blocked port that opens is
      // reached without a connection ever having been made to it.
      // A machine removed from the party is revoked to this loop on an open strand too: neither a
      // peer to dial nor a connection that stands in for reaching the party's other machines.
      this.peerRedials.set(strandId, superviseStrandPeerRedial({
        label: strandId,
        node,
        seed: config.bootstrapNodes ?? [],
        excluded: new Set(groupAddrsByPeerId([...relayDialAddrs]).keys()),
        ...((revocationEnforcer || partyMachines) && {
          isRevoked: (peerId: string) => revocationEnforcer?.isRevoked(peerId) === true || partyMachines?.removed().has(peerId) === true
        }),
        ...(partyMachines && { partyMachines: () => partyMachines.machines().map((machine) => machine.strandPeerId) })
      }, strandRedialTimings(config.network?.linkRoundTripMs)));

      // Try a direct WebRTC connection in the background for each member this node ends up
      // reaching through a relay, which on a strand is the normal case: a strand's peers are
      // other parties' machines, so both sides are often behind NAT. Armed here rather than
      // after the database phase, so a direct path can be in place by the time the first sync's
      // reads run. Inert unless the embedder passed a WebRTC transport (`webrtc-upgrade.ts`).
      const webrtcUpgrade = new WebrtcUpgradeService({
        label: strandId,
        node,
        dialTimeoutMs: webrtcUpgradeDialBudgetMs(config.network?.linkRoundTripMs)
      });
      this.webrtcUpgrades.set(strandId, webrtcUpgrade);
      webrtcUpgrade.start();

      // This runtime's in-flight write marker, so a membership write of its own is not reported
      // as another machine's activity (`strand-local-write.ts`). One per runtime rather than one
      // per strand id, so two nodes holding this strand in one process do not mask each other.
      // Created unconditionally: the database phase below binds it to the database it builds,
      // and whether anything reads it is the detector's business, not the database's.
      const localWrites = new StrandLocalWrites();
      this.localWrites.set(strandId, localWrites);

      // The arrival detector, BEFORE the database phase and not beside the peer-join catch-up
      // below: the phase itself can publish the database (a founder, a warm restart), and the
      // publish is what arms this. Built only when the node has storage of its own — a client
      // (`roles.strandCohortMember: false`) builds no `storageRepo`, so no arrival is visible to
      // it this way — and only when the launch asked for the reports. Registered in the map at
      // once so the failure rollback (`releaseRuntime`) disarms it like every other component.
      const activityStorageRepo = node.storageRepo;
      if (activityStorageRepo && config.onActivityDetected) {
        this.activityDetectors.set(strandId, new StrandActivityDetector({
          strandId,
          subscribeStorageChanges: (listener) => activityStorageRepo.onAnyCollectionChange(listener),
          localWriteInFlight: () => localWrites.active,
          // Looked up in `launchConfigs` at CALL time rather than captured, so a resume's config
          // is the one that reports — the same reason the backfill's `onGranted` looks itself up.
          onDetected: (detected) => this.launchConfigs.get(strandId)?.onActivityDetected?.(detected)
        }));
      }

      // Never unsubscribed: the listener lives on this runtime's node.
      node.storageRepo?.onBlockDurabilityReached(() => this.launchConfigs.get(strandId)?.onBlocksArrived?.(strandId));

      const databaseBuild = await this.buildStrandDatabase(instance, config, node);
      if (!this.isCurrentRuntime(instance, node)) {
        // A stop released this runtime during the database phase (`stopStrand` does not
        // wait for builds); arming the loops below would restart them on a stopped node.
        log('Strand %s was stopped while its runtime was being built', strandId);
        return;
      }

      // The membership reconciler: finish this party's join on every machine —
      // redeem a staged formation invitation if one is pending, then write the
      // durable machine→party binding (Strand.MemberPeer). Armed here, the one
      // seam where the strand's transport peer id exists and its database has been
      // attempted, for launch AND hibernation resume, for closed strands that carry the
      // party's own membership key. start() kicks an immediate pass WITHOUT
      // awaiting it — a joiner at this instant has not synced the founder's rows
      // and may lack write quorum, so bring-up is never blocked; an unfinished join
      // then retries on a short doubling ladder capped at the configured
      // pollIntervalMs (which is also the flat cadence while nobody has admitted this
      // party yet), and the loop stops once the member row and this machine's own
      // binding are both in place. On a founder the founding transaction already wrote both
      // (`bindFounderPeer`), so the first pass finds them and stops. Armed AFTER the database
      // phase above, so a gated or deferred launch always has a reconciler registered by the
      // time it can publish.
      this.armMembershipReconciler(instance, config, revocationEnforcer);

      // Peer-join block catch-up: push this strand's own blocks to each newly
      // connected peer, so a machine that joined after blocks were committed
      // still ends up physically holding them (without per-strand storage there
      // is nothing to copy). Armed for EVERY stored strand: `PeerJoinBackfill`
      // only does work when the strand's libp2p node reports a peer connection,
      // so on a device that is genuinely alone it is inert, and arming it at
      // launch is what closes the "founded alone, never replicates" hole — a
      // peer that joins later gets the founder's blocks without any relaunch.
      // On a CLOSED strand it is gated by the same admission judge the per-stream gate
      // answers with: once an unclaimed peer's streams are refused, this push is the one
      // remaining path that would hand a stranger the strand's blocks. An open strand
      // passes no gate — see the module comment in peer-join-backfill.ts.
      //
      // Never on a client: it serves no blocks, so it has none to push — which is what
      // `backfillArms` reads.
      //
      // NOTE: cost is one PeerJoinBackfill object + one `peer:identify` listener
      // per running strand — linear in strand count, negligible at the handful a
      // device or host runs today. If a node ever hosts strands by the hundred,
      // move to one shared listener that dispatches by strand id.
      if (backfillArms) {
        if (node.keyNetwork) {
          const storageRepo = node.storageRepo;
          const backfill = new PeerJoinBackfill({
            label: strandId,
            libp2p: node,
            peerNetwork: node.keyNetwork,
            // The blocks, read through the same leased cache the node reads through, so the
            // catch-up's scan of the store is not a second uncached pass over it.
            // Non-null: `backfillArms` is false without a store.
            storage: strandStorage!.storage.blocks,
            // The same prefix the receiver registered its block-transfer handler
            // under — derived from networkName above, never re-spelled here.
            protocolPrefix,
            // Consulted at PUSH time, so a peer that proves its claim after connecting is
            // pushed to on the next trigger rather than having to reconnect. That trigger is
            // `startAdmissionExchange`'s `onGranted` — on a closed strand the identify-time
            // push is denied EVERY time, because the proof travels on the connection that
            // caused it. Async only because the dep is; the verdict is an in-memory lookup.
            ...(revocationEnforcer && {
              authorizePeer: async (peerId: string) => revocationEnforcer.isAdmitted(peerId)
            }),
            reportBlockHeld: node.reportBlockHeld,
            // The second trigger: a revision this node commits while a peer stays connected and
            // caught up is re-offered to it. Only commits are acted on, so a push landing in this
            // store is not bounced back to the peer that sent it — see the module comment.
            subscribeStorageChanges: storageRepo && ((listener) => storageRepo.onAnyCollectionChange(listener))
          }, {
            // Dial and response deadlines counted in link round trips, not fixed milliseconds:
            // a relayed dial costs a fixed number of exchanges, so a fixed budget has a link
            // speed above which this catch-up can never reach the peer at all. See
            // `link-budget.ts`. Spread BEFORE the host's own config so an explicit
            // `strandBackfill.dialTimeoutMs` still wins.
            ...peerJoinPushBudget(config.network?.linkRoundTripMs),
            ...config.backfill
          });
          backfill.start();
          this.backfills.set(strandId, backfill);
        } else {
          log('Strand %s: libp2p node exposes no keyNetwork; peer-join block catch-up is inert', strandId);
        }
      }

      // The relay supervisors' FIRST attempts, all of them, before `active`: the happy
      // path still publishes its circuit addr before `addStrand` resolves (the
      // strand-addr RPC answers read it, and the same-party circuit scenario asserts
      // it). Fail-SOFT — a first attempt that lands nothing does not fail the launch.
      // The strand's database is up, and the supervisor keeps trying on its backoff;
      // failing here would only trade that for `StrandWatcher`'s full-rebuild retry.
      //
      // NOTE: a relay that is down costs this launch one full drive — the reservation budget
      // counted from the declared link round trip, 18 s at its default (`link-budget.ts`) — and
      // `StrandWatcher` launches strands one at a time, so N strands cost N of those in
      // bring-up during a relay outage, and MORE on a host that declared a slower link. If that
      // ever matters, stop awaiting here (the circuit addr then lands after `active`) rather
      // than shortening the drive.
      t0 = performance.now();
      await this.awaitFirstRelayAttempts(strandId);
      timing('[buildStrandRuntime:%s] relay first attempts: %dms', strandId, Math.round(performance.now() - t0));

      // No `lastActivity` stamp: bringing a runtime up is not activity. A check-in marks
      // activity before its resume and must see only what landed while the strand was up.
      instance.status = liveStrandStatus(instance);
      if (databaseBuild === 'awaiting-peer') {
        // Armed only now that the build is over: a retry firing mid-build would find the
        // build in flight.
        this.deferUnreachableJoin(instance);
      } else if (this.firstSyncGates.has(strandId)) {
        // A registered gate is precisely "the FIRST-SYNC gate withholds the database". The other
        // reason a launch reads `'syncing'` here — its database withheld for this party's seat —
        // logged its own line at stage 1 of the publish and has its Header already.
        log('Strand %s launched as a joiner with no Strand.Header held yet — writes are withheld until ' +
          'a member of the strand is reached', strandId);
      }
    } catch (error) {
      // Roll back any partially-attached runtime so the instance is left with
      // NEITHER handle. Otherwise the `libp2pNode || database` "already live"
      // guard in resumeStrand/handleStrandWake would treat a half-built strand
      // as healthy — leaking the libp2p node and never retrying the rebuild.
      await this.releaseRuntime(instance).catch((cleanupErr) => {
        log('buildStrandRuntime cleanup for strand %s also failed: %o', strandId, cleanupErr);
      });
      throw error;
    }
  }

  /**
   * The strand part of the report a manager reads off this node (`CadreNode.strandPortReport`):
   * the direct ports the RUNNING strand nodes have bound, which
   * {@link recordBoundListenPorts} caches and `releaseRuntime` drops. A stopped or hibernating
   * strand therefore contributes nothing, which is the fact: its node is not listening.
   *
   * `sharedWsPort` is not here: it is a fact about the node's own listener rather than about
   * any strand, so `CadreNode` composes it on.
   */
  strandPortReport(): Omit<StrandPortReport, 'sharedWsPort'> {
    const bound = new Set<number>();
    for (const ports of this.strandBoundPorts.values()) {
      for (const port of ports) {
        bound.add(port);
      }
    }
    return { bound: [...bound].sort((a, b) => a - b) };
  }

  /**
   * Build the strand's libp2p node over `build`, retrying ONCE on the zeroed listen entries
   * when the first attempt asked for a remembered port and failed on a listen address
   * (`strand-listen-ports.ts` → `isListenAddrBindFailure`) — the shape of a remembered port
   * another process has taken since. libp2p stops whatever it started before throwing
   * (`Libp2p.start`'s catch calls `stop()`, which closes every listener the transport manager
   * created), so the retry cannot leave a listener bound — and, since both builds derive the same
   * peer id, cannot leave the discarded node's path claimed on the machine's shared WebSocket
   * server either. The shared server's own bind happens at node start, long before any of this.
   *
   * Narrow on purpose: without an applied port, or on any other failure, the error is
   * rethrown as it was, so a genuinely broken build still fails once rather than twice. Only a
   * REMEMBERED port arms the retry — the behaviour that predates
   * `strand-nodes-take-their-listen-ports-from-a-configured-block` — so a strand this node
   * holds no port record for pays nothing for it.
   */
  private async createStrandNode<T>(
    strandId: string,
    build: (listenAddrs: string[] | undefined) => Promise<T>,
    zeroedListenAddrs: string[] | undefined,
    remembered: RememberedListenPorts | undefined
  ): Promise<T> {
    try {
      return await build(remembered?.listenAddrs ?? zeroedListenAddrs);
    } catch (error) {
      if (!remembered || remembered.applied.length === 0 || !isListenAddrBindFailure(error)) {
        throw error;
      }
      log('strand %s: the remembered listen port(s) for %o could not be bound, so the node is rebuilt on a '
        + 'fresh one: %s', strandId, remembered.applied, describeThrown(error));
      return await build(zeroedListenAddrs);
    }
  }

  /**
   * Read back the direct listen ports `node` bound: cache them for {@link strandPortReport}, and
   * save them so the next build of this strand asks for the same ones
   * (`strand-listen-ports.ts`).
   *
   * The cache is filled whatever the config says, because what a node bound is a fact about the
   * node and a manager has to read it to open the port. The SAVE is a no-op without a store,
   * without a direct listen entry of our own, and when the ports already held are the ones just
   * bound — a persisted save rewrites the party's whole snapshot, so an unchanged map must not
   * write.
   *
   * Keyed on the ZEROED entries, not the ones the node was built with: that is what makes a
   * remembered port findable on the next build (see the module doc's keying rules).
   *
   * Fire-and-log, like every node-local write on a bring-up path: the store's contract makes
   * the value visible synchronously, and a failed persist costs this strand its port on the
   * next restart rather than costing it its launch now.
   */
  private recordBoundListenPorts(
    strandId: string,
    node: Libp2p,
    zeroedListenAddrs: string[] | undefined,
    store: StrandListenPortStore | undefined
  ): void {
    const bound = boundTransportAddrs(node, `strand ${strandId}`);
    this.strandBoundPorts.set(strandId, boundDirectPorts(bound));
    if (!store || !zeroedListenAddrs || zeroedListenAddrs.length === 0) {
      return;
    }
    const ports = boundListenPorts(zeroedListenAddrs, bound);
    if (!ports || sameListenPorts(store.load(strandId)?.ports, ports)) {
      return;
    }
    log('strand %s: remembering the listen ports it bound: %o', strandId, ports);
    void store.save(strandId, { version: STRAND_LISTEN_PORTS_VERSION, ports }).catch((error: unknown) => {
      log('strand %s: saving the bound listen ports failed (continuing): %o', strandId, error);
    });
  }

  /**
   * The database phase of a runtime build, on the libp2p node already attached: create the
   * StrandDatabase, initialize it, then publish it or arm its first-sync gate. Run by
   * {@link buildStrandRuntime} and again by each {@link retryUnreachableJoin}, with a new
   * StrandDatabase per attempt.
   *
   * Returns `'awaiting-peer'` when initialize failed only because no machine that can answer for
   * the strand's blocks was reachable: that attempt's database is closed and the node keeps
   * running. Any other failure throws, with the attempt's database left with its gate for
   * {@link releaseRuntime} to close.
   *
   * A client node's database (`roles.strandCohortMember: false`) is published as soon as it
   * initializes, like a founder's: see the first-sync decision below.
   */
  private async buildStrandDatabase(
    instance: StrandInstance,
    config: StartStrandConfig,
    node: Libp2pNodeWithRepo
  ): Promise<StrandDatabaseBuild> {
    const strandId = instance.strandId;
    // Held by the first-sync gate (registered before initialize) rather than attached
    // to the instance: a failed init is then cleaned up through the gate (close() is safe on
    // a partially-initialized db), and the app only ever sees `instance.database` once this
    // machine is allowed to write to the strand.
    let t0 = performance.now();
    const partyMachines = this.partyMachines.get(strandId);
    const localWrites = this.localWrites.get(strandId);
    const strandDb = new StrandDatabase({
      strandId,
      sAppConfig: config.sAppConfig,
      libp2pNode: node,
      // Absent on a client, which coordinates no writes; the database then connects without one.
      coordinatedRepo: node.coordinatedRepo,
      // Founder bootstrap inputs: the strand's type drives which membership rows
      // are written, and the PARTY's own key (partyMemberPrivateKey, resolved by the
      // caller from the control-layer StrandPartyKey row) derives the founding
      // Member/Manager key. The row's shared MemberPrivateKey rides along as the
      // read-gating secret only — it derives nobody's identity.
      strandType: config.strandRow.Type,
      memberPrivateKey: config.strandRow.MemberPrivateKey ?? undefined,
      partyMemberPrivateKey: config.partyMemberPrivateKey,
      founder: config.founder,
      // The founding transaction carries this machine's MemberPeer binding unless the
      // reconciler that would otherwise write it is disarmed (see buildStrandRuntime).
      bindFounderPeer: config.membershipReconciliation?.enabled !== false,
      onCommitDurability: config.onCommitDurability,
      onCommitHeld: config.onCommitHeld,
      onFounderBootstrapped: async () => {
        // A stop during the bootstrap has closed the store, which then reads as one that keeps no blocks.
        if (this.isCurrentRuntime(instance, node)) {
          await config.onFounderBootstrapped?.(strandId);
        }
      },
      offline: this.offlineDatabaseConfig(strandId, config.offline, this.offlineCohortGate(strandId, node)),
      appSchema: config.appSchema,
      ...(partyMachines && { partyMachines: () => partyMachines.machines() }),
      // The runtime's in-flight write marker, so this build's own membership writes are excluded
      // from what its arrival detector reports. Absent only for a database built outside
      // `buildStrandRuntime`, which has no detector to confuse.
      ...(localWrites && { localWrites })
    });
    const storageRepo = node.storageRepo;
    const gate = new StrandFirstSyncGate({
      label: strandId,
      database: strandDb,
      onHeaderHeld: () => this.publishDatabase(instance, strandDb),
      subscribeStorageChanges: storageRepo && ((onChange) => storageRepo.onAnyCollectionChange(onChange))
    }, config.firstSync);
    this.firstSyncGates.set(strandId, gate);
    // Judged before initialize, not at the first probe: initialize itself fetches and keeps the
    // schema catalog's blocks (three on a first join of the message-cost strand), so the store is
    // never empty by then. A first join listens from here, so a member's push landing while the
    // database initializes is heard (initialize's own catalog fetch raises no change event). A
    // node with no change feed could not hear that push, so it probes at once as before.
    // `storageRepo !== undefined` is also what keeps this off a client: a client's node builds
    // no storage repo, so `strandStoreEmpty` is never reached on one even now that a client has
    // storage of its own.
    const firstJoin = config.founder !== true && storageRepo !== undefined && await this.strandStoreEmpty(strandId);
    if (firstJoin) {
      gate.listen();
    }
    try {
      await strandDb.initialize();
    } catch (error) {
      // The two shapes of "nobody who can answer for this strand's blocks is reachable yet": a
      // cohort member that could not be asked (a joining replica whose seed is silent, a founder
      // whose cohort is), and no coordinator resolvable at all (a client, whose own cohort is
      // empty by construction, so every block falls through to `findCoordinator`). Any other
      // failure — a schema that cannot apply here, a refused signature — fails the launch, which
      // is what matching one error class by type each buys over reading the message.
      if (!isCohortUnreachableRead(error) && !isNoCoordinatorResolved(error)) {
        throw error;
      }
      await this.discardDatabaseAttempt(strandId, gate);
      log('Strand %s: no machine that can answer for this strand is reachable yet, so this launch ' +
        'cannot build its database (%s); its runtime stays up and the build is retried every %dms',
        strandId, describeThrown(error), UNREACHABLE_JOIN_RETRY_MS);
      return 'awaiting-peer';
    }
    timing('[buildStrandRuntime:%s] strandDatabase.initialize: %dms', strandId, Math.round(performance.now() - t0));
    if (this.firstSyncGates.get(strandId) !== gate) {
      // A stop released the runtime while initialize ran, closing this database through its
      // gate part-way; close what initialize finished after that.
      await strandDb.close();
      return 'released';
    }
    this.forgetAppliedAttach(strandId, config.sAppConfig, strandDb);

    // The first-sync write gate. A founder just wrote the Header in its bootstrap; any
    // other machine may commit only once it holds the Header — which it can only have
    // received from a peer (now, or on an earlier run over the same store) — and has read
    // each other Strand table and each App table once, so their collections are fetched
    // too. Publishing the database is what makes the strand writable to the app; until
    // then the instance stays `'syncing'` and the gate re-probes when data lands. This first
    // probe goes through the gate, so what it finds held is not read again. Everything armed
    // after the database phase reads the live database lazily, so the reconciler and enforcer
    // wait with it — and a publish kicks the reconciler when the wait ends, so a joiner's
    // membership rows land with the strand rather than one retry later. A joiner holding a
    // staged invitation goes further: its database is withheld from the APP until that pass
    // decides the party's seat ({@link membershipPublishHolds}).
    //
    // A first join (the store held nothing when this build began) on which nothing has landed yet
    // skips this probe: a member's peer-join catch-up is pushing it the same blocks, and the probe
    // would fetch them one read at a time meanwhile. The gate probes when that push lands, or at
    // its backstop. A first join the push already reached, and a store that held anything (a
    // restart, a hibernation wake), probe at once, so re-attaching offline is not delayed.
    t0 = performance.now();
    const awaitPush = firstJoin && !gate.heardDataSinceProbe;
    if (awaitPush) {
      log('Strand %s: first join over an empty store; waiting for a member\'s push before the first sync probe', strandId);
    }
    // A client is treated as synced, like a founder. The gate stops a joining machine inventing a
    // collection while it is the whole cohort for every block; a client is in no cohort, so a
    // write with no serving machine reachable resolves no coordinator and fails instead of
    // committing locally — there is no fork to prevent. Gating it would also be wrong in itself:
    // its probe reads would be remote reads repeated on the backstop (it has no storage change
    // feed to wake it), and while the database was withheld the app could neither write nor
    // queue. So on a client `addStrand` resolving means the database is open, not that a member
    // has been reached: the first read or write fails, retryably, until a serving machine is
    // reachable (docs/strands/first-sync.md). The gate object stays as the handle
    // `releaseRuntime` closes the database through.
    const client = !config.roles.strandCohortMember;
    const synced = config.founder === true || client || (!awaitPush && await gate.probeOnce());
    timing('[buildStrandRuntime:%s] first-sync probe: %dms', strandId, Math.round(performance.now() - t0));
    if (this.firstSyncGates.get(strandId) !== gate) {
      // A stop released the runtime during the probe and closed this database through its gate.
      return 'released';
    }
    if (synced) {
      this.publishDatabase(instance, strandDb);
    } else {
      gate.start();
      // Both launches that arm the gate: one that never deferred, and a deferred build that has
      // now read the catalog and is waiting for the tables. The second is a change out of
      // `'awaiting-member'` — the recovery an app could not see at all.
      this.reportSyncPhase(strandId, 'first-sync');
    }
    return 'built';
  }

  /**
   * One build's {@link StrandDatabaseOffline}: the strand's journal, which the database resolves as
   * it initializes (a throw or rejection fails the build), the strand's mode, which it reads each
   * time it applies it, and the gate its queue asks, when one could be built.
   */
  private offlineDatabaseConfig(
    strandId: string,
    offline: StartStrandConfig['offline'],
    cohortReachability: ICohortReachability | undefined
  ): StrandDatabaseOffline | undefined {
    if (!offline) {
      return undefined;
    }
    const { journal, initialMode: _initialMode, ...listeners } = offline;
    return {
      ...listeners,
      journal: () => journal(strandId),
      mode: () => this.currentOfflineMode(strandId, offline),
      ...(cohortReachability && { cohortReachability })
    };
  }

  /**
   * The gate a build's offline queue asks: the node's own, closed also while the party has
   * machines holding the strand that this node is alone in a cohort without
   * (`cohortGateWaitingForMachines`). None when the launch tracks no party machines (no offline
   * mode, or no party-machine seam), or when the node carries no gate or key network to compose
   * over; the queue then asks the node's own gate, as before.
   */
  private offlineCohortGate(strandId: string, node: Libp2pNodeWithRepo): ICohortReachability | undefined {
    const partyMachines = this.partyMachines.get(strandId);
    if (!partyMachines) {
      return undefined;
    }
    if (!node.cohortReachability || !node.keyNetwork) {
      log('Strand %s: its node carries no %s, so its offline queue does not wait for the party\'s machines',
        strandId, node.cohortReachability ? 'key network' : 'reachability gate');
      return undefined;
    }
    return cohortGateWaitingForMachines(node.cohortReachability, node.keyNetwork, node.peerId.toString(), partyMachines);
  }

  /** Ask the launcher for a rebuild when a machine removed from the party is in this runtime's seed. */
  private watchSeedForRemovedMachines(strandId: string, config: StartStrandConfig, machines: StrandPartyMachines): void {
    const { onRemovedMachineInSeed } = config;
    if (!onRemovedMachineInSeed) {
      return;
    }
    let announced = this.seedRemovalsAnnounced.get(strandId);
    if (!announced) {
      announced = new Set();
      this.seedRemovalsAnnounced.set(strandId, announced);
    }
    const seedPeers = new Set(groupAddrsByPeerId(config.bootstrapNodes ?? []).keys());
    watchRemovedMachinesInSeed(machines, seedPeers, announced, () => onRemovedMachineInSeed(strandId), strandId);
  }

  /**
   * The party's other machines known to STORE `strandId` ({@link StrandPartyMachines.machines},
   * clients already dropped) with no open connection from its strand
   * node: what an offline queue reporting `waitingFor: 'cohort'` may be waiting for
   * (`docs/strands/writes.md` → "Waiting for the party's own machines"). Empty for a strand not tracked
   * or not running here, and on a launch that tracks no party machines.
   */
  unreachedPartyMachines(strandId: string): readonly PartyStrandPeer[] {
    const partyMachines = this.partyMachines.get(strandId);
    const node = this.instances.get(strandId)?.libp2pNode;
    if (!partyMachines || !node) {
      return [];
    }
    const connected = new Set(node.getConnections()
      .filter((connection) => connection.status === 'open')
      .map((connection) => connection.remotePeer.toString()));
    return partyMachines.machines().filter((machine) => !connected.has(machine.strandPeerId));
  }

  /**
   * The strand's block store, open on this machine from its launch until it is stopped, hibernation
   * included. Undefined for any other strand, and nothing is opened to answer: `StorageConfig.open`
   * would create a store for a strand this machine does not run, and one opened beside a launch in
   * progress is a second open, which some backends refuse.
   */
  openBlockStorage(strandId: string): IRawStorage | undefined {
    return this.strandStorages.get(strandId)?.storage.blocks;
  }

  /**
   * Whether this strand's block store holds no block. False for a store that cannot list its
   * blocks, or whose listing fails, so such a launch probes at once.
   *
   * Unreachable on a client, even though a client now has storage: its only caller gates on
   * `storageRepo !== undefined`, and a client's node builds none (verified by inspection at
   * the `firstJoin` binding).
   */
  private async strandStoreEmpty(strandId: string): Promise<boolean> {
    const blocks = this.strandStorages.get(strandId)?.storage.blocks;
    if (!blocks?.listBlockIds) return false;
    try {
      for await (const _blockId of blocks.listBlockIds()) {
        return false;
      }
      return true;
    } catch (error) {
      log('Strand %s: listing the block store failed; probing first sync at once: %o', strandId, error);
      return false;
    }
  }

  /** Close a database attempt that failed to initialize, and drop its gate if it is still the registered one. */
  private async discardDatabaseAttempt(strandId: string, gate: StrandFirstSyncGate): Promise<void> {
    gate.stop();
    if (this.firstSyncGates.get(strandId) === gate) {
      this.firstSyncGates.delete(strandId);
    }
    await gate.database.close();
  }

  /**
   * Keep a launch `'syncing'` when its database could not be built because no machine that can
   * answer for the strand's blocks was reachable, and retry the database build every
   * {@link UNREACHABLE_JOIN_RETRY_MS} on the runtime already up. Which launches reach here and
   * why waiting beats refusing: `docs/strands/lifecycle.md` → "A launch with nobody to answer
   * waits". What makes each of them unable to build:
   *
   * - **A joining storage replica whose seed is silent.** Optimystic (since 1.11.0) will not rule
   *   a block never-created while any of a node's `bootstrapNodes` is unheard, so a joiner alone
   *   with an unreachable seed cannot build even the schema catalog: `strandDb.initialize()` fails
   *   `cohort-unreachable`.
   * - **A founder whose cohort is unreachable.** Its membership writes run inside `initialize()`
   *   and fail the same way. Normally a founder has no seed (no sibling runs the strand yet) and
   *   commits alone, so this is the founder given one.
   * - **A client** (`roles.strandCohortMember: false`) with no serving machine reachable. Its own
   *   cohort is empty by construction, so every block its launch touches falls through to
   *   `findCoordinator`, which resolves nobody at all: the schema catalog it opens first, and a
   *   client founder's membership writes. A node that serves no storage never coordinates a key,
   *   however isolated it is, so founding alone is not open to it either.
   *
   * Deferring gives every one of them the contract the first-sync gate gives a joiner that did
   * build: the strand stays tracked, {@link whenWritable} waits and rejects with the retryable
   * `StrandAwaitingFirstSyncError`, and the launch proceeds once a machine answers.
   *
   * The libp2p node, its connections and the background loops stay up meanwhile. A peer can
   * answer just after the schema read gave up on it — on a slow link it connects and its
   * peer-join backfill delivers the whole store — and the retry then builds the database, and
   * runs the first-sync probe, while that peer is still connected.
   */
  private deferUnreachableJoin(instance: StrandInstance): void {
    const strandId = instance.strandId;
    const timer = setTimeout(() => {
      this.unreachableJoinRetries.delete(strandId);
      void this.retryUnreachableJoin(instance);
    }, UNREACHABLE_JOIN_RETRY_MS);
    (timer as { unref?: () => void }).unref?.();
    this.unreachableJoinRetries.set(strandId, timer);
    // Reported from here rather than from the build that failed, and AFTER the retry is armed:
    // both callers of `buildStrandDatabase` decide for themselves whether to re-arm, and the
    // armed retry is the state `syncPhase` reads this phase off, so a handler that asks must not
    // be called before it is set.
    this.reportSyncPhase(strandId, 'awaiting-member');
  }

  /**
   * One retry scheduled by {@link deferUnreachableJoin}: the database phase again, on the
   * runtime still attached. Skipped when the strand was stopped or released since — a quiesce
   * releases it and the resume after rebuilds the whole runtime — or already has a database.
   * A failure other than an unreachable machine releases the runtime and marks the strand
   * `'error'`, as a failed resume does, unless it is a refusal of a claim's schema the replica
   * can fall back from ({@link buildJoinDatabaseOrReplica}).
   */
  private async retryUnreachableJoin(instance: StrandInstance): Promise<void> {
    const strandId = instance.strandId;
    const config = this.launchConfigs.get(strandId);
    // Every strand node is built by `buildStrandRuntime`, as a node carrying db-p2p's attachments
    // (a client's without a coordinated repo).
    const node = instance.libp2pNode as Libp2pNodeWithRepo | undefined;
    // `liveDatabase` covers all three places a database this runtime already built can be:
    // published, withheld for the party's seat, or behind the first-sync gate. Rebuilding over
    // any of them would strand an open database.
    if (!config || !node || !this.isCurrentRuntime(instance, node) || this.liveDatabase(strandId)
      || this.isQuiescing(strandId)) {
      return;
    }
    let build: StrandDatabaseBuild;
    try {
      // Tracked like any runtime build, so a wake, a quiesce or an sApp attach waits for it
      // rather than acting on a database that is still initializing.
      build = await this.trackRuntimeBuild(strandId, this.buildJoinDatabaseOrReplica(instance, config, node));
    } catch (error) {
      if (!this.isCurrentRuntime(instance, node)) {
        log('Strand %s: a database retry failed after its runtime was released: %o', strandId, error);
        return;
      }
      await this.releaseRuntime(instance).catch((cleanupErr) => {
        log('Strand %s: releasing the runtime after a failed database retry also failed: %o', strandId, cleanupErr);
      });
      instance.status = 'error';
      instance.error = describeThrown(error);
      log('Strand %s: building the database of a launch that was waiting for a reachable machine failed: %s',
        strandId, instance.error);
      return;
    }
    if (build === 'awaiting-peer' && this.isCurrentRuntime(instance, node) && !this.isQuiescing(strandId)) {
      this.deferUnreachableJoin(instance);
    }
  }

  /**
   * A deferred join's database phase ({@link buildStrandDatabase}), run once more as the replica
   * when it fails on the schema of a claim that has not applied yet ({@link revertRefusedAttach}).
   * The failed attempt's database is closed first: a failure leaves it registered with its gate.
   * `'released'` when a stop began while it closed.
   */
  private async buildJoinDatabaseOrReplica(
    instance: StrandInstance,
    config: StartStrandConfig,
    node: Libp2pNodeWithRepo
  ): Promise<StrandDatabaseBuild> {
    try {
      return await this.buildStrandDatabase(instance, config, node);
    } catch (error) {
      const replicaConfig = this.isCurrentRuntime(instance, node)
        ? this.revertRefusedAttach(instance, config.sAppConfig, error)
        : undefined;
      if (!replicaConfig) {
        throw error;
      }
      const failedAttempt = this.firstSyncGates.get(instance.strandId);
      if (failedAttempt) {
        await this.discardDatabaseAttempt(instance.strandId, failedAttempt);
      }
      if (!this.isCurrentRuntime(instance, node) || instance.status === 'stopping') {
        // A stop that began while the failed attempt closed found no gate to release, so a
        // database built now would outlive the stop, open and unreleased.
        return 'released';
      }
      return await this.buildStrandDatabase(instance, replicaConfig, node);
    }
  }

  /** Whether `instance` is still tracked, with `node` still its runtime's libp2p node. */
  private isCurrentRuntime(instance: StrandInstance, node: Libp2p): boolean {
    return !this.stopping && this.instances.get(instance.strandId) === instance && instance.libp2pNode === node;
  }

  /**
   * Release an instance's strand-network runtime: stop the relay supervisors and
   * the other background loops, close the StrandDatabase, then stop the libp2p
   * node (construction order in reverse), clearing both fields and zeroing
   * connectedPeers. Tolerant of partially-built state — either handle may be
   * absent — so it doubles as rollback for a failed `buildStrandRuntime`. Shared
   * by `quiesceStrand`, `stopStrand`, and that rollback path.
   *
   * Leaves `strandStorages` untouched by design — the storage and its cache lease outlive the
   * runtime they were built into, which is what makes a resume warm. Only `stopStrand` releases
   * the lease.
   */
  private async releaseRuntime(instance: StrandInstance): Promise<void> {
    // Relay supervisors FIRST of all — before anything below is torn down — so no
    // re-drive is scheduled against a node being stopped. `stop()` is synchronous
    // and never awaits a drive, so a relay that is down cannot delay this teardown.
    // `stop()` also cancels the drive already in flight, so an attempt started
    // moments before this does not keep dialing and polling the node the lines
    // below are stopping; its result is discarded either way.
    const unreachableJoinRetry = this.unreachableJoinRetries.get(instance.strandId);
    if (unreachableJoinRetry !== undefined) {
      clearTimeout(unreachableJoinRetry as ReturnType<typeof setTimeout>);
      this.unreachableJoinRetries.delete(instance.strandId);
    }
    // A phase belongs to the runtime it was entered in: a resume starts the waits over, and the
    // first one it enters is a change however this run ended.
    this.syncPhases.delete(instance.strandId);
    const relaySupervisors = this.relaySupervisors.get(instance.strandId);
    if (relaySupervisors) {
      relaySupervisors.forEach((supervisor) => supervisor.stop());
      this.relaySupervisors.delete(instance.strandId);
    }
    this.peerRedials.get(instance.strandId)?.stop();
    this.peerRedials.delete(instance.strandId);
    // The WebRTC upgrade service before the node it dials on: its stop() also aborts the attempt
    // in flight, so a hibernating strand holds no ICE negotiation open.
    this.webrtcUpgrades.get(instance.strandId)?.stop();
    this.webrtcUpgrades.delete(instance.strandId);
    // The admission presenter here, with the other things that dial: it opens no further stream
    // against a node being stopped. Its handler half is unregistered further down, immediately
    // before the node stop — everything between the membership reconciler's stop below and the
    // publish hold's release must stay synchronous (see that block's comment). The grants a
    // proof earned go with the enforcer below, which clears them in stop(): a grant is evidence
    // shown over a transport this runtime is dropping, so a resume re-proves rather than
    // inheriting grants against a session that no longer exists.
    this.admissionPresenters.get(instance.strandId)?.stop();
    this.admissionPresenters.delete(instance.strandId);
    // The party-machine tracker with the loop and gate that read it; a resume reads afresh.
    this.partyMachines.get(instance.strandId)?.stop();
    this.partyMachines.delete(instance.strandId);
    // Backfill next — before the database closes and the libp2p node stops — so
    // no NEW catch-up push is issued against a torn-down transport. A push already
    // in flight is not awaited; it fails into the module's own per-chunk catch.
    const backfill = this.backfills.get(instance.strandId);
    if (backfill) {
      backfill.stop();
      this.backfills.delete(instance.strandId);
    }
    // The arrival detector with the backfill, before the database closes and the node stops: a
    // hibernating strand must leave no listener on a stopped node, and the teardown's own last
    // reads must not be reported as another machine's activity. A resume builds a fresh detector,
    // disarmed until its database is published again.
    const activityDetector = this.activityDetectors.get(instance.strandId);
    if (activityDetector) {
      activityDetector.disarm();
      this.activityDetectors.delete(instance.strandId);
    }
    // The detector's in-flight write marker goes with it: the next launch gets its own, and the
    // database this one was bound to is about to close.
    this.localWrites.delete(instance.strandId);
    // The revoked-peer enforcer goes with the runtime it gated: a resume
    // rebuilds it with a fresh (initially empty, fail-open) snapshot.
    const revocationEnforcer = this.revocationEnforcers.get(instance.strandId);
    if (revocationEnforcer) {
      revocationEnforcer.stop();
      this.revocationEnforcers.delete(instance.strandId);
    }
    // The membership reconciler likewise: a resume rebuilds it and re-runs the
    // idempotent ladder, which is what makes resume-after-partial-join heal. Retired rather
    // than stopped in place, so the pass this stop cuts short cannot leave a hibernating strand
    // recorded as unseated for its next resume to answer with
    // ({@link retireMembershipReconciler}). Not awaited: a quiesce does not wait out the pass.
    this.retireMembershipReconciler(instance.strandId);
    // A still-gated database (a joiner that never received the Header, or a launch whose
    // initialize() failed) is closed through its gate; one withheld for the party's seat
    // through the hold; a published one through the instance. Never more than one — a publish
    // moves the handle from the gate to the hold, and from the hold to the instance.
    const gate = this.firstSyncGates.get(instance.strandId);
    if (gate) {
      gate.stop();
      this.firstSyncGates.delete(instance.strandId);
      this.rememberQueue(instance.strandId, gate.database);
      await gate.database.close();
    }
    // Forgotten BEFORE the first await of a held strand's release, so a report arriving
    // mid-teardown finds nothing to publish. Belt to the loop's retirement above, which is what
    // actually drops that report ({@link retireMembershipReconciler}); the order is kept because
    // it costs nothing and a held strand has no gate, so nothing above this awaits.
    const held = this.membershipPublishHolds.get(instance.strandId);
    if (held) {
      this.membershipPublishHolds.delete(instance.strandId);
      this.rememberQueue(instance.strandId, held);
      await held.close();
    }
    if (instance.database) {
      this.rememberQueue(instance.strandId, instance.database);
      await instance.database.close();
      instance.database = undefined;
    }
    // The admission handler, last before the node it is registered on: a resume registers it
    // afresh rather than leaving one bound to a transport that is gone.
    const admissionService = this.admissionServices.get(instance.strandId);
    if (admissionService) {
      this.admissionServices.delete(instance.strandId);
      await admissionService.shutdown();
    }
    if (instance.libp2pNode) {
      await instance.libp2pNode.stop();
      instance.libp2pNode = undefined;
    }
    // The bound ports go with the node that bound them: nothing is listening on them now. The
    // strand's CLAIM on its range ports is deliberately kept — a hibernating strand must come
    // back on the same port, and this is the path a quiesce takes.
    this.strandBoundPorts.delete(instance.strandId);
    instance.connectedPeers = 0;
  }

  /**
   * One {@link superviseRelayReservation} per relay dial addr, each over exactly
   * that relay so "held" is judged per relay (`circuitMultiaddrsVia`) and losing
   * one relay re-drives only that one. They are the only thing that fills the node's
   * search slots once the node is built with libp2p's relay discovery off
   * (`nodeTransportsOption`). Default retry timings — the control node's (2 s
   * doubling to 60 s between failed attempts, a 5 s liveness check while held). Each DRIVE's
   * own deadline is counted in link round trips at this host's declared
   * `network.linkRoundTripMs` (`link-budget.ts`), so the same declaration that lengthens the
   * control node's drive lengthens these.
   *
   * Each supervisor's `beforeRedrive` is the caller's
   * {@link StartStrandConfig.announceDelegateToRelay} for THIS relay and THIS
   * node's peer id, so a re-drive after a relay restart is preceded by a fresh
   * delegate grant on the relay about to be dialed. Returns `[]` when no relay is
   * configured — the strand then simply has no circuit listener to fill.
   */
  private startRelaySupervisors(
    strandId: string,
    node: Libp2pNodeWithRepo,
    relayDialAddrs: readonly string[],
    config: StartStrandConfig
  ): RelayReservationSupervisor[] {
    if (relayDialAddrs.length === 0) {
      return [];
    }
    const announce = config.announceDelegateToRelay;
    const delegatePeerId = node.peerId.toString();
    const timeoutMs = relayReservationBudgetMs(config.network?.linkRoundTripMs);
    return relayDialAddrs.map((relayAddr) => superviseRelayReservation(node, [relayAddr], {
      timeoutMs,
      ...(announce && { beforeRedrive: () => announce(strandId, relayAddr, delegatePeerId) })
    }));
  }

  /**
   * Register this strand's inbound admission handler and, when this machine holds a key it can
   * prove with, start its presenter (`strand-admission-protocol.ts`). Gated on the caller
   * holding an enforcer, which is the same gate the deny set has: a closed strand with
   * enforcement armed. A node that disarmed enforcement neither judges proofs nor presents
   * one, which is what keeps `enabled: false` a complete opt-out.
   *
   * Both go into their maps before anything can fail, so the failure rollback
   * ({@link releaseRuntime}) tears them down like every other runtime component. The handler's
   * registration is awaited — it is the one part a build must not continue without, since a
   * strand that cannot answer a proof silently refuses every machine that needs one. The
   * presenter is not awaited: its first sweep dials the strand's other machines, and bring-up
   * must not wait on them.
   */
  private async startAdmissionExchange(
    strandId: string,
    node: Libp2pNodeWithRepo,
    config: StartStrandConfig,
    revocationEnforcer: StrandRevocationEnforcer,
    relayDialAddrs: readonly string[]
  ): Promise<void> {
    const service = new StrandAdmissionService({
      strandId,
      judge: revocationEnforcer,
      // How long a proof this machine cannot place YET is held open before it is refused,
      // at this node's own declared link (`strand-admission-protocol.ts` → "Holding a proof
      // that is only early").
      holdMs: recordArrivalHoldMs(config.network?.linkRoundTripMs),
      // Re-offer the store the moment a grant places: the same "the verdict changed, re-offer to
      // everyone connected" path the control network drives on a membership change, with the
      // backfill's own debounce, caught-up and backoff rules applying unchanged. Why a grant has
      // to be the trigger is on `StrandAdmissionServiceOptions.onGranted`.
      //
      // Looked up in `backfills` at CALL time rather than captured, so this and the backfill's
      // own construction stay order-independent; a strand whose backfill is inert (a client, or
      // no per-strand storage) simply has no entry and this is a no-op.
      onGranted: () => void this.backfills.get(strandId)?.scheduleConnectedPeers()
    });
    this.admissionServices.set(strandId, service);
    await service.initialize(node);

    const presenter = new StrandAdmissionPresenter({
      strandId,
      node,
      // Read per sweep, never captured: a staged invitation is settled between sweeps, and
      // `rekeyParty` replaces the retained config under a running instance.
      provingKeys: () => admissionProvingKeys(this.launchConfigs.get(strandId) ?? config),
      bootstrapAddrs: config.bootstrapNodes ?? [],
      // The strand's relays serve no admission handler, and this node stays connected to each
      // of them — the same exclusion the redial loop makes, by the same peer ids.
      excluded: new Set(groupAddrsByPeerId([...relayDialAddrs]).keys()),
      linkRoundTripMs: config.network?.linkRoundTripMs,
      onStalled: (stall) => config.onAdmissionStalled?.({ strandId, ...stall })
    });
    this.admissionPresenters.set(strandId, presenter);
    presenter.start();
  }

  /**
   * Wait for every relay supervisor's first attempt to settle, concurrently, and log
   * the ones that landed nothing. Never throws — a strand whose relay is unreachable
   * at launch still comes up, with its supervisors retrying in the background.
   */
  private async awaitFirstRelayAttempts(strandId: string): Promise<void> {
    const supervisors = this.relaySupervisors.get(strandId) ?? [];
    if (supervisors.length === 0) {
      return;
    }
    await Promise.all(supervisors.map((supervisor) => supervisor.firstAttempt));
    supervisors.forEach((supervisor) => {
      if (supervisor.lastError !== null) {
        log('Strand %s: relay reservation not held after the first attempt (retrying in the background): %s',
          strandId, supervisor.lastError);
      }
    });
  }

  /**
   * Forget the strand's storage entry and release this strand's lease on its block cache. The
   * cache is emptied and unregistered from the shared pool only if no other scope still holds a
   * lease over that location. Called only where the strand's whole lifetime ends (`stopStrand`,
   * and the failed-launch rollback) — never on a quiesce, which is what keeps a wake warm.
   *
   * Nothing is CLOSED here: `StorageConfig.open` returns a `NodeStorage`, whose handle stays the
   * embedder's to close once the node has stopped (`types.ts`). Dropping the entry is what lets
   * a relaunch of the same strand open the scope again.
   */
  private async disposeStrandStorage(strandId: string): Promise<void> {
    const storage = this.strandStorages.get(strandId);
    if (!storage) {
      return;
    }
    this.strandStorages.delete(strandId);
    await releaseReadCacheLease(storage.lease, `strand ${strandId}`, log);
  }

  /**
   * Refresh a strand's revoked-peer deny set NOW — and, with it, run the
   * teardown sweep that hangs up every connected revoked peer.
   *
   * The gate already refreshes on its own when `Strand.Member` or
   * `Strand.MemberPeer` changes, a local `revokeMember`/`leaveStrand` included
   * (`strand-revocation-enforcer.ts` → "When the deny set is refreshed"). This
   * call is for a caller that wants to await the cut: it resolves once the sweep
   * has run.
   *
   * Quiet no-op — matching `quiesceStrand`'s posture — when the strand is not
   * tracked, is quiesced, is open, or has the gate disabled: in every one of
   * those cases there is no enforcer to refresh. Never rejects (the enforcer's
   * refresh contains its own failures), and resolves only once the sweep has
   * finished.
   */
  async refreshRevocationEnforcement(strandId: string): Promise<void> {
    const enforcer = this.revocationEnforcers.get(strandId);
    if (!enforcer) {
      log('refreshRevocationEnforcement: strand %s has no armed revocation enforcer', strandId);
      return;
    }
    await enforcer.refresh();
  }

  /**
   * A fresh membership invitation was staged for `strandId` (`CadreNode`'s
   * `adoptFormationMembershipInvite`): re-arm the strand's membership reconciler so the
   * invitation is attempted now rather than never — the loop finished during the first
   * join and would otherwise stay stopped until a relaunch. Quiet no-op when no reconciler
   * is armed: a first formation stages before the strand is added, and bring-up then arms
   * a loop that finds the invitation by itself. Returns at once; the pass runs on the
   * loop's own serialized chain and never rejects.
   */
  notifyMembershipInviteStaged(strandId: string): void {
    if (!this.rearmMembershipReconciler(strandId, 'a fresh invitation')) {
      log('notifyMembershipInviteStaged: strand %s has no armed membership reconciler — bring-up will find the invitation', strandId);
    }
    // An invitation is also a key the admission presenter can prove with, and it reads
    // the retained config per sweep — so the sweep is what has to happen now. Without
    // this, a strand joined on one machine of the party and started on another presented
    // nothing until its next launch. Quiet no-op when no presenter is registered, as
    // above: an open strand, a node with enforcement disabled, or a strand not yet added.
    this.admissionPresenters.get(strandId)?.sweepNow('a fresh invitation');
  }

  /**
   * The party's machines changed in the control database — a `StrandPeer` row, a `CadrePeer`
   * row or a tombstone arrived or was written here (`CadreNode`'s watch on those tables,
   * coalesced). Re-arm every armed membership reconciler, so a sibling's row is bound, or a
   * removed machine's binding cleared, within the watch's window rather than at the next
   * resume, and read every strand's party machines again, so an offline queue waits for a
   * machine as soon as its row arrives and stops waiting for one as soon as it is removed.
   * Table events carry no row keys, so every strand's loop and tracker is woken; a loop with
   * nothing to do confirms and stops again. Returns at once; each pass runs on its loop's own
   * serialized chain and never rejects.
   */
  notifyPartyPeersChanged(): void {
    for (const strandId of this.membershipReconcilers.keys()) {
      this.rearmMembershipReconciler(strandId, 'a change to the party\'s machines');
    }
    for (const partyMachines of this.partyMachines.values()) {
      partyMachines.refresh();
    }
  }

  /** Re-arm `strandId`'s membership reconciler for `cause`; `false` when none is armed. */
  private rearmMembershipReconciler(strandId: string, cause: string): boolean {
    const reconciler = this.membershipReconcilers.get(strandId);
    if (!reconciler) {
      return false;
    }
    void reconciler.rearm(cause);
    return true;
  }

  /**
   * Drop `strandId`'s membership reconciler from {@link membershipReconcilers} and stop it, in
   * that order; returns it so a caller that must know the loop can no longer write awaits its
   * `settle()`, and `undefined` when none is armed.
   *
   * The order is the whole point, and the reason every stop of a REGISTERED loop goes through
   * here rather than calling `stop()` at the site. `stop()` does not wait out the pass in
   * flight, and a pass cut short that way reports `'unobtainable'` on its way out with no reason
   * of its own — a teardown artefact, not this party's seat. Being absent from the map is what
   * makes the report seam in {@link armMembershipReconciler} drop it, so no teardown records a
   * strand as unseated (or announces {@link StartStrandConfig.onWritable} for one) on its way
   * down.
   */
  private retireMembershipReconciler(strandId: string): StrandMembershipReconciler | undefined {
    const reconciler = this.membershipReconcilers.get(strandId);
    if (!reconciler) {
      return undefined;
    }
    this.membershipReconcilers.delete(strandId);
    reconciler.stop();
    return reconciler;
  }

  /**
   * Build and start `instance`'s membership reconciler from `config`, for a closed strand that
   * carries the party's own membership key with the loop enabled; nothing otherwise. Called by
   * {@link buildStrandRuntime} after the database phase, and by {@link rekeyParty} over a
   * running instance with the re-keyed config. Every dependency is read per pass, never
   * captured, so the loop follows the instance through quiesce and resume.
   */
  private armMembershipReconciler(
    instance: StrandInstance,
    config: StartStrandConfig,
    revocationEnforcer: StrandRevocationEnforcer | undefined
  ): void {
    if (!armsMembershipReconciler(config)) {
      return;
    }
    const strandId = instance.strandId;
    // Declared before the loop it will hold, so the seat report below can check the report comes
    // from the loop this manager STILL holds for the strand: every teardown retires the loop
    // before stopping it ({@link retireMembershipReconciler}), and the pass that stop cuts short
    // is a teardown artefact rather than this party's seat. Identity rather than mere presence,
    // so a straggler outliving a quiesce-then-resume cannot answer for the runtime that replaced
    // it either. A holder object rather than a `let`, which `prefer-const` rejects: it cannot see
    // that the assignment has to wait for the construction the callback is an argument to.
    const armed: { loop?: StrandMembershipReconciler } = {};
    const reconciler = new StrandMembershipReconciler({
      label: strandId,
      partyMemberPrivateKey: config.partyMemberPrivateKey,
      // Read per pass, never captured — same lifecycle argument as the
      // enforcer's getNetwork: quiesce drops both handles.
      getDatabase: () => this.loopDatabase(instance)?.getDatabase(),
      getOwnPeerId: () => instance.libp2pNode?.peerId.toString(),
      pendingInvite: config.pendingMembershipInvite,
      partyPeers: config.partyPeers,
      // The enforcer's CURRENT snapshot view of this node's own peer id — the
      // reconciler stops rather than fight a self-revocation. Absent when the
      // gate is disarmed (fail-open: the loop just runs).
      isSelfRevoked: revocationEnforcer
        ? () => {
            const ownPeerId = instance.libp2pNode?.peerId.toString();
            return ownPeerId !== undefined && revocationEnforcer.isRevoked(ownPeerId);
          }
        : undefined,
      onRejoinBlocked: () => config.onRejoinBlocked?.(strandId),
      onPendingKeySeated: () => config.onPartyKeySeated?.(strandId),
      // The join is finished: this machine's own binding is in place and replicating, so
      // nothing needs re-presenting on the sweep's fifteen-minute interval. Only the interval
      // stops — the offer a new connection prompts, and the retry ladder behind it, stay
      // (`StrandAdmissionPresenter.stopSweeping`). Looked up at call time, so a reconciler
      // `rekeyParty` rebuilt over a running instance still quiets the presenter that instance
      // started.
      //
      // "Replicating" is read off THIS machine's database, so done says nothing about what any
      // other machine can see. A machine that missed the binding's commit refuses this peer and
      // leaves it out of its own cohort, which is what makes the refusal self-sustaining: it
      // cannot read the binding from the one machine that holds it. Stopping the presenter
      // outright here is what left such a pair wedged for a whole backstop interval
      // (`a-woken-closed-strand-machine-refuses-on-evidence-it-does-not-have`).
      //
      // That narrows, but does NOT close, the accepted tradeoff the wide-strand case rests on
      // (`debt-replication-proof-above-cohort-size`): a connection that is new or replaced now
      // carries an offer whether or not the binding has reached the far machine, and that
      // machine now re-reads its rows when it refuses — which on a wide strand can reach the
      // binding, since the refused peer is not the only machine holding it. What is still not
      // covered is a connection that STAYS UP past the grant's 30 minutes, which prompts no
      // offer; the NOTE on `strandNetworkMember` above carries that and its revisit condition.
      onDone: () => this.admissionPresenters.get(strandId)?.stopSweeping(),
      // Wired HERE rather than captured when the hold was taken, so the reconciler `rekeyParty`
      // rebuilds over a running instance keeps the hold releasable.
      onMembershipDecided: (outcome, reason) => {
        if (this.membershipReconcilers.get(strandId) !== armed.loop) return;
        this.recordSeatDecision(instance, outcome, reason);
      }
    }, config.membershipReconciliation);
    armed.loop = reconciler;
    this.membershipReconcilers.set(strandId, reconciler);
    reconciler.start();
  }

  /**
   * Move a tracked closed strand onto `partyMemberPrivateKey`, the party's membership key the
   * control record now names (a party key rotation finished here or replicated from the machine
   * that finished it: `strand-party-key-rotation.ts`). The retained launch config is replaced
   * with a fresh object carrying the key ({@link foundExistingStrand}'s idiom: the caller's
   * config object is not ours to rewrite), so every later resume rebuilds under it, and the
   * founder bootstrap a resume re-runs derives from it (insert-if-absent; the strand's rows
   * already hold the new key as member and manager, so it writes nothing). The running
   * instance's membership reconciler, which signs with the key, is stopped and awaited, then
   * rebuilt and started over the re-keyed config, so its next pass binds under the new key.
   *
   * A tracked instance with no party key before (a storage replica launched before the party's
   * row reached this node) is keyed the same way and gains its reconciler now rather than at its
   * next resume. A build in flight is waited out first, so the reconciler it arms is the one
   * replaced here rather than a second one beside it; a key the retained config already names
   * is answered before that wait, since the party key watch asks this for every tracked closed
   * strand on every change to the key tables.
   *
   * @returns `rekeyed` when a running instance's reconciler was rebuilt; `retained` when only the
   *   config changed (a hibernating instance, or one with the loop disabled); `unchanged` when
   *   the key already matched or the strand is open; `untracked` when the strand is not here.
   */
  async rekeyParty(strandId: string, partyMemberPrivateKey: string): Promise<'rekeyed' | 'retained' | 'unchanged' | 'untracked'> {
    const before = this.rekeyNeeded(strandId, partyMemberPrivateKey);
    if (before !== 'needed') {
      return before;
    }
    await this.settleRuntimeBuilds(strandId);
    const after = this.rekeyNeeded(strandId, partyMemberPrivateKey);
    if (after !== 'needed') {
      return after;
    }
    const instance = this.instances.get(strandId)!;
    const config = this.launchConfigs.get(strandId)!;
    const rekeyed: StartStrandConfig = { ...config, partyMemberPrivateKey };
    this.launchConfigs.set(strandId, rekeyed);
    // Retired, not stopped in place ({@link retireMembershipReconciler}): a loop signing with
    // the key being replaced speaks for nothing once the control record names another, and the
    // pass this stop cuts short must not be recorded as the party's seat. Settled before the
    // replacement is armed, so no two loops write for this strand at once.
    const retired = this.retireMembershipReconciler(strandId);
    if (retired) {
      await retired.settle();
    }
    if (!instance.libp2pNode || this.isQuiescing(strandId)) {
      log('rekeyParty: strand %s has no live runtime; the re-keyed config waits for its resume', strandId);
      return 'retained';
    }
    this.armMembershipReconciler(instance, rekeyed, this.revocationEnforcers.get(strandId));
    // The key the presenter proves with has just changed under it — the other way a
    // machine that could prove nothing at launch acquires a credential. Only on a key
    // that actually changed: `rekeyNeeded` answered `unchanged` above otherwise, and
    // sweeping on every party-key watch pass would present to every peer of every closed
    // strand for nothing.
    this.admissionPresenters.get(strandId)?.sweepNow('the party\'s membership key changed');
    const armed = this.membershipReconcilers.has(strandId);
    log('rekeyParty: strand %s re-keyed (%s)', strandId, armed ? 'membership reconciler rebuilt' : 'membership reconciliation disabled');
    return armed ? 'rekeyed' : 'retained';
  }

  /** Whether {@link rekeyParty} has anything to do for `strandId`: the retained config is a closed strand's and names another key. */
  private rekeyNeeded(strandId: string, partyMemberPrivateKey: string): 'needed' | 'unchanged' | 'untracked' {
    const config = this.launchConfigs.get(strandId);
    if (!config || !this.instances.has(strandId)) {
      return 'untracked';
    }
    return config.strandRow.Type !== 'c' || config.partyMemberPrivateKey === partyMemberPrivateKey ? 'unchanged' : 'needed';
  }

  /** The ids of every tracked closed strand, running or hibernating. */
  trackedClosedStrandIds(): string[] {
    return [...this.launchConfigs].filter(([, config]) => config.strandRow.Type === 'c').map(([strandId]) => strandId);
  }

  /**
   * Best-effort removal of THIS machine's own `Strand.MemberPeer` binding — the
   * self arm of `removeMemberPeer`, signed with the retained launch config's party
   * key. Called by `CadreNode.unpublishStrand` BEFORE the local stop, while the
   * strand database and transport are still live: after the unpublish commits, the
   * party's `StrandPartyKey` control row is gone, so no restart could ever sign
   * this removal again — the in-memory retained key is the last chance.
   *
   * Never throws. Quiet no-op for a strand that is untracked, open, or launched
   * without a party key; a quiesced (hibernating) strand, a strand whose offline queue
   * still holds transactions (the writer refuses with `StrandOfflineQueueBusyError`), or a
   * strand whose write quorum is already unreachable, leaves the stale binding behind with a log.
   * That is a smaller cost than it looks even under the allowlist: the binding stays joined to
   * the party's `Member` row, which `unpublishStrand` does not delete, so it keeps admitting
   * exactly the machine the other members were already serving — no peer gains access it did not
   * have. The remedy for a party that wants its seat gone is `leaveStrand` before
   * `unpublishStrand` — the documented order for a strand it manages — and having done that,
   * this clear is refused too, deliberately: with the member row gone the binding is no longer
   * stale but the strand's record that this machine's peer id is DENIED, which only a manager
   * may clear (docs/strands/admission.md → "What removal does to the network").
   * The strand's own membership reconciler is stopped —
   * and its in-flight pass awaited — FIRST, so a pass that was already past its
   * own stopped check cannot re-register the binding this is about to clear.
   *
   * A machine removed from the CADRE at the control layer is not cleared here either: the
   * party replaces its key in the strand instead (`strand-party-key-rotation.ts`), which
   * leaves that machine's binding an orphan the revoked-peer gate denies, and the membership
   * reconciler clears what a lagging sibling wrote under the new key.
   *
   * NOTE: deliberately NOT handled here (or anywhere yet): clearing the bindings of a party's
   * OTHER machines when the party unpublishes — the party still holds the key on every surviving
   * machine and can clear from any of them. Settled under the allowlist, which was the open
   * question: `unpublishStrand` leaves the party's `Member` row in place, so every leftover
   * binding stays joined to a LIVE member and admits precisely the machines the strand's other
   * members were already serving. It grants no new authority to anyone; it mis-credits diversity,
   * as before. A party that means to give up its seat calls `leaveStrand` first, which deletes
   * the member row and turns every one of those bindings into a denial.
   */
  async clearOwnMemberPeerBinding(strandId: string): Promise<void> {
    const instance = this.instances.get(strandId);
    const config = this.launchConfigs.get(strandId);
    if (!instance || !config || config.strandRow.Type !== 'c' || !config.partyMemberPrivateKey) {
      return;
    }
    const reconciler = this.retireMembershipReconciler(strandId);
    if (reconciler) {
      await reconciler.settle();
    }
    // A database withheld for the party's seat counts: the loop is stopped and settled, and the
    // app holds no handle at all, so nothing competes for it.
    //
    // NOTE: a hold still in place here is deliberately NOT released. `unpublishStrand`, the only
    // caller, detaches the strand on the next line, and announcing a strand being torn down
    // would be worse than the hold its release closes anyway. Retiring the loop rather than
    // stopping it in place is what makes that true of the pass the stop cuts short as well
    // ({@link retireMembershipReconciler}). A future caller that leaves the strand RUNNING must
    // release the hold itself — the loop it would otherwise wait on is now permanently stopped.
    const db = this.loopDatabase(instance)?.getDatabase();
    const peerId = instance.libp2pNode?.peerId.toString();
    if (!db || !peerId) {
      log('clearOwnMemberPeerBinding: strand %s has no live runtime — own MemberPeer binding left in place', strandId);
      return;
    }
    try {
      // Background write on the app's database: never join a transaction the app has open, and
      // never wait behind its offline queue (the writer refuses both; the catch below logs it).
      await removeMemberPeer(db, {
        memberKeyPair: strandMemberKeyPair(config.partyMemberPrivateKey),
        peerId
      }, { joinOpenTransaction: false });
      log('clearOwnMemberPeerBinding: strand %s — own binding for peer %s cleared', strandId, peerId);
    } catch (error) {
      log('clearOwnMemberPeerBinding: strand %s — best-effort clear failed (strand may already be unreachable): %o',
        strandId, error);
    }
  }

  /**
   * Quiesce a strand: release its strand-network resources (stop the libp2p node,
   * close the StrandDatabase) while RETAINING the instance record — identity,
   * sAppInfo, keys, latency hint, metadata — and its launch config so it can be
   * resumed later, then mark it `hibernating`. Mechanically this is `stopStrand` minus
   * the instance/config deletion. A tracked strand with no runtime left (a failed
   * rebuild already released it) is only marked; an untracked one is left alone.
   *
   * Ordered with {@link resumeStrand} (see {@link transitions}): it starts once the resume
   * or launch build before it has settled, so it releases a finished runtime, and the
   * status write is its last step, so a resume requested meanwhile writes after it. A call
   * made while another quiesce is the latest request joins it. A failed release leaves the
   * status as it was and rejects.
   */
  async quiesceStrand(strandId: string): Promise<void> {
    const previous = this.transitions.get(strandId);
    if (previous?.kind === 'quiesce') {
      log('quiesceStrand: strand %s — joining the quiesce already requested', strandId);
      return previous.operation;
    }
    const operation = this.runQuiesce(strandId, previous);
    this.holdTransition(strandId, { kind: 'quiesce', operation });
    return operation;
  }

  /** Body of {@link quiesceStrand}. */
  private async runQuiesce(strandId: string, previous: RuntimeTransition | undefined): Promise<void> {
    await this.settleTransition(strandId, previous);
    await this.settleRuntimeBuilds(strandId);
    const instance = this.instances.get(strandId);
    if (!instance) {
      log('quiesceStrand: strand %s not found', strandId);
      return;
    }
    if (instance.libp2pNode || instance.database) {
      log('Quiescing strand instance: %s', strandId);
      await this.releaseRuntime(instance);
      log('Strand %s quiesced (resources released, instance retained)', strandId);
    } else {
      log('quiesceStrand: strand %s already quiesced', strandId);
    }
    instance.status = 'hibernating';
  }

  /**
   * Whether the latest runtime transition requested for `strandId` is a quiesce that has
   * not finished. Its handles may still be attached and its status still live, but it is on
   * its way to `hibernating`, so a caller that needs it up must {@link resumeStrand} it — the
   * resume runs after the quiesce — rather than treat it as live.
   */
  isQuiescing(strandId: string): boolean {
    return this.transitions.get(strandId)?.kind === 'quiesce';
  }

  /**
   * Resume a previously-quiesced strand: rebuild its libp2p node + StrandDatabase
   * from the retained launch config and re-attach them, transitioning it back to
   * `active`. `overrides` re-applies volatile inputs that may have changed since
   * launch (the cohort `bootstrapNodes` seed and the strand's `servingMachines`
   * count) and updates the retained config so a later resume reuses the latest
   * values. Returns the live instance unchanged if it is already running.
   *
   * Overlapping calls share one rebuild: a call made while a resume is the latest request
   * for the strand — a wake landing during a check-in — joins it and settles exactly as it
   * does, `'error'` status included. The joiner's own `overrides` are ignored; the first
   * resume's seed wins, and both callers resolved the cohort seed moments apart. A call made
   * while a quiesce is the latest request runs after that quiesce and rebuilds (see
   * {@link transitions}), and one made while `startStrand` is still building waits for that
   * build rather than starting a second.
   */
  async resumeStrand(strandId: string, overrides?: ResumeStrandOverrides): Promise<StrandInstance> {
    if (this.stopping) {
      throw new Error('StrandInstanceManager is stopping');
    }
    // No `await` between this read and `holdTransition`, or a second caller slips through
    // and builds.
    const previous = this.transitions.get(strandId);
    if (previous?.kind === 'resume') {
      log('resumeStrand: strand %s — joining the resume already in flight', strandId);
      return previous.operation;
    }
    const operation = this.runResume(strandId, previous, overrides);
    this.holdTransition(strandId, { kind: 'resume', operation });
    return operation;
  }

  /** Record `transition` as the latest for `strandId` until it settles. */
  private holdTransition(strandId: string, transition: RuntimeTransition): void {
    this.transitions.set(strandId, transition);
    const release = (): void => {
      if (this.transitions.get(strandId) === transition) {
        this.transitions.delete(strandId);
      }
    };
    // The rejection itself reaches the caller through the operation returned to it.
    void transition.operation.then(release, release);
  }

  /** Wait for the transition requested before this one. Never rejects: its failure belongs to its caller. */
  private async settleTransition(strandId: string, previous: RuntimeTransition | undefined): Promise<void> {
    if (!previous) {
      return;
    }
    await (previous.operation as Promise<unknown>).catch((error: unknown) => {
      log('Strand %s: the %s queued ahead failed (reported by its caller): %o', strandId, previous.kind, error);
    });
  }

  /** Body of {@link resumeStrand}; at most one runs per strand at a time. */
  private async runResume(
    strandId: string,
    previous: RuntimeTransition | undefined,
    overrides?: ResumeStrandOverrides
  ): Promise<StrandInstance> {
    // Before any "already live" test: a quiesce ahead still has the handles attached, and
    // mid-build (a launch still building) the libp2p node is attached while the database is
    // not. A failed launch has already dropped the instance, and the check below reports it
    // untracked.
    await this.settleTransition(strandId, previous);
    await this.settleRuntimeBuilds(strandId);
    const instance = this.instances.get(strandId);
    if (!instance) {
      throw new Error(`Cannot resume strand ${strandId}: not tracked`);
    }
    const launchConfig = this.launchConfigs.get(strandId);
    if (!launchConfig) {
      throw new Error(`Cannot resume strand ${strandId}: no retained launch config`);
    }
    if (instance.libp2pNode || instance.database) {
      log('resumeStrand: strand %s already live', strandId);
      return instance;
    }

    log('Resuming strand instance: %s', strandId);
    const tTotal = performance.now();

    // Re-apply volatile inputs and persist them so a subsequent resume reuses them.
    // Each `??` matters: a resume that passes no override must keep the retained value,
    // and a resume that passes one must leave it retained for the next resume — otherwise
    // a later no-override wake silently reverts to whatever launch time saw.
    const resumeConfig: StartStrandConfig = {
      ...launchConfig,
      bootstrapNodes: overrides?.bootstrapNodes ?? launchConfig.bootstrapNodes,
      // NOTE: `??` retains, so an override can raise or lower the count but cannot CLEAR it
      // back to "this node no longer knows" — the direction that would declare nothing. Moot
      // while nothing feeds `servingMachines` at all; if a source lands
      // (`backlog/feat-strand-yardstick-from-serving-machines`) that can legitimately lose the
      // count — a strand whose member rows became unreadable — this merge must gain an explicit
      // clear rather than silently declaring a stale number over a serving set it can no longer
      // see. Same applies to `bootstrapNodes` above, where a stale seed is harmless.
      servingMachines: overrides?.servingMachines ?? launchConfig.servingMachines,
      partyMemberPrivateKey: overrides?.partyMemberPrivateKey ?? launchConfig.partyMemberPrivateKey
    };
    this.launchConfigs.set(strandId, resumeConfig);

    instance.status = 'starting';
    try {
      await this.trackRuntimeBuild(strandId, this.buildRuntimeOrReplica(instance, resumeConfig));
      timing('[resumeStrand:%s] total: %dms', strandId, Math.round(performance.now() - tTotal));
      log('Strand %s resumed successfully', strandId);
      return instance;
    } catch (error) {
      instance.status = 'error';
      instance.error = describeThrown(error);
      log('Failed to resume strand %s: %s', strandId, instance.error);
      throw error;
    }
  }

  /**
   * {@link buildStrandRuntime}, run once more as the replica when it fails on the schema of a
   * claim that has not applied yet ({@link revertRefusedAttach}). Safe to run twice: a failed
   * build releases both handles before it rejects.
   */
  private async buildRuntimeOrReplica(instance: StrandInstance, config: StartStrandConfig): Promise<void> {
    try {
      await this.buildStrandRuntime(instance, config);
    } catch (error) {
      const replicaConfig = this.revertRefusedAttach(instance, config.sAppConfig, error);
      if (!replicaConfig) {
        throw error;
      }
      await this.buildStrandRuntime(instance, replicaConfig);
    }
  }

  /**
   * Undo a claim of a storage replica ({@link attachSApp}) after an apply of its schema was refused
   * (`AppSchemaRefusedError`): the retained launch config drops the sApp, so later rebuilds run the
   * replica, and the instance gets back the replica's unset `sAppInfo` and its latency hint. Only
   * when `error` is such a refusal, `refused` is the claim the strand has not applied yet, and the
   * retained config still carries it, so a config rewritten since is left alone.
   *
   * @returns the replica's launch config, or `undefined` when nothing was undone.
   */
  private revertRefusedAttach(
    instance: StrandInstance,
    refused: SAppConfig | undefined,
    error: unknown
  ): StartStrandConfig | undefined {
    const strandId = instance.strandId;
    const unapplied = this.unappliedAttaches.get(strandId);
    const config = this.launchConfigs.get(strandId);
    const refusal = appSchemaRefusalOf(error);
    if (!refusal || !unapplied || !config || this.stopping || this.instances.get(strandId) !== instance
      || refused !== unapplied.sAppConfig || config.sAppConfig !== refused) {
      return undefined;
    }
    this.unappliedAttaches.delete(strandId);
    const { sAppConfig: _refused, ...replicaConfig } = config;
    this.launchConfigs.set(strandId, replicaConfig);
    instance.sAppInfo = undefined;
    instance.latencyHint = unapplied.latencyHint;
    log('Strand %s: the schema of sApp %s, which claimed this storage replica, was refused here; ' +
      'the strand runs as a replica again: %s', strandId, refused.id, refusal.message);
    return replicaConfig;
  }

  /**
   * Forget the unapplied claim of `strandId` once `database`, given the claim's sApp config as
   * `applied`, has applied its schema. An apply still deferred keeps it, since its retry can still be
   * refused by the strand's rows.
   */
  private forgetAppliedAttach(strandId: string, applied: SAppConfig | undefined, database: StrandDatabase): void {
    if (applied && this.unappliedAttaches.get(strandId)?.sAppConfig === applied && database.appSchemaState() === 'applied') {
      this.unappliedAttaches.delete(strandId);
    }
  }

  /**
   * Honor a founder request against an ALREADY-TRACKED strand — the seam that
   * closes the "whoever launches first decides whether the bootstrap runs" gap:
   * an instance first launched as a joiner (an app's own attach, or a watcher
   * poll winning the launch race) used to swallow a later founder request
   * silently, leaving the strand active with no `Strand.Header`.
   *
   * Flips the RETAINED launch config's `founder` to true, so every later
   * quiesce → resume rebuild founds as well (the bootstrap is insert-if-absent —
   * {@link StrandDatabase.ensureFounderBootstrap} — so re-running it per rebuild
   * writes nothing twice), and runs the bootstrap against the live database now.
   *
   * @returns how the request resolved:
   * - `'already-founder'` — the retained config already founds; nothing to do.
   * - `'bootstrapped'` — config flipped and the live database ran the bootstrap.
   * - `'needs-resume'` — config flipped, but the instance is quiesced (no live
   *   database) or being quiesced (its database is closing), so the bootstrap could
   *   not run here: the CALLER must wake the
   *   strand (`CadreNode.wakeStrand`, which owns the hibernation bookkeeping this
   *   manager does not) so the rebuild — which now founds — runs it.
   * @param resolvePartyKey - Asked for the party's own membership key when (and only
   *   when) a CLOSED strand's retained config carries none — the instance was launched
   *   as a joiner before its `StrandPartyKey` row existed or replicated. The resolved
   *   key is retained alongside the founder flip so the bootstrap (now, or on the
   *   caller's wake for `'needs-resume'`) can seat the founding Member/Manager.
   * @throws when the strand is not tracked — this seam exists only for the
   *   tracked-instance launch path; an untracked id is a caller bug.
   * @throws whatever the live bootstrap throws (e.g. `PreSplitStrandIdentityError`),
   *   after {@link withdrawFounderRequest} — so a retry re-attempts the founding rather
   *   than resolving `'already-founder'` over an instance that never founded. A caller
   *   whose `'needs-resume'` wake fails owes the same withdrawal.
   */
  async foundExistingStrand(
    strandId: string,
    resolvePartyKey?: () => Promise<string | undefined>
  ): Promise<'already-founder' | 'bootstrapped' | 'needs-resume'> {
    const instance = this.instances.get(strandId);
    const config = this.launchConfigs.get(strandId);
    if (!instance || !config) {
      throw new Error(`Cannot found strand ${strandId}: not tracked`);
    }
    if (config.founder === true) {
      return 'already-founder';
    }
    const partyMemberPrivateKey =
      config.partyMemberPrivateKey
        ?? (config.strandRow.Type === 'c' ? await resolvePartyKey?.() : undefined);
    // A fresh object rather than mutating in place: startStrand retains the CALLER'S
    // config object, which is not ours to rewrite.
    this.launchConfigs.set(strandId, { ...config, founder: true, partyMemberPrivateKey });
    // A live database in any of its three states (published, withheld for the party's seat,
    // behind the first-sync gate) can be founded in place; only a strand with none needs a wake.
    if (this.isQuiescing(strandId) || !this.liveDatabase(strandId)) {
      return 'needs-resume';
    }
    try {
      await this.ensureFounderBootstrap(strandId);
    } catch (error) {
      this.withdrawFounderRequest(strandId);
      throw error;
    }
    return 'bootstrapped';
  }

  /**
   * Give a tracked storage replica ({@link StartStrandConfig.sAppConfig} absent) the app's
   * schema in place — the seam for an app on this machine claiming a strand this node was
   * already hosting. No runtime rebuild: the libp2p node, its peer id and connections, the
   * store and its warm cache all stay, and the new `App` tables read the blocks the replica
   * already holds. Callers attach BEFORE {@link foundExistingStrand}: the founder bootstrap
   * writes the sApp into `Strand.Header` and refuses a database that has none.
   *
   * A runtime build in flight (the replica's launch, or a hibernation wake) is waited out
   * first, so the attach acts on the database that build produced. Then, in order: the
   * schema signature, and the refusals the schema's text alone decides (`checkAppSchema`: a
   * `seed` item, an item the parser skipped, a syntax error), are checked before anything
   * changes; the retained launch config takes the sApp, so every later rebuild applies it
   * through `composeStrand`; the live database — published, or still held by the first-sync
   * gate — gets the schema; and only then does the instance record `sAppInfo` and the sApp's
   * latency hint. An instance with no live database gets the config alone: a quiesced one
   * applies the schema at its next resume, a launch waiting for a seed peer at its next
   * database retry, and that build falls back to the replica if the strand's tables and rows
   * refuse the schema ({@link revertRefusedAttach}).
   *
   * @returns `'already-attached'` when the instance already runs an sApp — a DIFFERENT one
   *   is logged and left as it is, as a second claim of a claimed strand always has been —
   *   else `'attached'`.
   * @throws when the strand is not tracked (a caller bug, or a launch that failed while
   *   this waited on it); when the schema signature or the schema's text is refused, having
   *   changed nothing; `AppSchemaRefusedError` when the live apply refuses the schema against
   *   the replica's tables and rows, having put the retained config back to the replica's; and
   *   whatever else the live apply throws (e.g. a quiesce closed the database mid-apply) — the
   *   retained config then still carries the sApp and `sAppInfo` stays unset, so the next
   *   claim retries the apply.
   *
   * NOTE: two claims of one replica racing each other both pass the `sAppInfo` check and
   * apply concurrently; the loser of the declarative diff can reject, and its `addStrand`
   * retry then resolves `'already-attached'`. Needs an app calling `addStrand` twice at once
   * (or beside a watcher retry); if it is ever seen, chain attaches per strand id.
   */
  async attachSApp(
    strandId: string,
    sAppConfig: SAppConfig,
    options: { requireSignedSchemas?: boolean } = {}
  ): Promise<'attached' | 'already-attached'> {
    await this.settleRuntimeBuilds(strandId);
    if (this.claimTarget(strandId, sAppConfig) === 'already-attached') {
      return 'already-attached';
    }
    const sAppInfo = verifiedSAppInfo(strandId, sAppConfig, options.requireSignedSchemas);
    await checkAppSchema(sAppConfig);
    // The check yielded, so a wake or another claim may have started meanwhile: wait out its build
    // and read the instance and config again, or the config written below would drop what a
    // resume just retained (its fresh `bootstrapNodes`).
    await this.settleRuntimeBuilds(strandId);
    const target = this.claimTarget(strandId, sAppConfig);
    if (target === 'already-attached') {
      return target;
    }
    const { instance, config } = target;
    // A fresh object rather than mutating in place: startStrand retains the CALLER'S
    // config object, which is not ours to rewrite.
    this.launchConfigs.set(strandId, { ...config, sAppConfig });
    this.unappliedAttaches.set(strandId, { sAppConfig, latencyHint: instance.latencyHint });
    const database = this.liveDatabase(strandId);
    if (database) {
      await this.applyClaimedSchema(instance, database, sAppConfig);
    } else {
      // NOTE: accepted gap — this claim resolves `'attached'` before any apply, so the app learns of
      // a refusal by the strand's rows only from the log and from `sAppInfo` going back to unset when
      // the build falls back to the replica; `CadreNode.sAppConfigs` keeps the claim, so a restart's
      // launch with it is refused and suppressed (`suppressIfAppSchemaRefused`). Failing the claim
      // instead would mean waking a quiesced replica to apply now, and would still not cover a
      // launch waiting for a seed peer.
      log('attachSApp: strand %s has no live database — its next build applies the sApp schema', strandId);
    }
    instance.sAppInfo = sAppInfo;
    if (sAppConfig.latencyHint) {
      // HibernationManager reads the hint whenever it arms a timer, so the app's hint governs
      // from the next one: a timer already armed runs once at the old duration, and a replica
      // launched under a realtime default was never tracked, so it stays up until relaunched.
      instance.latencyHint = sAppConfig.latencyHint;
    }
    log('Strand %s upgraded from storage replica to %s', strandId, describeSApp(sAppConfig));
    return 'attached';
  }

  /**
   * The tracked instance and retained config an {@link attachSApp} claim acts on, or
   * `'already-attached'` when the instance already runs an sApp (a claim for a different one is
   * logged and ignored).
   *
   * @throws when the strand is not tracked.
   */
  private claimTarget(
    strandId: string,
    sAppConfig: SAppConfig
  ): { instance: StrandInstance; config: StartStrandConfig } | 'already-attached' {
    const instance = this.instances.get(strandId);
    const config = this.launchConfigs.get(strandId);
    if (!instance || !config) {
      throw new Error(`Cannot attach an sApp to strand ${strandId}: not tracked`);
    }
    if (!instance.sAppInfo) {
      return { instance, config };
    }
    if (instance.sAppInfo.id !== sAppConfig.id) {
      log('attachSApp: strand %s already runs sApp %s — the claim for sApp %s is ignored',
        strandId, instance.sAppInfo.id, sAppConfig.id);
    }
    return 'already-attached';
  }

  /**
   * Apply a claim's schema to the replica's live database. A refusal by the replica's tables and
   * rows puts the retained config back to the replica's ({@link revertRefusedAttach}): the replica
   * holds no `App` schema, so the refused apply left nothing to drop. Any other failure leaves the
   * claim retained and unapplied, for the next claim or build to retry.
   */
  private async applyClaimedSchema(instance: StrandInstance, database: StrandDatabase, sAppConfig: SAppConfig): Promise<void> {
    try {
      await database.attachAppSchema(sAppConfig);
    } catch (error) {
      this.revertRefusedAttach(instance, sAppConfig, error);
      throw error;
    }
    this.forgetAppliedAttach(instance.strandId, sAppConfig, database);
  }

  /**
   * Whether `strandId` is launched but its database is still withheld from the app — a joiner
   * whose runtime is up while it waits for its first sync or for this party's seat
   * (status `'syncing'`, or the `'idle'` after the hibernation manager's idle timer fired on
   * it), including one whose database build waits for a machine that can answer for the strand
   * to be reachable ({@link deferUnreachableJoin}). `false` for a writable, quiesced, or
   * untracked strand. The predicate {@link whenWritable}'s callers gate on; see
   * {@link syncPhase} for WHICH of the three waits it does not tell apart.
   */
  isAwaitingFirstSync(strandId: string): boolean {
    const instance = this.instances.get(strandId);
    return instance !== undefined && isAwaitingFirstSync(instance);
  }

  /**
   * Which of the three waits ({@link StrandSyncPhase}) a strand whose database the app does not
   * hold is in, or `undefined` for a writable, quiesced or untracked one. Read off the state the
   * manager already holds for each wait. The precedence settles nothing that can actually happen —
   * a database is in exactly one of the three places at a time, which is the invariant on
   * {@link firstSyncGates} — and is stated so the answer is defined if that ever stops holding:
   *
   * - a {@link membershipPublishHolds} entry is `'seat'`;
   * - an armed {@link unreachableJoinRetries} timer is `'awaiting-member'`;
   * - a registered {@link firstSyncGates} entry is `'first-sync'`.
   *
   * No case for "writable" is needed: each of those three is dropped as the database moves on
   * from it, and {@link releaseRuntime} drops all three, so a published, hibernating or
   * never-launched strand answers `undefined` by itself.
   *
   * NOTE: a deferred build that is retrying answers `'first-sync'` for as long as that attempt
   * runs — the retry timer has fired and the attempt has registered its gate. That is the honest
   * answer for the instant (a database is being built and probed), it is reported to nobody
   * (`reportSyncPhase` compares against the last report, which is still `'awaiting-member'`), and
   * only a wait that times out inside the attempt can observe it.
   */
  syncPhase(strandId: string): StrandSyncPhase | undefined {
    if (this.membershipPublishHolds.has(strandId)) return 'seat';
    if (this.unreachableJoinRetries.has(strandId)) return 'awaiting-member';
    if (this.firstSyncGates.has(strandId)) return 'first-sync';
    return undefined;
  }

  /**
   * The one seam every phase report goes through: record `phase` and announce it through the
   * retained config's {@link StartStrandConfig.onSyncPhase}, unless it is the phase already
   * reported. Each of the three waits re-enters its own branch for as long as it lasts — a
   * deferred build re-arms its retry every 5 s — so without this comparison a launch waiting an
   * hour for a member would emit hundreds of identical events.
   *
   * Not shared with {@link seatReportIsNews}, which de-duplicates the SEAT reports: that
   * predicate is not an equality test, because a first `'seated'` is deliberately not news and an
   * `'unobtainable'` is news in both directions. Folding the two together would mean one
   * predicate with a parameter selecting which rule applies, which is two predicates written
   * less plainly.
   *
   * Synchronous, and called from inside a database build and from
   * {@link publishDatabase} — which must stay synchronous — so a throwing handler would fail the
   * launch. That matches {@link StartStrandConfig.onWritable}, whose `publishToApp` call is
   * unguarded for the same reason, and is why the hook's doc asks handlers to stay short.
   */
  private reportSyncPhase(strandId: string, phase: StrandSyncPhase): void {
    if (this.syncPhases.get(strandId) === phase) {
      return;
    }
    this.syncPhases.set(strandId, phase);
    log('Strand %s has entered the %s wait; its database stays withheld from the app until it ends',
      strandId, phase);
    this.launchConfigs.get(strandId)?.onSyncPhase?.(strandId, phase);
  }

  /**
   * Resolve once the strand's database is handed to the app — immediately for a writable
   * strand — or reject with {@link StrandAwaitingFirstSyncError} after `timeoutMs` (default:
   * the retained launch config's `firstSync.timeoutMs`, else
   * {@link DEFAULT_STRAND_FIRST_SYNC_TIMEOUT_MS}). The budget is shared by all three waits a
   * database can be withheld in ({@link StrandSyncPhase}), and the rejection names the one it
   * ran out in, because their remedies differ. It is RETRYABLE whichever wait it lands in:
   * nothing is torn down, the deferred build keeps retrying, the gate keeps probing and the
   * membership loop keeps going, and a later call — or `strand:writable` — waits afresh.
   *
   * A strand whose database the app already holds but whose party the membership loop found no
   * seat for rejects AT ONCE with {@link StrandSeatUnobtainableError}, rather than resolving into
   * a strand every write to which is refused. That rejection is NOT retryable by calling again
   * (`strand-seat-outcome.ts`), which is the one way the two errors here differ.
   *
   * A quiesced (hibernating) strand is not woken here — the wait spans a resume, so a caller that
   * wants one wakes it (`CadreNode.wakeStrand`) and waits. Rejects immediately for an untracked
   * strand, and whenever the strand is stopped while a wait is pending.
   */
  whenWritable(strandId: string, options?: { timeoutMs?: number }): Promise<StrandInstance> {
    const instance = this.instances.get(strandId);
    if (!instance) {
      return Promise.reject(new Error(`Cannot wait for strand ${strandId} to become writable: not tracked`));
    }
    if (instance.database) {
      const reason = unobtainableSeatReason(instance);
      return reason
        ? Promise.reject(new StrandSeatUnobtainableError(strandId, reason))
        : Promise.resolve(instance);
    }
    const timeoutMs = options?.timeoutMs
      ?? this.launchConfigs.get(strandId)?.firstSync?.timeoutMs
      ?? DEFAULT_STRAND_FIRST_SYNC_TIMEOUT_MS;
    const startedAt = Date.now();
    return new Promise<StrandInstance>((resolve, reject) => {
      const waiters = this.writableWaiters.get(strandId) ?? new Set<WritableWaiter>();
      this.writableWaiters.set(strandId, waiters);
      const settle = (): void => {
        clearTimeout(timer);
        waiters.delete(waiter);
        if (waiters.size === 0) {
          this.writableWaiters.delete(strandId);
        }
      };
      const waiter: WritableWaiter = {
        resolve: () => { settle(); resolve(instance); },
        reject: (error) => { settle(); reject(error); }
      };
      const timer = setTimeout(
        () => {
          // The phase is read HERE, not when the wait began: a wait that outlives a phase must
          // report the one it actually gave up in. `'first-sync'` stands in when the strand is in
          // none of the three — a launch still in bring-up, or a hibernating one — so such a
          // caller reads the message it read before the phases were told apart.
          waiter.reject(new StrandAwaitingFirstSyncError(
            strandId, Date.now() - startedAt, this.syncPhase(strandId) ?? 'first-sync'));
        },
        timeoutMs);
      (timer as { unref?: () => void }).unref?.();
      waiters.add(waiter);
    });
  }

  /**
   * The tracked instance once no runtime build of it is in flight, or `undefined` when none
   * is tracked by then — never launched, or the launch waited on failed and dropped its
   * record. For a caller about to hand a tracked instance to an app: until its build settles
   * the instance is `'starting'` with no database, and a failed launch leaves no instance.
   * Never rejects; a failed build is reported by the call that started it.
   */
  async whenRuntimeBuilt(strandId: string): Promise<StrandInstance | undefined> {
    await this.settleRuntimeBuilds(strandId);
    return this.instances.get(strandId);
  }

  /**
   * Stage 1 of handing a launch's database over: retire the first-sync gate that held it, then
   * either withhold it from the app until the party's seat is decided
   * ({@link holdsPublishForMembership}, {@link membershipPublishHolds}) or go straight to
   * {@link publishToApp}. Either way the database is now live to the RUNTIME, so this is the
   * one seam where a withheld database becomes available: the revoked-peer enforcer is started
   * and the membership reconciler kicked, in whichever branch made it readable.
   *
   * The enforcer is registered before the database phase, so every publish path — a launch
   * never gated, the gate's `onHeaderHeld`, {@link ensureFounderBootstrap}, a deferred join's
   * retry, a hibernation wake's rebuild — starts it here, and its change subscription needs a
   * readable database. The reconciler's own immediate pass, on a gated launch, ran while the
   * database was still withheld, found none, and would otherwise not try again until its retry
   * timer fired. A launch that was never gated reaches here BEFORE the reconciler is
   * constructed, so there is nothing registered to kick and the loop's own immediate pass
   * already sees the database — through the hold when one was taken, which is why the kick
   * needs no `wasGated` test of its own.
   *
   * Idempotent for a database the hold already holds: {@link ensureFounderBootstrap} publishes
   * a database that may be held, and re-running stage 1 would start the enforcer and kick the
   * loop a second time.
   */
  private publishDatabase(instance: StrandInstance, database: StrandDatabase): void {
    const strandId = instance.strandId;
    const gate = this.firstSyncGates.get(strandId);
    if (gate) {
      gate.open();
      this.firstSyncGates.delete(strandId);
    }
    // The arrival detector arms HERE rather than when its runtime was built, because this is the
    // point where the launch stops being `syncing`: a first join's whole-store catch-up push
    // advances every block and would otherwise be reported as activity. Stage 1 rather than
    // {@link publishToApp}, so a joiner still waiting for its party's seat — which stores the
    // strand's arrivals like any other member — still wakes the party's phones. Idempotent, which
    // this path needs: {@link ensureFounderBootstrap} can re-run stage 1 for a held database.
    this.activityDetectors.get(strandId)?.arm();
    if (this.membershipPublishHolds.get(strandId) === database) {
      return;
    }
    const config = this.launchConfigs.get(strandId);
    if (config && holdsPublishForMembership(config)) {
      this.membershipPublishHolds.set(strandId, database);
      log('Strand %s has synced but holds a staged membership invitation — its database is withheld from the app ' +
        'until the membership loop decides this party\'s seat', strandId);
      this.reportSyncPhase(strandId, 'seat');
      this.startDatabaseBackedLoops(strandId);
      return;
    }
    this.publishToApp(instance, database);
    this.startDatabaseBackedLoops(strandId);
  }

  /**
   * Stage 2: hand `database` to the app — set `instance.database`, drop any hold on it, release
   * every {@link whenWritable} waiter, and — when the launch had already been reported gated —
   * flip it `'active'` and announce it through the retained config's `onWritable`. "Reported
   * gated" is any status but `'starting'`: `'syncing'`, or the `'idle'` the hibernation
   * manager's idle timer flips a long-gated joiner to (see {@link isAwaitingFirstSync}) — the
   * Header arriving after that flip must announce too, or an app hanging on `strand:writable`
   * never learns the strand opened. A publish that lands while the instance is still
   * `'starting'` (the Header arrived during the rest of bring-up) announces nothing:
   * `startStrand` / `resumeStrand` are about to report the strand `'active'`, and
   * `strand:writable` is defined as the follow-up to a gated launch, never a duplicate of
   * `strand:started`.
   *
   * The waiters are RESOLVED for a seated strand and for one where no seat was ever decided (an
   * open strand, a founder, a machine with nothing staged, which is the common path), and
   * REJECTED with {@link StrandSeatUnobtainableError} when the recorded seat is
   * `'unobtainable'`: the database still goes out, because the party is a member under its
   * current key or it is not and no waiting by this machine changes that, but a caller that
   * asked for a WRITABLE strand is told it has none. {@link recordSeatDecision} records the seat
   * before calling this, so both orderings of a waiter and the decision reach the same answer: a
   * waiter that arrives first is settled here, and one that arrives afterwards reads the record
   * in {@link whenWritable}'s fast path.
   */
  private publishToApp(instance: StrandInstance, database: StrandDatabase): void {
    const strandId = instance.strandId;
    const unseatedReason = unobtainableSeatReason(instance);
    instance.database = database;
    this.membershipPublishHolds.delete(strandId);
    // The phase stream ends at the terminal report below — `strand:writable`, or
    // `strand:seat-unobtainable` for a seat the loop could not obtain — so the memory of it goes
    // too. Otherwise a hibernation wake whose rebuild is withheld in the same phase this run
    // ended in would compare against it and report no change that did happen.
    this.syncPhases.delete(strandId);
    const wasGated = instance.status !== 'starting';
    if (wasGated) {
      // A Header delivered by a peer is strand activity; a publish during bring-up is not
      // (see the build's end in `buildStrandRuntime`).
      instance.lastActivity = new Date();
      instance.status = 'active';
      // No reason given here: the gate logs what its probe found when it opens, and a database
      // published by a deferred build held no Header at all — it had nobody to read one from.
      log('Strand %s: its database is now with the app%s', strandId,
        unseatedReason ? `, readable only (no seat: ${unseatedReason})` : ' and writable');
    }
    const waiters = this.writableWaiters.get(strandId);
    if (waiters) {
      this.writableWaiters.delete(strandId);
      waiters.forEach((waiter) => unseatedReason
        ? waiter.reject(new StrandSeatUnobtainableError(strandId, unseatedReason))
        : waiter.resolve());
    }
    if (wasGated) {
      this.launchConfigs.get(strandId)?.onWritable?.(strandId, instance.seat);
    }
    database.reportPublished();
  }

  /**
   * Start the loops that need a readable database, at the one seam where a database first
   * becomes readable: stage 1 of {@link publishDatabase}, in whichever branch made it so — the
   * hold, or the straight-through publish. Releasing a hold does NOT come back here: the pass
   * that decided the seat is the pass these loops wanted.
   *
   * Neither throws nor awaits: publishing must stay synchronous. `start()` is a no-op on an
   * enforcer already started or stopped, and the reconciler pass chains on the loop's own tail,
   * so it cannot overlap a pass already in flight.
   */
  private startDatabaseBackedLoops(strandId: string): void {
    this.revocationEnforcers.get(strandId)?.start();
    void this.membershipReconcilers.get(strandId)?.reconcile();
  }

  /**
   * The membership loop has decided this party's seat in the strand: `'seated'`, or
   * `'unobtainable'` with the reason no pass of that loop can seat the party without somebody
   * else acting. Records it on the instance ({@link StrandInstance.seat}), which is what
   * {@link publishToApp} and {@link whenWritable} answer their writable waiters from, and hands
   * over a database withheld for the decision ({@link membershipPublishHolds}) for EITHER
   * outcome. Withholding an unobtainable strand's database instead was weighed and rejected: the
   * party is a member under its current key or it is not, the strand is perfectly readable, and
   * holding it forever would keep the app from queuing anything at all.
   *
   * It runs whether or not a hold is held, because a seat decided after the database went out is
   * the case that has to be able to correct itself. Three shapes:
   *
   * - **A hold is held** (a joiner whose invitation was still staged at launch): the database
   *   goes to the app, with the seat already recorded so the waiters get the right answer.
   * - **The database is already published**: a CHANGE of seat is announced through the retained
   *   config's `onWritable` ({@link seatReportIsNews}) and nothing else moves. This is how a
   *   party admitted by hand stops being reported as unseated, and how a strand that was never
   *   gated reports a seat it could not obtain at all.
   * - **No database either way** (the runtime was released meanwhile, or the strand is still
   *   behind the first-sync gate): the seat is recorded and nothing is announced. `releaseRuntime`
   *   closes and forgets a held database, so a decision arriving afterwards has nothing to
   *   publish.
   *
   * Only the loop this manager still holds for the strand reaches here: the report from a loop
   * being torn down or re-keyed is dropped at the seam in {@link armMembershipReconciler}, so a
   * teardown's parting `'unobtainable'` is never recorded as the party's seat.
   *
   * Synchronous, and re-enters nothing: the loop calls it INSIDE a pass, with that pass's
   * remaining steps still to come (the NOTE on `reportMembershipDecision` in
   * `strand-membership-reconciler.ts`).
   */
  private recordSeatDecision(
    instance: StrandInstance,
    outcome: StrandSeatOutcome,
    reason?: StrandSeatUnobtainableReason
  ): void {
    const strandId = instance.strandId;
    // The one place the reported pair becomes the union the instance carries. A reconciler always
    // names a reason with `'unobtainable'`; `'loop-stopped'` stands in structurally, so a
    // reporter that does not cannot make the seat unreadable.
    const seat: StrandSeat = outcome === 'seated'
      ? { outcome }
      : { outcome, reason: reason ?? 'loop-stopped' };
    const previous = instance.seat;
    instance.seat = seat;
    const held = this.membershipPublishHolds.get(strandId);
    if (held) {
      log('Strand %s: the membership loop reports this party %s - handing the database to the app',
        strandId, describeSeat(seat));
      this.publishToApp(instance, held);
      return;
    }
    if (!instance.database || !seatReportIsNews(previous, seat)) {
      return;
    }
    log('Strand %s: the membership loop now reports this party %s, on a database the app already holds',
      strandId, describeSeat(seat));
    this.launchConfigs.get(strandId)?.onWritable?.(strandId, seat);
  }

  /**
   * A tracked strand's offline mode: the one last set ({@link setOfflineMode}), else its launch's
   * `initialMode`, else `'online'`.
   *
   * @throws when the strand is not tracked.
   */
  offlineMode(strandId: string): StrandOfflineMode {
    const config = this.launchConfigs.get(strandId);
    if (!config) {
      throw new Error(`Cannot read the offline mode of strand ${strandId}: not tracked`);
    }
    return this.currentOfflineMode(strandId, config.offline);
  }

  private currentOfflineMode(strandId: string, offline: StrandOfflineConfig | undefined): StrandOfflineMode {
    return this.offlineModes.get(strandId) ?? offline?.initialMode ?? 'online';
  }

  /**
   * Set a tracked strand's offline mode, for the rest of the process (see {@link offlineModes}).
   * A live database takes it now, published or still behind the first-sync gate, for transactions
   * begun from then on; a build in progress reads it when it applies the mode, and a hibernating
   * strand gets it at its next build.
   *
   * @throws when the strand is not tracked.
   */
  setOfflineMode(strandId: string, mode: StrandOfflineMode): void {
    const instance = this.instances.get(strandId);
    if (!instance) {
      throw new Error(`Cannot set the offline mode of strand ${strandId}: not tracked`);
    }
    this.offlineModes.set(strandId, mode);
    this.liveDatabase(strandId)?.applyOfflineMode();
  }

  /**
   * The transaction ids a strand's offline queue holds: its live database's, else what its
   * database listed when it last closed (a hibernating strand, see {@link closedQueues}), else none.
   *
   * NOTE: a strand this process has built no database for reads as empty, though its journal may
   * hold transactions from an earlier run, which come back if the strand is ever attached again.
   * If apps are found leaving strands with transactions journaled that way, read the journal here.
   */
  queuedTransactionIds(strandId: string): readonly string[] {
    return this.liveDatabase(strandId)?.queuedTransactionIds() ?? this.closedQueues.get(strandId) ?? [];
  }

  /**
   * Withdraw what the live database's offline queue never sent (`StrandDatabase.discardQueuedTransactions`),
   * returning the ids it kept; `undefined` when no live database has a queue (a hibernating
   * strand, whose queue is back once a build restores it from the journal).
   */
  discardQueuedTransactions(strandId: string): readonly string[] | undefined {
    return this.liveDatabase(strandId)?.discardQueuedTransactions();
  }

  /**
   * A strand's database: the published one, else the one withheld for the party's seat
   * ({@link membershipPublishHolds}), else the one still behind the first-sync gate. The three
   * are mutually exclusive — one definition for every internal reader of "whatever database
   * this strand has, published or not".
   */
  private liveDatabase(strandId: string): StrandDatabase | undefined {
    return this.instances.get(strandId)?.database
      ?? this.membershipPublishHolds.get(strandId)
      ?? this.firstSyncGates.get(strandId)?.database;
  }

  /**
   * The database this manager's own per-strand loops read: the published one, else one withheld
   * for the party's seat ({@link membershipPublishHolds}) — deciding that seat is what releases
   * it, so a loop that cannot read it cannot decide.
   *
   * Deliberately NOT {@link liveDatabase}: the first-sync gate's database is excluded, because
   * writing before the first sync is the fork that gate exists to prevent, and a hold only ever
   * holds a database whose first sync has completed. One definition for every reader of that
   * pair, so they cannot drift from it one at a time.
   *
   * NOTE: including the gate's database to let the membership loop take the party's seat while the
   * gate's remaining probe reads are still running — overlapping a joiner's minutes-long wait to
   * writable on a slow link — would gain nothing beyond that fork risk, because Quereus runs one
   * statement at a time per `Database`: a probe read and a membership commit cannot proceed
   * together, so the total is unchanged. Revisit if Quereus runs statements on one database
   * concurrently.
   */
  private loopDatabase(instance: StrandInstance): StrandDatabase | undefined {
    return instance.database ?? this.membershipPublishHolds.get(instance.strandId);
  }

  /** Keep what a closing database's queue lists, for {@link queuedTransactionIds}; one with no queue changes nothing. */
  private rememberQueue(strandId: string, database: StrandDatabase): void {
    const queued = database.queuedTransactionIds();
    if (queued !== undefined) {
      this.closedQueues.set(strandId, queued);
    }
  }

  /** Reject every {@link whenWritable} waiter for a strand that is going away. */
  private rejectWritableWaiters(strandId: string, reason: string): void {
    const waiters = this.writableWaiters.get(strandId);
    if (!waiters) {
      return;
    }
    this.writableWaiters.delete(strandId);
    waiters.forEach((waiter) => waiter.reject(new Error(`Strand ${strandId} ${reason} before becoming writable`)));
  }

  /**
   * Undo {@link foundExistingStrand}'s founder flip after the founding it promised
   * failed, so the retained config again says what this instance actually runs as (a
   * joiner) and the next founder request re-attempts the bootstrap. The resolved party
   * key stays retained — it is this party's identity for the strand either way. No-op
   * when the strand is untracked or its config does not found.
   */
  withdrawFounderRequest(strandId: string): void {
    const config = this.launchConfigs.get(strandId);
    if (config?.founder === true) {
      this.launchConfigs.set(strandId, { ...config, founder: false });
    }
  }

  /**
   * Run the (idempotent) founder bootstrap against a tracked strand's LIVE
   * database, independently of what the retained launch config says.
   *
   * Separate from {@link foundExistingStrand} because a caller that resolved
   * `'needs-resume'` and woke the strand must not assume the wake's own rebuild
   * founded it: `HibernationManager` COALESCES wakes, so a wake already in flight
   * when the config flipped had already read the PRE-flip config and rebuilt as a
   * joiner. Re-running the bootstrap costs one insert-if-absent probe per table
   * and is the only thing that makes "founding resolves once the Header is
   * written" true on that path.
   *
   * A strand still `'syncing'` (its database withheld behind the first-sync gate) is
   * founded through the gate: the bootstrap writes the Header this machine was waiting
   * to receive, so a successful run publishes the database and the strand goes
   * `'active'` — the one legitimate way a joiner launch becomes writable without a peer.
   *
   * @throws when the strand is not tracked, or is still quiesced (no live
   *   database) — both mean the bootstrap did NOT run, which a founder request
   *   must never swallow.
   */
  async ensureFounderBootstrap(strandId: string): Promise<void> {
    const instance = this.instances.get(strandId);
    if (!instance) {
      throw new Error(`Cannot run the founder bootstrap for strand ${strandId}: not tracked`);
    }
    const database = this.liveDatabase(strandId);
    if (!database) {
      throw new Error(
        `Cannot run the founder bootstrap for strand ${strandId}: it has no live database to ` +
        'write to — it is quiesced (resume it first), or its database build is waiting for a ' +
        'seed peer to answer.'
      );
    }
    // Forward the RETAINED config's party key: a foundExistingStrand that flipped a
    // joiner launch to founder may have resolved a key the live database's captured
    // config (built at the original launch) never saw.
    await database.ensureFounderBootstrap(this.launchConfigs.get(strandId)?.partyMemberPrivateKey);
    if (!instance.database) {
      this.publishDatabase(instance, database);
    }
  }

  /**
   * Stop a strand instance
   */
  async stopStrand(strandId: string): Promise<void> {
    const instance = this.instances.get(strandId);
    if (!instance) {
      log('Strand %s not found', strandId);
      return;
    }

    log('Stopping strand instance: %s', strandId);
    instance.status = 'stopping';
    // Before the release awaits, so a build failing meanwhile does not rebuild as the replica.
    this.unappliedAttaches.delete(strandId);
    this.rejectWritableWaiters(strandId, 'was stopped');

    try {
      await this.releaseRuntime(instance);
      instance.status = 'stopped';
      this.instances.delete(strandId);
      this.launchConfigs.delete(strandId);
      this.seedRemovalsAnnounced.delete(strandId);
      this.closedQueues.delete(strandId);
      // Storage is released only here — NOT in releaseRuntime, which a quiesce shares.
      await this.disposeStrandStorage(strandId);
      log('Strand %s stopped successfully', strandId);
    } catch (error) {
      instance.status = 'error';
      instance.error = describeThrown(error);
      log('Error stopping strand %s: %s', strandId, instance.error);
      throw error;
    }
  }

  /**
   * Stop all strand instances
   */
  async stopAll(): Promise<void> {
    this.stopping = true;
    log('Stopping all strand instances (%d)', this.instances.size);
    
    const stopPromises = Array.from(this.instances.keys()).map(id => 
      this.stopStrand(id).catch(err => {
        log('Error stopping strand %s during shutdown: %s', id, err);
      })
    );
    
    await Promise.all(stopPromises);
    this.stopping = false;
    log('All strand instances stopped');
  }
}

