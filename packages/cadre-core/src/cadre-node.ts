import debug from 'debug';
import { toString as uint8ArrayToString, fromString as uint8ArrayFromString } from 'uint8arrays';
import type { Connection, IdentifyResult, Libp2p, PeerId, PeerUpdate, PrivateKey } from '@libp2p/interface';
import { peerIdFromString, peerIdFromPrivateKey } from '@libp2p/peer-id';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { createLibp2pNode, type IRawStorage, type NodeStorage, type ReadCacheLease } from '@optimystic/db-p2p';
import type { Database } from '@quereus/quereus';
import { appSchemaRefusalOf, type AppSchemaRefusedError } from '@serfab/quereus-plugin-sereus';
import { cachedNodeStorage, releaseReadCacheLease } from './node-storage-cache.js';
import { multiaddr } from '@multiformats/multiaddr';
import type { Multiaddr } from '@multiformats/multiaddr';
import type {
  CadreNodeConfig,
  StorageConfig,
  StrandInstance,
  StrandRow,
  StrandConfig,
  FoundStrandConfig,
  FoundStrandResult,
  FoundStrandOptions,
  FoundStrandBackgroundResult,
  SAppConfig,
  CadreNodeEvents,
  ControlNetworkSeed,
  SeedDialTarget,
  ApplySeedResult,
  SeedAckMessage,
  SeedDeliveryTarget,
  AddDroneOptions,
  ClaimNodeResult,
  DroneInitResult,
  OpenInvitation,
  FormStrandResult,
  StrandFormationDisclosure,
  StrandMembershipInvite,
  ResolveOpts,
  SelfRegistrationOutcome,
  ServiceWakeResult,
  Libp2pNodeWithRepo,
  PushPlatform,
  DeviceTokenRecord,
  CadrePeerVoucherFields,
  CadrePeerRow,
  RevocationRow,
  InvitationChain,
  OwnerGrantChain,
  CadreInviteStatus,
  CadreMachine,
  CadreOwnerKey,
  MachineRemovalPlan,
  MachineRemovalResult,
  PendingPartyKeyRotation,
  PendingStrandPartyKeyRow,
  StrandKeyRotationOutcome,
  StrandKeyRotationPlan,
  OwnerKeyDependents,
  OwnerKeyRemovalPlan,
  OwnerKeyRemovalResult,
  RemoveOwnerOptions,
  CadreRemoval,
  CadreInvitationReach,
  CreateCadreInvitationOptions,
  CreateCadreInvitationResult,
  RedeemCadreInvitationOptions,
  RedeemCadreInvitationResult,
  CreateOwnerGrantOptions,
  CreateOwnerGrantResult,
  OwnerGrantStatus,
  RedeemOwnerGrantOptions,
  RedeemOwnerGrantResult,
  JoinWithOwnerGrantResult,
  PeerAddressRecord,
  ResolveDeviceTokenOpts,
  PendingJoin,
  PendingJoinStatus,
  FormationReadinessGap,
  FormationReadyResponse,
  StrandStatus,
  InstalledExtension
} from './types.js';
import { controlClusterPolicy, CONTROL_REPLICATION_BREADTH, DEFAULT_CHECKIN_WINDOW_MS, DEFAULT_CONNECTION_MONITOR } from './types.js';
import { generatePrivateKey } from '@optimystic/quereus-plugin-crypto';
import { ed25519KeyPairFromLibp2p, ed25519MessageSigner, ed25519PublicKeyFromPrivate, requireEd25519PublicKeyB64 } from './ed25519-key.js';
import { strandTransportKey } from './strand-transport-key.js';
import {
  isSendingStatus,
  StrandOfflineUnavailableError,
  StrandQueueNotEmptyError,
  type StrandLeaveOptions,
  type StrandOfflineMode,
  type StrandOfflineStatus,
  type StrandQueueState
} from './strand-offline.js';
import {
  assertScopeKeyCharset,
  assertStrandScopeKey,
  controlStorageScope,
  InvalidStrandIdError,
  isValidStrandScopeKey
} from './storage-scope.js';
import { generateStrandMemberKey, strandMemberKeyPair } from './strand-member-key.js';
import { assertNotPreSplitStrand, isStrandManager, isStrandMember, isStrandSealed, issueInvite, PreSplitStrandIdentityError, readStrandHeaderSAppId } from './strand-membership-writer.js';
import { MEMBERSHIP_INVITE_TTL_MS, MembershipInviteUnavailableError } from './strand-formation-manager.js';
import { DEFAULT_IDENTITY_KEY_ID } from './key-store.js';
import { loadOrCreateIdentityKey } from './identity-key.js';
import { MemoryTrustedOwnerStore, type TrustedOwnerStore, type TrustSource } from './trusted-owner-store.js';
import { softwareOwnerSigner, withinOwnerApproval, type OwnerSign, type OwnerSigner, type OwnerSigningRequest } from './owner-signer.js';
import { MemoryBootstrapPeerStore, type BootstrapPeerStore } from './bootstrap-peer-store.js';
import { MemoryStrandNetworkStateStore, type StrandNetworkStateStore } from './strand-network-state.js';
import { MemoryStrandListenPortStore, type StrandListenPortStore } from './strand-listen-port-store.js';
import type { StrandPortReport } from './strand-listen-ports.js';
import {
  ActionProgressTracker,
  actionId,
  type ActionMilestone,
  type ActionProgress,
  type ActionProgressFilter
} from './action-progress.js';
import { MemoryActionProgressStore, type ActionProgressStore } from './action-progress-store.js';
import type { ControlCommitListeners } from './control-commit-durability.js';
import { ControlWriteProgress } from './control-write-progress.js';
import { ExtensionWriteProgress } from './extension-write-progress.js';
import { StrandFoundingProgress } from './strand-founding-progress.js';
import { InvitationProgress, invitationActionId } from './invitation-progress.js';
import { MachineAddedProgress } from './machine-added-progress.js';
import { ControlGenesisHoldings } from './control-genesis.js';
import { BlockHoldingsService, askBlockHoldings } from './block-holdings-protocol.js';
import { BlockHoldingsProber, type ScopeMachines } from './block-holdings-prober.js';
import { MemoryEnrolledMachineStore, type EnrolledMachineStore } from './enrolled-machine-store.js';
import {
  JoinedStrandSession,
  KeyStoreJoinedStrandStore,
  MemoryJoinedStrandStore,
  type JoinedStrandRecord,
  type JoinedStrandStore,
  type PartyJoinedStrandLedger
} from './joined-strand-store.js';
import { addrKey, mergePeerAddrs, groupAddrsByPeerId, withoutWebrtcAddrsPerPeer, type MergeAddrsResult } from './peer-addr-book.js';
import { fretPeerTenureMs, strandFretPeerAddrs } from './strand-fret-addrs.js';
import { verifyCadrePeerVoucher, verifyInvitationAdmission, verifyRevocationSigner } from './peer-authorization.js';
import { deriveOwnerAnchor } from './owner-anchor-sync.js';
import { describeMachines, pendingRotationWaitingOn, planMachineRemoval, MachineRemovalRefusedError, type ClosedStrandState, type PendingRotationStrandState } from './machine-removal.js';
import { partitionPartyStrandPeers, type PartyStrandPeer, type PartyStrandPeerSource, type PartyStrandPeers, type PendingPartyKeyState } from './strand-party-peers.js';
import { StrandPartyKeyRotationDriver, type OpenedPendingPartyKey, type StrandPartyKeySwapEntry } from './strand-party-key-rotation.js';
import { openPartyKey, partyKeyRecipients, sealPartyKey, type PartyKeyOpener, type PartyKeyRecipient } from './sealed-party-key.js';
import { describeOwnerKeys, namedOwnerKey, planOwnerKeyRemoval, revouchWithinPlan, OwnerKeyAddRefusedError, OwnerKeyRemovalRefusedError } from './owner-keys.js';
import { ed25519PublicKeyB64FromPeerId } from './ed25519-key.js';
import {
  signPeerRecord,
  verifyPeerRecordSignature,
  isPeerRecordFresh,
  orderRelayedFirst,
  isSignalingAddr,
  firstRelayedAddr,
  currentMemberTrustPolicy,
  DEFAULT_PEER_RECORD_MAX_AGE_MS,
  DEFAULT_PEER_RECORD_HEARTBEAT_MS
} from './peer-record.js';
import {
  signDeviceTokenRecord,
  verifyDeviceTokenSignature,
  isPushPlatform
} from './device-token.js';
import { StrandWatcher, DEFAULT_STRAND_WATCH_BACKSTOP_MS, type StrandQueryable, type SAppIdLookup } from './strand-watcher.js';
import { StrandInstanceManager, liveStrandStatus, publishedWithoutSeat } from './strand-instance-manager.js';
import type { StrandSeat } from './strand-seat-outcome.js';
import { catchUpShortfall, PeerJoinBackfill, type PeerJoinBackfillResult } from './peer-join-backfill.js';
import { WebrtcUpgradeService } from './webrtc-upgrade.js';
import { deriveCohortMembers } from './strand-cohort.js';
import { decodeAlwaysOn, encodeAlwaysOn } from './node-class.js';
import type { PublishedProfile } from './node-class.js';
import type { CohortPeerRow } from './strand-cohort.js';
import {
  controlCohortSiblingsOf,
  selectControlCohortDials,
  nextReconcileWakeMs,
  CLAIM_CATCH_UP_BUDGET_MS,
  CLAIM_RESTART_REDIAL_STEP_MS,
  CONTROL_COHORT_REDIAL_MS,
  DEFAULT_CONTROL_COHORT_RECONCILE_MS,
  DEFAULT_CONTROL_COHORT_TARGET_DEGREE,
  type ControlCohortReconcileResult
} from './control-cohort.js';
import { scheduleRuns, type TableChangeWatch } from './table-change-watch.js';
import { defaultTimeoutScheduler } from './timeout-scheduler.js';
import { MEMBERSHIP_VIEW_RECONNECT_RELOAD_MS } from './membership-view.js';
import {
  dialPeerAddrs,
  SelfRelayOnlyError,
  CONTROL_COHORT_DIAL_ADDRESS_ATTEMPTS,
  trailingPeerId,
  withTrailingPeerId,
  withoutWebrtcAddrs,
  type PeerDialBudget
} from './peer-dial.js';
import { ADMISSION_DECISION_TIMEOUT_MS, circuitRequestBudgetMs, declaredCohortReadDeadlineMs, peerJoinPushBudget, relayReservationBudgetMs, relayedDialBudgetMs, relayedRequestBudgetMs, resolveLinkRoundTripMs, webrtcUpgradeDialBudgetMs } from './link-budget.js';
import { resolveNodeConnectionLimits } from './connection-limits.js';
import { EnrollmentService } from './enrollment.js';
import { HibernationManager, type HibernationCallbacks } from './hibernation-manager.js';
import { secretTag } from './secret-tag.js';
import { ControlDatabase, generateStampId, isPendingJoinConflict, isStrandIdConflict, IssuedRowNotHereYetError, pendingJoinId, type CadrePeerRetouchOutcome, type ControlWriteOptions, type FoundingInvite, type JoinRequestFields, type PendingPartyKeyEntry, type RevokedRowRef } from './control-database.js';
import {
  ExtensionManager,
  type ExtensionDefinition,
  type ExtensionHandle,
  type ExtensionUninstallOptions,
  type OpenedExtension
} from './extension-manager.js';
import { NodeExtensionHost } from './node-extension-host.js';
import { callExtensionProtocol } from './node-extension-protocol.js';
import type { NodeExtensionStatus, NodeExtensionStrand, NodeExtensionStrandActivity } from './node-extension.js';
import {
  CadreInviteHandler,
  encodeCadreInvitation,
  redeemInPasses,
  sanitizeAddrs,
  signRedeemRequest,
  type CadreInvitation
} from './cadre-invite-protocol.js';
import {
  OwnerGrantHandler,
  OwnerGrantRejectedError,
  encodeOwnerGrant,
  redeemOwnerGrantInPasses,
  signOwnerGrantRequest,
  type OwnerGrantBundle,
  type OwnerGrantRedeemRequest,
  type OwnerGrantRedemption
} from './owner-grant-protocol.js';
import { FormationPostApprovalError } from './strand-formation-rejection.js';
import {
  PendingJoinRunner,
  membershipInvitesToStage,
  parseStoredDisclosure,
  requestedPendingJoin
} from './pending-join-runner.js';
import type { ControlRetryAbandonment } from './control-retry.js';
import { SeedBootstrapService, mergeSeedPeers, seedDialTargets, seedDigest, type SeedEventCallbacks, type SeedBootstrapConfig } from './seed-bootstrap.js';
import { claimSecretTrustPolicy, type SeedTrustPolicy } from './seed-trust-policy.js';
import { ClaimRefusedError, claimProof, parseClaimSecret } from './claim-proof.js';
import {
  StrandSolicitationService,
  type BoundHostStrand,
  type StrandSolicitationServiceOptions
} from './strand-solicitation.js';
import { ControlFormationUsageRecorder } from './control-formation-recorder.js';
import {
  FormationReadinessService,
  askFormationReadiness,
  decideFormationReadiness,
  formationReadinessReport,
  type FormationReadinessOutcome,
  type FormationReadinessReport,
  type FormationReadinessReads,
  type HostStrandRuntimeKind,
  type MachineFormationReadiness
} from './formation-readiness-protocol.js';
import { FormationHold, type FormationHoldRequest } from './formation-hold.js';
import type { StrandDatabase } from './strand-database.js';
import {
  cadreInvitationReach,
  invitationReachability,
  selectCadreInvitationMembers,
  selectOpenInvitationBootstrap,
  type InvitationSelf,
  type InvitationSibling
} from './invitation-bootstrap.js';
import {
  createMembershipConnectionGater,
  UnauthorizedReservationBudget,
  type InboundConnectionVerdict
} from './membership-connection-gater.js';
import { controlNetworkName, installControlProtocolGuard, servesControlDatabase } from './control-protocol-guard.js';
import { StrandWakeService, dialWake } from './strand-wake-protocol.js';
import { StrandAddrService, collectStrandAddrs, nextStrandAddrAsk, type StrandAddrPeer, type StrandAddrOutcome, type StrandAddrCollection } from './strand-addr-protocol.js';
import { strandAddrsForAudience, type StrandAddrAudience } from './strand-addr-audience.js';
import {
  DelegateAdmissionStore,
  extractCircuitRelayTargets,
  dueRelayAnnounces,
  prunePeerStrandKeys,
  peerStrandKey,
  recordRelayRefusals,
  relaysNotRefusing,
  type CircuitRelayTarget
} from './delegate-admission.js';
import { relayCircuitAddrs, resolveListenAddrs, resolveTransportOptions, listenTransportNodeOptions, RelayReservationFailedError } from './relay-addrs.js';
import { selfAddressesChanged } from './self-address-update.js';
import { nodeTransportsOption } from './node-transports.js';
import { resolveRelayServer, type ResolvedRelayServer } from './relay-server.js';
import { resolveHostUnclaimedStrands, resolveNodeRoles, type NodeRoles } from './node-roles.js';
import { replacesAdvertisedAddrs, resolveAnnounceAddrs } from './announce-addrs.js';
import { resolvePublicReach, validatePublicReach, vouchPublicAddrs, type PublicReach } from './public-address.js';
import { resolveStrandWsPort, sharedStrandWsListenAddr } from './strand-shared-ws-port.js';
import {
  superviseRelayReservation,
  resolveRelayReservationState,
  type RelayReservationState,
  type RelayReservationSupervisor,
  type RelayReservationSupervisorOptions
} from './relay-reservation.js';
import { PushFanoutService } from './push-fanout.js';
import type { StrandActivityDetected } from './strand-activity-detector.js';
import type { WakeAck, WakeRequest } from './types.js';
import {
  summarizeConnectionPaths,
  type ConnectionPathSummary
} from './diagnostics/connection-path.js';
import { timedStep } from './timed-step.js';
import { describeThrown, toError } from './describe-thrown.js';

const log = debug('sereus:cadre:node');
const timing = debug('sereus:cadre:timing');

/**
 * How often a running strand re-asks each connected sibling that last answered WITH
 * addresses for its strand-network addresses, and re-merges them into its own libp2p
 * address book ({@link CadreNode.refreshStrandPeerAddrs}); also the longest wait
 * after an answer with none ({@link nextStrandAddrAsk}).
 * Overridable per node via `network.controlCohort.strandAddrRefreshMs`.
 *
 * Ten minutes sits comfortably inside the peerStore's one-hour address expiry
 * (`MAX_ADDRESS_AGE`, see `peer-addr-book.ts`) with headroom for several missed
 * passes, and far above the reconcile pass's 2-minute backstop the refresh rides
 * on, so the strand-addr RPC fan-out stays cheap.
 */
export const STRAND_PEER_ADDR_REFRESH_MS = 10 * 60 * 1000;

/**
 * What one reconcile pass did, for the wrapper that arms the next wake; callers get only
 * its `dialed` ({@link ControlCohortReconcileResult}).
 */
interface ControlCohortPassOutcome extends ControlCohortReconcileResult {
  /**
   * The pass dialed a selected sibling, or a cold-start bootstrap peer, and the dial failed.
   * A sibling the pass could not dial at all — no dialable address, or every address relays
   * through this node — does not count: a retry would dial nothing, and every way it gains
   * an address (its record replicating in, a connection it opens) starts a pass of its own.
   */
  unconnected: boolean;
}

/** How {@link CadreNode.dialControlSibling} ended: connected, a failed dial, or nothing to dial. */
type SiblingDialOutcome = 'connected' | 'failed' | 'undialable';

/**
 * What {@link CadreNode.hostStrandRuntime} classified, for both the membership-invitation
 * issuer and the formation-readiness probe: the shared {@link HostStrandRuntimeKind}, plus the
 * database handle the issuer needs on the one kind that has one.
 */
type HostStrandRuntime =
  | { kind: 'live'; database: StrandDatabase }
  | { kind: Exclude<HostStrandRuntimeKind, 'live'> };

/** Statuses of a strand this machine has launched and not finished running. */
const LAUNCHED_STRAND_STATUSES: ReadonlySet<StrandStatus> =
  new Set<StrandStatus>(['starting', 'syncing', 'active', 'idle']);

/**
 * Default lifetime of an owner grant ({@link CadreNode.createOwnerGrant}): whoever holds the
 * bundle can become an owner, so it is a bearer credential for admin rights and lives only
 * long enough to be pasted or scanned by the device it was minted for. A backup grant is minted
 * with no expiry, by explicit choice.
 */
export const OWNER_GRANT_DEFAULT_TTL_MS = 15 * 60 * 1000;

/**
 * Lifetime of the invitation {@link CadreNode.joinWithOwnerGrant} issues to itself: redeemed in
 * the same call at the member that just wrote the grant, so the grant's short default is plenty,
 * and a later call signs a fresh one.
 */
const SELF_INVITATION_TTL_MS = OWNER_GRANT_DEFAULT_TTL_MS;

/** How often {@link CadreNode.joinWithOwnerGrant} asks again whether its own `OwnerKey` row has reached this node. */
const OWNER_ROW_SYNC_RECHECK_MS = 2_000;

/**
 * Bound on that wait, the edge node's owner-step bound (`DEFAULT_OWNER_GENESIS_TIMEOUT_MS` in
 * `edge-node/config.ts`): the join has already succeeded at the member, so past it the call
 * returns with the key unwired rather than wait out a stalled sync.
 */
// eslint-disable-next-line no-restricted-syntax -- cuts off by design: the call goes on with the key unwired rather than wait out a stalled control sync; `wireOwnKeyIfOwner` wires it later
const OWNER_ROW_SYNC_TIMEOUT_MS = 60_000;

/** Default lifetime of a cadre invitation ({@link CadreNode.createCadreInvitation}): it admits a machine and grants nothing else, so it need not be short. */
export const CADRE_INVITATION_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * How long a burst on the control store's change feed is collapsed before it wakes the strand
 * watcher (`CadreNode.noteControlStorageChanged`). The feed is unfiltered — every block of every
 * control collection raises its own event, and a store catch-up pushes many — and each wake costs
 * one `queryStrands()`, so a window keeps a push to one read instead of one per block.
 *
 * The same 250 ms the control catch-up debounces the same feed with (`CadreNode.startControlBackfill`),
 * for the same reason: the control store is a party's membership, dozens of blocks, so a quarter
 * second is long enough to collapse a push and short enough that a strand founded elsewhere starts
 * as soon as its row lands. Reasoned, not swept.
 */
const STRAND_WATCH_STORAGE_DEBOUNCE_MS = 250;

type EventHandler<T> = (data: T) => void;

/**
 * A circuit relay as a strand-addr RPC target: dialed by peerId, with its
 * direct addr riding along as the fallback for a relay we hold no connection to.
 */
function relayStrandAddrPeer(relay: CircuitRelayTarget): StrandAddrPeer {
  return { peerId: relay.relayPeerId, addrs: [multiaddr(relay.relayAddr)] };
}

/**
 * What the holder of an owner grant approves on the signer whose key it seats: one request for
 * the whole action, naming the party (as every owner signing request does) and the grant.
 */
function ownerGrantApproval(bundle: OwnerGrantBundle, scope: 'redeem' | 'join' = 'redeem'): OwnerSigningRequest {
  const grant = namedOwnerKey(bundle.grant.key, bundle.grant.label);
  return {
    partyId: bundle.partyId,
    action: scope === 'join'
      ? `Join the cadre with this device and make this key one of its owners, with the owner grant ${grant}`
      : `Make this key an owner of the cadre, with the owner grant ${grant}`,
  };
}

/**
 * Run one of the local grant path's writes, refusing `conflict` (retryable) when the grant row
 * the cadre holds is not readable here yet, as a member answers the same failure over the protocol.
 */
async function refusingUnsyncedGrant<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (error instanceof IssuedRowNotHereYetError) {
      log('owner grant write refused until this node syncs: %s', error.message);
      throw new OwnerGrantRejectedError('conflict', 'The cadre holds the grant, and this node has not synced it yet; try again shortly');
    }
    throw error;
  }
}

/** Wait `ms`, on a timer that never holds a Node process open on its own (a stop mid-wait). */
function unrefDelay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => defaultTimeoutScheduler.setTimeout(resolve, ms));
}

/** What a claim's wait for the catch-up established ({@link CadreNode.claimNode}). */
type ClaimCatchUp = Omit<ClaimNodeResult, 'actionId'>;

/**
 * Whether another {@link PeerJoinBackfill.forceCatchUpPeer} could improve on this run: it was
 * denied by the member gate (the snapshot refresh the vouch starts resolves it), it offered
 * blocks the node neither accepted nor refused (a chunk whose transport failed), or it stopped
 * at `maxBlocks` — a forced run resumes past the prefix already sent, so the next one carries
 * the next `maxBlocks` (`peer-join-backfill.ts`, the `capped` note in `settleRun`). A refusal
 * and an oversized block are the two answers a repeat would reach again.
 */
function claimCatchUpWorthRetrying(run: PeerJoinBackfillResult): boolean {
  return run.denied || run.capped > 0 || run.accepted + run.rejected.length < run.offered;
}

/** `members` with the addresses naming `peerId` (by their trailing `/p2p/`) first, order otherwise kept; unchanged for a null `peerId`. */
function addressesOfFirst(members: readonly string[], peerId: string | null): string[] {
  if (peerId === null) return [...members];
  const names = (addr: string): boolean => addr.endsWith(`/p2p/${peerId}`);
  return [...members.filter(names), ...members.filter((addr) => !names(addr))];
}

/**
 * `primary` followed by the entries of `extra` it does not already contain, de-duplicated
 * and order-preserving.
 *
 * Used where a strand's discovery seed unions two sources of address strings — the
 * freshly-RPC'd sibling answers and the addresses the strand's formation carried. The
 * caller passes the FRESHER source as `primary`, so a stale entry can only ever be
 * appended, never promoted ahead of a current one, and each source keeps whatever
 * relayed-first ordering it arrived with.
 */
function unionAddrs(primary: readonly string[], extra: readonly string[]): string[] {
  if (extra.length === 0) {
    return [...primary];
  }
  const out = [...primary];
  const seen = new Set(primary);
  for (const addr of extra) {
    if (seen.has(addr)) continue;
    seen.add(addr);
    out.push(addr);
  }
  return out;
}

/**
 * One membership refresh's invitation chain ({@link InvitationChain}), loaded at most once
 * and shared by the anchor sync (`OwnerKey` rows) and the membership read (`CadrePeer`
 * rows), each of which calls it only when some row it judges is invitation-admitted.
 */
type InvitationChainSource = () => Promise<InvitationChain>;

/**
 * One membership refresh's `Revocation` tombstones, loaded at most once and shared by the
 * anchor sync (`OwnerKey` stamps and signers) and the hang-up of removed peers (`CadrePeer`
 * row keys), each of which calls it only when it has something to judge.
 */
type RevocationSource = () => Promise<RevocationRow[]>;

/** The control peer ids of the machines `tombstones` say an owner removed. One of them may have been added again since. */
function removedMachines(tombstones: readonly RevocationRow[]): Set<string> {
  return new Set(tombstones.filter(({ tableName }) => tableName === 'CadrePeer').map(({ rowKey }) => rowKey));
}

/**
 * One strand's `PendingStrandPartyKey` row as this machine reads it (`CadreNode.readPendingPartyKey`):
 * absent, opened under this machine's identity key, or present but closed to this machine, with
 * the reason the driver's seam rejects with.
 */
type PendingPartyKeyRead =
  | { kind: 'none' }
  | { kind: 'opened'; key: OpenedPendingPartyKey }
  | { kind: 'closed'; why: string };

/**
 * Whether a `CadrePeer` or `OwnerKey` row's proof is a consent admission rather than an owner
 * voucher (`types.ts` → `CadrePeerRow`, `OwnerKeyRow`): a machine invitation for a `CadrePeer`
 * row, an owner grant for an `OwnerKey` row.
 */
function isConsentSeated(row: { vouchSig: string | null; vouchUsage: string | null }): boolean {
  return row.vouchSig === null && row.vouchUsage !== null;
}

/**
 * Reject a blank identifier before it reaches the control database, where it would fail an
 * authorization CHECK as an opaque constraint error rather than an actionable message.
 * Returns the trimmed value so callers write the same bytes they validated.
 */
function requireNonBlank(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`A ${label} is required (received an empty or whitespace-only value)`);
  }
  return trimmed;
}

/**
 * Is the live `Strand` row the one a publish of `desired` would have produced?
 *
 * "Identical content" means `(Type, MemberPrivateKey)` and deliberately NOT
 * `FounderOwnerKey` or `FounderPeerId`: those columns are provenance (WHICH owner signed the
 * row and WHICH machine founds it), not content. Two machines of one party racing to found
 * the same id must keep resolving as "the winner's row stands" — the loser adopts the row
 * and, since the winner's peer id is on it, correctly comes up as a joiner (see
 * `launchStrand`'s founder derivation). Comparing them here would turn that benign race
 * into a hard throw. `Id` is the lookup key and `StampId` is a single-use nonce, so the two
 * compared columns are all the content there is. A live row matching on both is, by construction, the state a repeat publish would
 * have reached, whichever branch of `Strand.AuthorizedInsert` seated it (owner-signed, or
 * the unsigned consent branch an invite redemption uses).
 *
 * Returns the mismatching column names, empty when the row matches. The KEY's value is
 * deliberately never returned or logged — it is the closed strand's read-gating secret.
 */
function strandRowMismatches(live: StrandRow, desired: StrandRow): string[] {
  const mismatches: string[] = [];
  if (live.Type !== desired.Type) {
    mismatches.push(`Type is '${live.Type}', not the requested '${desired.Type}'`);
  }
  if ((live.MemberPrivateKey ?? null) !== (desired.MemberPrivateKey ?? null)) {
    mismatches.push('MemberPrivateKey differs from the one supplied');
  }
  return mismatches;
}

/**
 * The live row when it matches `desired` ({@link strandRowMismatches}); otherwise throw
 * naming the columns that differ.
 *
 * A mismatch must stay a hard error: accepting one would let a retry reopen a strand the
 * party closed, or swap the key that gates its reads — so the two cases the raw
 * `UNIQUE constraint failed: Strand.Id` could not distinguish ("already done, carry on"
 * vs. "genuine conflict, stop") are separated here rather than left to the caller.
 *
 * @param situation - How the row came to be there, as a verb phrase completing
 *   `Strand <id> …`, e.g. `'is already published'`.
 */
function requireMatchingStrandRow(live: StrandRow, desired: StrandRow, situation: string): StrandRow {
  const mismatches = strandRowMismatches(live, desired);
  if (mismatches.length > 0) {
    throw new Error(
      `Strand ${desired.Id} ${situation} with DIFFERENT content, so this publish is a ` +
      `conflict, not a repeat: ${mismatches.join('; ')}. Reconcile deliberately — attach ` +
      'the existing strand with addStrand/foundStrand to keep it, or unpublishStrand first ' +
      'to re-seat it (destructive for a closed strand: its MemberPrivateKey is stored ' +
      'nowhere else).'
    );
  }
  return live;
}

/**
 * What a founding's control write resolved: the live `Strand` row, and the party key the write
 * seated for a closed strand. No key when it adopted a stored row or a stored key; the launch
 * then reads the stored one.
 */
interface FoundingWrite {
  strandRow: StrandRow;
  partyKey?: string;
}

/** The publish half of `foundStrand`, handed to its start half. */
type FoundingPublish = FoundingWrite & Pick<FoundStrandResult, 'founded' | 'actionId'>;

/**
 * Await `work` unless `signal` aborts first: `true` once `work` resolves, `false` when the
 * signal aborted before it did (already at the call, or during the wait). A rejection of
 * `work` that lands before the abort propagates. `work` is NOT cancelled — a caller that
 * gets `false` owns its late settlement. The abort listener is detached on both endings, so
 * a long-lived signal does not collect listeners.
 */
async function resolvesBeforeAbort(work: Promise<unknown>, signal: AbortSignal | undefined): Promise<boolean> {
  if (!signal) {
    await work;
    return true;
  }
  if (signal.aborted) {
    return false;
  }
  let detach = (): void => { /* replaced once the listener is attached */ };
  const abortedFirst = new Promise<false>((resolve) => {
    const onAbort = (): void => resolve(false);
    signal.addEventListener('abort', onAbort, { once: true });
    detach = () => signal.removeEventListener('abort', onAbort);
  });
  try {
    return await Promise.race([work.then(() => true), abortedFirst]);
  } finally {
    detach();
  }
}

/**
 * CadreNode is the main entry point for a cadre member.
 * It manages:
 * - Connection to the control network
 * - Watching for strand changes
 * - Starting/stopping strand instances
 * - Strand hibernation lifecycle
 * - Peer enrollment
 */
export class CadreNode implements SAppIdLookup {
  private readonly config: CadreNodeConfig;
  /**
   * What this node DOES, resolved once from `config.nodeClass` and `config.roles`
   * (`node-roles.ts`). Everything that used to map the node class itself reads this instead:
   * the control node's FRET tier and Ring Zulu, the relay-server default, the
   * {@link hostUnclaimedStrands} default, the `CadrePeer.Profile` this machine publishes, and
   * the roles every strand node is launched with. The class stays on `config` as what it is —
   * the preset's name, which is what an operator set and what the CLI reports — and is compared
   * to a literal nowhere outside `node-roles.ts`.
   */
  private readonly roles: NodeRoles;
  /**
   * The resolved node identity key, set once by {@link resolveIdentityKey}
   * during {@link start} (from `config.keyStore`, else `config.privateKey`).
   * Left undefined when neither is configured — libp2p then generates an
   * ephemeral key internally and there is no exposed owner key. Every
   * identity-dependent path (control node creation, self-record signing, strand
   * launch) reads this resolved field, never `config.privateKey` directly.
   */
  private identityKey: PrivateKey | undefined;
  /**
   * Node-local, NON-replicated trusted-owner anchor (see
   * `trusted-owner-store.ts`). Constructed (or adopted from
   * `config.trustedOwners.store`) by {@link initializeTrustedOwnerStore} during
   * {@link start}; deliberately NOT cleared by {@link cleanup}, so an in-memory
   * anchor survives a stop()→start() cycle of the same node instance. Never
   * sourced from replicated control state.
   */
  private trustedOwnerStore: TrustedOwnerStore | null = null;
  private controlNode: Libp2p | null = null;
  /**
   * This node's control database extensions: one handle per installed extension it has open
   * ({@link installExtension}). Built in {@link start} once the control database is up, and
   * nothing is opened until an app asks — an extension must not enter the budgeted control start
   * (`control-start-storage-op-budget.spec.ts`).
   */
  private extensions: ExtensionManager | null = null;
  /** Counts what is written through {@link extensions} toward {@link actionTracker}'s records. */
  private extensionWrites: ExtensionWriteProgress | null = null;
  /** Follows the strands this machine founds in {@link actionTracker}'s records. One per {@link start}, like the tracker. */
  private strandFoundings: StrandFoundingProgress | null = null;
  /** Follows the invitations this machine publishes in the same records, asking the machines they name. One per {@link start}. */
  private invitationActions: InvitationProgress | null = null;
  /** Follows the machines this one adds in the same records, until each holds the control database. One per {@link start}. */
  private machineAdditions: MachineAddedProgress | null = null;
  /**
   * The subscription that closes an open extension whose `CadreControl.Extension` row the party
   * has tombstoned. `Revocation` is watched beside `Extension` because the tombstone is what a
   * sibling's withdrawal replicates here, and because a table this `Database` has not read hears
   * only local commits (`table-change-watch.ts`) — `Revocation` is read at start, `Extension` is
   * not read until something lists or opens an extension.
   */
  private extensionWatch: TableChangeWatch | null = null;
  /**
   * The extension packages this machine's operator loaded, and the supervisor that decides when
   * each may act for the party (`node-extension-host.ts`). Built in the constructor — so a module
   * that declares the wrong host-interface version, or two modules claiming one extension id, are
   * refused before anything starts, and so {@link extensionStatus} answers at any time — and null
   * on a node configured with no packages, which is every app's node.
   */
  private readonly extensionHost: NodeExtensionHost | null;
  /**
   * Where this MACHINE is reachable from outside — the declared hosts and which of this
   * machine's bound ports they reach, which every node it runs expands against its own bound
   * ports (`public-address.ts`). The ONE home for the value: read at control-node start, at
   * each strand build, on every reconcile pass ({@link vouchPublicAddrsEverywhere}) and by
   * {@link getPublicReach}.
   *
   * Starts as the configured value, resolved in {@link buildControlNodeOptions} where the
   * rest of the address config is validated; {@link setPublicReach} replaces it, and a
   * replacement outlives a stop()->start() cycle ({@link publicReachReplaced}).
   */
  private publicReach: PublicReach = { hosts: [] };
  /**
   * Whether {@link setPublicReach} has replaced {@link publicReach}, so node start keeps the
   * replacement instead of reverting to `network.publicHosts` / `network.publicPorts`.
   *
   * A manager that knows the machine's real port mapping may set the reach before `start()`
   * or while the node is stopped, and that value is what the next start must advertise — the
   * config block cannot carry it, since a strand node's direct port is chosen by the
   * operating system. The configured value is still VALIDATED on every start, so a malformed
   * config still refuses to start a node whose reach was replaced.
   */
  private publicReachReplaced = false;
  /**
   * The validated `network.strandWsPort` — the ONE WebSocket port every strand node of this
   * machine publishes on (`strand-shared-ws-port.ts`). `undefined` when the operator configured
   * none, in which case each strand node binds a WebSocket port of its own. Filled in
   * {@link buildControlNodeOptions}, beside the rest of the address config, and read by
   * {@link start} to decide whether the injected listener is bound.
   */
  private strandWsPort: number | undefined;
  private controlDatabase: ControlDatabase | null = null;
  /**
   * The CONTROL network's peer-join block catch-up — same module as the
   * per-strand ones, but membership-gated (see {@link startControlBackfill}).
   * Created in {@link start} after the control node and database are up, stopped
   * and dropped in {@link cleanup} before either is torn down, so a stop()→
   * start() cycle rebuilds it with a fresh caught-up-peer memo.
   */
  private controlBackfill: PeerJoinBackfill | null = null;
  /**
   * The control node's background WebRTC upgrade of its relayed connections
   * ({@link startWebrtcUpgrade}). Created in {@link start} and stopped in {@link cleanup}
   * beside the backfill, so a stop()→start() cycle starts over with no backoff state from the
   * previous session.
   */
  private webrtcUpgrade: WebrtcUpgradeService | null = null;
  /**
   * Devices whose invitation redemption this member has verified and is admitting right now,
   * each with its count of overlapping redemptions. The control backfill's gate and the
   * control cohort choice (Optimystic's `isNetworkMember`) count them as members, for that
   * window only ({@link admitRedeemingDevice}); the per-stream gate never does.
   */
  private readonly admittingDevices = new Map<string, number>();
  private strandWatcher: StrandWatcher | null = null;
  /**
   * Unsubscribes the strand watcher's storage trigger ({@link armStrandWatchStorageTrigger}).
   * Dropped beside the watcher it wakes, so a stop()→start() cycle holds one listener, not one
   * per session.
   */
  private unsubscribeStrandWatchStorage: (() => void) | null = null;
  /** The {@link STRAND_WATCH_STORAGE_DEBOUNCE_MS} window a burst of control-store events shares. */
  private strandWatchStorageTimer: ReturnType<typeof setTimeout> | null = null;
  private strandManager: StrandInstanceManager;
  private hibernationManager: HibernationManager;
  private enrollmentService: EnrollmentService;
  private seedBootstrapService: SeedBootstrapService | null = null;
  /**
   * The claim-secret trust policy of a node started with `config.claim`, built once by
   * {@link initializeClaimPolicy} over {@link trustedOwnerStore} and handed to every
   * seed service this node constructs ({@link inboundSeedTrustPolicy}). Kept across
   * stop()→start() like the anchor it writes: its in-process latch and failure window
   * are per node, not per seed service. Null when the node has no claim secret.
   */
  private claimTrustPolicy: SeedTrustPolicy | null = null;
  private strandSolicitationService: StrandSolicitationService | null = null;
  /**
   * The service whose formation handler is registered on the control node. Trails
   * {@link strandSolicitationService} while {@link initializeStrandSolicitation} swaps a new
   * one in: the field is set at once so concurrent callers reuse it, the handler only when
   * its queued swap runs.
   */
  private registeredSolicitation: StrandSolicitationService | null = null;
  /** Tail of the queued formation-handler swaps ({@link swapFormationResponder}). */
  private solicitationSwaps: Promise<void> = Promise.resolve();
  private strandWakeService: StrandWakeService | null = null;
  /**
   * Control-network strand-address responder. Answers a co-cadre sibling's
   * on-demand request for this node's live strand-network multiaddrs so the
   * sibling can seed a strand mesh from us — the read side of the seed path that
   * stops conflating control addresses with strand seeding.
   */
  private strandAddrService: StrandAddrService | null = null;
  /**
   * Formation-readiness responder (`/sereus/formation-ready/1.0.0`): a machine of this party
   * asks whether this one could answer a redemption of one of the party's formation
   * invitations right now, and this handler answers from a dry run of the responder's own
   * pre-checks ({@link answerFormationReadiness}).
   */
  private formationReadinessService: FormationReadinessService | null = null;
  /**
   * The reader behind {@link answerFormationReadiness}, built on first use and kept so a probe
   * costs no allocation. Deliberately this node's OWN recorder rather than the one inside the
   * installed formation responder: an embedder may have replaced that responder, and the probe
   * answers for what this node can read (`docs/strands/formation.md` → "Whether a named
   * machine can answer yet").
   */
  private formationReadinessReader: ControlFormationUsageRecorder | null = null;
  /** What {@link answerFormationReadiness} has seen of the control database's starting blocks here. Built on first use. */
  private controlGenesis: ControlGenesisHoldings | null = null;
  /**
   * The responder's record-arrival hold ({@link armFormationHold}), which lets a redemption
   * arriving seconds before the records that authorize it wait for them instead of being
   * refused. One per node, shared by every formation responder this node installs, and stopped
   * with the node.
   */
  private formationHold: FormationHold | null = null;
  /**
   * Cadre invitation redemption handler (`/sereus/cadre-invite/1.0.0`): a device holding an
   * invitation dials this machine and proves possession; the handler seats the row and
   * admits the device against this node's control database. Registered by {@link start}
   * once that database is up, on every node.
   */
  private cadreInviteHandler: CadreInviteHandler | null = null;
  /**
   * Owner grant redemption handler (`/sereus/owner-grant/1.0.0`): a holder of a grant dials
   * this machine and proves possession of the grant and of the key it seats; the handler seats
   * the row and writes the `OwnerKey` row against this node's control database. Registered by
   * {@link start} beside the invitation handler, on every node.
   */
  private ownerGrantHandler: OwnerGrantHandler | null = null;
  /**
   * Server-side push-wake fan-out. Constructed by {@link start} only when
   * `config.push` (an injected `PushNotifier` + policy) is present — without it
   * the node behaves exactly as before (no notifier, no fan-out). Owns who/when
   * to wake hibernating mobile peers on strand activity.
   */
  private pushFanoutService: PushFanoutService | null = null;
  /** Backing field for the {@link running} / {@link isRunning} getters. */
  private _running = false;
  /** The {@link stop} in progress, or null; a concurrent `stop()` awaits it. */
  private stopInFlight: Promise<void> | null = null;
  /**
   * The control scope's open storage with a read cache in front of its blocks, and this
   * runtime's lease on that cache. Opened once per `start()` and released in
   * {@link cleanup}. Owning it is what keeps the `storage.open` call for the control
   * scope — `controlStorageScope(partyId)`, see `storage-scope.ts` — a once-per-runtime
   * call: a `stop()` then `start()` cycle on this object re-opens against a live cache,
   * and never orphans the previous lease in the shared cache pool.
   *
   * The `storage` here is what a node is built with: the opened value with `blocks`
   * replaced by the cached view. Nothing closes the opened value — `StorageConfig.open`
   * returns a `NodeStorage`, which has no `close()` to call (`types.ts`).
   */
  private controlStorage: { storage: NodeStorage; lease: ReadCacheLease | undefined } | null = null;
  /**
   * The {@link resolveControlStorage} open in flight, held so two concurrent first uses of
   * the control scope cannot both enter `storage.open`. Both {@link buildControlNodeOptions}
   * and {@link startControlBackfill} reach the resolver, and on LevelDB a second open over one
   * handle throws outright. Cleared when the promise settles, so a failed open is retried
   * rather than remembered.
   */
  private controlStorageOpening: Promise<{ storage: NodeStorage; lease: ReadCacheLease | undefined } | undefined> | null = null;
  /**
   * In-flight {@link serviceWake} operations keyed by strandId. Coalesces
   * concurrent on-demand wakes for the same strand into one runtime build + one
   * window + one re-hibernate decision (a second caller joins the first's
   * promise), complementing {@link HibernationManager}'s wake coalescing.
   */
  private serviceWakePromises: Map<string, Promise<ServiceWakeResult>> = new Map();
  /**
   * Live wake-window waiters (see {@link holdWakeWindow}). Tracked so
   * {@link cleanup} can clear the timer AND resolve the promise on teardown — a
   * window must never fire (or hang an in-flight serviceWake) after stop().
   */
  private windowWaiters: Set<{ timer: ReturnType<typeof setTimeout>; resolve: () => void }> = new Set();
  private eventHandlers: Map<keyof CadreNodeEvents, Set<EventHandler<never>>> = new Map();

  /**
   * Relay multiaddrs the caller asked {@link reserveRelays} to reserve through —
   * or, on a node that names `network.relayAddrs`, the ones
   * {@link driveControlRelayReservation} asked for at the end of {@link start}.
   * Empty (the default) means neither happened, so {@link getRelayReservationState}
   * reports `none`.
   */
  private relayReserveAddrs: string[] = [];
  /**
   * The running retry loop for {@link relayReserveAddrs}, or `null` when nobody
   * asked for a reservation / there was no control node to supervise. It owns the
   * in-flight flag, the last failure and the next-attempt time; this class only
   * starts it, stops it and reads it.
   */
  private relayReserveSupervisor: RelayReservationSupervisor | null = null;
  /**
   * Reason {@link reserveRelays} produced no reservation when there is no
   * supervisor to hold one — i.e. the pre-start `control node unavailable` case.
   */
  private relayReserveError: string | null = null;

  /**
   * True from just before the control libp2p node is created until
   * {@link ControlDatabase.initialize} has settled — the connection gate's
   * BRING-UP QUIET PERIOD (`membership-connection-gater.ts`), during which this
   * node refuses every control connection in both directions.
   *
   * The invariant: the control database is built while this node holds zero
   * control connections. Every same-party sibling connected in that window joins
   * the Optimystic cohort the bring-up's block probes consult, and a sibling that
   * has not yet replicated this node's `CadrePeer` row refuses them all — which
   * fails `start()` outright and cannot be retried into convergence (writing the
   * row that would clear the refusal needs the database being built).
   *
   * Cleared on FAILURE as well as success ({@link cleanup} clears it), so
   * teardown is never gated.
   */
  private controlBringUpInFlight = false;

  /** Map of strandId -> sAppConfig for sAppId filtering and management */
  private sAppConfigs: Map<string, SAppConfig> = new Map();

  /**
   * Strands the control network advertises that no local sAppConfig claims — the
   * backlog behind `strand:discovered`. Maintained in {@link handleStrandAdded}
   * (added), {@link addStrand} (claimed), {@link detachStrand} (stopped or its
   * control row vanished) and {@link cleanup}. Read through
   * {@link getDiscoveredStrands}.
   */
  private discoveredStrands: Map<string, StrandRow> = new Map();

  /**
   * Whether an unclaimed strand the filter admits is launched as a storage replica
   * ({@link CadreNodeConfig.hostUnclaimedStrands}), resolved once from the config over the
   * {@link roles} default (`resolveHostUnclaimedStrands`: `alwaysOn`, on a node that holds strand
   * blocks).
   *
   * NOTE: a replica host stores every admitted strand of its party with no quota (Arachnode
   * quotas are unimplemented). Fine at a party's handful of strands; if always-on nodes come
   * to host strands by the hundred, per-strand quotas or a narrower default filter is the lever.
   */
  private readonly hostUnclaimedStrands: boolean;

  /**
   * The sApp id each storage replica read from its own `Strand.Header` — {@link getSAppId}'s
   * answer for a strand no local config claims, so an `sAppId` strand filter can reject a
   * replica of some other app instead of admitting it provisionally forever.
   *
   * Cleared by {@link cleanup} only, deliberately NOT by {@link detachStrand}: the watcher's
   * filter rejection stops a replica through that very method, and forgetting the id there
   * would have the next watcher run find it unknown again, re-admit the strand provisionally
   * and relaunch the replica — on every other run, forever. A strand id's sApp never changes,
   * and the map is bounded by the strands this party has published, like
   * {@link discoveredStrands}.
   */
  private replicaSAppIds: Map<string, string> = new Map();

  /**
   * Strands an extension package claimed (`NodeExtensionContext.strands.claim`), by the claiming
   * package's id. Such a strand goes back to being a storage replica, rather than stopping, when
   * another member records a higher schema version ({@link releasePackageClaim}). In memory only:
   * after a restart the node runs the strand as a replica again until the package claims it.
   */
  private readonly packageStrandClaims = new Map<string, string>();

  /**
   * Most-recently pushed invite addresses (see {@link setInviteAddresses}).
   * When non-null these take priority over `libp2pNode.getMultiaddrs()` when
   * minting cadre invitations — the host pushes NAT-resolved addresses here so
   * the control-network node never needs to dial back to the manager.
   */
  private latestInviteAddresses: string[] | null = null;

  /**
   * Lazily-parsed PeerIds of `controlNetwork.bootstrapNodes` (see
   * {@link getBootstrapPeerIds}) — infrastructure the inbound gate always admits.
   */
  private bootstrapPeerIds: Set<string> | null = null;

  /**
   * Materialized in-memory snapshot of the AUTHORIZED member peer ids (the
   * {@link listAuthorizedMembers} result), consulted through
   * {@link isControlNetworkMember} by the per-stream control-DB gate
   * ({@link authorizeInboundControlStream}) and by Optimystic's cohort choice
   * (`isNetworkMember`). The stream gate runs on EVERY inbound Optimystic
   * control-DB stream and must never await a control-DB read: those reads pull
   * blocks over the very protocols the predicate gates, which closes a circular
   * wait that ends in mutual denial (the upstream gate is fail-closed on
   * timeout, unlike the fail-open connection gater). Optimystic's predicate is
   * synchronous by contract. So the set is refreshed OUT OF BAND instead — after
   * start, at the head of every {@link reconcileControlCohort} pass, whenever a
   * membership table changes (the gate watch {@link start} takes through
   * `ControlDatabase.watchMembershipTables`, which hears a local commit and a change
   * replicated into this node's storage alike, within a 50 ms window), and immediately
   * after every LOCAL membership mutation so a just-vouched peer is admitted
   * before the writer's call returns. That last refresh is AUTOMATIC: the
   * control database notifies {@link refreshMembershipGate} after every
   * committed `CadrePeer` write (see `ControlDatabase.mutateCadrePeer`), so no
   * writer has to remember. A change this node's storage never hears of — a
   * machine outside the block's cohort on a party larger than the replication
   * breadth — is picked up at the pass's 2-minute backstop: bounded staleness,
   * acceptable because this gate is defense in depth: rows an unadmitted peer
   * manages to write are still disbelieved at read time by the voucher-anchored
   * predicate. For cohort choice the same window means a member whose row
   * arrived by replication is left out of this node's control-block cohorts
   * until that refresh. Optimystic reads the predicate live on every lookup, so
   * replacing this set is the whole re-evaluation; there is no per-peer
   * reclassify call to make.
   */
  private authorizedControlPeers: Set<string> = new Set();

  /**
   * Coalescing state for {@link refreshMembershipGate}: a pending "the snapshot
   * is stale" flag, the single in-flight drain that consumes it, and the depth
   * of open {@link deferMembershipGateRefresh} scopes (a burst of writes inside
   * one scope collapses to a single refresh at scope exit).
   */
  private membershipGateDirty = false;
  private membershipGateDrain: Promise<void> | null = null;
  private membershipGateDeferDepth = 0;

  /**
   * This node's own `CadrePeer` row as a membership refresh last read it live, or null until
   * one has. Reporting a removal needs it ({@link noteOwnRemoval}). Kept across
   * stop()→start(), like {@link removal}.
   */
  private ownLiveRow: CadrePeerRow | null = null;
  /**
   * The removal this node learned of ({@link removedFromCadre}), or null. Set once and never
   * cleared, so `cadre:removed` fires once per node object.
   */
  private removal: CadreRemoval | null = null;

  /**
   * In-memory delegate admission grants (see `delegate-admission.ts`): the
   * strand-node transport peerIds this party's members have announced over the
   * strand-addr RPC, admitted at the CONNECTION and RESERVATION levels so a
   * member's NAT'd strand node can hold a circuit-relay reservation on this
   * node (without spending the unauthorized-reservation budget). Consulted
   * ONLY by {@link admitInboundControlConnection} and
   * {@link admitControlRelayReservation}; the fail-closed per-stream gate
   * ({@link authorizeInboundControlStream}) never honors it.
   */
  private readonly delegateAdmission = new DelegateAdmissionStore();

  /**
   * Bounded budget of concurrent circuit-relay reservations granted to peers
   * this node cannot (yet) place as members — the boot-ordering window where a
   * genuine sibling reserves before its `CadrePeer` row has replicated here.
   * Consulted only by {@link admitControlRelayReservation} (the gater's
   * `denyInboundRelayReservation` policy); authorized members and announced
   * delegates are admitted before it and never counted. Cap from
   * `network.unauthorizedRelayReservationCap` (default
   * `MAX_UNAUTHORIZED_RELAY_RESERVATIONS`); entries expire on the relay
   * server's own resolved `reservationTtl` ({@link relayServer}).
   */
  private readonly unauthorizedRelayReservations: UnauthorizedReservationBudget;

  /**
   * Does this node's CONTROL libp2p run the circuit-relay server, and with which
   * init? Resolved once from `network` and {@link roles} by the same function every
   * strand node's build uses (`relay-server.ts`). Read by
   * {@link buildControlNodeOptions} (which configures the server from it) and
   * the unauthorized budget above (whose TTL is the server's).
   */
  private readonly relayServer: ResolvedRelayServer;

  /**
   * When this node last ANNOUNCED a delegate, keyed `<targetPeerId>\n<strandId>`
   * (the peer announced TO, not the delegate). Throttles
   * {@link refreshDelegateGrants} to once per `DELEGATE_GRANT_TTL_MS / 2` per
   * (relay, strand) so a run of change-driven reconcile passes never becomes
   * per-pass RPC chatter; the launch/resume announce passes record here too.
   * Keys whose strand is no longer running are pruned on each reconcile pass.
   */
  private readonly delegateAnnounceAt = new Map<string, number>();

  /**
   * Relay peerIds whose protocol negotiation refused the delegate announcement
   * (strand-addr outcome `unsupported`), recorded and cleared by
   * {@link recordDelegateAnnounces} from every announce pass's outcomes. Only a
   * party-run relay has a membership gate that needs a grant, and it serves
   * strand-addr, so a refusal marks a dedicated relay: {@link circuitRelayTargets}
   * leaves it out of the founding/resume and periodic announcements, which would
   * otherwise spend a protocol negotiation on it every time (gotchoices/sereus#49). Not
   * pruned: one entry per relay this node ever named.
   *
   * {@link announceDelegateToRelay} still asks every relay, remembered or not, and
   * its reply is what clears an entry. A party-run relay registers its strand-addr
   * handler late in its own `start()`, after its libp2p node and relay server are
   * up, so an announcement landing in that window is refused by a relay that serves
   * the protocol a moment later. If the re-drive hook skipped remembered relays too,
   * that relay would stay skipped until this node restarts and its gate would deny
   * every reservation through it.
   */
  private readonly relaysRefusingStrandAddr = new Set<string>();

  /**
   * When each connected sibling is next due a strand-addr RPC for each running
   * strand, keyed `peerStrandKey(siblingControlPeerId, strandId)` → epoch ms; a
   * missing key is due. Bounds {@link refreshStrandPeerAddrs}'s fan-out per
   * (sibling, strand) rather than per strand, so a sibling that connects after a
   * pass is asked on the pass its connection starts instead of waiting out a stamp
   * another sibling's answer set. {@link nextStrandAddrAsk} sets each due time from the
   * ask's outcome, and each pass arms its own wake for the earliest due time it leaves
   * behind (`nextReconcileWakeMs`). Keys whose strand stopped running or whose sibling
   * is no longer connected are pruned every pass, so a resumed strand and a reconnected
   * sibling are both asked at once.
   */
  private readonly strandAddrAskDueAt = new Map<string, number>();

  /**
   * How far each (sibling, strand) has climbed {@link nextStrandAddrAsk}'s wait, keyed like
   * {@link strandAddrAskDueAt} and pruned with it: a reconnected sibling may be a new
   * incarnation, so it starts again at the first step.
   */
  private readonly strandAddrAskStreak = new Map<string, number>();

  /**
   * The strand-network addresses a formation carried back
   * (`FormationResultMessage.strandAddrs`), by strand id: the responder's live strand
   * node addresses, kept so the strand's first attach has something to dial. Written by
   * {@link recordFormationStrandAddrs}, read by {@link resolveCohortSeed} (launch and
   * hibernation resume) and by every refresh pass for the peers the strand node's FRET
   * table holds no record for yet ({@link remergeUnrecordedFormationAddrs}).
   *
   * This is the only cross-party input a FIRST attach has. The strand-addr RPC that
   * resolves a strand's addresses is membership-gated and answers own-party siblings
   * only, so without it a joiner's seed for a two-party strand is empty and the mesh
   * never forms. Every later launch has the strand node's saved network state as well
   * ({@link strandNetworkStateStore}), which is what a restart re-finds the other party
   * from (gotchoices/sereus#18).
   *
   * A re-formation replaces the strand's list. An entry survives a {@link stopStrand}
   * and a stop()→start() of this node instance ({@link cleanup} leaves the map alone),
   * and is dropped where the saved network state is: {@link unpublishStrand},
   * {@link forgetJoinedStrand} and self-revocation.
   *
   * NOTE: accepted tradeoff — in memory only, so a process restart between `formStrand`
   * and the strand's first launch loses the carried addresses, and the strand then
   * launches with no cross-party seed until it is re-formed. Persisting the list on the
   * joined-strand record was weighed and declined: it mixes address state into the join
   * record, and needs an "only until the first run" rule to stop dead addresses being
   * dialled on every launch. Every embedder launches straight after forming, and once
   * the strand has run the saved network state covers every later restart. Revisit if an
   * embedder forms and launches in separate sessions.
   */
  private readonly formationStrandAddrs = new Map<string, string[]>();

  /**
   * Node-local strand network state (see `strand-network-state.ts`): per strand, the
   * state db-p2p saves for the strand's libp2p node — its FRET routing table with each
   * peer's signed address record. Handed to every strand launch as
   * `StartStrandConfig.networkState`; the strand node saves into it on every connection
   * and re-imports it when it is next built, which is what gives a restarted strand
   * node addresses for the peers it was talking to.
   *
   * Constructed (or adopted from `config.strandNetworkState.store`) by
   * {@link initializeStrandNetworkStateStore} during {@link start}, deliberately NOT
   * cleared by {@link cleanup}, so it survives a stop()→start() cycle of the same node
   * instance — same lifecycle as {@link bootstrapPeerStore}.
   *
   * A strand's state survives a {@link stopStrand} and a hibernation quiesce, and is
   * forgotten by {@link unpublishStrand}, {@link forgetJoinedStrand} and
   * self-revocation. A strand detached because the watcher saw its row gone keeps its
   * state (`NOTE:` on `PersistentStrandNetworkStateStore`).
   */
  private strandNetworkStateStore: StrandNetworkStateStore | null = null;

  /**
   * Node-local strand listen ports (see `strand-listen-port-store.ts`): per strand, the
   * direct ports its libp2p node last bound. Handed to every strand launch as
   * `StartStrandConfig.listenPorts`; the strand node asks for the remembered port when it is
   * built and saves what it actually bound, which is what keeps a restarted strand node
   * reachable at the addresses other parties already hold for it.
   *
   * Constructed (or adopted from `config.strandListenPorts.store`) by
   * {@link initializeStrandListenPortStore} during {@link start}, and like
   * {@link strandNetworkStateStore} deliberately NOT cleared by {@link cleanup}, so it
   * survives a stop()→start() cycle of the same node instance.
   *
   * A strand's ports are forgotten wherever its saved network state is ({@link forgetStrandPeers}).
   */
  private strandListenPortStore: StrandListenPortStore | null = null;

  /**
   * Node-local action progress records (docs/cadre/action-progress.md). Constructed (or adopted from
   * `config.actionProgress.store`) by {@link initializeActionProgress}, and like the stores above
   * kept across a stop()→start() of this instance.
   */
  private actionProgressStore: ActionProgressStore | null = null;

  /**
   * What moves those records along: one per {@link start}, over {@link actionProgressStore}.
   * {@link cleanup} closes it, which ends every wait, and leaves it here so the records stay
   * readable while the node is stopped.
   */
  private actionTracker: ActionProgressTracker | null = null;
  /** Answers the party's other machines asking which blocks this one holds. */
  private blockHoldingsService: BlockHoldingsService | null = null;
  /** Asks them the same about the blocks {@link actionTracker}'s records wait for. */
  private blockHoldingsProber: BlockHoldingsProber | null = null;

  /**
   * PENDING strand membership invitations learned at formation, keyed by strandId — the
   * single-use `Strand.Invite` credential a closed-strand formation result carried back
   * ({@link FormStrandResult.membershipInvite}), waiting for this node's strand bring-up
   * to redeem (`consumeInvite` seats the `Strand.Member` row under this party's own key
   * — the `strand-node-binds-member-peer` half of the party-identity chain).
   *
   * IN-MEMORY, deliberately: an invitation is single-use and short-lived, a restarted
   * joiner that never redeemed it re-forms from scratch, and re-forming issues a fresh
   * one. A re-formation against the same strand REPLACES the entry — the
   * fresh invitation supersedes one that may have expired. The party key the invitation
   * admits, by contrast, IS persisted (`StrandPartyKey`, seated by
   * {@link adoptFormationMembershipInvite} before the entry lands here), so a lost
   * invitation never orphans an identity.
   *
   * INVALIDATION is owned by the strand's bring-up membership reconciler
   * (`strand-membership-reconciler.ts`, wired via `StartStrandConfig.pendingMembershipInvite`
   * in {@link launchStrand}): it deletes the entry once the invitation is redeemed, burned
   * against an already-seated member, or found dead (expired / cancelled / consumed
   * elsewhere / the strand sealed) — naming the invitation it settled, so a re-formation
   * that replaced the entry meanwhile keeps its fresh one
   * ({@link unstageMembershipInvite}). Until the strand is actually launched here the entry
   * just waits; once launched, staging notifies the manager, which re-arms a finished loop.
   *
   * NOTE: entries live for the node's lifetime (one small pair per formed closed
   * strand); the number of keys is bounded only by the strands this node has ever
   * formed, not by time — if a node ever forms strands at scale, evict on
   * `unpublishStrand` / `forgetJoinedStrand` as {@link formationStrandAddrs} is.
   */
  private readonly pendingMembershipInvites = new Map<string, StrandMembershipInvite>();

  /**
   * The party key {@link adoptFormationMembershipInvite} just seated or read, by strand id,
   * so the launch that follows a join does not read the `StrandPartyKey` row again. Taken
   * (deleted) by the {@link resolveStrandPartyKey} that uses it, so any later launch reads
   * the row; dropped by {@link detachStrand}. The joiner's counterpart of the founder's
   * `StrandConfig.partyMemberPrivateKey`, without the app carrying the secret.
   *
   * NOTE: an entry is not dropped when the row is removed, because no `CadreNode` path removes
   * it; an embedder calling `getControlDatabase().deleteStrandPartyKey` between a join and its
   * launch would get the deleted key. If a node-level rotation is added, drop the entry there.
   */
  private readonly formedPartyKeys = new Map<string, string>();

  /**
   * Invite keys of the membership invitations this process has staged, by
   * {@link adoptFormationMembershipInvite} or from a `JoinSuccess` row
   * ({@link stageMembershipInvitesFromPendingJoins}), so one the reconciler has settled is not
   * staged again by the next pending-join pass. Same lifetime as
   * {@link pendingMembershipInvites}: a restarted process stages each live one once more, and the
   * reconciler settles it again (spent, or the party already seated).
   */
  private readonly stagedMembershipInviteKeys = new Set<string>();

  /**
   * The pending-join retry loop (`pending-join-runner.ts`): built by {@link start}, stopped by
   * {@link cleanup}. It acts only while this machine is an enrolled owner.
   */
  private pendingJoinRunner: PendingJoinRunner | null = null;

  /**
   * Founder launches refused because the strand was founded before the per-party
   * identity split (`PreSplitStrandIdentityError`), keyed by strandId. Read by
   * {@link issueStrandMembershipInvite}, which rethrows the recorded error so a bound
   * redemption against the strand is rejected as "must be recreated" — not told to retry
   * because the runtime is not live (a refused fresh launch leaves none) or failed by the
   * `Strand.Invite` gate (a refused in-place founding leaves a joiner instance up whose
   * party key is no manager).
   *
   * Written and cleared by {@link launchStrand}; also cleared by {@link detachStrand},
   * {@link unpublishStrand} and {@link cleanup}, so a recreated id starts clean.
   * In-memory: after a restart the next founder launch of the strand records it again;
   * until then issuance still reads the fingerprint off the live rows whenever a runtime
   * is up — only a strand with no runtime at all answers retryably meanwhile.
   */
  private readonly strandLaunchRefusals = new Map<string, PreSplitStrandIdentityError>();

  /** {@link stopAppSchemaRefusedStrand} runs in flight, keyed by strandId, so a second report joins the first. */
  private readonly appSchemaStops = new Map<string, Promise<void>>();

  /**
   * Dial targets learned out of band, keyed by peer id, valued by the multiaddr
   * strings this node was handed (parsed lazily, at dial time). Two writers:
   * {@link recordSeedBootstrapPeers} retains the preferred peers of every seed
   * this node applies, and {@link addDrone} retains the addresses of every node
   * this node adds. Two readers: {@link dialColdStartBootstrap} dials every entry
   * while the control database still has no siblings, and
   * {@link resolveControlDialAddrs} falls back to a sibling's entry when neither
   * its signed record nor the address book yields an address.
   *
   * A STORE rather than a plain map (see `bootstrap-peer-store.ts`), because the
   * targets must outlive the process: a node seeded into a party it could not
   * reach has nothing else on disk naming that party's addresses (`applySeed`
   * writes no control row, and `CadrePeer` fills in only after a connection
   * succeeds), so an in-memory-only set left it stranded permanently across a
   * restart. An owner that added a node it cannot be dialed by is in the same
   * position: the added node's row stays unsigned, so unresolvable, until that
   * node self-publishes over a connection only the owner can open. Constructed (or
   * adopted from `config.bootstrapPeers.store`) by
   * {@link initializeBootstrapPeerStore} during {@link start}; deliberately NOT
   * cleared by {@link cleanup}, so it survives a stop()→start() cycle of the same
   * node instance — same lifecycle as {@link trustedOwnerStore}. Durability
   * depends on the injected backend; the default is in-memory.
   *
   * Deliberately NOT the libp2p peer store, which {@link peerStoreAddrs} already
   * reads for the steady-state path. The peer store is shared with everything
   * libp2p discovers, so "dial every entry" would grow into dialing arbitrary
   * discovered peers as the node lives longer; this store holds exactly the peers
   * an owner-signed, trust-anchored seed nominated as owners, and the nodes this
   * node chose to add. `applySeed` also merges a seed's addresses into the peer
   * store, where they age out; an added node's addresses are never merged there,
   * because only verified addresses go into the address book (see
   * {@link warmSiblingAddrBook}).
   *
   * A later record OVERWRITES an entry rather than merging, so a re-seed after an
   * owner's address changes replaces the stale address instead of accumulating
   * dead ones, and {@link warmSiblingAddrBook} replaces an entry with the addresses
   * the sibling's signed record resolves to when they differ. Only this node's own
   * {@link removePeer} evicts an entry: otherwise they are the node's only way back
   * to those peers if it is ever stranded again.
   */
  private bootstrapPeerStore: BootstrapPeerStore | null = null;

  /**
   * Node-local record of the party's enrolled-machine count (see
   * `enrolled-machine-store.ts`), kept so the CONTROL node can declare a
   * block-repair yardstick at bring-up. Constructed (or adopted from
   * `config.enrolledMachines.store`) by {@link initializeEnrolledMachineStore};
   * written by {@link refreshAuthorizedControlPeers}. Like
   * {@link bootstrapPeerStore} it is deliberately NOT cleared by {@link cleanup},
   * so it survives a stop()→start() cycle of the same node instance.
   */
  private enrolledMachineStore: EnrolledMachineStore | null = null;

  /**
   * Node-local record of the strands this node joined from ANOTHER party and has not yet
   * published party-wide (see `joined-strand-store.ts`). Written by {@link formStrand}
   * and by an {@link addStrand} of a foreign row; drained once the party-wide
   * `JoinedStrand` row is visible. Adopted from `config.joinedStrands.store`, else built over
   * `config.keyStore`, else in-memory, by {@link initializeJoinedStrandStore}. Like
   * {@link bootstrapPeerStore} it is deliberately NOT cleared by {@link cleanup}.
   */
  private joinedStrandStore: JoinedStrandStore | null = null;

  /**
   * This session's joined strands: {@link joinedStrandStore} and the party-wide
   * `JoinedStrand` table, unioned with the control rows each watcher run, published and
   * removed by the reconcile pass. Per SESSION, unlike the store — rebuilt at every
   * {@link start}, which is what ends a revoked join's "keep offering until this session
   * ends" (see `JoinedStrandSession.forgetAfterThisSession`).
   */
  private joinedStrands: JoinedStrandSession | null = null;

  /**
   * The enrolled-machine count this node's CONTROL libp2p node was (or will be)
   * built with — read out of {@link enrolledMachineStore} during {@link start},
   * before {@link createControlNode}, and consumed by
   * {@link buildControlNodeOptions}.
   *
   * A captured FIELD rather than a live `store.count()` read, deliberately: the
   * store moves as membership changes, but Optimystic froze the policy when the
   * node was built, so this field is the honest answer to "what did this node
   * actually declare?" and does not drift away from the running node. It is
   * re-read on each {@link start}, which is what makes a stop()→start() cycle pick
   * up a count recorded during the previous run.
   *
   * `undefined` — a brand-new node, an unreadable slot, or the ephemeral default
   * store — means "this node does not know", which `controlClusterPolicy` answers
   * with the frozen base policy itself.
   */
  private declaredEnrolledMachines: number | undefined;

  /** Initial self-registration timer (see {@link scheduleSelfRegistration}). */
  private selfRegistrationTimer: ReturnType<typeof setTimeout> | null = null;
  /** TTL heartbeat that re-publishes the self record before it goes stale. */
  private recordRefreshTimer: ReturnType<typeof setInterval> | null = null;
  /** Listener that re-publishes the self record when reachable addresses change. */
  private selfPeerUpdateHandler: ((event: CustomEvent<PeerUpdate>) => void) | null = null;
  /**
   * The reconcile pass's schedule (see {@link reconcileControlCohort}): single-flight
   * runs on `table-change-watch.ts`'s rule, with no table subscription of its own —
   * everything that starts a pass `trigger`s it, and its backstop
   * (`network.controlCohort.reconcileMs`, default `DEFAULT_CONTROL_COHORT_RECONCILE_MS`)
   * runs it when nothing has. The triggers are enumerated once, on
   * {@link reconcileControlCohort}, so a new one needs no second edit. Built alongside
   * {@link recordRefreshTimer} in {@link startRecordRefresh}, about 1 s after start, and
   * disposed in {@link stopRecordRefresh}; its timers never keep the loop alive.
   */
  private controlReconcileRuns: TableChangeWatch | null = null;
  /**
   * The subscription on the membership tables (`ControlDatabase.watchMembershipTables`) that
   * re-materializes the membership gate and triggers {@link controlReconcileRuns} on every
   * change ({@link onMembershipGateTablesChanged}).
   * Taken in {@link start} right after the membership listener is wired, disposed in
   * {@link cleanup} before the control database closes.
   */
  private membershipGateWatch: TableChangeWatch | null = null;
  /** The second membership-view drop after a sibling connects ({@link armMembershipViewReload}); cleared in {@link stopRecordRefresh}. */
  private membershipViewReloadTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Consecutive passes whose dial of a selected sibling or a cold-start bootstrap peer
   * failed (`ControlCohortPassOutcome.unconnected`), for the redial ladder
   * ({@link armReconcileWake}); 0 after a pass none of whose dials did. Per session:
   * reset in {@link stopRecordRefresh}.
   */
  private reconcileRedialStreak = 0;
  /** Peers a {@link redialClaimedNode} loop is running for, so a repeated claim starts no second one. */
  private readonly claimRedialPeers = new Set<string>();
  /**
   * Single-flight guard for {@link reconcileControlCohort}. An explicit call, the
   * `self:peer:update` trigger and a scheduled run can fire close together; collapsing
   * concurrent passes into one in-flight run prevents two passes from double-dialing the
   * same siblings (mirrors {@link registerSelfInFlight}). A scheduled run waits for this
   * pass and then starts its own rather than joining it.
   */
  private reconcileControlCohortInFlight: Promise<ControlCohortReconcileResult> | null = null;
  /**
   * Single-flight guard for {@link registerSelf}. Concurrent callers (the explicit
   * CLI `--owner` publish, the 1s startup timer, the TTL heartbeat, and the
   * address-change listener) share one in-flight publish so two of them can never
   * both read "no row yet" and race a duplicate INSERT (a `CadrePeer` PK conflict).
   */
  private registerSelfInFlight: Promise<SelfRegistrationOutcome> | null = null;
  /**
   * When this node last PUBLISHED its own `CadrePeer` address record (inserted or
   * refreshed), or null if it never has in this session. Stamped by
   * {@link noteSelfRecordPublished} on every successful publish, wherever it was driven
   * from — the boot pass, the heartbeat, an address change, a drain, a reconcile pass or an
   * explicit call.
   *
   * Read by {@link publishFirstSelfRecord}, which stops trying once it is set, and by
   * {@link escalateIfSelfRecordStale} for the one consequence worth an operator's
   * attention: once this gap exceeds {@link DEFAULT_PEER_RECORD_MAX_AGE_MS}, every other
   * machine in the party is already discarding this node's address as stale.
   */
  private lastSelfRecordPublishAt: number | null = null;
  /**
   * The newest record this process signed for its own `CadrePeer` row: written by either path
   * of {@link publishSelfRecord}, or handed to a member to write by {@link redeemCadreInvitation}.
   * What {@link publishSelfRecordUnlessCurrent} compares the row against. Per session, cleared
   * with {@link lastSelfRecordPublishAt}: a row carried over from an earlier process is never
   * taken as current.
   */
  private lastSignedSelfRecord: PeerAddressRecord | null = null;
  /** Say-once latch for {@link escalateIfSelfRecordStale}; re-armed by the next publish. */
  private selfRecordStaleWarned = false;

  // ── Write-while-alone re-replication (control-write-ensure-replicated) ──────
  /**
   * Re-replication queue for owner `authorizePeer` writes that committed while
   * this node was alone ({@link committedAlone}) — the Optimystic commit was
   * local-only (the block's cohort was this node) and never broadcast. Maps the
   * affected subject peerId → 'authorize', to
   * re-issue once the cohort grows. Removals are NOT tracked here — a delete
   * leaves a `Revocation` tombstone, tracked by {@link pendingRevocations}; a
   * removePeer also clears any queued authorize for the same subject (the row is
   * gone, so re-issuing the insert would be wrong). Drained when a sibling becomes
   * reachable ({@link updateControlSiblingReachability}) by {@link drainPendingControlReplication}.
   */
  private pendingPeerWrites: Map<string, 'authorize'> = new Map();
  /**
   * Re-replication queue for `Revocation` tombstones that committed while this
   * node was alone, keyed on the retired `StampId`. Fed by the control DB's
   * committed-delete seam ({@link noteGuardedDelete}), so one queue covers all
   * four guarded tables (`CadrePeer` / `DeviceToken` / `Strand` /
   * `ValidationKey`). Drained (owner-signed `ReissuedAt` bump, which re-broadcasts
   * the tombstone) by {@link drainPendingRevocations}. Cleared on stop alongside
   * {@link pendingPeerWrites} — the tombstone rows are durable, so the next
   * lifetime's first-growth sweep re-covers anything dropped here.
   */
  private pendingRevocations: Map<string, RevokedRowRef> = new Map();
  /**
   * Guards the once-per-lifetime first-growth revocation sweep (re-issue EVERY
   * locally-held tombstone, covering removals from before this node started).
   * Deliberately separate from {@link reconstructedLocalOnlyWrites} and set only
   * after a sweep pass SUCCEEDS (including the nothing-held case) — a throwing
   * sweep retries on the next growth edge instead of being lost for the lifetime.
   * Reset on stop, so a stop()→start() cycle sweeps again (that second start is
   * exactly a "removals from before this lifetime" case).
   */
  private reissuedHeldRevocations = false;
  /** This node's own `CadrePeer` self-write committed local-only (re-touched on growth). */
  private pendingSelfPeerWrite = false;
  /**
   * A background self-record publish was deferred because a write then could have forked the
   * party ({@link publishSelfRecordInBackground}); the next growth drain publishes unless the
   * record is current. Distinct from {@link pendingSelfPeerWrite}, which re-touches a record
   * already written, current or not.
   */
  private selfPeerPublishDeferred = false;
  /** This node's own `DeviceToken` self-write committed local-only (re-touched on growth). */
  private pendingSelfDeviceWrite = false;
  /**
   * This machine's `StrandPeer` rows ({@link publishStrandPeer}) that could not be written
   * yet, by strand id → this machine's peer id in that strand: deferred while a write could
   * fork the party, or refused because this machine's own `CadrePeer` row has not reached
   * this node. Re-attempted by the growth drain ({@link publishDeferredStrandPeers}), by the
   * party-machine watch when a `CadrePeer` row arrives (this machine's own included: a
   * replica with no party key runs no reconciler, so that is its retry), and by each
   * membership reconciler pass of the strand. Cleared on stop with the queues above: the next
   * start's launches publish again.
   */
  private readonly deferredStrandPeerWrites = new Map<string, string>();
  /** The latest rebuild queued per strand for a removed machine in its seed ({@link queueSeedRemovalRebuild}). */
  private readonly seedRemovalRebuilds = new Map<string, Promise<void>>();
  /**
   * Strands whose `StrandPeer` row for this machine this process has found present (written
   * by it, or already stored). Rows are never updated or deleted, so once present the row
   * stays, and a later publish for the strand costs nothing. Per session.
   */
  private readonly strandPeerRowsHeld = new Set<string>();
  /**
   * The watch that wakes every closed strand's membership reconciler when the party's
   * machines change ({@link StrandInstanceManager.notifyPartyPeersChanged}); taken in
   * `start()` beside the gate watch, disposed in `stop()`.
   */
  private strandPartyPeersWatch: TableChangeWatch | null = null;
  /**
   * The watch on `StrandPartyKey` and `PendingStrandPartyKey` ({@link onPartyKeyTablesChanged}):
   * a swapped key replicated from the machine that finished a rotation re-keys the running
   * strand here, and a pending row drives a rotation here when this is an owner machine running
   * the strand. Taken in `start()`, disposed in `stop()`.
   */
  private strandPartyKeyWatch: TableChangeWatch | null = null;
  /**
   * The party key rotation driver (`strand-party-key-rotation.ts`) over this node's control
   * database and strand manager; one run per strand at a time. Driven by {@link removeMachine},
   * a closed strand becoming writable here, an offline queue draining, the party key watch and
   * the growth drain.
   */
  private readonly partyKeyRotation = new StrandPartyKeyRotationDriver({
    readPending: (strandId) => this.openPendingPartyKey(strandId),
    readCurrentKey: (strandId) => this.requireControlDatabase('read a strand party key').queryStrandPartyKey(strandId),
    readSiblingPeerIds: async (strandId) => (await this.readPartyStrandPeers(strandId)).live.map((peer) => peer.strandPeerId),
    getDatabase: (strandId) => this.strandManager.getInstance(strandId)?.database?.getDatabase(),
    getOwnPeerId: (strandId) => this.strandManager.getInstance(strandId)?.libp2pNode?.peerId.toString(),
    swapKeys: (entries) => this.swapStrandPartyKeys(entries),
    onRotated: async (strandId, newKey) => {
      await this.strandManager.rekeyParty(strandId, newKey);
      this.emit('strand:party-key-rotated', { strandId });
    },
    onBlocked: (strandId, reason) => this.emit('strand:party-key-rotation-blocked', { strandId, reason }),
  });
  /**
   * Guards the one-shot, first-cohort-growth reconstruction: an owner re-touches
   * every membership row it may have authored that could be unreplicated (covering
   * writes made before this process started, which the in-memory queue cannot know).
   * Set true after the first drain so later passes only drain the in-memory queue.
   */
  private reconstructedLocalOnlyWrites = false;
  /** Single-flight guard for the re-replication drain (mirrors {@link registerSelfInFlight}). */
  private drainControlReplicationInFlight: Promise<void> | null = null;
  /**
   * Connected control peers whose identify says they serve the control database
   * ({@link onControlPeerIdentified}): the peers Optimystic can count into a control block's
   * cohort, before its membership check. A peer joins on its first `peer:identify` of a
   * connected period, not on `connection:open`: until it identifies, every control block's
   * cohort is this node alone. It leaves when its last connection closes. Read through
   * {@link hasReachableControlSibling}, which applies the membership check.
   */
  private readonly identifiedControlPeers = new Set<string>();
  /**
   * {@link hasReachableControlSibling} at its last evaluation, so the drain fires on the
   * false→true edge only (the earliest point a re-issue reaches the cohort), not on every later
   * identify. Re-armed to false when no reachable sibling remains
   * ({@link updateControlSiblingReachability}).
   */
  private controlSiblingReachable = false;
  /** `peer:identify` listener: {@link onControlPeerIdentified} (teardown in {@link stopRecordRefresh}). */
  private controlPeerIdentifyHandler: ((event: CustomEvent<IdentifyResult>) => void) | null = null;
  /** `connection:close` listener: {@link onControlConnectionClosed} (teardown in {@link stopRecordRefresh}). */
  private controlConnectionCloseHandler: ((event: CustomEvent<Connection>) => void) | null = null;

  constructor(config: CadreNodeConfig) {
    this.config = config;
    this.roles = resolveNodeRoles(config.nodeClass, config.roles);
    this.hostUnclaimedStrands = resolveHostUnclaimedStrands(config.hostUnclaimedStrands, this.roles);
    // The accessor, not the value: a strand build reads the machine's public reach at the
    // moment it vouches, so a replacement that lands mid-build is the one that takes effect
    // (`public-address.ts`).
    this.strandManager = new StrandInstanceManager(() => this.publicReach);
    this.enrollmentService = new EnrollmentService();
    this.relayServer = resolveRelayServer(config.network, this.roles);
    this.unauthorizedRelayReservations = new UnauthorizedReservationBudget(
      config.network?.unauthorizedRelayReservationCap,
      this.relayServer.init.reservations.reservationTtl
    );

    // Create hibernation manager with callbacks
    const hibernationCallbacks: HibernationCallbacks = {
      onIdle: async (strandId) => this.handleStrandIdle(strandId),
      onHibernate: async (strandId) => this.handleStrandHibernate(strandId),
      onWake: async (strandId) => this.handleStrandWake(strandId),
      onCheckIn: async (strandId) => this.handleStrandCheckIn(strandId),
      isQuiescing: (strandId) => this.strandManager.isQuiescing(strandId)
    };
    this.hibernationManager = new HibernationManager(
      config.hibernation ?? { enabled: false },
      hibernationCallbacks
    );

    // The extension packages the operator loaded. Built here, before anything starts, because its
    // constructor refuses a module built for another release and two modules claiming one
    // extension id — a node must not come up having silently picked one of them. It opens nothing
    // and holds no timer until {@link start} arms it. An EMPTY list builds none at all, so a
    // configuration that reached the key without naming a package costs no pass and no timer, which
    // is what `CadreNodeConfig.extensions` promises.
    this.extensionHost = config.extensions && config.extensions.modules.length > 0
      ? new NodeExtensionHost({
        partyId: config.controlNetwork.partyId,
        modules: config.extensions.modules,
        extensions: () => this.extensions,
        controlNode: () => this.controlNode,
        peerId: () => this.controlNode?.peerId.toString(),
        nodeLocalStore: async () => (await this.resolveControlStorage())?.storage.kv,
        subscribeStrandActivity: (listener) => this.subscribeExtensionStrandActivity(listener),
        strands: {
          list: () => this.packageStrandList(),
          claim: (strandId, sApp, extensionId) => this.claimStrandForPackage(strandId, sApp, extensionId),
          database: (strandId, timeoutMs) => this.packageStrandDatabase(strandId, timeoutMs),
        },
        siblings: () => this.controlSiblings(),
        callSibling: (peerId, protocolId, request, timeoutMs) => this.callControlSibling(peerId, protocolId, request, timeoutMs),
        onInstalled: (id) => this.emit('extension:installed', { id }),
      })
      : null;

    log('CadreNode created for party: %s', config.controlNetwork.partyId);
  }

  /**
   * SAppIdLookup implementation - get sAppId for a strand: the claiming config's, else
   * the one a storage replica read from the strand's own `Strand.Header`.
   */
  getSAppId(strandId: string): string | undefined {
    return this.sAppConfigs.get(strandId)?.id ?? this.replicaSAppIds.get(strandId);
  }

  /**
   * Get the peer ID of this node (available after start)
   */
  get peerId(): PeerId | undefined {
    return this.controlNode?.peerId;
  }

  /**
   * The party ID this node serves (control-network identity).
   */
  get partyId(): string {
    return this.config.controlNetwork.partyId;
  }

  /**
   * Get the multiaddrs of this node (available after start)
   */
  getMultiaddrs(): string[] {
    if (!this.controlNode) return [];
    return this.controlNode.getMultiaddrs().map(ma => ma.toString());
  }

  /**
   * Check if the node is running
   */
  get isRunning(): boolean {
    return this._running;
  }

  /**
   * Synchronous lifecycle snapshot for headless callers (a mobile
   * `BackgroundRunner` that boots in a background task and must *query* state
   * rather than subscribe to `control:connected`/`control:disconnected`).
   * Equivalent to {@link isRunning}.
   */
  get running(): boolean {
    return this._running;
  }

  /**
   * Synchronous readiness snapshot: whether the control network is currently
   * connected (the node is running and its control-network libp2p node is up).
   * Tracks the same edge the `control:connected`/`control:disconnected` events
   * announce, but pollable.
   */
  get controlConnected(): boolean {
    return this._running && this.controlNode !== null;
  }

  /**
   * Classify every open control-network connection as relayed
   * (`/p2p-circuit`) vs direct, tag its transport, and summarise counts plus a
   * stuck-on-relay condition. Pure, read-only snapshot over
   * `controlNode.getConnections()`. Returns an empty (all-zero) summary when
   * the node has not been started.
   *
   * @param settleWindowMs - grace period before a relayed connection with no
   *   direct sibling is considered stuck (default 10_000ms)
   */
  getConnectionPaths(settleWindowMs?: number): ConnectionPathSummary {
    return summarizeConnectionPaths(this.controlNode?.getConnections(), settleWindowMs);
  }

  /**
   * Get all strand instances
   */
  getStrands(): Map<string, StrandInstance> {
    return this.strandManager.getInstances();
  }

  /**
   * Strands the control network advertises that no local sAppConfig claims —
   * the backlog behind `strand:discovered`.
   *
   * The event fires once per strand, and it can fire before the app has
   * subscribed (the watcher's first poll runs inside `start()`). So an app that
   * auto-joins discovered strands must subscribe FIRST and then drain this map,
   * not rely on the event alone. Entries leave the map when the strand is
   * claimed ({@link addStrand}) or its control row disappears.
   *
   * Bounded by the number of strands this party has that this node does not run
   * — the control database holds only this party's rows — so there is no cap and
   * no eviction policy to reason about.
   *
   * Returns a snapshot; mutating it does not affect the node.
   */
  getDiscoveredStrands(): Map<string, StrandRow> {
    return new Map(this.discoveredStrands);
  }

  /**
   * Get a specific strand instance
   */
  getStrand(strandId: string): StrandInstance | undefined {
    return this.strandManager.getInstance(strandId);
  }

  /**
   * Get the enrollment service for adding new peers
   */
  getEnrollmentService(): EnrollmentService {
    return this.enrollmentService;
  }

  /**
   * Start the cadre node
   */
  async start(): Promise<void> {
    if (this._running) {
      log('CadreNode already running');
      return;
    }

    log('Starting CadreNode for party: %s', this.config.controlNetwork.partyId);
    this.logRelayServerSettings();

    try {
      const tTotal = performance.now();

      // Config pre-flight, inside the guarded region: resolving the listen addrs it reads
      // throws on a malformed `relayAddrs` entry, and that failure belongs on the same
      // logged-and-cleaned-up path as every other one in start().
      this.warnIfAnnounceAddrsDiscardRelay();
      // Refuse a bad `linkRoundTripMs` HERE rather than wherever a budget is first derived
      // from it: every consumer of it is conditional (no control storage, no relays, no dial
      // yet), so a node with a zero or NaN declaration would otherwise boot and fail later
      // inside a best-effort path that logs and carries on. `link-budget.ts`.
      resolveLinkRoundTripMs(this.config.network?.linkRoundTripMs);

      // Resolve the node identity (keyStore | privateKey | ephemeral) BEFORE any
      // libp2p/network bring-up, so a misconfiguration or an access-denied secure
      // store fails closed before a node is created.
      await this.resolveIdentityKey();

      // A conflicting `claim` is refused BEFORE the anchor is built: the store below
      // writes the config pins, and on a persistent anchor a pin written ahead of
      // this refusal would survive the failed start and mark the node claimed by it.
      this.validateClaimConfig();

      // Bring up the node-local trusted-owner anchor (and seed config pins)
      // before any network bring-up: a mis-scoped injected store fails closed
      // here, and out-of-band pins are anchored before the first seed/peer
      // interaction could consult them.
      await this.initializeTrustedOwnerStore();

      // A node started with a claim secret gets its trust policy here, over the anchor
      // just built; a malformed secret fails closed before any network bring-up, like
      // a mis-scoped anchor above.
      this.initializeClaimPolicy();

      // Bring up the node-local cold-start bootstrap-peer store alongside the
      // anchor, and for the same two reasons: a mis-scoped injected store fails
      // closed before any network bring-up, and the retained dial targets are
      // loaded before the first reconcile pass could consult them.
      this.initializeBootstrapPeerStore();

      // The remembered cross-party joins, which the strand watcher built below reads
      // beside the control rows. Before network bring-up, so a mis-scoped injected store
      // fails closed like the two above.
      this.initializeJoinedStrandStore();

      // Each strand node's saved network state, which those joins are dialed from after
      // a restart. Same placement, same reason.
      this.initializeStrandNetworkStateStore();

      // The port each strand node rebinds, read on every strand build beside that state.
      // Same placement, same reason.
      this.initializeStrandListenPortStore();

      // Before anything that commits or connects, both of which feed it.
      this.initializeActionProgress();

      // Read the party's enrolled-machine count out of its node-local record and
      // capture it for buildControlNodeOptions below. This MUST precede
      // createControlNode: Optimystic freezes the cluster policy when the node is
      // built, and the ControlDatabase that could answer the question live does not
      // exist until after that. Remembering the number across the restart is the
      // only way to declare it at all — see `enrolled-machine-store.ts`.
      this.initializeEnrolledMachineStore();

      // Arm the connection gate's BRING-UP QUIET PERIOD before the libp2p node
      // exists, so no connection can form ahead of it: the node is built without
      // its bootstrap peers (dialed after bring-up), but a peer it already knows
      // from a previous run, or one that dials in, could otherwise connect inside
      // createControlNode below.
      // The invariant being protected is "zero control connections during
      // control-database bring-up" — see the field's doc and
      // `membership-connection-gater.ts` → "The bring-up quiet period".
      //
      // NOTE: the gate, not the ordering, is what holds the invariant. Bring-up
      // duration is (raw-storage operations) × per-operation latency; the cold-start
      // operation count and the 50-90 ms/op figure a loaded phone sees live in
      // `control-database.ts`'s `loadSchema` note (pinned by
      // `control-start-storage-op-budget.spec.ts`), so bring-up can take 9-15 s —
      // ample time for a remembered or inbound peer to connect without the gate.
      this.controlBringUpInFlight = true;

      // Create the control network libp2p node
      let t0 = performance.now();
      this.controlNode = await this.createControlNode();
      timing('[start] createControlNode: %dms', Math.round(performance.now() - t0));
      log('Control node started with ID: %s', this.controlNode.peerId.toString());
      // Before anything else can happen on the node: the quiet period above holds every
      // connection off, so no stream can arrive ahead of the guard.
      this.installControlProtocolGuard(this.controlNode);
      const controlWrites = new ControlWriteProgress(
        this.requireActionTracker('follow control writes'), controlStorageScope(this.config.controlNetwork.partyId));
      const controlCommitListeners = this.followControlWrites(this.controlNode, controlWrites);
      // Now the node has bound its ports, so the addresses this machine is reachable at can
      // be derived and published. Done here rather than later in start() so the very first
      // peer this node identifies with is told a usable address.
      vouchPublicAddrs(this.controlNode, this.publicReach, 'control');

      // The one WebSocket port every strand node of this machine publishes on, bound HERE — at
      // node start, after the control node (which binds the operator's own ports first) and
      // before any strand launches. Binding it now, rather than at the first strand build, is
      // what lets a manager map the port once and have every strand that later opens be reachable
      // immediately; a strand that opens on a mapped port needs no second mapping call.
      // `buildControlNodeOptions` above has already validated the setting.
      await this.startSharedStrandWsListener();

      // Extract coordinatedRepo from the node (attached by createLibp2pNode)
      const coordinatedRepo = (this.controlNode as Libp2pNodeWithRepo).coordinatedRepo;
      if (!coordinatedRepo) {
        throw new Error('coordinatedRepo not available on control node');
      }

      // Initialize the control database with the libp2p node
      t0 = performance.now();
      this.controlDatabase = new ControlDatabase({
        partyId: this.config.controlNetwork.partyId,
        libp2pNode: this.controlNode,
        coordinatedRepo,
        schemaPath: this.config.controlNetwork.schemaPath,
        commitListeners: controlCommitListeners,
      });
      await this.controlDatabase.initialize();
      timing('[start] controlDatabase.initialize: %dms', Math.round(performance.now() - t0));
      // The database exists locally now, so the quiet period has done its job and
      // this node can be in the conversation. A failure above never reaches here —
      // `cleanup()` on the catch path opens the gate instead, so teardown (and a
      // retry by the embedder) is not gated.
      //
      // NOTE: the window ends HERE, not at the end of start(), so the awaited control-DB
      // work that follows — `strandWatcher.start()`'s first poll — can run against a
      // cohort a connection just joined. Fine now: every block that poll reads was
      // created locally by the initialize() above, so a refusing sibling has nothing to
      // refuse. If a boot ever fails with `BlockUnavailableError` from BELOW this line,
      // that assumption broke. Do not simply move this clear later without measuring:
      // `handleStrandAdded` runs inside `strandWatcher.start()` and seeds each strand
      // node from CONNECTED siblings (`resolveCohortSeed`), so a longer window trades a
      // bring-up hazard for boot-time strand seeds that are always empty.
      this.controlBringUpInFlight = false;
      log('Control database initialized');
      // Now that the gate is open, make contact with the configured bootstrap peers the
      // node was built without (see buildControlNodeOptions). Not awaited: an unreachable
      // relay must not hold up start().
      void this.dialControlBootstrapPeers();

      // Attach the per-stream gate to the control DB's membership hub, so every
      // committed `CadrePeer` write re-materializes the authorized snapshot on its
      // own. Wired before anything can write. `_running` is still false for the
      // rest of start() and the refresh early-returns while it is — a write in that
      // window is covered by start's own pass below.
      this.controlDatabase.setMembershipChangeListener((reason) => this.refreshMembershipGate(reason));
      // The gate watch: a change to any membership table, replicated in or committed here,
      // re-materializes the gate and starts a reconcile pass. Separate from the pass so a
      // replicated revocation does not wait behind a pass spending its dial budget on an
      // unreachable sibling. The watch handler only arms a timer, so nothing runs under the
      // write lock the membership listener is called with; `onChange` runs from that timer.
      //
      // NOTE: a table this `Database` has not yet touched hears local commits only
      // (`table-change-watch.ts`). The start refresh reads `CadrePeer`, `OwnerKey` and
      // `Revocation`; the four invitation and grant tables are first read when some row is
      // admitted through one, and a load the committed-read path served is not kept and
      // arms no bridge, so a chain row that replicates in before then waits for the next
      // change on a touched table or the backstop. Nothing depends on a chain row until a
      // `CadrePeer` or `OwnerKey` row refers to it, and that row is itself such a change.
      this.membershipGateWatch = this.controlDatabase.watchMembershipTables(
        () => this.onMembershipGateTablesChanged(), { label: 'membership-gate' });
      // The party-machine watch: a `StrandPeer` row arriving, a machine's `CadrePeer` row
      // or a tombstone, written here or replicated in, first re-attempts this machine's own
      // deferred `StrandPeer` rows (the arrival may be its own `CadrePeer` row, which the
      // insert needs), then re-arms every closed strand's membership reconciler, which
      // binds the party's other machines under its current key
      // (`strand-membership-reconciler.ts` → "Binding the party's other machines"), and
      // re-reads the party's machines for every strand whose offline queue waits for them
      // (`strand-party-machines.ts`). Coalesced by the watch; a loop with nothing to do
      // confirms and stops again, and a row the re-attempt writes fires the watch once more
      // over an empty queue.
      //
      // NOTE: `CadrePeer` changes on every machine's self-record heartbeat, so each closed
      // strand's loop runs one confirming pass per heartbeat of any party machine, and on a
      // node offering offline mode each running strand's machine tracker one control read
      // (`readPartyStrandPeers`: the strand's rows and the machine rows read fresh); the
      // reconciler's pass NOTE says what the pass costs. If that read ever shows up in a phone's
      // CPU profile, refresh the trackers only on a `StrandPeer` or `Revocation` change and on a
      // `CadrePeer` row's appearance or disappearance, not on every heartbeat. A table this
      // `Database` has not yet touched hears local commits only (`table-change-watch.ts`):
      // `StrandPeer` is first read by the publish every strand launch makes, by the tracker's
      // first read, or by the growth drain's re-attempt of one deferred while alone, so a node
      // running a strand with a sibling reachable hears replicated rows from its first launch on.
      this.strandPartyPeersWatch = this.controlDatabase.watchTables(
        ['CadreControl.StrandPeer', 'CadreControl.CadrePeer', 'CadreControl.Revocation'],
        async () => {
          await this.publishDeferredStrandPeers();
          this.strandManager.notifyPartyPeersChanged();
        },
        { label: 'strand-party-peers' });
      // The party key watch: a `StrandPartyKey` row swapped on another machine re-keys the
      // running strand here, and a `PendingStrandPartyKey` row written here or replicated in is
      // driven here when this is an owner machine running the strand (`strand-party-key-rotation.ts`).
      // The backstop is the path for a swap this node's storage never announces, such as one
      // committed while it was restarting: the row shows up on a later read and raises no event,
      // and a strand left on the old key idles with no `Member` row to find. Shares the reconcile
      // backstop because a run is one row read per closed strand and the same bound suits both.
      this.strandPartyKeyWatch = this.controlDatabase.watchTables(
        ['CadreControl.StrandPartyKey', 'CadreControl.PendingStrandPartyKey'],
        () => this.onPartyKeyTablesChanged(),
        { label: 'strand-party-key', backstopMs: this.controlReconcileBackstopMs() });
      this.extensionWrites = new ExtensionWriteProgress(
        this.requireActionTracker('follow extension writes'),
        controlWrites,
        () => this.hasReachableControlSibling() ? [] : [...this.authorizedControlPeers]
      );
      this.strandFoundings = new StrandFoundingProgress({
        tracker: this.requireActionTracker('follow strand foundings'),
        storageOf: (strandId) => this.strandManager.openBlockStorage(strandId),
        ownMachines: async (strandId) => (await this.readPartyStrandPeers(strandId)).live.map(({ strandPeerId }) => strandPeerId),
      });
      this.invitationActions = this.newInvitationProgress(this.controlNode);
      this.machineAdditions = this.newMachineAddedProgress(this.controlNode);
      // The extensions seam. The manager is built here — it reads everything it needs through
      // callbacks, so building it opens nothing and costs nothing — and the watch beside it is
      // what makes the party's withdrawal of an extension take effect on this machine: a
      // tombstoned `Extension` row closes the handle and emits `extension:uninstalled`, because
      // an extension whose row has gone must stop being writable through this node.
      this.extensions = new ExtensionManager({
        partyId: this.config.controlNetwork.partyId,
        networkName: this.controlNetworkName(),
        controlNode: () => ({ node: this.controlNode!, coordinatedRepo }),
        journal: async () => (await this.resolveControlStorage())?.storage.kv,
        controlDatabase: () => this.controlDatabase!,
        ownerSigner: () => this.getOwnerSigner(),
        controlWriteCouldFork: () => this.controlWriteCouldFork(),
        cohortReachability: () => (this.controlNode as Libp2pNodeWithRepo | null)?.cohortReachability,
        committedAlone: () => this.committedAlone(),
        onUninstalled: (id) => this.emit('extension:uninstalled', { id }),
        writes: this.extensionWrites,
      });
      // The backstop is the path the seam does not cover: a tombstone this node's storage takes in
      // without announcing it (`table-change-watch.ts`), which would otherwise leave a disowned
      // extension writable here until the next restart. It costs nothing on a node that has never
      // opened an extension — a run with no handle and no action record returns before it reads
      // anything — and shares the reconcile backstop for the reason the party-key watch above does.
      this.extensionWatch = this.controlDatabase.watchTables(
        ['CadreControl.Extension', 'CadreControl.Revocation'],
        async () => {
          try {
            await this.extensions?.reconcileOpenExtensions();
          } finally {
            // The same change is the install edge a loaded extension package waits for, and it is
            // not the reconcile's to lose: a reconcile that throws is the open HANDLES failing to
            // catch up, which says nothing about whether a package may now start. Nothing is read
            // here — the host's own pass is what reads, and it holds no timer and does no work on
            // a node with no packages configured.
            this.extensionHost?.notifyChanged('the party\'s Extension rows changed');
          }
        },
        { label: 'extensions', backstopMs: this.controlReconcileBackstopMs() });
      // Committed-delete seam → write-while-alone revocation queue. Same wiring
      // window argument as the membership listener above.
      this.controlDatabase.setGuardedDeleteListener((revocation) => this.noteGuardedDelete(revocation));
      // Abandoned-write seam. Wired here, before the first control write can run, so a
      // write lost during the rest of bring-up is reported like any other.
      this.controlDatabase.setControlWriteAbandonedListener(
        (abandonment) => this.noteControlWriteAbandoned(abandonment));

      // Create strand queryable using the control database
      const queryable = this.createStrandQueryable();

      // Create and start the strand watcher with sAppId lookup
      this.strandWatcher = new StrandWatcher(
        queryable,
        {
          onStrandAdded: async (strand) => this.handleStrandAdded(strand),
          onStrandRemoved: async (strandId) => this.handleStrandRemoved(strandId)
        },
        this.config.strandFilter ?? { mode: 'all' },
        this.config.strandWatchInterval ?? DEFAULT_STRAND_WATCH_BACKSTOP_MS,
        this // CadreNode implements SAppIdLookup
      );

      t0 = performance.now();
      await this.strandWatcher.start();
      timing('[start] strandWatcher.start: %dms', Math.round(performance.now() - t0));
      // The watcher's second trigger. After start(), not before: the trigger wakes the watcher
      // through `refresh()`, which needs one to exist. Nothing is missed in between — start()
      // arms its own first read rather than performing it, and that read is what would see a
      // block that landed in this window.
      this.armStrandWatchStorageTrigger();

      // Start hibernation manager
      this.hibernationManager.start();

      // Register the control-network push-wake receiver: a same-cadre peer can
      // signal us to bring a hibernating strand online. The protocol guard admits
      // only AUTHORIZED members (not the addressable surface); the wake routes
      // through the same path as a local wake.
      this.strandWakeService = new StrandWakeService({
        getStrand: (strandId) => this.strandManager.getInstance(strandId),
        wake: (strandId) => this.wakeStrand(strandId),
      });
      await this.strandWakeService.initialize(this.controlNode);

      // Register the control-network strand-address responder: a same-cadre peer
      // resolving a strand's bootstrap seed asks us for our live strand-network
      // multiaddrs (its CadrePeer row only knows our *control* address). The
      // protocol guard admits only AUTHORIZED members; answers only for strands we
      // are actively meshing. The same RPC doubles as the delegate-announce channel:
      // a member's request may carry the derived peerId its strand node runs as, and
      // we record an admission grant so our connection gate (and thus our relay
      // server, when enabled) admits it — see delegate-admission.ts.
      this.strandAddrService = new StrandAddrService({
        getStrandMultiaddrs: (strandId, audience) => this.getStrandMultiaddrs(strandId, audience),
        onDelegateAnnounce: (announcer, strandId, delegate) =>
          this.grantDelegateAdmission(announcer, strandId, delegate),
      });
      await this.strandAddrService.initialize(this.controlNode);

      // Answer a sibling asking whether this machine could answer a redemption of one of the
      // party's formation invitations now. Registered before the formation responder, so a
      // machine that asks the moment this one is reachable gets a real answer rather than an
      // unreachable; the probe reads the control database directly and does not need the
      // responder to be installed.
      this.formationReadinessService = new FormationReadinessService({
        answer: (token) => this.answerFormationReadiness(token),
      });
      await this.formationReadinessService.initialize(this.controlNode);

      this.blockHoldingsService = new BlockHoldingsService({ storageOf: (scope) => this.openBlockStorage(scope) });
      await this.blockHoldingsService.initialize(this.controlNode);

      // Answer strand formation for this party from now on. Every machine of a party
      // holds the replicated FormationInvite/FormationUsage rows, so an always-on one can
      // check a token for an inviter that is offline. After the control database is up,
      // so the responder never reads a database that cannot answer yet.
      await this.installDefaultFormationResponder();

      // Answer cadre invitation redemptions from now on: a device holding an invitation
      // dials any member machine, this one included, and proves possession in-protocol.
      // After the control database is up, since the handler seats and redeems against it.
      this.cadreInviteHandler = new CadreInviteHandler({
        partyId: this.config.controlNetwork.partyId,
        peerId: this.controlNode.peerId.toString(),
        store: this.controlDatabase,
        admitDevice: (peerId) => this.admitRedeemingDevice(peerId),
      });
      await this.cadreInviteHandler.register(this.controlNode);

      // Answer owner grant redemptions likewise: a holder dials any member and proves possession
      // of the grant and of the key it seats; no machine is admitted, so the holder's identity
      // is not checked.
      this.ownerGrantHandler = new OwnerGrantHandler({
        partyId: this.config.controlNetwork.partyId,
        store: this.controlDatabase,
        admitDevice: (peerId) => this.admitRedeemingDevice(peerId),
      });
      await this.ownerGrantHandler.register(this.controlNode);

      // A node waiting to be claimed listens for its claim seed from the start: nobody
      // else will turn the listener on, and a node no seed can reach cannot be claimed.
      // Before `control:connected`, so an embedder that reports "awaiting claim" on that
      // event is already reachable on `/sereus/seed/1.0.0`.
      if (this.config.claim) {
        await this.enableSeedListener();
      }

      // Server-side push-wake fan-out: only when push is configured.
      if (this.config.push) {
        this.pushFanoutService = this.buildPushFanout(this.config.push);
        log('Push-wake fan-out enabled (injected notifier)');
      }

      this._running = true;
      this.emit('control:connected', undefined);
      timing('[start] total: %dms', Math.round(performance.now() - tTotal));
      log('CadreNode started successfully');

      // Wire the control-connection growth listeners immediately (not via the
      // delayed refresh path) so no early `peer:identify` is missed — the
      // write-while-alone re-replication drain must fire when the first sibling is reachable.
      this.wireControlConnectionListeners();

      // Arm the control network's peer-join block catch-up now that the control
      // DB (which the push-time membership gate reads) is up. Armed even when
      // this node is alone — like the strand one, it only does work when the
      // control libp2p node reports a peer connection, and arming it at start is
      // what closes the "genesised alone, headers never replicate" hole.
      await this.startControlBackfill();

      // Try a direct WebRTC connection in the background wherever this node ends up talking to
      // a machine through a relay. Nothing in libp2p does this, and since every dial a caller
      // waits on now goes relayed-first, nothing else opens a WebRTC connection at all.
      this.startWebrtcUpgrade();

      // Seed the per-stream gate's materialized authorized set now that the
      // control DB is up (non-blocking; the helper never rejects). Until it
      // lands the snapshot is empty, which the stream gate treats as cold
      // start and admits.
      void this.refreshMembershipGate('start');

      this.blockHoldingsProber = this.newBlockHoldingsProber(this.controlNode);
      this.blockHoldingsProber.start();
      this.invitationActions.start();

      // Reserve the configured relays LAST, so every step above ran against a
      // cohort of one (see driveControlRelayReservation). Ahead of
      // scheduleSelfRegistration, so this node's first published `CadrePeer` row
      // already carries the `/p2p-circuit` address the reservation earns it.
      // Throws on a relay that will not have us — start() is fail-fast for a node
      // whose operator named a relay, unless network.requireRelay is false.
      await this.driveControlRelayReservation();

      // Schedule self-registration in background
      this.scheduleSelfRegistration();

      // Last: its first pass may dial another party's machines.
      this.startPendingJoinRunner();

      // The extension packages' first activation pass, armed rather than run: it is scheduled off
      // this turn, so no extension work falls inside `start()`, whose storage operations are
      // budgeted (`control-start-storage-op-budget.spec.ts`). A node with no packages configured
      // has no host and does nothing here.
      this.extensionHost?.arm();

    } catch (error) {
      log('Failed to start CadreNode: %o', error);
      // `driveControlRelayReservation` throws AFTER `control:connected` was emitted,
      // so a subscriber can have seen this node come up. Balance the edge rather than
      // leaving it dangling — `cleanup()` has torn the node down either way, and the
      // events are what an embedder drives its "am I connected" UI from.
      const wasConnected = this._running;
      await this.cleanup();
      if (wasConnected) {
        this.emit('control:disconnected', undefined);
      }
      throw error;
    }
  }

  /**
   * Build the server-side push-wake fan-out over an injected {@link PushNotifier}.
   *
   * The notifier reaches for `node:http2`/`node:crypto`, so the cross-platform
   * core never constructs it — the Node host builds it from
   * `@serfab/cadre-core/push-node` and passes the instance in
   * `CadreNodeConfig.push`. This node owns that instance's lifecycle from here:
   * {@link cleanup} closes the fan-out, which closes the notifier (freeing the
   * APNs HTTP/2 session). Every other primitive the fan-out needs (member
   * enumeration, participation, direct dial, token resolve/expire) is an
   * import-clean closure over this node.
   */
  private buildPushFanout(push: NonNullable<CadreNodeConfig['push']>): PushFanoutService {
    return new PushFanoutService({
      listMembers: () => this.listMembers(),
      getStrand: (strandId) => this.strandManager.getInstance(strandId),
      selfPeerId: () => this.controlNode?.peerId.toString(),
      pushWake: (peerId, strandId, reason) => this.pushWake(peerId, strandId, reason),
      resolveDeviceToken: (peerId) => this.resolveDeviceToken(peerId),
      expireDeviceToken: (peerId) => this.expireDeviceToken(peerId),
      notifier: push.notifier,
      cooldownMs: push.cooldownMs,
      debounceMs: push.debounceMs,
    });
  }

  /**
   * Stop the cadre node
   */
  async stop(): Promise<void> {
    // A second call while one is in flight joins it rather than running cleanup() twice
    // concurrently: `_running` stays true until cleanup() ends, and an event raised by a
    // refresh still in flight (`cadre:removed`, whose embedder stops the node) can reach a
    // handler that calls stop() mid-teardown.
    if (this.stopInFlight) {
      return this.stopInFlight;
    }
    if (!this._running) {
      log('CadreNode not running');
      return;
    }
    this.stopInFlight = this.stopRunning();
    try {
      await this.stopInFlight;
    } finally {
      this.stopInFlight = null;
    }
  }

  private async stopRunning(): Promise<void> {
    log('Stopping CadreNode');
    await this.cleanup();
    this.emit('control:disconnected', undefined);
    log('CadreNode stopped');
  }

  /**
   * Subscribe to events
   */
  on<K extends keyof CadreNodeEvents>(
    event: K, 
    handler: EventHandler<CadreNodeEvents[K]>
  ): void {
    if (!this.eventHandlers.has(event)) {
      this.eventHandlers.set(event, new Set());
    }
    this.eventHandlers.get(event)!.add(handler);
  }

  /**
   * Unsubscribe from events
   */
  off<K extends keyof CadreNodeEvents>(
    event: K, 
    handler: EventHandler<CadreNodeEvents[K]>
  ): void {
    this.eventHandlers.get(event)?.delete(handler);
  }

  private emit<K extends keyof CadreNodeEvents>(
    event: K, 
    data: CadreNodeEvents[K]
  ): void {
    this.eventHandlers.get(event)?.forEach(handler => {
      try {
        (handler as EventHandler<CadreNodeEvents[K]>)(data);
      } catch (e) { log('Event handler error: %o', e); }
    });
  }

  /**
   * Resolve the node identity into {@link identityKey} exactly once, fail-closed,
   * before any network bring-up. Resolution order:
   *
   * 1. Both `keyStore` and `privateKey` set ⇒ configuration error (throws).
   * 2. `keyStore` set ⇒ {@link loadOrCreateIdentityKey} against `identityKeyId`
   *    (default {@link DEFAULT_IDENTITY_KEY_ID}): load when the slot is present,
   *    generate + persist when it is empty. A rejected `get` (access denied /
   *    backend failure) PROPAGATES — we never generate a new key on a read error,
   *    which would silently orphan the real identity.
   * 3. `privateKey` set ⇒ use it directly.
   * 4. Neither ⇒ leave undefined; libp2p generates an ephemeral key.
   *
   * Idempotent: a second call (or a stop()→start() cycle) reuses the already
   * resolved key rather than regenerating or re-persisting.
   */
  private async resolveIdentityKey(): Promise<void> {
    if (this.identityKey) {
      return;
    }
    const { keyStore, privateKey, identityKeyId } = this.config;

    if (keyStore && privateKey) {
      throw new Error(
        'CadreNodeConfig: `keyStore` and `privateKey` are mutually exclusive — ' +
        'configure at most one source for the node identity'
      );
    }

    if (keyStore) {
      // Shared with the embedding app: `reference-app-rn` resolves the very same
      // key before constructing this node so it can sign its ICE-manifest request
      // with it (identity-key.ts). One copy of the rule, so neither side can
      // drift into generating a second identity.
      this.identityKey = await loadOrCreateIdentityKey(keyStore, identityKeyId ?? DEFAULT_IDENTITY_KEY_ID);
      return;
    }

    if (privateKey) {
      this.identityKey = privateKey;
      return;
    }
    // Neither configured: libp2p generates an ephemeral key internally.
  }

  /**
   * Construct (or adopt) the node-local trusted-owner anchor and seed the
   * out-of-band pinned keys from `config.trustedOwners`. The anchor's BASE comes
   * only from out of band — genesis self-trust ({@link useOwnerSigner}),
   * config pins (here), runtime enrollment pins ({@link trustOwnerKeys}) and a
   * claim; everything else in it is derived from that base along verifiable
   * chains through the replicated `OwnerKey` table ({@link syncOwnerAnchor}),
   * never read from the table directly.
   *
   * Idempotent across stop()→start(): the store instance is kept, and
   * re-seeding config pins is a no-op ({@link TrustedOwnerStore.trust} is
   * idempotent). An injected store scoped to a different party is a
   * configuration error (fail closed before any network bring-up).
   *
   * NOTE: a config pin of a key the owners have since REMOVED is re-anchored here at
   * every start and removed again by the first sync (`refreshMembershipGate('start')`,
   * fired without await from {@link start}), so such a pin is honoured for at most one
   * membership refresh per start; dropping the pin from the config ends that.
   */
  private async initializeTrustedOwnerStore(): Promise<void> {
    const { trustedOwners } = this.config;
    const partyId = this.config.controlNetwork.partyId;
    if (!this.trustedOwnerStore) {
      const store = trustedOwners?.store ?? new MemoryTrustedOwnerStore(partyId);
      if (store.partyId !== partyId) {
        throw new Error(
          `CadreNodeConfig: trustedOwners.store is scoped to party ${store.partyId}, ` +
          `but this node serves party ${partyId} — refusing to mix trust anchors`
        );
      }
      this.trustedOwnerStore = store;
    }
    // Validate every pin before trusting any: a malformed entry must not leave
    // earlier, valid pins anchored while start() then fails on a later one —
    // config pins land all-or-nothing, same as the runtime seam below.
    const pinnedKeys = (trustedOwners?.pinnedKeys ?? []).map(key => requireEd25519PublicKeyB64(key, 'pinned owner key'));
    for (const key of pinnedKeys) {
      await this.trustedOwnerStore.trust(key, trustedOwners?.pinnedSource ?? 'operator');
    }
  }

  /**
   * Refuse a `config.claim` that sits beside another cold-start trust source. A node
   * has exactly ONE, so `claim` with a non-empty `trustedOwners.pinnedKeys` or a
   * `seedTrustPolicy` is refused here rather than silently letting one of them win.
   * Asserted at this seam, not by a type: the embedders build `CadreNodeConfig` as one
   * object literal with every optional field present, which a discriminated union over
   * the whole config would not express.
   *
   * Runs BEFORE {@link initializeTrustedOwnerStore}, which writes the config pins into
   * the anchor: on a persistent anchor a pin written ahead of this refusal would outlive
   * the failed start, and the node, restarted with the pin dropped from its config and
   * `claim` kept, would read as claimed by that pin and never accept its claimant.
   */
  private validateClaimConfig(): void {
    if (!this.config.claim) {
      return;
    }
    if ((this.config.trustedOwners?.pinnedKeys?.length ?? 0) > 0) {
      throw new Error(
        'CadreNodeConfig: `claim` and `trustedOwners.pinnedKeys` are both set — a node has one ' +
        'cold-start trust source; a node waiting to be claimed anchors its claimant, not a pin'
      );
    }
    if (this.config.seedTrustPolicy) {
      throw new Error(
        'CadreNodeConfig: `claim` and `seedTrustPolicy` are both set — a node has one cold-start ' +
        'trust source; the claim secret supplies the seed trust policy itself'
      );
    }
  }

  /**
   * Build {@link claimTrustPolicy} from `config.claim`, once per node (a restart keeps
   * the policy, as {@link initializeTrustedOwnerStore} keeps the anchor it writes).
   * Runs after the anchor exists and before any network bring-up, so a malformed secret
   * fails `start()` closed with nothing to tear down; `parseClaimSecret` names the
   * problem and never echoes the value. The conflicts with the other trust sources are
   * {@link validateClaimConfig}'s, checked before the anchor is written.
   */
  private initializeClaimPolicy(): void {
    const { claim } = this.config;
    if (!claim || this.claimTrustPolicy) {
      return;
    }
    // Unreachable in practice: start() builds the store just above. Guarded so the
    // policy can never be built over a missing anchor and silently claim into nothing.
    if (!this.trustedOwnerStore) {
      throw new Error('CadreNode: the trusted-owner anchor must exist before the claim policy is built');
    }
    this.claimTrustPolicy = claimSecretTrustPolicy({
      secret: parseClaimSecret(claim.secret),
      trustedOwners: this.trustedOwnerStore,
      recordClaim: claim.record,
      onClaimed: (accepted) => this.emit('claim:accepted', accepted),
    });
    log('Node starts awaiting a claim; start() enables the seed listener once the control node is up');
  }

  /**
   * Is this node waiting to be claimed: started with `config.claim` and owned by nobody
   * yet (empty anchor)? Read live from the anchor every time, as
   * {@link admitControlPeerUnconditionally} reads it per stream: the anchor is the one
   * source of truth for "claimed", and a cached flag would need its own invalidation
   * from the policy's persist, the rollback and a restart. False on a node with no claim
   * secret, on a claimed one (restarted with the secret still set or not), and before
   * {@link start} has built the anchor.
   *
   * While true the node admits strangers' CONNECTIONS (the claim seed has to ride one)
   * and refuses them control-database streams and cohort places ({@link isControlNetworkMember})
   * and relay reservations ({@link admitControlRelayReservation}): an unclaimed node has
   * no siblings to replicate from and must not become a public relay while it waits.
   * cadre-cli reports this on `/status`; `claim:accepted` is the event form.
   */
  isAwaitingClaim(): boolean {
    return this.config.claim !== undefined && this.trustedOwnerStore?.all().size === 0;
  }

  /**
   * The removal from the cadre this node has learned of, or null: the query form of
   * `cadre:removed`, for an embedder that subscribed after it fired. Kept once set, across
   * stop()→start() and a later re-admission, because the embedder acts on it once (stops this
   * node, deletes the cadre's data); a re-added machine joins again from a fresh node.
   */
  removedFromCadre(): CadreRemoval | null {
    return this.removal;
  }

  /**
   * Construct (or adopt) the node-local cold-start bootstrap-peer store (see
   * {@link bootstrapPeerStore}). Synchronous: an injected store has already
   * loaded its persisted targets by the time it is handed in (its `open` is the
   * async part), and the in-memory fallback has nothing to load.
   *
   * Idempotent across stop()→start(): the store instance is kept, so retained
   * targets survive a restart of the same node instance even with the ephemeral
   * default. An injected store scoped to a different party is a configuration
   * error (fail closed before any network bring-up) — a foreign party's addresses
   * must never enter this node's dial loop.
   */
  private initializeBootstrapPeerStore(): void {
    const partyId = this.config.controlNetwork.partyId;
    if (this.bootstrapPeerStore) {
      return;
    }
    const store = this.config.bootstrapPeers?.store ?? new MemoryBootstrapPeerStore(partyId);
    if (store.partyId !== partyId) {
      throw new Error(
        `CadreNodeConfig: bootstrapPeers.store is scoped to party ${store.partyId}, ` +
        `but this node serves party ${partyId} — refusing to mix cold-start dial targets`
      );
    }
    this.bootstrapPeerStore = store;
  }

  /**
   * Construct (or adopt) the node-local enrolled-machine store and capture the
   * count this run will declare into {@link declaredEnrolledMachines}.
   *
   * Synchronous for the same reason {@link initializeBootstrapPeerStore} is: an
   * injected store has already loaded its persisted count by the time it is handed
   * in (its `open` is the async part), and the in-memory default has nothing to
   * load. Must run BEFORE {@link createControlNode} — that is the whole point of
   * the record; see `enrolled-machine-store.ts`.
   *
   * The store instance is kept across stop()→start() (so a count recorded during
   * the previous run is not lost with the ephemeral default), but the DECLARED
   * count is re-read every time — which is how a restart applies a number the
   * previous run learned.
   *
   * A store scoped to a different party is a configuration error, fail closed. It
   * is only a repair hint, but a hint sized by a foreign party's membership is a
   * number nobody chose, and the mismatch always means a miswired embedder.
   */
  private initializeEnrolledMachineStore(): void {
    const partyId = this.config.controlNetwork.partyId;
    const store = this.enrolledMachineStore
      ?? this.config.enrolledMachines?.store
      ?? new MemoryEnrolledMachineStore(partyId);
    if (store.partyId !== partyId) {
      throw new Error(
        `CadreNodeConfig: enrolledMachines.store is scoped to party ${store.partyId}, ` +
        `but this node serves party ${partyId} — refusing to size a repair yardstick from a foreign party`
      );
    }
    this.enrolledMachineStore = store;
    this.declaredEnrolledMachines = store.count();
    log('control repair yardstick will be declared from %o enrolled machine(s)', this.declaredEnrolledMachines);
  }

  /**
   * Construct (or adopt) the node-local joined-strand store (see
   * {@link joinedStrandStore}) and this session's {@link joinedStrands} over it.
   *
   * The store instance is kept across stop()→start(); the view is rebuilt. A store
   * scoped to a different party is a configuration error, fail closed: its joins
   * would be offered to this party's app as if this party had made them.
   */
  private initializeJoinedStrandStore(): void {
    const partyId = this.config.controlNetwork.partyId;
    const { keyStore } = this.config;
    const store = this.joinedStrandStore
      ?? this.config.joinedStrands?.store
      ?? (keyStore ? new KeyStoreJoinedStrandStore(keyStore, partyId) : new MemoryJoinedStrandStore(partyId));
    if (store.partyId !== partyId) {
      throw new Error(
        `CadreNodeConfig: joinedStrands.store is scoped to party ${store.partyId}, ` +
        `but this node serves party ${partyId} — refusing to offer another party's joined strands`
      );
    }
    this.joinedStrandStore = store;
    this.joinedStrands = new JoinedStrandSession(store, this.createPartyJoinedStrandLedger(),
      () => this.strandWatcher?.refresh());
  }

  /**
   * Construct (or adopt) the node-local strand network state (see
   * {@link strandNetworkStateStore}). Synchronous for the reason
   * {@link initializeBootstrapPeerStore} is: an injected store has already loaded its
   * persisted entries by the time it is handed in, and the in-memory fallback has
   * nothing to load. The instance is kept across stop()→start(). A store scoped to a
   * different party is a configuration error, fail closed: another party's routing
   * tables must never be imported into this node's strands.
   */
  private initializeStrandNetworkStateStore(): void {
    const partyId = this.config.controlNetwork.partyId;
    if (this.strandNetworkStateStore) {
      return;
    }
    const store = this.config.strandNetworkState?.store ?? new MemoryStrandNetworkStateStore(partyId);
    if (store.partyId !== partyId) {
      throw new Error(
        `CadreNodeConfig: strandNetworkState.store is scoped to party ${store.partyId}, ` +
        `but this node serves party ${partyId} — refusing to mix strand network state`
      );
    }
    this.strandNetworkStateStore = store;
  }

  /**
   * Construct (or adopt) the node-local strand listen ports (see
   * {@link strandListenPortStore}). Synchronous, kept across stop()→start(), and fail-closed
   * on a store scoped to a different party, for the reasons
   * {@link initializeStrandNetworkStateStore} is all three — a foreign party's remembered
   * ports would have this node's strand nodes bidding for another machine's listeners.
   */
  private initializeStrandListenPortStore(): void {
    const partyId = this.config.controlNetwork.partyId;
    if (this.strandListenPortStore) {
      return;
    }
    const store = this.config.strandListenPorts?.store ?? new MemoryStrandListenPortStore(partyId);
    if (store.partyId !== partyId) {
      throw new Error(
        `CadreNodeConfig: strandListenPorts.store is scoped to party ${store.partyId}, ` +
        `but this node serves party ${partyId} — refusing to mix strand listen ports`
      );
    }
    this.strandListenPortStore = store;
  }

  /**
   * Construct (or adopt) the action progress store and this start's {@link actionTracker} over it.
   * A store scoped to a different party is a configuration error, fail closed: this node would
   * report another party's actions as its own.
   */
  private initializeActionProgress(): void {
    const partyId = this.config.controlNetwork.partyId;
    const store = this.actionProgressStore
      ?? this.config.actionProgress?.store
      ?? new MemoryActionProgressStore(partyId);
    if (store.partyId !== partyId) {
      throw new Error(
        `CadreNodeConfig: actionProgress.store is scoped to party ${store.partyId}, ` +
        `but this node serves party ${partyId} — refusing to report another party's actions`
      );
    }
    this.actionProgressStore = store;
    this.actionTracker = new ActionProgressTracker(store, (progress) => this.emit('action:progress', progress));
  }

  /**
   * Count this start's control commits toward the action records, and settle the blocks they wait
   * for as other machines take them. Returns what the control database is given to report to.
   *
   * Optimystic starts the push that announces those blocks before `createLibp2pNode` returns, so
   * this cannot subscribe ahead of it. Nothing is missed: the bring-up quiet period
   * ({@link controlBringUpInFlight}) keeps every peer off the node, so there is none to push to yet.
   *
   * Never unsubscribed: the listener lives on this start's node, and the node's own last events
   * before it stops are wanted.
   */
  private followControlWrites(controlNode: Libp2p, progress: ControlWriteProgress): ControlCommitListeners {
    const storageRepo = (controlNode as Libp2pNodeWithRepo).storageRepo;
    if (storageRepo) {
      storageRepo.onBlockDurabilityReached((event) => progress.blocksReached(event));
    } else {
      log('The control node exposes no storage repo; blocks held by other machines are only learned from later commits and by asking them');
    }
    return {
      connectedMachines: () => [...this.identifiedControlPeers].filter((peerId) => this.isControlCohortMember(peerId)),
      onCommitDurability: (commit, actionIds) => {
        progress.committed(commit.report, actionIds);
        this.emit('control:commit-durability', commit);
      },
      onCommitHeld: (held) => {
        progress.commitHeld(held);
        this.emit('control:commit-held', held);
      },
      onCollectionsCreated: (durability) => progress.collectionsCreated(durability),
    };
  }

  private newBlockHoldingsProber(controlNode: Libp2p): BlockHoldingsProber {
    const timeoutMs = relayedRequestBudgetMs(this.config.network?.linkRoundTripMs);
    return new BlockHoldingsProber({
      tracker: this.requireActionTracker('ask about awaited blocks'),
      controlScope: controlStorageScope(this.config.controlNetwork.partyId),
      storageOf: (scope) => this.openBlockStorage(scope),
      machinesFor: (scope) => this.machinesStoring(scope),
      ask: (peerId, request) => askBlockHoldings(controlNode, peerId, request, timeoutMs),
    });
  }

  private newInvitationProgress(controlNode: Libp2p): InvitationProgress {
    const linkRoundTripMs = this.config.network?.linkRoundTripMs;
    const selfPeerId = controlNode.peerId.toString();
    return new InvitationProgress({
      tracker: this.requireActionTracker('follow invitations'),
      selfPeerId,
      askSelf: async (token) => ({ peerId: selfPeerId, self: true, ...await this.localFormationReadiness(token) }),
      ask: async (peerId, token) => ({ peerId, self: false, ...await askFormationReadiness(controlNode, { peerId }, token, { linkRoundTripMs }) }),
    });
  }

  private newMachineAddedProgress(controlNode: Libp2p): MachineAddedProgress {
    const timeoutMs = relayedRequestBudgetMs(this.config.network?.linkRoundTripMs);
    const scope = controlStorageScope(this.config.controlNetwork.partyId);
    return new MachineAddedProgress({
      tracker: this.requireActionTracker('follow added machines'),
      isConnected: (peerId) => this.identifiedControlPeers.has(peerId),
      hasDialTarget: (peerId) => this.bootstrapPeerStore?.all().has(peerId) ?? false,
      // Not whether `controlBackfill` exists: it is built later in the start than this is first asked.
      pushesToPeers: () => this.config.controlBackfill?.enabled !== false && this.openBlockStorage(scope) !== undefined,
      storage: () => this.openBlockStorage(scope),
      ask: (peerId, blocks) => askBlockHoldings(controlNode, peerId, { scope, blocks }, timeoutMs),
    });
  }

  /** This machine's raw block storage for `scope` if it is open already. Opens nothing. */
  private openBlockStorage(scope: string): IRawStorage | undefined {
    return scope === controlStorageScope(this.config.controlNetwork.partyId)
      ? this.controlStorage?.storage.blocks
      : this.strandManager.openBlockStorage(scope);
  }

  /**
   * This party's other machines that store `scope`, for {@link blockHoldingsProber}. Another party's
   * machine in a strand's cohort is never among them: a copy there does not count as held.
   *
   * Every cadre machine stores the control database, and the reconcile passes already dial the ones
   * that are away, so an unconnected one is not dialed again here. For a strand they are all asked,
   * because in a large cadre this node keeps no control connection to some of them.
   */
  private async machinesStoring(scope: string): Promise<ScopeMachines> {
    if (scope === controlStorageScope(this.config.controlNetwork.partyId)) {
      const members = [...this.authorizedControlPeers];
      return {
        ask: members.filter((peerId) => this.identifiedControlPeers.has(peerId)),
        offline: members.filter((peerId) => !this.identifiedControlPeers.has(peerId)),
      };
    }
    const { live } = await this.readPartyStrandPeers(scope);
    return { ask: live.filter(({ serves }) => serves).map(({ peerId }) => peerId), offline: [] };
  }

  /**
   * The node-local enrolled-machine store (null before {@link start}) — what this
   * node last knew about its party's size. Exposed for diagnostics and for a host
   * that wants to show which repair yardstick the next launch will declare.
   */
  getEnrolledMachineStore(): EnrolledMachineStore | null {
    return this.enrolledMachineStore;
  }

  /**
   * The node-local bootstrap-peer store (null before {@link start}) — the dial
   * targets learned out of band that {@link reconcileControlCohort} falls back to.
   * Exposed for diagnostics and for a host that wants to show "what would this
   * node dial if it is stranded?".
   */
  getBootstrapPeerStore(): BootstrapPeerStore | null {
    return this.bootstrapPeerStore;
  }

  /**
   * The node-local strand network state (null before {@link start}) — per strand, the
   * state its strand node last saved and will re-import when next built. Exposed for
   * diagnostics and for a host that wants to show "what routing table would this
   * strand restart with?".
   */
  getStrandNetworkStateStore(): StrandNetworkStateStore | null {
    return this.strandNetworkStateStore;
  }

  /**
   * The node-local strand listen ports (null before {@link start}) — per strand, the direct
   * ports its node last bound and will ask for again. Exposed for diagnostics and for a host
   * that wants to show "where will this strand come back?".
   */
  getStrandListenPortStore(): StrandListenPortStore | null {
    return this.strandListenPortStore;
  }

  /**
   * The strand ports a manager reads off this node: the shared WebSocket port it opens from
   * outside, and the direct ports the running strand nodes have bound as diagnostics
   * (`docs/network/strand-addressing.md` → "Where the port comes from").
   *
   * Read by `cadre-cli`'s `/status` and `/metrics`, which is the one window a manager has onto a
   * child it runs. Answerable before {@link start}: nothing has bound anything then, so the
   * list is empty and the shared port is `null`.
   */
  strandPortReport(): StrandPortReport {
    return {
      ...this.strandManager.strandPortReport(),
      sharedWsPort: this.config.network?.strandWsListener?.boundPort() ?? null
    };
  }

  /**
   * The strands this machine joined from another party and has not published party-wide
   * (see {@link CadreNodeConfig.joinedStrands}). Publication needs a control connection,
   * so a one-node party's joins live here until it holds one; `exportStrandBundle` reads
   * it beside the `JoinedStrand` table.
   *
   * @throws when the node is not started.
   */
  listUnpublishedJoinedStrands(): Promise<JoinedStrandRecord[]> {
    if (!this.joinedStrands) {
      throw new Error('CadreNode must be started before listing its unpublished joined strands');
    }
    return this.joinedStrands.unpublishedRecords();
  }

  /**
   * The strand-network addresses a formation carried for `strandId` (see
   * {@link formationStrandAddrs}), as kept: attributed per peer. Empty when none were
   * carried or the strand's peers were forgotten. A copy; the node keeps its own list.
   */
  getCarriedStrandAddrs(strandId: string): string[] {
    return [...(this.formationStrandAddrs.get(strandId) ?? [])];
  }

  /**
   * Seat `addrs` as the addresses a formation carried for `strandId`, exactly as a
   * formation of this node's own would ({@link recordFormationStrandAddrs}): a strand
   * move seats the exporting node's list here so the first launch has a cross-party
   * seed. The usual rules apply: a list naming a peer replaces the strand's earlier
   * one, and a list naming none records nothing.
   */
  recordCarriedStrandAddrs(strandId: string, addrs: readonly string[]): Promise<void> {
    return this.recordFormationStrandAddrs(strandId, addrs, 'recordCarriedStrandAddrs');
  }

  /**
   * The node-local trusted-owner anchor (null before {@link start}). This is
   * the set the authorized-membership predicate and seed-trust anchor consult —
   * never the replicated `OwnerKey` table, which any stranger can pollute.
   */
  getTrustedOwnerStore(): TrustedOwnerStore | null {
    return this.trustedOwnerStore;
  }

  /**
   * Persist out-of-band-established owner keys into the node-local anchor —
   * the runtime enrollment seam: {@link redeemCadreInvitation} and
   * {@link redeemOwnerGrant} call it with their bundle's `ownerKeys` BEFORE dialing
   * a member (so the anchor already holds the pins when the reply and the rows
   * that follow are judged), and an
   * embedder calls it with an operator-supplied pin. Idempotent. ('genesis'
   * provenance is reserved for the node's own founding key, seeded internally by
   * {@link useOwnerSigner}; 'chain' is written only by {@link syncOwnerAnchor}.)
   *
   * Validates every key's shape before trusting any of them (all-or-nothing):
   * a malformed entry anywhere in `keys` rejects the whole call before a
   * single key is anchored. For the invitation route this means a bundle
   * carrying one malformed `ownerKeys` entry fails the redemption outright —
   * consistent with the anchor's existing whole-record-or-nothing policy for
   * a corrupt persisted entry (see `trusted-owner-store.ts`'s
   * `unusableEntry: 'discard-all'`) — rather than silently anchoring a subset
   * and leaving the caller to notice a key went missing.
   */
  async trustOwnerKeys(keys: Iterable<string>, source: Exclude<TrustSource, 'genesis' | 'chain'>): Promise<void> {
    if (!this.trustedOwnerStore) {
      throw new Error('CadreNode must be started before trusting owner keys');
    }
    const validated = Array.from(keys, key => requireEd25519PublicKeyB64(key, 'pinned owner key'));
    for (const key of validated) {
      await this.trustedOwnerStore.trust(key, source);
    }
  }

  private async createControlNode(): Promise<Libp2p> {
    return await createLibp2pNode(await this.buildControlNodeOptions());
  }

  /**
   * Bind the machine's one shared strand WebSocket port, when the operator configured one.
   *
   * A no-op without `network.strandWsPort`; the listener itself is `network.strandWsListener`,
   * which {@link buildControlNodeOptions}' resolution has already proved present. A bind failure
   * propagates and fails node start, deliberately rather than degrading to per-strand ports: an
   * operator who configured the port, and a manager that opened it, have both been told a number,
   * and coming up on some other port would publish addresses that reach nothing.
   */
  private async startSharedStrandWsListener(): Promise<void> {
    const listener = this.config.network?.strandWsListener;
    if (this.strandWsPort === undefined || !listener) {
      return;
    }
    const listenAddr = sharedStrandWsListenAddr(this.config.network);
    await listener.start(listenAddr);
    log('Shared strand WebSocket port bound at %s', listenAddr);
  }

  /**
   * Refuse non-members on every members-only protocol of the control node, at one seam
   * (`control-protocol-guard.ts`). Wake and strand-addr are judged by the live
   * {@link isAuthorizedMember}, bounded by the asker's own attempt deadline at this
   * node's declared link; everything a control-database read depends on is judged by
   * the snapshot ({@link authorizeInboundControlStream}).
   */
  private installControlProtocolGuard(controlNode: Libp2p): void {
    installControlProtocolGuard(controlNode, {
      partyId: this.config.controlNetwork.partyId,
      isMemberLive: (peerId) => this.isAuthorizedMember(peerId),
      isMemberSnapshot: (peerId, protocol) => this.authorizeInboundControlStream(peerId, protocol),
      liveDecisionTimeoutMs: relayedRequestBudgetMs(this.config.network?.linkRoundTripMs),
    });
  }

  /** This node's control network name ({@link controlNetworkName}, the one binding for it). */
  private controlNetworkName(): string {
    return controlNetworkName(this.config.controlNetwork.partyId);
  }

  /**
   * Arm the CONTROL network's peer-join block catch-up: push every block in the
   * control database's own raw store to each AUTHORIZED member on each
   * (re)connection, skipping what it is known to hold. This is what physically replicates
   * control blocks committed while the writer was alone — the named
   * collection-header blocks written once at genesis above all, whose revision
   * never moves again, so no later commit ever carries them to a member that
   * joined after them. Without it, such a member that restarts offline reads
   * the affected control tables as EMPTY, silently (`isMember()` answers false
   * for peers it knew about before the restart).
   *
   * Unlike the per-strand instances (see `strand-instance-manager.ts`), pushes
   * are gated on the authorized-member snapshot ({@link authorizedControlPeers},
   * which {@link refreshAuthorizedControlPeers} materializes from the same rows and
   * rule {@link isAuthorizedMember} queries), judged at push time: the control
   * network's inbound connection gate deliberately admits non-members in
   * several states (seed delivery to an un-enrolled node, an open enrollment
   * window, an outstanding invitation, configured bootstrap/relay peers), and
   * pushing the whole control store to such a peer would hand a stranger the
   * party's entire membership, addresses and strand list. The receiving side
   * needs no work of its own: `createLibp2pNode` registers the block-transfer
   * handler on every node it builds, control node included, and this node's
   * per-stream gate (`authorizeInboundControlStream`) covers the inbound
   * direction. A denied peer is retried on its next `peer:identify` (a
   * reconnect re-runs identify), and — because the production join order is
   * connect-then-authorize — on every committed membership change via
   * {@link refreshAuthorizedControlPeers}'s `scheduleConnectedPeers()` call.
   * The one non-member the gate admits is a device whose invitation
   * redemption this member is admitting ({@link admitRedeemingDevice}).
   *
   * No-ops (logged) when {@link controlBackfillStorage} answers nothing (disabled,
   * or no storage configured) or the node exposes no key network — the
   * backfill would have nothing to read or no way to dial.
   */
  private async startControlBackfill(): Promise<void> {
    if (!this.controlNode) {
      return;
    }
    // NOTE: `_running` is already true when `start()` reaches here, so a `stop()` begun from the
    // `control:connected` handler can be running its cleanup across this await. Harmless today
    // only because `buildControlNodeOptions` has already opened the control scope, so the
    // resolver below returns the held value within a microtask — far less than cleanup needs to
    // reach its lease release. If this ever becomes the FIRST reader of the control scope (a
    // backfill armed before the node is built, say), the open can land after cleanup released
    // the lease: it would take a second lease nothing releases, and a second open, which LevelDB
    // refuses outright. Guard `resolveControlStorage` on a teardown in flight then.
    const storage = await this.controlBackfillStorage();
    const keyNetwork = (this.controlNode as Libp2pNodeWithRepo).keyNetwork;
    const storageRepo = (this.controlNode as Libp2pNodeWithRepo).storageRepo;
    if (!storage || !keyNetwork) {
      log('Control peer-join block catch-up is inert: %s',
        !storage ? 'disabled, or no storage configured' : 'control node exposes no keyNetwork');
      return;
    }
    const networkName = this.controlNetworkName();
    this.controlBackfill = new PeerJoinBackfill({
      label: networkName,
      libp2p: this.controlNode,
      peerNetwork: keyNetwork,
      // The blocks, read through the same leased cache the node reads through, so the
      // catch-up's scan of the store is not a second uncached pass over it.
      storage: storage.blocks,
      // The same prefix the receiver registered its block-transfer handler
      // under — derived from the same networkName binding the node options
      // used, never re-spelled here.
      protocolPrefix: `/optimystic/${networkName}`,
      reportBlockHeld: (this.controlNode as Libp2pNodeWithRepo).reportBlockHeld,
      // The second trigger: a revision this node commits while a peer stays connected and caught
      // up is re-offered to it. Only commits are acted on, so a push landing in this store is not
      // bounced back to the peer that sent it — see the module comment.
      subscribeStorageChanges: storageRepo && ((listener) => storageRepo.onAnyCollectionChange(listener)),
      // The membership snapshot, not {@link isControlNetworkMember}: that predicate admits
      // everyone while the snapshot is empty and admits bootstrap/relay peers outright, and
      // neither may receive the control store.
      authorizePeer: async (peerId) => this.admittingDevices.has(peerId) || this.authorizedControlPeers.has(peerId),
      onWholeRun: (peerId, run) => this.machineAdditions?.pushed(peerId, run)
    }, {
      // A shorter settle window than the strand default (1000 ms): the control
      // store is small (a party's membership — dozens of blocks), a re-push is
      // idempotent, and the window a joiner is connected before going offline
      // can be short (converge one row, then stop) — a slow debounce is the
      // difference between that joiner holding the collection headers and
      // reading its own membership as empty after an offline restart.
      //
      // NOTE: 250 is reasoned, not swept — the delete-while-alone scenario's
      // phases 1-3 finish in about a second, so the 1000 ms strand default left
      // the push racing the joiner's stop, and 250 gives margin. Nobody measured
      // the shape of the curve either side of it. If the control gates start
      // flaking on a joiner that stopped before being caught up, lower this
      // before looking anywhere else; if catch-up pushes start showing up as
      // connection-churn noise, raise it.
      debounceMs: 250,
      // Dial and response deadlines counted in link round trips, not fixed milliseconds — a
      // relayed dial that cannot finish inside the budget fails identically on every retry.
      // See `link-budget.ts`. Spread BEFORE the host's own config so an explicit
      // `controlBackfill.dialTimeoutMs` still wins.
      ...peerJoinPushBudget(this.config.network?.linkRoundTripMs),
      ...this.config.controlBackfill
    });
    this.controlBackfill.start();
  }

  /**
   * Arm the control node's background WebRTC upgrade: whenever a machine identifies over a
   * relayed connection and publishes a WebRTC address, dial it once and let new streams move to
   * the direct connection (`webrtc-upgrade.ts`). The service is inert on a node whose embedder
   * passed no WebRTC transport: the phones and browser tabs always have one, and a Node host
   * has one when it asked for it (`cadre-cli`'s `network.webrtc`, which resolves to a `/webrtc`
   * listen entry — see `node-default-transports.ts`).
   *
   * Who this can reach is narrower than the connection gate, and not by anything here: the
   * trigger is `peer:identify`, and Optimystic gives each control node an identify protocol id
   * naming its own party (`/optimystic/control-<partyId>/id/1.0.0`, the table in
   * `control-protocol-guard.ts`). Another party's control node never completes identify with this
   * one, so a formation joiner or a stranger dialing through this node's relay is never a
   * candidate however long its connection stays open. What is left is this party's own machines
   * and a device redeeming an invitation INTO this party.
   *
   * NOTE: that device is the one case where an upgrade is attempted against a peer this node has
   * not yet admitted, and ICE tells it this machine's own interface addresses and the address a
   * STUN server sees it at, which the relayed connection did not. Accepted: it is a machine in
   * the act of becoming a member, and the same connection already carries the redemption. If
   * that exposure ever matters, gate this service's attempts on {@link isAuthorizedMember}
   * rather than narrowing the gate.
   */
  private startWebrtcUpgrade(): void {
    if (!this.controlNode) {
      return;
    }
    this.webrtcUpgrade = new WebrtcUpgradeService({
      label: this.controlNetworkName(),
      node: this.controlNode,
      dialTimeoutMs: webrtcUpgradeDialBudgetMs(this.config.network?.linkRoundTripMs)
    });
    this.webrtcUpgrade.start();
  }

  /**
   * Admit a device whose invitation redemption has verified to this member's control
   * replication until the returned release is called (the handler's `admitDevice`;
   * `CadreInviteHandler.admitDeviceIfLive` says why the redemption's writes need it): push it
   * this member's control store and wait for the push, with the device counted as a member by
   * the backfill's gate and by the control cohort choice ({@link admittingDevices}), so the
   * seat and the admission that follow are written to the device too. A failed push releases
   * at once and rethrows: in the cohort without the store, the device would refuse the
   * commits and tear the writes. With no backfill on this node nothing is admitted.
   *
   * Through {@link PeerJoinBackfill.forceCatchUpPeer}, not `catchUpPeer`: the device's own
   * `peer:identify` scheduled a run a moment earlier, which was denied if it passed the gate
   * before the device was added here, and `catchUpPeer` would answer that run's in-flight
   * status with an empty result.
   */
  private async admitRedeemingDevice(peerId: string): Promise<() => void> {
    const backfill = this.controlBackfill;
    if (!backfill) {
      log('No control backfill on this node; device %s is neither caught up nor admitted before its admission', peerId);
      return () => undefined;
    }
    // NOTE: counted in before the push, because the backfill's gate must admit the device to
    // push to it; so for the push's length any other control write this member makes includes
    // a device without the base revisions, which refuses it and the write retries. If that
    // shows up as retried control writes during redemptions, count the device into the cohort
    // choice only once the push resolves (a second set beside this one).
    const release = this.countAdmittingDevice(peerId);
    try {
      const result = await backfill.forceCatchUpPeer(peerIdFromString(peerId));
      log('Device %s caught up before its admission: offered=%d alreadyHeld=%d accepted=%d rejected=%d',
        peerId, result.offered, result.alreadyHeld, result.accepted, result.rejected.length);
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }

  /** Count one more redemption admitting `peerId`; the returned release undoes it, once. */
  private countAdmittingDevice(peerId: string): () => void {
    this.admittingDevices.set(peerId, (this.admittingDevices.get(peerId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.admittingDevices.get(peerId) ?? 1) - 1;
      if (remaining > 0) {
        this.admittingDevices.set(peerId, remaining);
      } else {
        this.admittingDevices.delete(peerId);
      }
    };
  }

  /**
   * The control database's storage, opened through `config.storage.open` on first use with a
   * read cache leased over its blocks, then held in {@link controlStorage} for the rest of
   * this runtime.
   *
   * Opening once is the contract `StorageConfig.open` (types.ts) states: it is called once per
   * scope per runtime lifetime. Re-entering it per call would open a second set of stores over
   * one location — a second lease, and on LevelDB an outright throw.
   *
   * Lazy rather than eager in `start()` so the pure-unit call path
   * (`cadre-node-control-node-options.spec.ts` awaits `buildControlNodeOptions` on a
   * bare `new CadreNode`) still resolves — and, on that path too, only once.
   *
   * The IN-FLIGHT promise is memoized as well as the resolved value
   * ({@link controlStorageOpening}), because two callers can reach this before the first open
   * settles: `buildControlNodeOptions` and `startControlBackfill` both ask.
   *
   * `blocks` goes behind Optimystic's write-through read cache (`withReadCache`) because a
   * control start's cost is its raw-storage operation count. The lease is held for this
   * runtime and released in {@link cleanup}; the node is handed a `blocks` that already
   * reports `readCached`, so it takes no lease of its own and the cache survives every
   * runtime rebuild — which is the point, since upstream starts a cache cold once the last
   * lease over a location has released.
   */
  private async resolveControlStorage(): Promise<{ storage: NodeStorage; lease: ReadCacheLease | undefined } | undefined> {
    if (this.controlStorage) {
      return this.controlStorage;
    }
    if (this.controlStorageOpening) {
      return await this.controlStorageOpening;
    }
    const storageConfig = this.config.storage;
    if (!storageConfig) {
      return undefined;
    }
    const opening = this.openControlStorage(storageConfig);
    this.controlStorageOpening = opening;
    try {
      return await opening;
    } finally {
      if (this.controlStorageOpening === opening) {
        this.controlStorageOpening = null;
      }
    }
  }

  /** The body of {@link resolveControlStorage}'s first call: open the scope, lease the cache. */
  private async openControlStorage(storageConfig: StorageConfig): Promise<{ storage: NodeStorage; lease: ReadCacheLease | undefined }> {
    // Party-scoped, not the bare literal 'control': the control database holds THIS
    // party's records, so two parties on one device must not land in one store.
    // Same key as the cache label, which also makes the shared pool's `stats()` readable.
    const scope = controlStorageScope(this.config.controlNetwork.partyId);
    // The second seam that hands a scope key to an embedder's opener; the first
    // (`StrandInstanceManager.startStrand`) asserts the stricter strand rule. Holds by
    // construction today — lowercase hex is inside the charset — so this guards a future
    // edit to `controlStorageScope`, not a reachable input.
    assertScopeKeyCharset(scope);
    const opened = await storageConfig.open(scope);
    const resolved = cachedNodeStorage(opened, scope);
    this.controlStorage = resolved;
    return resolved;
  }

  /**
   * The storage the control network's peer-join block catch-up reads, or `undefined` when this
   * runtime does not arm it: `controlBackfill.enabled: false`, or no storage configured. Both of
   * its readers ask here so they cannot disagree: {@link startControlBackfill} arms on it, and
   * {@link buildControlNodeOptions} turns Optimystic's rebalance reaction off on it.
   *
   * Through the resolver, not the {@link controlStorage} memo field: the resolver is
   * idempotent, so the catch-up cannot be silently disarmed by a future reordering that moves
   * a read ahead of the one that populated the field.
   */
  private async controlBackfillStorage(): Promise<NodeStorage | undefined> {
    if (this.config.controlBackfill?.enabled === false) {
      return undefined;
    }
    return (await this.resolveControlStorage())?.storage;
  }

  /**
   * Warn the operator when `network.announceAddrs` will silently cost this node the
   * relay reachability it also configured.
   *
   * A non-empty announce set REPLACES everything libp2p advertises, so the
   * `/p2p-circuit` address earned by a relay reservation is dropped from the node's
   * advertised addresses even though the reservation itself is still held — peers
   * behind NAT stop being able to reach it through that relay. Not an error: an
   * operator whose relay slot is decorative may genuinely want only the announced
   * address, so this reports and proceeds.
   *
   * Keyed off `relayAddrs` AND `listenAddrs`, so a hand-written `/p2p-circuit` entry
   * in `listenAddrs` — a reservation by the longer route — is caught too.
   *
   * NOTE: an operator warning, not a diagnostic trace (those use `debug`, which an operator
   * never sees without `DEBUG=`). The bar for a console write from inside a library, drawn
   * here first and cited by the two sites that claim it: the condition costs the node or the
   * party something it would otherwise lose in silence, and the person who can fix it is the
   * operator reading the log, not the embedder's code. Anything the embedder's code could act
   * on belongs in a {@link CadreNodeEvents} entry instead.
   */
  private warnIfAnnounceAddrsDiscardRelay(): void {
    const network = this.config.network;
    if (!replacesAdvertisedAddrs(network)) {
      return;
    }
    // Read off the raw config, not the resolved listen set: the question is only
    // "does this config name a relay", and the resolution throws on a hand-written
    // `<relay>/p2p-circuit` listen entry — which still warrants this warning, and
    // gets its own refusal a few lines later in `buildControlNodeOptions`.
    const namesRelay = (network?.relayAddrs?.length ?? 0) > 0
      || (network?.listenAddrs ?? []).some((addr) => addr.includes('/p2p-circuit'));
    if (!namesRelay) {
      return;
    }
    console.warn(
      'network.announceAddrs is set alongside a circuit-relay listener (from network.relayAddrs, ' +
      'or a /p2p-circuit entry in network.listenAddrs). A non-empty announce set REPLACES every ' +
      'address this node advertises, so the /p2p-circuit address earned from the relay reservation ' +
      'will not be advertised and peers will stop reaching this node through that relay. ' +
      'Use network.appendAnnounceAddrs instead to advertise an extra address without discarding the rest.'
    );
  }

  /**
   * Map this node's config onto the control network's libp2p node options.
   *
   * Split out of {@link createControlNode} purely so the mapping is assertable without
   * standing up a real libp2p node — `packages/cadre-core/test/cadre-node-control-node-options.spec.ts`
   * awaits it on a bare `new CadreNode(config)`. Read nothing else into the split; the
   * only caller in production is `createControlNode`.
   *
   * `async` because opening a scope's storage is: every platform's one opener over three
   * stores is asynchronous on IndexedDB and SQLite (`types.ts`, `StorageConfig.open`).
   */
  private async buildControlNodeOptions(): Promise<Parameters<typeof createLibp2pNode>[0]> {
    const { network } = this.config;
    const identityKey = this.identityKey;
    // `network.relayAddrs` contributes the bare `/p2p-circuit` SEARCH entry, which
    // opens no connection — the reservation is driven explicitly at the END of
    // `start()`, so the control database is built while this node holds zero
    // control connections. See `relay-addrs.ts` and `start()`.
    const listenAddrs = resolveListenAddrs(network);
    // The transports those listen entries imply. A `/ws` entry switches db-p2p's
    // WebSocket transport on (without it the entry binds nothing and libp2p reports
    // nothing); anything outside {tcp, ws/wss, p2p-circuit} throws here rather than
    // being silently dropped at bring-up. See `relay-addrs.ts`.
    const transportOptions = resolveTransportOptions(network, listenAddrs);
    // Validated here, beside the other address fields, so a malformed entry refuses node
    // start rather than going unreported until the first address is advertised — on every
    // start, even when a manager has already replaced the value. Not a `createLibp2pNode`
    // option: a declared host only becomes an address once a node has bound its ports, so it
    // is applied to the STARTED node instead ({@link vouchPublicAddrsEverywhere}).
    const configuredReach = resolvePublicReach(network);
    if (!this.publicReachReplaced) {
      this.publicReach = configuredReach;
    }
    // The shared WebSocket port is validated here too, and for the same reason: a bad setting
    // must refuse node start rather than fail one strand at a time once the strands launch.
    // `strandNodeAddrs` resolves the same field per build (`strand-shared-ws-port.ts`), so this
    // is the fail-fast and not the only check.
    this.strandWsPort = resolveStrandWsPort(network);

    // The control node's own storage, opened once per runtime (see
    // {@link resolveControlStorage}) rather than per call, with the read cache already in
    // front of its blocks — so the node passes that store through and takes no lease of its
    // own, leaving the cache warm across every runtime rebuild.
    const controlStorage = (await this.resolveControlStorage())?.storage;
    // Asked here, not re-derived below: `controlBackfillStorage` goes through the same
    // idempotent resolver, so this is the storage above or nothing.
    const controlBackfillStorage = await this.controlBackfillStorage();

    const nodeOptions: Parameters<typeof createLibp2pNode>[0] = {
      port: 0,
      // Empty on purpose: Optimystic refuses to treat a block as never-created until it has
      // heard from every `bootstrapNodes` peer, and the bring-up quiet period refuses those
      // dials, so a non-empty list fails start() with `cohort-unreachable`. The configured
      // peers are dialed once bring-up ends ({@link dialControlBootstrapPeers}).
      bootstrapNodes: [],
      networkName: this.controlNetworkName(),
      // Absent when the embedder configured none, so Optimystic's own in-memory default
      // applies AND it still logs the `node-wiring` warning naming what a restart then
      // loses. Passing `memoryNodeStorage()` here would suppress that warning.
      ...(controlStorage && { storage: controlStorage }),
      // What the operator gave this network, unchanged — not divided by the strand count
      // (see `StorageConfig.allotmentBytes`). Optimystic refuses anything but an integer
      // above 0 at node construction; nothing is validated here, so that refusal has one home.
      //
      // Sereus deliberately exposes neither `thresholds` nor `usedBytesCacheTtlMs`: nothing has
      // measured a reason to move them, and one number is what an operator understands
      // (`docs/cadre/node.md` → "Limits and accepted tradeoffs").
      //
      // NOTE: `node.storageAccount` and `node.storagePressure` are PER NODE, and nothing in
      // Sereus surfaces either. If an operator ever asks how full a machine is, the two readings
      // have to be summed across this control node and every strand node the machine runs — one
      // node's figures answer for one network's share, not the machine.
      ...(this.config.storage?.allotmentBytes !== undefined
        && { storageAllotment: { bytes: this.config.storage.allotmentBytes } }),
      fretProfile: this.roles.overlayTier,
      relay: this.relayServer.enabled,
      // Merged party-run defaults: no per-connection data/duration cap, a store sized for
      // one party's NAT'd machines. Strand nodes get the same init (`relay-server.ts`).
      ...(this.relayServer.enabled && { relayServerInit: this.relayServer.init }),
      // Fixed, and deliberately above any party's node count: every member reads the
      // whole control database, so a cohort that excludes a member leaves it dependent
      // on read repair — which cannot converge at a two-member cohort. Not a knob;
      // see CONTROL_REPLICATION_BREADTH. `assumedClusterSize: 2` is declared explicitly in
      // CONTROL_CLUSTER_POLICY: only the admission gate defaults to 2, while the read-repair
      // corroboration floor would otherwise fall back to this clusterSize of 16.
      clusterSize: CONTROL_REPLICATION_BREADTH,
      // The base control policy with the block-repair corroboration yardstick declared
      // from the machines this party had enrolled at this node's last look
      // ({@link declaredEnrolledMachines}, read in start() before this runs). Handed
      // `undefined` — a brand-new node, an unreadable record, or an embedder that
      // injected no store — this returns the frozen CONTROL_CLUSTER_POLICY object
      // itself, so the unknown case is provably byte-for-byte the old behaviour.
      // The yardstick moves ALONE: `assumedClusterSize` stays pinned at 2, because a
      // party of phones cannot promise three quarters of its machines are awake.
      // The read deadline is the host's own, else two link round trips at the declared
      // `linkRoundTripMs`, else nothing — the frozen constant already carries the same
      // derivation at the default declaration (`link-budget.ts`). With neither declared this
      // is still the frozen constant by identity, which is the production path. A degenerate
      // deadline is Optimystic's to refuse, in createControlNode below.
      clusterPolicy: controlClusterPolicy({
        enrolledMachines: this.declaredEnrolledMachines,
        cohortQueryTimeoutMs: declaredCohortReadDeadlineMs(network)
      }),
      // Ring Zulu follows `alwaysOn` rather than being a role of its own: the storage rings it
      // hints at are unimplemented, so there is nothing else to configure yet
      // (`backlog/later/5-ring-zulu-storage-rings`).
      arachnode: { enableRingZulu: this.roles.alwaysOn },
      // One join catch-up per node, for the strand node's reason (`strand-instance-manager.ts`,
      // at its `rebalance` option): Optimystic's rebalance growth arm would push a joining
      // member each control block again, one request per block. Every peer the growth arm
      // pushes to, the control catch-up pushes to as well, except the ones it deliberately
      // withholds the control store from: the cohort predicate (`isNetworkMember` below) admits
      // everyone while the membership snapshot is empty, and bootstrap/relay peers outright.
      // With the catch-up disabled the reaction stays on.
      //
      // NOTE: no ring shifts and no reclaimable shed blocks on this node either, unused today.
      // If storage nodes ever need them, turn the reaction back on: the catch-up already reports
      // its accepted pushes to the rebalance monitor (`reportBlockHeld`); measure whether the
      // growth arm still re-sends.
      ...(controlBackfillStorage && { rebalance: { enabled: false } }),
      ...(identityKey && { privateKey: identityKey }),
      // Every list cadre hands over admits a path-bearing `/ws/http-path` address, which the
      // stock WebSocket transport refuses (`http-path-transport.ts`); a node that supplied no
      // list at all keeps db-p2p's and cannot. On top of that, with `network.relayAddrs` set the
      // node is built with libp2p's relay discovery off, so the supervisor
      // `driveControlRelayReservation` starts is the only thing that fills the search slot:
      // otherwise a member's control node running the relay server, which this node identifies
      // (same party namespace), can take it first (`relay-reservation.ts`, "WHY LIBP2P'S RELAY
      // DISCOVERY IS SWITCHED OFF").
      ...nodeTransportsOption(network, transportOptions, (network?.relayAddrs ?? []).length > 0),
      ...(network?.noiseCrypto && { noiseCrypto: network.noiseCrypto }),
      // Always present, unlike the conditional spreads around it: an absent
      // `connectionMonitor` would leave libp2p's 5s ping deadline, which drops a peer
      // whose event loop is saturated by pure-JS Noise crypto. A configured value
      // replaces the default whole (see DEFAULT_CONNECTION_MONITOR).
      connectionMonitor: network?.connectionMonitor ?? DEFAULT_CONNECTION_MONITOR,
      // The declared link every cadre budget is derived from, stated to Optimystic too so it
      // derives its own deadlines from the same number: its request responses, its block
      // pushes, and libp2p's `inboundUpgradeTimeout`. Always stated, default included:
      // undeclared, Optimystic keeps LAN deadlines that cannot open a relayed connection at the
      // link sereus supports (`link-budget.ts`).
      linkRoundTripMs: resolveLinkRoundTripMs(network?.linkRoundTripMs),
      // The three limits on opening a connection (libp2p's per-address and whole-dial limits,
      // and Optimystic's request dial) — Optimystic's derivation from the same link plus the
      // relay's and the called machine's admission decisions, which run on this dial's clock —
      // and the counts that decide which inbound connections this node accepts at all, which no
      // link derives: the host's `network.connectionCounts`, raised to this node's own relay
      // reservation-slot count when it runs the relay server (`connection-limits.ts`).
      ...resolveNodeConnectionLimits(network, this.relayServer),
      // `{ wsPort }` when a listen entry names WebSocket, otherwise `{}` — and always
      // `{}` when `network.transports` is set, since the embedder owns transport policy
      // then. Spread NEXT to `transports` because the two answer the same question, and a
      // no-op whenever a list is passed there — with `relayAddrs` set that list comes from
      // `network.defaultTransports` when the embedder gave none, on the same switch. The
      // resolution's WebRTC half is not a db-p2p option and is dropped here
      // (`listenTransportNodeOptions`); `nodeTransportsOption` above is what reads it.
      ...listenTransportNodeOptions(transportOptions),
      // Configured `listenAddrs`, plus the bare `/p2p-circuit` search listener when
      // `network.relayAddrs` is set — that listener registers the pending reservation
      // `driveControlRelayReservation` fills after bring-up.
      ...(listenAddrs && { listenAddrs }),
      // What this node ADVERTISES, which is not the same question as what it binds.
      // Either field is present only when configured non-empty; a non-empty
      // `announceAddrs` replaces the advertised set (see warnIfAnnounceAddrsDiscardRelay).
      ...resolveAnnounceAddrs(network),
      // The CONTROL node composes the membership admission gate onto any
      // caller-supplied gater (a deny from the caller's wins on every composed
      // hook; the membership policy refuses reservations, never connections,
      // and puts an unplaced peer's connection on the provisional deadline,
      // derived from THIS node's declared link because this node decides).
      // Strand cohort nodes keep the raw configured gater (see
      // strand-instance-manager.ts) — their peers are legitimately
      // cross-party, so cadre membership must not gate them.
      connectionGater: createMembershipConnectionGater(
        {
          admitInbound: (remotePeerId) => this.admitInboundControlConnection(remotePeerId),
          admitRelayReservation: (remotePeerId) => this.admitControlRelayReservation(remotePeerId),
          bringUpInFlight: () => this.controlBringUpInFlight
        },
        network?.connectionGater,
        ADMISSION_DECISION_TIMEOUT_MS,
        relayedRequestBudgetMs(network?.linkRoundTripMs)
      ),
      // Fail-closed per-stream authorization for the five Optimystic control-DB
      // protocols — the members-only layer the connection gater's stranger
      // carve-outs cannot express (see authorizeInboundControlStream). Control
      // node only: strand cohort nodes serve cross-party peers. The protocol guard
      // (installControlProtocolGuard) checks these five with this same predicate
      // first; Optimystic's own check is kept because it is a working, supported
      // upstream defence, not a second policy.
      authorizeInboundStream: (remotePeerId, protocol) =>
        this.authorizeInboundControlStream(remotePeerId, protocol),
      // Who this node SENDS control writes to (cohort and coordinator choice), where
      // `authorizeInboundStream` is who may send to it. Without it Optimystic picks cohort
      // members from the protocols a peer's peer-store record lists, which any connected
      // peer can fill.
      isNetworkMember: (peerId) => this.isControlCohortMember(peerId)
    };

    return nodeOptions;
  }

  /**
   * One debug line naming what this machine's relay server forwards and holds —
   * the same fields the dedicated relay container prints at boot
   * (`ops/docker/libp2p-infra/src/main.ts`). Once per start, not per strand:
   * strand nodes resolve the same settings from the same config.
   */
  private logRelayServerSettings(): void {
    if (!this.relayServer.enabled) {
      return;
    }
    const { applyDefaultLimit, maxReservations, reservationTtl } = this.relayServer.init.reservations;
    log('Relay server on: applyDefaultLimit=%s maxReservations=%d reservationTtl=%dms unauthorizedCap=%d',
      applyDefaultLimit, maxReservations, reservationTtl, this.unauthorizedRelayReservations.cap);
  }

  /**
   * Decide how an inbound CONTROL-network connection from `remotePeerId` is
   * admitted — the policy behind the connection gater wired in
   * {@link createControlNode}. Every connection is admitted; the answer decides
   * only whether it carries the provisional deadline (see
   * `membership-connection-gater.ts` for the layer's rationale and the
   * stranger-open protocol allowlist). Asked once when the connection arrives
   * and again at a provisional connection's deadline.
   *
   * Returns `'admit'` (no deadline) when ANY of:
   *  1. a shared-baseline check admits ({@link admitControlPeerUnconditionally}
   *     — not running / DB torn down, absent-or-empty trusted-owner anchor, or
   *     configured bootstrap/relay infrastructure);
   *  2. the peer holds a live DELEGATE ADMISSION GRANT — an authorized member
   *     announced it (over the strand-addr RPC) as the transport peerId of its
   *     own strand node, so a NAT'd member's strand node can hold a
   *     circuit-relay reservation here (see `delegate-admission.ts`).
   *     Connection only: the per-stream gate below never honors a grant;
   *  3. the peer is a device whose invitation or owner-grant redemption this
   *     node has verified and is writing ({@link admittingDevices}): its
   *     connection carries the exchange, which must not be cut at the
   *     provisional deadline. A LIVE OWNER GRANT does not count as expecting a
   *     stranger the way check 7's invitation does: a backup grant has no
   *     expiry, and counting it would admit every stranger outright for the
   *     party's life, so the holder rides the provisional admission until its
   *     redemption verifies, then this;
   *  4. the authorized-member set is empty — cold start: the rows that would
   *     authorize anyone arrive by replication over these very connections;
   *  5. the peer IS an authorized member; or
   *  6. an open invitation is OUTSTANDING — at least one unexpired,
   *     not-fully-consumed invitation this node minted or persisted (see
   *     `StrandSolicitationService.hasOutstandingInvitation`). A formation
   *     initiator is another party's peer by design and its token is only
   *     checkable inside the protocol, so the gate asks the coarser question
   *     "does this node expect a stranger at all?". REGISTERING the responder
   *     does not count: every node registers one at {@link start}, and
   *     registering mints no invitation; or
   *  7. a LIVE cadre invitation exists — a `CadreInvite` row this node holds
   *     that is not withdrawn, unexpired, has uses left and whose issuer is
   *     still an owner (`ControlDatabase.hasLiveCadreInvite`). The device that
   *     redeems it is a stranger until the redemption writes its row, and its
   *     proof of possession is only checkable inside `/sereus/cadre-invite/1.0.0`;
   *     same reasoning as check 6, and the same expectation-of-a-stranger key.
   *
   * Ordering is semantically free (the checks are OR'd) but decides who pays:
   * checks 1-3 are in-memory, 4/5 share one control-DB read, and only a peer
   * that is otherwise headed for a provisional admission reaches check 6's and
   * 7's invitation lookups.
   *
   * Caveats of check 6:
   *  - the in-memory mint registry dies with the process, so after a restart
   *    only invitations persisted as `FormationInvite` rows still hold the
   *    window open (re-mint otherwise);
   *  - a peer holding a token whose `FormationInvite` row has not replicated to
   *    this node yet is admitted only provisionally, so its connection is closed
   *    at the deadline unless the row has landed by then.
   *
   * When every check falls through: `'admit-provisionally'`, on every node,
   * relay server or not. The gate sees only a peer id, so it cannot tell an
   * outsider from a device whose invitation row this node has not received yet
   * (it redeems here by seating the row from its bundle, after which check 7
   * admits) or from a sibling whose membership row is still replicating (check 5
   * admits once it lands; if it has not landed by the deadline, the connection
   * is closed and the reconcile pass the close starts on either side re-forms it,
   * since outbound dials are never gated). The protocol guard refuses all of them every
   * members-only protocol meanwhile. A circuit-relay reservation admitted by
   * {@link admitControlRelayReservation} disarms the deadline (see
   * `membership-connection-gater.ts` → "The relay-reservation seam").
   *
   * NOTE: check 4/5 runs a control-DB read per inbound connection
   * (`listAuthorizedMembers`); connections are rare and cadres small, and this
   * layer is fail-open behind `ADMISSION_DECISION_TIMEOUT_MS`, so the live
   * read is safe here — unlike the per-stream gate, which must consult the
   * materialized {@link authorizedControlPeers} snapshot instead.
   * NOTE: checks 6 and 7 add two more control reads (`hasOutstandingFormationInvite`,
   * `hasLiveCadreInvite`) for a stranger with no locally minted invitation in play, on
   * every node, and a provisional connection's deadline runs the whole decision once
   * more. If stranger connections ever arrive fast enough for those reads — on arrival
   * or at the deadline — to show, cache the answers for a few seconds.
   */
  private async admitInboundControlConnection(remotePeerId: string): Promise<InboundConnectionVerdict> {
    // NOTE: a node waiting to be claimed (isAwaitingClaim) lands on this empty-anchor
    // admission too, so a stranger can hold an idle, mute connection to it for as long
    // as it waits on a public address; if that ever shows up as a resource problem, put
    // unclaimed-node admissions on the provisional deadline too.
    if (this.admitControlPeerUnconditionally(remotePeerId)) {
      return 'admit';
    }
    if (this.delegateAdmission.has(remotePeerId)) {
      return 'admit';
    }
    if (this.admittingDevices.has(remotePeerId)) {
      return 'admit';
    }
    const authorized = await this.listAuthorizedMembers();
    if (authorized.length === 0) {
      return 'admit';
    }
    if (authorized.some((m) => m.peerId === remotePeerId)) {
      return 'admit';
    }
    try {
      if (await this.strandSolicitationService?.hasOutstandingInvitation()) {
        return 'admit';
      }
      if (await this.controlDatabase?.hasLiveCadreInvite()) {
        return 'admit';
      }
    } catch (error) {
      log('admitInboundControlConnection: outstanding-invitation check threw for %s — admitting (fail-open): %o', remotePeerId, error);
      return 'admit';
    }
    log('admitInboundControlConnection: %s is not an authorized member and no stranger window is open — admitting provisionally', remotePeerId);
    return 'admit-provisionally';
  }

  /**
   * Should `remotePeerId` be granted a circuit-relay reservation slot on this
   * node's relay server? The policy behind the gater's
   * `denyInboundRelayReservation` hook (see `membership-connection-gater.ts` →
   * "The relay-reservation seam"); the circuit-relay server consults it per
   * RESERVE request, so it is never called on a node whose relay server is off.
   *
   * Refuses everyone, ahead of every admission below, while this node is waiting to be
   * claimed ({@link isAwaitingClaim}): a `'server'` node runs the relay server by
   * default, and an unclaimed node on a public address must not become anyone's relay.
   * The empty-anchor admission in check 1 exists for a node that will be enrolled by
   * its siblings, which an unclaimed node has none of.
   *
   * Otherwise admits when ANY of:
   *  1. a shared-baseline check admits ({@link admitControlPeerUnconditionally}
   *     — not running / DB torn down, absent-or-empty trusted-owner anchor, or
   *     configured bootstrap/relay infrastructure);
   *  2. the peer holds a live delegate admission grant — a member's strand
   *     node reserving here (see `delegate-admission.ts`); never counted
   *     against the unauthorized budget;
   *  3. the authorized-member set is empty (cold start) or the peer IS an
   *     authorized member — members are never counted against the budget; or
   *  4. the peer takes (or already holds) a slot in the bounded
   *     unauthorized-reservation budget — the boot-ordering window where a
   *     genuine member reserves before its `CadrePeer` row replicates here.
   *     Cap via `network.unauthorizedRelayReservationCap` (0 = refuse every
   *     unauthorized reservation).
   *
   * Every uncounted admission also RELEASES the budget slot the peer may hold
   * from an earlier reservation taken while it was still unplaceable — a member
   * that boots, reserves, and only then has its row replicate here would
   * otherwise keep that slot spent for the rest of the entry's TTL.
   *
   * The connection gate's stranger carve-outs (an outstanding formation
   * invitation, a live cadre invitation) deliberately do NOT extend here: they
   * exist so a stranger's FORMATION or CADRE-INVITE stream can ride a connection,
   * and neither needs relay capacity. A genuine invitee that does need a relay
   * slot takes one from the budget like any other unplaced peer, so a live
   * invitation never becomes an unbounded grant of this node's forwarding capacity.
   */
  private async admitControlRelayReservation(remotePeerId: string): Promise<boolean> {
    if (this.isAwaitingClaim()) {
      log('admitControlRelayReservation: REFUSING %s — this node is unclaimed and relays for nobody until it is', remotePeerId);
      return false;
    }
    if (this.admitControlPeerUnconditionally(remotePeerId)) {
      return this.admitReservationUncounted(remotePeerId);
    }
    if (this.delegateAdmission.has(remotePeerId)) {
      return this.admitReservationUncounted(remotePeerId);
    }
    const authorized = await this.listAuthorizedMembers();
    if (authorized.length === 0 || authorized.some((m) => m.peerId === remotePeerId)) {
      return this.admitReservationUncounted(remotePeerId);
    }
    const admitted = this.unauthorizedRelayReservations.tryAdmit(remotePeerId);
    log('admitControlRelayReservation: %s %s under the unauthorized-reservation budget',
      admitted ? 'admitting' : 'REFUSING', remotePeerId);
    return admitted;
  }

  /** Admit a reservation on the peer's own merits, giving back any budget slot it still holds. */
  private admitReservationUncounted(remotePeerId: string): true {
    this.unauthorizedRelayReservations.release(remotePeerId);
    return true;
  }

  /**
   * Record (or refresh) a delegate admission grant: `delegatePeerId` is the
   * transport peerId of `announcerPeerId`'s strand-`strandId` node, admitted
   * at the CONNECTION and RESERVATION levels (all a circuit-relay reservation
   * needs, without spending the unauthorized-reservation budget) for
   * `DELEGATE_GRANT_TTL_MS`. Called by the strand-addr responder, which the
   * protocol guard admits only authorized members to; public so tests can drive the
   * admission policy without a full strand launch. A re-announce for the same
   * (announcer, strand) REPLACES the previous delegate rather than
   * accumulating. Never honored by {@link authorizeInboundControlStream}.
   */
  grantDelegateAdmission(announcerPeerId: string, strandId: string, delegatePeerId: string): void {
    this.delegateAdmission.grant(announcerPeerId, strandId, delegatePeerId);
  }

  /** Is `remotePeerId` covered by a live delegate admission grant? */
  hasDelegateAdmission(remotePeerId: string): boolean {
    return this.delegateAdmission.has(remotePeerId);
  }

  /**
   * The admission checks SHARED by the connection gate
   * ({@link admitInboundControlConnection}) and the per-stream control-DB gate
   * ({@link authorizeInboundControlStream}) — factored so the two layers cannot
   * drift. All in-memory and cheap (the stream gate runs this per inbound
   * stream). Returns true when the peer must be admitted BEFORE any membership
   * source is consulted:
   *  - the node is not fully up (`start()` in progress / DB torn down) — both
   *    gates exist from libp2p bring-up, before the control DB does;
   *  - the trusted-owner anchor is absent or empty — an un-enrolled node has
   *    no basis to judge anyone and MUST accept its enrollment seed;
   *  - the peer is one of the configured control bootstrap/relay nodes —
   *    operator-configured infrastructure, not cadre members.
   * False only means "no unconditional admit": the caller then judges the peer
   * against its own membership source (a live DB read for the fail-open
   * connection gate; the materialized snapshot for the fail-closed stream gate).
   */
  private admitControlPeerUnconditionally(remotePeerId: string): boolean {
    if (!this._running || !this.controlDatabase) {
      return true;
    }
    if (!this.trustedOwnerStore || this.trustedOwnerStore.all().size === 0) {
      return true;
    }
    return this.getBootstrapPeerIds().has(remotePeerId);
  }

  /**
   * The membership rule this control node applies to a remote peer, without logging. Two
   * consumers: the per-stream gate ({@link authorizeInboundControlStream}, who may SEND to
   * this node on a members-only protocol) and Optimystic's `isNetworkMember` (who this node
   * sends control writes TO — which peers can be a control block's cohort member or
   * coordinator), which adds only a device whose verified invitation redemption is being
   * written ({@link admittingDevices}). One rule for both keeps the outbound choice as
   * permissive as the inbound acceptance: a joining node's cohort must include the inviter
   * its empty anchor or empty snapshot lets replicate to it, or it would see a self-only
   * cohort, rule an existing collection absent and found a second copy. Sereus builds the
   * control node with `bootstrapNodes: []`, so Optimystic's refused-bootstrap-peer guard
   * does not cover that.
   *
   * The STRICT SUBSET of {@link admitInboundControlConnection}: the same
   * "no basis to judge" admissions (shared via
   * {@link admitControlPeerUnconditionally}), minus the stranger carve-outs
   * (outstanding open invitation, live cadre invitation, delegate admission
   * grant). The first two exist so a stranger can reach `/sereus/formation/1.0.0`
   * and `/sereus/cadre-invite/1.0.0` — neither is gated here, and admitting a
   * stranger to `repo` while an invitation is live is exactly the hole this
   * rule closes. A DELEGATE-admitted connection (a member's strand node
   * holding a circuit-relay reservation, see `delegate-admission.ts`) is
   * likewise refused: the delegate gets the connection and never the control DB.
   *
   * Refuses everyone, ahead of every admission below, while this node is waiting to be
   * claimed ({@link isAwaitingClaim}). The empty-anchor and empty-snapshot admissions
   * exist so a brand-new node can take replication from the siblings that will
   * authorize it; an unclaimed node has no siblings yet, and the rows that will
   * authorize anyone arrive only after the claim, over the owner's streams that the
   * same two admissions then let in. Its cohort is itself alone meanwhile, which costs
   * nothing: it built its control database with zero connections. Configured bootstrap
   * infra is refused too: a relay opens no control-database stream.
   *
   * Otherwise admits when ANY of:
   *  1. a shared-baseline check admits (not running / no DB, empty anchor,
   *     configured bootstrap infra — which Optimystic still classifies `foreign`,
   *     since a relay serves none of the party's database protocols);
   *  2. the materialized authorized set is empty — cold start, before the
   *     rows that would authorize anyone have replicated in;
   *  3. the peer IS in the materialized authorized set.
   *
   * Deliberately SYNCHRONOUS and pure in-memory — see
   * {@link authorizedControlPeers} for why a control-DB read here would
   * deadlock into mutual denial.
   *
   * NOTE: the snapshot keys on PEER ID, so a node with no persistent identity
   * key never lands a `CadrePeer` row ({@link registerSelf} skips) and its
   * siblings deny its control-DB streams, and leave it out of their cohorts, once
   * their own snapshot is non-empty — owner status is a KEY, not a peer id, so
   * being the owner does not exempt it. Harmless today (a real deployment persists
   * its identity; the ephemeral-owner case appears only in tests, which configure
   * the owner as bootstrap infra — `push-wake-e2e.integration.ts` design note 3).
   * If an ephemeral-identity node ever becomes a supported deployment, this rule
   * needs a key-based admission.
   */
  private isControlNetworkMember(remotePeerId: string): boolean {
    if (this.isAwaitingClaim()) {
      return false;
    }
    if (this.admitControlPeerUnconditionally(remotePeerId)) {
      return true;
    }
    return this.authorizedControlPeers.size === 0 || this.authorizedControlPeers.has(remotePeerId);
  }

  /**
   * Whether this node sends control writes to `remotePeerId`: Optimystic's `isNetworkMember`
   * for the control node (cohort and coordinator choice), and the membership half of
   * {@link hasReachableControlSibling}. The stream gate's rule ({@link isControlNetworkMember}),
   * unlogged, because Optimystic asks several times per peer per cohort assembly and counts
   * refusals on its own debug line; plus a device whose verified redemption is being written
   * ({@link admittingDevices}), which must hold the rows that admit it.
   */
  private isControlCohortMember(remotePeerId: string): boolean {
    return this.isControlNetworkMember(remotePeerId) || this.admittingDevices.has(remotePeerId);
  }

  /**
   * Per-stream authorization for the protocol guard's `members-snapshot` class
   * (`control-protocol-guard.ts`): the five Optimystic control-DB protocols
   * (`/optimystic/control-<party>/{repo,cluster,sync,block-transfer,blob}/…`), FRET's
   * five, and any protocol nobody classed. Also wired as Optimystic's
   * `authorizeInboundStream` in {@link createControlNode} for the five DB
   * protocols. The fail-closed layer behind the fail-open connection gater.
   * Control node ONLY: strand cohort nodes legitimately serve cross-party peers.
   *
   * Admits exactly the peers {@link isControlNetworkMember} does, and logs why it
   * refused one. With a sync predicate the upstream deadline
   * (`authorizeInboundStreamTimeoutMs`) never trips, so it stays at its default.
   */
  private authorizeInboundControlStream(remotePeerId: string, protocol: string): boolean {
    if (this.isControlNetworkMember(remotePeerId)) {
      return true;
    }
    // Upstream logs its own denial line; this one carries the WHY.
    if (this.isAwaitingClaim()) {
      log('authorizeInboundControlStream: DENYING %s on %s — this node is unclaimed and replicates with nobody until it is',
        remotePeerId, protocol);
    } else {
      log('authorizeInboundControlStream: DENYING %s on %s — not in the materialized authorized set (%d member(s))',
        remotePeerId, protocol, this.authorizedControlPeers.size);
    }
    return false;
  }

  /**
   * Refresh {@link authorizedControlPeers} from the control DB, best-effort: a
   * failed read keeps the previous snapshot (never clears it), so a transient
   * DB error can neither flip the stream gate's cold-start carve-out back open
   * nor drop a legitimate member mid-flight. Never rejects.
   *
   * The SOLE caller is {@link drainMembershipGate}, which serializes refreshes —
   * so two reads can no longer settle out of order.
   *
   * Reads WITHOUT the transient-failure retry, deliberately: `ControlDatabase` drives
   * this listener with its write lock HELD (`notifyMembershipChanged`), so a retrying
   * read here would sleep its backoff holding the lock and stall every other local
   * writer. Nothing is lost — this refresh already keeps the previous snapshot on
   * failure and is re-driven by the next membership change (local or replicated, through
   * the gate watch) and by the reconcile pass's backstop.
   *
   * The trusted-owner anchor sync ({@link syncOwnerAnchor}) runs FIRST, so the snapshot
   * built here judges `CadrePeer` rows against the anchor as the `OwnerKey` table now
   * has it. The tombstone list the sync and the two end-of-refresh checks
   * ({@link hangUpRevokedControlPeers}, then {@link noteOwnRemoval}) read is loaded at most
   * once per refresh, as is the invitation chain the membership read may need.
   */
  private async refreshAuthorizedControlPeers(reason: string): Promise<void> {
    if (!this._running || !this.controlDatabase) {
      return;
    }
    try {
      const loadTombstones = this.revocationSource(this.controlDatabase, false);
      await this.syncOwnerAnchor(reason, false, loadTombstones);
      const loadChain = this.invitationChainSource(this.controlDatabase, false);
      const added = this.machineAdditions?.followed() ?? [];
      const rows = await this.controlDatabase.queryCadrePeers(false);
      const members = this.authorizedAmong(rows, await this.chainFor(rows, loadChain));
      // Read before the snapshot is replaced: `controlWriteCouldFork` asks only whether the party
      // has any other authorized member, so that is the one membership change the extension
      // queues' gate can turn on — the party's last other machine being removed opens the gate
      // for a machine that is alone and will stay alone.
      const hadOtherMembers = this.authorizedControlPeers.size > 0;
      this.authorizedControlPeers = new Set(members.map((m) => m.peerId));
      if (hadOtherMembers !== (this.authorizedControlPeers.size > 0)) {
        this.extensions?.notifyCohortChanged();
      }
      this.actionTracker?.setHasOtherMachine(this.authorizedControlPeers.size > 0);
      log('refreshAuthorizedControlPeers(%s): %d authorized peer(s)', reason, this.authorizedControlPeers.size);
      // Remember the party's size for the NEXT launch's control-node repair yardstick
      // (see `enrolled-machine-store.ts`): this is the only place the count is known,
      // and the control node that needs it was built long before this ran. Recorded
      // from the snapshot just materialized — no second membership query.
      //
      // CONTROL-NETWORK ONLY, and that scope is load-bearing. Every enrolled machine
      // runs the control node by construction, so here the party's machine count IS
      // the count of machines serving the network — the quantity
      // `resolveRepairYardstick` asks for. It is NOT that quantity for a strand, which
      // launches only on machines whose embedder registered its sApp config (see
      // {@link addStrand}) plus always-on machines hosting it as a storage replica
      // ({@link CadreNodeConfig.hostUnclaimedStrands}) whose filter admits it — phones
      // serve only what their app claims — so this number must never be routed to a strand node:
      // over-declaring pins Optimystic's repair corroboration floor at two peers and a
      // strand that can field only one can then never repair. `launchStrand` therefore
      // declares nothing; see the NOTE there.
      //
      // `+ 1` for this node, which is not in its own authorized set. An EMPTY snapshot
      // is recorded as 1 rather than skipped. That is deliberate, and the reason
      // is a party that genuinely SHRANK: if empty meant "record nothing", a party
      // whose other machines were all revoked would keep declaring its old, larger
      // number forever, and over-declaring is the unsafe direction — at a yardstick of
      // 3 or more Optimystic pins the repair corroboration floor at two peers, so a
      // cohort that can only field one peer could never repair at all. Recording 1
      // lets the number come back down; the floor then turns it into 2, which is
      // exactly what declaring nothing resolves to.
      //
      // NOTE: the cost of that choice is that a TRANSIENT empty read overwrites a good
      // remembered count with 1 — a membership snapshot is legitimately empty early in
      // a run on a node whose rows have not replicated yet or whose trusted-owner
      // anchor is still unseeded (`listAuthorizedMembers` authorizes no one without an
      // anchor). Bounded and safe: the next refresh once rows land re-records the real
      // count, and the only node that loses anything is one stopped inside that window,
      // which then declares 2 — today's behaviour — on its next launch. If a node ever
      // needs to declare the right number on its FIRST post-restart launch, the fix is
      // to distinguish "no rows yet" from "no members" at this site, not to skip empty.
      //
      // A removed peer stops counting at REVOCATION, not at reap: `queryCadrePeers`
      // drops rows whose `StampId` is retired, and `listAuthorizedMembers` reads
      // through it. That is why there is no reap hook writing this record.
      //
      // `void`: the store never rejects and logs its own persist failures, and this
      // method's contract is never-rejects. A failed write leaves the in-memory count
      // correct for this session and re-lands on the next refresh.
      void this.enrolledMachineStore?.record(this.authorizedControlPeers.size + 1);
      // Membership moved: give the control backfill another look at every
      // connected peer. The production join order is connect-then-authorize, so
      // a joiner's first catch-up pass was denied at the gate while its
      // connection stays up — without this re-arm it would wait for a
      // reconnect. Cheap and idempotent: caught-up peers are skipped before any
      // timer is set, a peer whose pass is in flight is deferred to the end of
      // that pass (the pass may already be past its gate check — this very
      // commit is what would authorize it), and the gate re-judges at push time.
      //
      // NOTE: every refresh re-arms every connected peer that is not yet caught
      // up. A connection that is admitted but never authorized — a configured
      // bootstrap or relay peer, the steady state for a NAT'd node — is
      // therefore re-judged on every refresh, forever: every local membership
      // write, every replicated membership change (the gate watch), and every
      // reconcile pass, down to the 2-minute backstop on an idle party. Each
      // such pass is one timer and a lookup in the snapshot just set (the gate
      // reads no control database). If a node ever holds many such connections,
      // or refreshes get frequent, skip re-arming peers whose last pass was
      // denied under the SAME membership snapshot instead of re-arming
      // unconditionally.
      void this.controlBackfill?.scheduleConnectedPeers();
      // Same join order for the growth edge: a sibling that identified before this commit
      // authorized it becomes reachable here.
      this.updateControlSiblingReachability();
      await this.hangUpRevokedControlPeers(rows, loadTombstones);
      await this.noteOwnRemoval(rows, loadTombstones);
      await this.settleAddedMachines(added, rows, loadTombstones);
    } catch (error) {
      log('refreshAuthorizedControlPeers(%s) failed — keeping previous snapshot: %o', reason, error);
    }
  }

  /**
   * Tell the actions of the machines added here what `rows` say of each, and end those of the `added`
   * ones an owner has removed, from this machine or another, also while this one was off.
   *
   * A missing row alone is not a removal, for the reason {@link endFoundingsOfRemovedStrands} gives. A
   * tombstone outlives an earlier membership of a machine added again, so an empty read, which is what a
   * table not wholly held here gives, says nothing at all.
   */
  private async settleAddedMachines(added: readonly string[], rows: readonly CadrePeerRow[], loadTombstones: RevocationSource): Promise<void> {
    if (rows.length === 0) {
      return;
    }
    this.machineAdditions?.rowsRead(rows);
    const live = new Set(rows.map(({ peerId }) => peerId));
    const absent = added.filter((peerId) => !live.has(peerId));
    if (absent.length === 0) {
      return;
    }
    const removed = removedMachines(await loadTombstones());
    for (const peerId of absent.filter((id) => removed.has(id))) {
      this.machineAdditions?.removed(peerId);
    }
  }

  /**
   * Hang up this node's control connections to every peer that a `CadrePeer` tombstone names
   * and that has no live `CadrePeer` row: a machine removed from the cadre, whose streams the
   * protocol guard already refuses but whose open connection would otherwise stay up until it
   * dropped on its own. Runs at the end of every membership refresh: on the remover from the
   * removal's own membership notification, so the connection is closed before
   * {@link removeMachine} returns; on every other machine from the refresh that follows the
   * replicated tombstone.
   *
   * Denies only on evidence held, the strand enforcer's rule (`strand-revocation-enforcer.ts`):
   * a peer that merely dropped out of the authorized snapshot (an anchor read that failed, a
   * voucher whose owner is gone) keeps its connection, self is never hung up, and a peer with a
   * tombstone AND a live row under a fresh stamp was re-admitted and keeps its connection too.
   * The tombstones are the refresh's own read (`loadTombstones`, shared with
   * {@link syncOwnerAnchor}), taken only when some connected peer has no live row, so a cadre
   * with every connection accounted for costs nothing here. A failed `hangUp` is logged and
   * retried by the next refresh. Never rejects.
   */
  private async hangUpRevokedControlPeers(rows: readonly CadrePeerRow[], loadTombstones: RevocationSource): Promise<void> {
    const node = this.controlNode;
    if (!node) {
      return;
    }
    const selfPeerId = node.peerId.toString();
    const live = new Set(rows.map((row) => row.peerId));
    const rowless = new Map<string, PeerId>();
    for (const connection of node.getConnections()) {
      const remote = connection.remotePeer.toString();
      if (remote !== selfPeerId && !live.has(remote)) {
        rowless.set(remote, connection.remotePeer);
      }
    }
    if (rowless.size === 0) {
      return;
    }
    // NOTE: on a node whose anchor is empty the anchor sync skips its tombstone read, so a
    // connection to a peer with no row (a configured relay or bootstrap peer) makes this the
    // refresh's one `Revocation` read; bounded at one per refresh. If an un-enrolled node's
    // refresh ever shows up in the consult budget, skip this read while the anchor is empty.
    let revoked: Set<string>;
    try {
      revoked = removedMachines(await loadTombstones());
    } catch (error) {
      log('membership refresh: tombstone read for the hang-up of removed peers failed; next refresh retries: %o', error);
      return;
    }
    // NOTE: awaited inside the membership listener, so under the control database's write
    // lock; libp2p bounds each connection's close at its 1 s `connectionCloseTimeout`, so a
    // silent peer holds local writes for at most that. If several removed peers ever pile up
    // here, hang them up concurrently or move the call after the listener returns.
    for (const [remote, peer] of rowless) {
      if (!revoked.has(remote)) {
        continue;
      }
      try {
        await node.hangUp(peer);
        log('membership refresh: hung up %s (its CadrePeer row is tombstoned and no live row replaced it)', remote);
      } catch (error) {
        log('membership refresh: hangUp of removed peer %s failed; next refresh retries: %o', remote, error);
      }
    }
  }

  /**
   * Learn that an owner removed this node from the cadre, at the end of every membership
   * refresh: a `CadrePeer` tombstone names this node's peer id, `rows` (the refresh's own
   * retired-stamp-filtered read) has no live row for it, and an earlier refresh of this process
   * saw one ({@link ownLiveRow}). Then it records {@link removal} and emits `cadre:removed`,
   * once. Nothing is stopped here: stopping and deleting are the embedder's, whose storage,
   * saved starts and process lifetime they are.
   *
   * The "seen live" condition keeps a machine joining again, whose fresh store can sync the old
   * tombstone before its new row, from reporting itself removed. A re-admission under a fresh
   * stamp is a live row, so a tombstone plus a live row is never a removal. The tombstones are
   * the refresh's shared read, taken only once the own row is missing. Never rejects.
   */
  private async noteOwnRemoval(rows: readonly CadrePeerRow[], loadTombstones: RevocationSource): Promise<void> {
    const selfPeerId = this.controlNode?.peerId.toString();
    if (selfPeerId === undefined || this.removal !== null) {
      return;
    }
    const own = rows.find((row) => row.peerId === selfPeerId);
    if (own) {
      this.ownLiveRow = own;
      return;
    }
    // NOTE: a machine that synced its tombstone and restarted before its embedder acted never
    // reports, since the new process never saw its row live. The embedders persist what they
    // did (a marker, a deleted party), so the window is a crash between this event and that
    // action; if it is ever hit, persist the removal here.
    const lastLive = this.ownLiveRow;
    if (lastLive === null) {
      return;
    }
    let tombstones: RevocationRow[];
    try {
      tombstones = (await loadTombstones()).filter((tombstone) => tombstone.tableName === 'CadrePeer' && tombstone.rowKey === selfPeerId);
    } catch (error) {
      log('membership refresh: tombstone read for this node\'s own removal failed; next refresh retries: %o', error);
      return;
    }
    if (tombstones.length === 0 || !this._running || !this.controlDatabase) {
      return;
    }
    const tombstone = tombstones.find((candidate) => candidate.stampId === lastLive.stampId) ?? tombstones[0];
    this.removal = { partyId: this.partyId, stampId: tombstone.stampId, signerKey: this.anchoredRevocationSigner(tombstone), at: Date.now() };
    log('membership refresh: this node was removed from cadre %s (tombstone %s, signer %s)', this.partyId, tombstone.stampId, tombstone.signerKey);
    this.emit('cadre:removed', this.removal);
  }

  /**
   * The tombstone's signer when its signature verifies and the key is in this node's
   * trusted-owner anchor, else null. A tombstone that fails this is still a removal (every
   * other machine honours it, and this node's own row is gone), so it is logged, not refused.
   */
  private anchoredRevocationSigner(tombstone: RevocationRow): string | null {
    if (verifyRevocationSigner(this.partyId, tombstone) && this.trustedOwnerStore?.has(tombstone.signerKey)) {
      return tombstone.signerKey;
    }
    log('membership refresh: the tombstone removing this node (%s) is not signed by an owner anchored here (signer %s)', tombstone.stampId, tombstone.signerKey);
    return null;
  }

  /**
   * Add the configured `controlNetwork.bootstrapNodes` to the control node's address book
   * and dial each peer once — what `@libp2p/bootstrap` would have done had the node been
   * built with them. Best-effort: a failed dial is logged, and the connection manager and
   * FRET reconnect from the address book as they do for any known peer.
   *
   * NOTE: accepted tradeoff — this dials by peer id, so libp2p's own address sorter picks the
   * order rather than `peer-dial.ts` → `directBeforeRelayed`. A `/p2p-circuit/webrtc` address in
   * a bootstrap peer's record therefore sorts AHEAD of the plain relayed one (libp2p's
   * `circuitRelayAddressesLast` counts only an exact `Circuit` match as relayed) and, where ICE
   * cannot connect, holds this peer's dial-queue job for the 23 s the WebRTC transport takes to
   * give up. It is not only this pass that pays for that: libp2p's dial queue keys its jobs by
   * peer id and joins every later dial of the same peer to the queued job, whatever address the
   * new dial names (`peer-dial.ts` → `dialAddr`). What limits the damage here is that the
   * control dials which could join it do not go through the queue — the cohort reconcile pass
   * dials each address itself (`dialPeerAddrs`), and a one-frame RPC to a CONNECTED sibling is
   * handed the open connection without queueing. Kept because the alternative is an unmeasured
   * change to control bring-up; the strand seed, where a dial someone waits on did join such a
   * job, is filtered instead (`resolveCohortSeed`). Revisit — by dialing the filtered addresses
   * rather than the peer id — if a control dial that waits for its result is seen joining this
   * job, or if the timing of a bootstrap peer's first connection starts to matter. One address
   * sorter on the node would retire this and the per-list filters together:
   * `debt-dials-by-peer-id-are-sorted-by-libp2p-not-by-us`.
   */
  private async dialControlBootstrapPeers(): Promise<void> {
    const node = this.controlNode;
    if (!node) {
      return;
    }
    const groups = groupAddrsByPeerId(this.config.controlNetwork.bootstrapNodes);
    await Promise.all([...groups].map(async ([peerId, addrs]) => {
      if (peerId === node.peerId.toString()) {
        return;
      }
      await mergePeerAddrs(node, peerId, addrs);
      try {
        await node.dial(peerIdFromString(peerId));
      } catch (error) {
        log('dialControlBootstrapPeers: dial to bootstrap peer %s failed: %o', peerId, error);
      }
    }));
  }

  /**
   * PeerIds of the configured control bootstrap nodes (relay/bootstrap
   * infrastructure — always admitted inbound). Parsed once, lazily; an
   * address without a `/p2p/<id>` component contributes nothing.
   */
  private getBootstrapPeerIds(): Set<string> {
    if (!this.bootstrapPeerIds) {
      const ids = new Set<string>();
      for (const addr of this.config.controlNetwork.bootstrapNodes) {
        try {
          // Last `/p2p/<id>` component: on a plain bootstrap addr the node's own
          // id; on a circuit addr the dial target (which is what gets admitted).
          let id: string | undefined;
          for (const component of multiaddr(addr).getComponents()) {
            if (component.name === 'p2p' && component.value) {
              id = component.value;
            }
          }
          if (id) {
            ids.add(id);
          }
        } catch (error) {
          log('getBootstrapPeerIds: skipping unparsable bootstrap addr %s: %o', addr, error);
        }
      }
      this.bootstrapPeerIds = ids;
    }
    return this.bootstrapPeerIds;
  }

  /**
   * What the strand watcher reads: this party's control rows plus a row per cross-party
   * join (see {@link joinedStrands}), so a joined strand is offered and relaunched on
   * the same path as the party's own. It runs on a change to either table; the
   * machine-local joins wake it through {@link JoinedStrandSession}'s change callback.
   */
  private createStrandQueryable(): StrandQueryable {
    return {
      queryStrands: async (): Promise<StrandRow[]> => {
        if (!this.controlDatabase) {
          log('Control database not initialized, returning empty strands');
          return [];
        }
        log('Querying strands from control database');
        // Listed before the read: a founding whose rows are committed during it is not in the answer.
        const founded = this.strandFoundings?.followed() ?? [];
        const control = await this.controlDatabase.queryStrands();
        await this.endFoundingsOfRemovedStrands(this.controlDatabase, founded, control);
        return this.joinedStrands ? await this.joinedStrands.withControlRows(control) : control;
      },
      watchChanges: (onChange, options) => {
        if (!this.controlDatabase) {
          throw new Error('CadreNode must initialize its control database before watching its strand tables');
        }
        return this.controlDatabase.watchTables(['CadreControl.Strand', 'CadreControl.JoinedStrand'], onChange, options);
      },
      lastReadPartial: () => this.joinedStrands?.lastReadPartial() ?? false
    };
  }

  /**
   * Stop following each of the `founded` strands the party has removed, from this machine or
   * another, also while this one was off. Read off the rows rather than off a strand being stopped
   * here, because a stop, a hibernation, and a strand this machine's filter turns away all leave
   * the strand with the party.
   *
   * A row missing from the read is not enough: a table some block of which is not held here reads
   * as empty while no other machine is reachable, and an ended action does not resume. Every
   * removal files a tombstone, so that has to be there too.
   *
   * NOTE: a tombstone outlives a later founding of the same id, so for such a strand an empty read
   * ends the action wrongly. If apps come to reuse strand ids, compare the tombstone's stamp with the founding's.
   */
  private async endFoundingsOfRemovedStrands(
    controlDatabase: ControlDatabase, founded: readonly string[], rows: readonly StrandRow[]
  ): Promise<void> {
    const present = new Set(rows.map(({ Id }) => Id));
    const absent = founded.filter((strandId) => !present.has(strandId));
    if (absent.length === 0) {
      return;
    }
    try {
      const tombstones = await controlDatabase.queryRevocations();
      const removed = new Set(tombstones.filter(({ tableName }) => tableName === 'Strand').map(({ rowKey }) => rowKey));
      for (const strandId of absent.filter((id) => removed.has(id))) {
        this.strandFoundings?.removed(strandId);
      }
    } catch (error) {
      log('could not read whether the founded strand(s) %o were removed; the next read asks again: %o', absent, error);
    }
  }

  /**
   * The strand watcher's second trigger, beside its `Strand`/`JoinedStrand` table watch and its
   * backstop: every block that lands in this node's control store wakes a re-read, debounced over
   * {@link STRAND_WATCH_STORAGE_DEBOUNCE_MS}.
   *
   * The table watch cannot be relied on for the FIRST `Strand` row a machine ever receives: the
   * Optimystic plugin arms a table's storage reporting on that table's first FULL initialization,
   * and a read the committed-read path served or one that failed is not one
   * (`docs/cadre/control-convergence.md` → "What it hears and does not hear"). A machine that hosts
   * its party's strands meets that routinely — it starts, and reads `Strand`, before the phone
   * founds anything — and the row that arrives later then lands below the watch. The backstop was
   * the only path to it, five minutes.
   *
   * Which of those unarmed-reporting paths such a machine meets was NOT established: the
   * `closed-join-through-inviters-always-on` scenario measures the symptom and the fix, not the
   * cause. Do not write the cause into a comment or a doc without confirming it; in particular the
   * `Strand` collection does exist party-wide from genesis on a current build
   * (`ControlDatabase.commitEmptyControlCollections`), so "the collection does not exist yet" is
   * not the explanation.
   *
   * The store's change feed covers that arrival because the blocks must land in this store before
   * the row can be read at all, and the feed fires for each one however it came — a commit this
   * node took part in, or a catch-up push. Same seam, and the same reason, as the first-sync gate
   * (`strand-first-sync-gate.ts`).
   *
   * The backstop stays as it was: it is the path for a machine whose store never receives the
   * blocks (one outside the block's cluster, on a party larger than `CONTROL_REPLICATION_BREADTH`),
   * which is the one case no store event can cover.
   *
   * NOTE: the feed is storage-wide — every block of every control collection, not only the two
   * tables the watcher reads. Each event does carry the `collectionId` it belongs to, so filtering
   * to the `Strand` and `JoinedStrand` collections is the next step if the re-read ever shows up
   * as cost. It is not possible today: that id is derived inside the Optimystic plugin from the
   * collection's name, and nothing in cadre-core can compute the id of a named table's collection.
   *
   * NOTE: the shape that cost would take, on a node in a party that has founded no strand yet —
   * an edge node's steady state, `strandFilter: { mode: 'none' }` — is a network consult per
   * triggered read, because reading a collection nobody has written consults rather than
   * answering empty (`table-change-watch.ts`). Such a node went from one such read per backstop
   * to one per quarter-second of control-store activity, which on an idle party is a self-record
   * heartbeat (`DEFAULT_PEER_RECORD_HEARTBEAT_MS`, 7.5 min per machine) rather than a burst. The
   * cheaper filter than the collection id above is the watcher's own: a node whose `strandFilter`
   * can never admit a strand needs no trigger. Measured only on a party that HAD a strand.
   */
  private armStrandWatchStorageTrigger(): void {
    const storageRepo = (this.controlNode as Libp2pNodeWithRepo | null)?.storageRepo;
    if (!storageRepo) {
      // A node that stores no blocks has no feed to offer. The first-sync gate logs the same
      // of itself and probes on its backstop alone.
      log('Strand watcher storage trigger is inert: the control node exposes no storage repo; '
        + 'runs come from the Strand/JoinedStrand table watch and the backstop only');
      return;
    }
    this.unsubscribeStrandWatchStorage = storageRepo.onAnyCollectionChange(() => this.noteControlStorageChanged());
  }

  /**
   * Called synchronously by the store as each block lands, so it arms a timer and nothing more.
   * Only the first event of a window arms one; the rest join it, and the run itself goes through
   * the watcher's existing single-flight and coalescing rule.
   */
  private noteControlStorageChanged(): void {
    if (this.strandWatchStorageTimer !== null) {
      return;
    }
    this.strandWatchStorageTimer = setTimeout(() => {
      this.strandWatchStorageTimer = null;
      this.strandWatcher?.refresh();
    }, STRAND_WATCH_STORAGE_DEBOUNCE_MS);
    (this.strandWatchStorageTimer as { unref?: () => void }).unref?.();
  }

  /** Drop the storage trigger: the subscription, and the window still open behind it. */
  private disarmStrandWatchStorageTrigger(): void {
    this.unsubscribeStrandWatchStorage?.();
    this.unsubscribeStrandWatchStorage = null;
    if (this.strandWatchStorageTimer !== null) {
      clearTimeout(this.strandWatchStorageTimer);
      this.strandWatchStorageTimer = null;
    }
  }

  /**
   * The party-wide `JoinedStrand` table as {@link joinedStrands} reads and writes it.
   * Reads {@link controlDatabase} at call time, so start-up order does not matter.
   */
  private createPartyJoinedStrandLedger(): PartyJoinedStrandLedger {
    const database = (): ControlDatabase => {
      if (!this.controlDatabase) {
        throw new Error('CadreNode must be started before using the party-wide joined-strand table');
      }
      return this.controlDatabase;
    };
    return {
      list: () => database().queryJoinedStrands(),
      names: async (strandId) => (await database().queryStrand(strandId)) !== null
        || (await database().queryJoinedStrand(strandId)) !== null,
      canSign: async () => (await this.enrolledOwnerSigner()) !== null,
      publish: async (record) => {
        const signer = await this.enrolledOwnerSigner();
        if (!signer) {
          throw new Error(`Cannot publish joined strand ${record.Id}: this machine is not an enrolled owner`);
        }
        try {
          await signer.approve({ partyId: this.partyId, action: `Record the joined strand ${record.Id} for the whole cadre` },
            (sign) => database().insertJoinedStrand(record, signer.publicKey, sign));
        } catch (error) {
          // Another machine of the party published this join first; its row wins.
          if (!isStrandIdConflict(error, 'JoinedStrand')) {
            throw error;
          }
        }
      },
      remove: async (strandId) => {
        const signer = await this.enrolledOwnerSigner();
        if (signer) {
          return await signer.approve({ partyId: this.partyId, action: `Leave the joined strand ${strandId} for the whole cadre` },
            (sign) => database().deleteJoinedStrand(strandId, signer.publicKey, sign));
        }
        if (await database().queryJoinedStrand(strandId)) {
          throw new Error(
            `Cannot leave strand ${strandId} for the whole party: the join is recorded party-wide, and ` +
            `removing it takes an owner machine, which this one is not. stopStrand('${strandId}') stops ` +
            'it on this machine only.'
          );
        }
        return false;
      }
    };
  }

  /**
   * This machine's owner signer when it can make owner-gated control writes: one is wired
   * ({@link useOwnerSigner}) and the party's `OwnerKey` table enrolls its key. A phone that
   * ran self-genesis after another machine founded the party passes the first test and not
   * the second (`runOwnerGenesis` in the reference apps), and a write it signed would only
   * be refused.
   */
  private async enrolledOwnerSigner(): Promise<OwnerSigner | null> {
    const signer = this.getOwnerSigner();
    if (!signer || !this.controlDatabase) {
      return null;
    }
    return (await this.controlDatabase.getOwnerKeys()).has(signer.publicKey) ? signer : null;
  }

  /**
   * Whether this node can act as an owner of its cadre: an owner signer is wired
   * ({@link useOwnerSigner}) and its key is in the live `OwnerKey` set. What the owner-only
   * flows (`createCadreInvitation`, `claimNode`, `rentNode`) need; false before `start()`,
   * and on a machine that joined as a member. The reference apps' "is this device an owner"
   * check.
   */
  async isOwner(): Promise<boolean> {
    return (await this.enrolledOwnerSigner()) !== null;
  }

  /** {@link enrolledOwnerSigner} judged against an owner set the caller has already read. */
  private ownerSignerEnrolledIn(ownerKeys: ReadonlySet<string>): OwnerSigner | null {
    const signer = this.getOwnerSigner();
    return signer !== null && ownerKeys.has(signer.publicKey) ? signer : null;
  }

  /**
   * The owner signer {@link useOwnerSigner} wired, or null: every owner signature this node
   * makes goes through it. Enrollment is not checked ({@link isOwner} does). A caller that
   * makes several owner writes as one action opens one `approve` on it and hands the
   * resulting `sign` to the methods that take one (`publishStrand`, `ensureStrandPartyKey`,
   * `publishFormationInvite`), as `adoptStrandBundle` does.
   */
  getOwnerSigner(): OwnerSigner | null {
    return this.seedBootstrapService?.ownerSigner ?? null;
  }


  /**
   * Schedule the node's initial self-record publish + ongoing refresh shortly
   * after start (non-blocking). {@link registerSelf} is idempotent and safely
   * no-ops when it cannot yet sign/insert (e.g. owner key not installed),
   * so the timer is harmless even when registration only becomes possible later.
   * A record this process already put in place that is still current (a founding owner's
   * explicit publish, a redeemed invitation's admission, a restart's first-growth re-touch) is
   * not written again ({@link publishSelfRecordUnlessCurrent}); that check, not connectivity,
   * is what spares a device that redeemed within a second of starting a second write.
   *
   * A background publish ({@link publishSelfRecordInBackground}): in a party with other members
   * it waits for a reachable sibling, so two members restarted together, each alone at this
   * moment, do not each write the `CadrePeer` collection to the same revision.
   */
  private scheduleSelfRegistration(): void {
    this.selfRegistrationTimer = setTimeout(() => {
      void (async () => {
        try {
          await this.publishSelfRecordInBackground('boot', () => this.publishSelfRecordUnlessCurrent());
        } catch (error) {
          // Background task — a failed publish must not crash the node. A publish that loses
          // its row to another writer — the owner's re-touch, or a restarted machine's own row
          // replicating in while the update runs — is re-run by the write funnel over the row
          // it finds (`ControlDatabase.updateSelfPeerRecord`); one that lost past the retry
          // budget fails here, and the next connected reconcile pass is the fallback
          // (publishFirstSelfRecord).
          log('Self-registration failed: %o', error);
        }
        // Wire the ongoing refresh and the control-cohort reconcile schedule, then
        // run an eager reconcile pass now that the node has settled.
        this.startRecordRefresh();
        this.controlReconcileRuns?.trigger(0);
      })();
    }, 1000); // Small delay to ensure node is fully started
    // Node-only: don't keep the event loop alive solely for this timer.
    (this.selfRegistrationTimer as { unref?: () => void } | null)?.unref?.();
  }

  /**
   * Run `publish`, a self-record publish nothing needs made now (the boot one-shot, the heartbeat,
   * an address change, {@link registerSelfUnlessCouldFork}), unless a write now could fork the
   * party ({@link controlWriteCouldFork}). Then nothing is written: {@link selfPeerPublishDeferred}
   * is set, and the next growth drain publishes the record as it is by then. A deferral is not a
   * failure, so it neither stamps {@link lastSelfRecordPublishAt} (the reconcile pass's
   * {@link publishFirstSelfRecord} keeps trying) nor escalates a stale record.
   */
  private async publishSelfRecordInBackground<T extends SelfRegistrationOutcome | 'current'>(
    reason: string,
    publish: () => Promise<T>
  ): Promise<T | 'deferred'> {
    if (await this.controlWriteCouldFork()) {
      this.selfPeerPublishDeferred = true;
      log('Self-record publish (%s) deferred: no sibling reachable and the party has other members; the next growth drain publishes', reason);
      return 'deferred';
    }
    return await publish();
  }

  /**
   * {@link registerSelf} for a caller that wants the record in place but cannot wait for a
   * sibling (`cadre start --owner`, so the first seed it mints carries its address). A party with
   * no other members writes at once; otherwise the write waits for a reachable sibling, as the
   * boot publish does, and this returns `'deferred'`. Two owner machines restarted together that
   * each called {@link registerSelf} here would fork the `CadrePeer` collection
   * ({@link controlWriteCouldFork}).
   */
  async registerSelfUnlessCouldFork(): Promise<SelfRegistrationOutcome | 'deferred'> {
    return await this.publishSelfRecordInBackground('startup', () => this.registerSelf());
  }

  /**
   * Publish (or refresh) this node's own signed `CadrePeer` address record so
   * other members can resolve its current relayed and direct multiaddrs from its
   * PeerId alone. Public, awaitable, and idempotent.
   *
   * - Builds a `PeerAddressRecord` from the node's current dialable addrs
   *   ({@link collectSelfAddrs}: relayed first, WebRTC last), signed with the
   *   ed25519 key behind its PeerId (the resolved node identity from
   *   `keyStore`/`config.privateKey`).
   * - If the row already exists: a self-signed UPDATE bumping `UpdatedAt`.
   * - If not, and the node is its own owner: an owner-signed INSERT that
   *   also carries the self-signature. That INSERT is idempotent, so if an owner
   *   {@link authorizePeer} of this node's own id seated the row inside the
   *   read-then-insert window it no-ops — the publish then falls through to the
   *   UPDATE path (re-reading and re-signing against the row that landed) rather
   *   than leaving the authorize's null `Sig` in place, and reports `refreshed`.
   * - Otherwise: logs and returns (a non-owner node with no row yet must
   *   wait for an owner to insert it; it can then self-refresh).
   *
   * Safe to call repeatedly (heartbeat / address-change driven); each successful
   * publish strictly increases `UpdatedAt`. Concurrent calls are collapsed into a
   * single in-flight publish (see {@link registerSelfInFlight}) so the explicit
   * startup publish and the background timers can never race a duplicate INSERT.
   *
   * @returns what the publish did — `inserted`, `refreshed`, or `skipped`.
   */
  async registerSelf(): Promise<SelfRegistrationOutcome> {
    // Join an in-flight publish rather than starting a second one. Without this,
    // the explicit CLI call and the 1s timer could both observe "no row yet" and
    // both attempt the INSERT — the loser hits a CadrePeer PK conflict.
    if (this.registerSelfInFlight) {
      return this.registerSelfInFlight;
    }
    const op = this.publishSelfRecord();
    this.registerSelfInFlight = op;
    try {
      return await op;
    } finally {
      this.registerSelfInFlight = null;
    }
  }

  /** The body of {@link registerSelf}; serialised by its single-flight guard. */
  private async publishSelfRecord(): Promise<SelfRegistrationOutcome> {
    if (!this._running || !this.controlNode || !this.controlDatabase) {
      log('Cannot register self - node or database not initialized');
      return 'skipped';
    }

    const signingKey = this.getSelfSigningKey();
    if (!signingKey) {
      log('registerSelf: no self-signing key available (node identity unavailable or not matching peerId); skipping');
      return 'skipped';
    }

    const peerId = this.controlNode.peerId.toString();
    const existing = await this.controlDatabase.queryPeerRecord(peerId);
    // A listener-only service (`enableSeedListener`, a claim node's) holds no owner key and
    // cannot sign the insert, so it is "no owner service" here too.
    const ownerService = this.seedBootstrapService?.canAuthorize() ? this.seedBootstrapService : null;
    if (!existing && !ownerService) {
      // "No row" also covers "revoked": queryPeerRecord reads a row whose StampId is
      // retired in Revocation as absent, so a removed node lands here every heartbeat
      // and stops refreshing its own record — correct, but say so, or the message reads
      // as "never added" for a node that was removed.
      log('registerSelf: no readable CadrePeer row for self (never added, or removed and its stamp retired) and no owner service to self-insert; skipping');
      return 'skipped';
    }
    // Collected only past that skip, which a node waiting for its row replicated in takes on
    // reconcile pass made while a sibling is reachable ({@link publishFirstSelfRecord}).
    const addrs = await this.collectSelfAddrs();

    if (!existing && ownerService) {
      // First-time row: requires an owner signature (the node is its own
      // owner). insertSelfPeerRecord throws if no owner key is present.
      const record = this.signSelfRecord(peerId, signingKey, addrs, null);
      const aloneBefore = this.committedAlone();
      if (await ownerService.insertSelfPeerRecord(record)) {
        this.noteSelfPeerWritten(record, aloneBefore);
        log('registerSelf: inserted own CadrePeer record (owner-signed, updatedAt=%d, %d addrs, sig=%s…)', record.updatedAt, addrs.length, record.sig.slice(0, 16));
        return 'inserted';
      }
      // An owner authorize of this node's OWN peer id seated the row (null `Sig`)
      // inside the read-then-insert window, so the idempotent insert no-op'd. Fall
      // through to the self-update path, which re-signs against the row that landed.
      //
      // NOTE: this path reports 'refreshed' — honest about the write, which really was
      // an UPDATE, though the caller's intent was a first publish. No caller branches on
      // 'inserted' today (the CLI only logs it); if one ever needs "this was the row's
      // first publish", add a fourth SelfRegistrationOutcome rather than re-labelling.
      log('registerSelf: own CadrePeer row appeared mid-publish (concurrent authorize); self-updating to carry the signature');
    }

    // The update body reads the row under the write lock and signs over what it finds, on
    // every attempt — so neither `existing` (a read that predates this publish) nor a first
    // attempt that lost the row to another writer decides the `UpdatedAt` the strictly-greater
    // self-update rule is measured against, and a removal landing mid-publish re-reads as
    // absent instead of matching no rows under a 'refreshed'. The record it returns is the
    // one in the row.
    const aloneBefore = this.committedAlone();
    const record = await this.controlDatabase.updateSelfPeerRecord(peerId,
      (current) => this.signSelfRecord(peerId, signingKey, addrs, current));
    if (record === null) {
      // Two causes, and the second is a steady state rather than a race: the row really
      // vanished mid-publish (next refresh re-inserts), or this node was REVOKED — its row
      // is physically present, so insertCadrePeer's in-lock existence check no-op'd above,
      // but the body reads it as absent because its stamp is retired. The revoked case
      // repeats every heartbeat and never re-inserts; that is intended (a revoked node has
      // nothing to publish), so this stays a skip, not an error.
      log('registerSelf: own CadrePeer row not readable (vanished mid-publish, or this node is revoked and its stamp retired); skipping');
      return 'skipped';
    }
    this.noteSelfPeerWritten(record, aloneBefore);
    log('registerSelf: refreshed own CadrePeer record (updatedAt=%d, %d addrs, sig=%s…)', record.updatedAt, addrs.length, record.sig.slice(0, 16));
    return 'refreshed';
  }

  /**
   * Bookkeeping for a committed write of this node's own `CadrePeer` row by {@link publishSelfRecord}:
   * `record` is the one the row holds (for the update path, the one its body signed on the
   * attempt that committed, not the first it signed). Queued for the drain's re-touch
   * ({@link pendingSelfPeerWrite}) when no sibling was reachable when the write started or when
   * it ended: a sibling that identifies while the write is out may do so after the write's cohort
   * was chosen, and the first-growth drain skips a row holding {@link lastSignedSelfRecord} unless
   * this flag is set. Both fields are set here together so no write can leave the record without
   * the flag.
   */
  private noteSelfPeerWritten(record: PeerAddressRecord, aloneBefore: boolean): void {
    if (aloneBefore || this.committedAlone()) this.pendingSelfPeerWrite = true;
    this.lastSignedSelfRecord = record;
    this.noteSelfRecordPublished();
  }

  /**
   * Record that this node's own address record is in place as of `at`, and re-arm the
   * stale-record warning. Called for BOTH publishing paths of {@link publishSelfRecord}
   * ({@link noteSelfPeerWritten}), and by {@link publishSelfRecordUnlessCurrent} with the stamp
   * of a record already in place — a `skipped` publish wrote nothing and found nothing, so it
   * must not refresh the stamp.
   */
  private noteSelfRecordPublished(at = Date.now()): void {
    this.lastSelfRecordPublishAt = at;
    this.selfRecordStaleWarned = false;
  }

  /**
   * {@link registerSelf}, unless the own row already holds the record this process last signed
   * ({@link lastSignedSelfRecord}) and that record is current ({@link isCurrentSelfRecord});
   * then nothing is written and the record counts as published at its own stamp. For a publish
   * that puts a record in place (the boot timer, the reconcile pass's first publish, the
   * first-growth drain), never the heartbeat, which exists to re-stamp freshness. `'current'`
   * is this method's own answer; {@link registerSelf} always writes.
   */
  private async publishSelfRecordUnlessCurrent(): Promise<SelfRegistrationOutcome | 'current'> {
    if (this.registerSelfInFlight) {
      return this.registerSelfInFlight;
    }
    const record = this.lastSignedSelfRecord;
    if (record !== null && await this.isCurrentSelfRecord(record)) {
      this.noteSelfRecordPublished(record.updatedAt);
      log('registerSelf: own CadrePeer record already current (updatedAt=%d); not written again', record.updatedAt);
      return 'current';
    }
    return this.registerSelf();
  }

  /**
   * Is `record` still the one to publish: signed less than half a heartbeat ago, with this
   * node's own always-on claim, over the addresses it would publish now, and the signature the own row
   * holds? The age bound keeps a record that is not re-written fresh for resolvers: at most half
   * a heartbeat old here and re-stamped by the heartbeat within one more, so never older than
   * 1.5 heartbeats (11.25 min) against {@link DEFAULT_PEER_RECORD_MAX_AGE_MS}. Cheap checks
   * first: the row comes from the membership view, the addresses from the app's resolver.
   */
  private async isCurrentSelfRecord(record: PeerAddressRecord): Promise<boolean> {
    if (Date.now() - record.updatedAt >= DEFAULT_PEER_RECORD_HEARTBEAT_MS / 2 || record.profile !== this.publishedProfile()) {
      return false;
    }
    const row = await this.controlDatabase?.queryPeerRecord(record.peerId);
    if (row?.sig !== record.sig) {
      return false;
    }
    // Sanitized, as the record a redemption carries is (`signRedeemRequest`); a published
    // record is not, so one whose list sanitizing would change (over 16 addresses) is never
    // current and is written as before.
    const addrs = sanitizeAddrs(await this.collectSelfAddrs());
    return addrs.length === record.addrs.length && addrs.every((addr, i) => addr === record.addrs[i]);
  }

  /**
   * Report an abandoned control write to the embedding app.
   *
   * Every control write funnels through `ControlDatabase.lockedWithRetry`, which now tells
   * this node when it gives one up. Foreground writes ALSO reject to their caller; the
   * background ones ({@link startRecordRefresh}'s republish and the two replication
   * drains) are fired unawaited with a `debug`-only catch, so this event is the only thing
   * that reaches an app at all.
   *
   * Reporting only — the one operator-visible escalation lives on the republish path
   * ({@link escalateIfSelfRecordStale}), where the consequence is measurable.
   */
  private noteControlWriteAbandoned(abandonment: ControlRetryAbandonment): void {
    log('Control write abandoned [%s] after %d/%d attempt(s) in %dms (%s): %o',
      abandonment.label ?? 'unlabelled', abandonment.attemptsMade, abandonment.attemptsAllowed,
      abandonment.elapsedMs, abandonment.reason, abandonment.error);
    this.emit('control:write-abandoned', abandonment);
  }

  /**
   * Escalate ONE failed self-address republish to the operator — once — when the node has
   * not published its own record for longer than a record stays fresh.
   *
   * The bar is the CONSEQUENCE, not a failure count: a resolver discards a `CadrePeer`
   * record older than {@link DEFAULT_PEER_RECORD_MAX_AGE_MS} (15 minutes) and the heartbeat
   * re-stamps at half that, so by the time this gap opens every other machine in the party
   * has already stopped accepting this node's address. A count would fire far too early —
   * one failed heartbeat is already half the budget, and a single miss costs nothing.
   *
   * Say-once, re-armed by the next successful publish ({@link noteSelfRecordPublished}), so
   * a node that stays broken warns once rather than every 7.5 minutes.
   *
   * A node that has never published in this session is skipped: it has no record out there
   * to go stale, and the reason it has none (not a member yet, no signing key, revoked) is
   * already logged by `registerSelf` itself.
   *
   * Only a FAILED republish is checked. A heartbeat whose publish reports `skipped` neither
   * stamps nor warns, so a node that stops being able to publish without erroring — revoked,
   * or its row removed — goes quiet here. That is the intended reading: a revoked node has
   * nothing to publish and its unreachability is the point, not a fault to report.
   *
   * NOTE: an operator warning rather than an event, against the bar
   * {@link warnIfAnnounceAddrsDiscardRelay}'s note states: by the time this gap opens, every
   * other machine in the party has already stopped accepting this node's address, and the
   * event beside it (`control:write-abandoned`) carries the underlying write failure, not the
   * staleness it has added up to. A refused formation join meets the same bar
   * (`strand-formation-manager.ts`, `refuseProvisioning`), there because that manager is a
   * standalone library object with no event surface at all.
   */
  private escalateIfSelfRecordStale(reason: string, error: unknown): void {
    const publishedAt = this.lastSelfRecordPublishAt;
    if (publishedAt === null || this.selfRecordStaleWarned) {
      return;
    }
    const staleForMs = Date.now() - publishedAt;
    if (staleForMs < DEFAULT_PEER_RECORD_MAX_AGE_MS) {
      return;
    }
    this.selfRecordStaleWarned = true;
    console.warn(
      `[sereus] this machine has not published its own address record for ${Math.round(staleForMs / 60_000)} `
      + `minutes. The latest attempt (${reason}) failed with: `
      + `${describeThrown(error)}. `
      + 'Other machines in the party discard an address record older than '
      + `${Math.round(DEFAULT_PEER_RECORD_MAX_AGE_MS / 60_000)} minutes, so any of them not already `
      + 'connected to this one can no longer reach it. Publishing keeps retrying; this is reported once.'
    );
  }

  /**
   * Sign this node's address record for publication, stamped strictly later than
   * `existing` (the row it is about to replace, or null for a first insert) so a
   * same-millisecond re-publish still satisfies the monotonic `UpdatedAt` rule the
   * `CadrePeer.AuthorizedUpdate` self-branch enforces.
   */
  private signSelfRecord(
    peerId: string,
    signingKey: { privateKeyB64: string; publicKeyB64: string },
    addrs: string[],
    existing: PeerAddressRecord | null
  ): PeerAddressRecord {
    const updatedAt = Math.max(Date.now(), (existing?.updatedAt ?? 0) + 1);
    return signPeerRecord(
      this.partyId,
      { peerId, publicKey: signingKey.publicKeyB64, addrs, updatedAt, profile: this.publishedProfile() },
      signingKey.privateKeyB64
    );
  }

  /**
   * What this node publishes in its own `CadrePeer.Profile`: the `alwaysOn` role, in the stored
   * form (`node-class.ts`). The column is the one place the old codes survive, because the
   * control store is the one place backwards compatibility applies
   * (`docs/cadre/control-schema.md` → "Schema versions and migrations").
   *
   * ONE method for both uses on purpose: the heartbeat republishes when the stored row differs
   * from this, so a second derivation that disagreed would republish on every heartbeat forever.
   */
  private publishedProfile(): PublishedProfile {
    return encodeAlwaysOn(this.roles.alwaysOn);
  }

  /**
   * The ed25519 keypair (base64url) the node signs its own record with — the key
   * behind its libp2p PeerId. Sourced from the resolved {@link identityKey}
   * (which a `keyStore` or `config.privateKey` supplies); returns null when
   * absent (ephemeral identity) or (defensively) when it does not match the
   * control node's PeerId, in which case self-publish is skipped rather than
   * producing an unresolvable row.
   */
  private getSelfSigningKey(): { privateKeyB64: string; publicKeyB64: string } | null {
    const peerId = this.controlNode?.peerId.toString();
    if (!peerId || !this.identityKey) {
      return null;
    }
    try {
      const { privateKeyB64, publicKeyB64 } = ed25519KeyPairFromLibp2p(this.identityKey);
      if (publicKeyB64 === ed25519PublicKeyB64FromPeerId(peerId)) {
        return { privateKeyB64, publicKeyB64 };
      }
      log('getSelfSigningKey: resolved identity key does not match control node peerId; cannot self-sign');
    } catch (error) {
      // Logs the error shape only; ed25519KeyPairFromLibp2p never embeds key material.
      log('getSelfSigningKey: failed to derive ed25519 key from identity key: %o', error);
    }
    return null;
  }

  /**
   * Does the `Strand` row name THIS machine as its founder — is its `FounderPeerId` this
   * node's peer id? A null column (a consent-seated strand, or a hand-built row) derives
   * `false`: without a positive match this machine must attach, never bootstrap. A peer id
   * rather than an owner key, so two machines holding one owner key never both bootstrap
   * (the double-`Header` hazard), and a node derives it before any owner signer is wired.
   * Pure comparison, no I/O — cheap enough for {@link launchStrand}'s tracked-instance
   * early return.
   */
  private isSelfFoundedRow(strand: StrandRow): boolean {
    return strand.FounderPeerId !== null && strand.FounderPeerId === this.peerId?.toString();
  }

  /**
   * Publish this node's own address record from the reconcile pass until its first publish of
   * this session lands. A node with no owner key — seeded (`addDrone`, `cadre enroll add`),
   * claimed (`claimNode`) or otherwise authorized after it booted — cannot insert its own
   * `CadrePeer` row; the row an owner wrote for it reaches it by replication once the two
   * connect, usually after the boot-time publish and the first-growth drain have both found
   * nothing to publish. Without this the record would wait for the heartbeat
   * ({@link startRecordRefresh}), and the cadre could not resolve the node's addresses until
   * then. The reconcile pass is where replicated membership is picked up, so each pass tries.
   * It also retries an owner's boot-time publish that failed.
   *
   * A try before the row has arrived is a `skipped` publish: one `CadrePeer` read. Not tried
   * while the node waits to be claimed (it has no row and no party yet) or once it has learned
   * it was removed (nothing to publish). A removed node that never saw its own row live in this
   * process does not learn it was removed ({@link noteOwnRemoval}), and pays that read on every
   * pass.
   *
   * Only while a sibling is reachable ({@link hasReachableControlSibling}): a row written
   * elsewhere arrives from a sibling, and an owner's publish committed alone is local-only and
   * forks its own history — a restarted owner whose embedder runs a pass before it reconnects
   * would write its row on the stale side of the fork, and then never see rows written while it
   * was down (`cadre-invite-any-member` runs that pass and fails every time without this
   * condition). A connection is not enough: until the sibling identifies, the write's cohort is
   * this node alone. The boot-time publish (alone only in a party with no other members) and the
   * first-growth drain already try; this retries on the passes after.
   *
   * A machine admitted by invitation finds its row already holding the record its redemption
   * carried, and writes nothing ({@link publishSelfRecordUnlessCurrent}).
   */
  private async publishFirstSelfRecord(): Promise<void> {
    if (this.lastSelfRecordPublishAt !== null || this.isAwaitingClaim() || this.removal !== null
      || !this.hasReachableControlSibling()) {
      return;
    }
    const outcome = await this.publishSelfRecordUnlessCurrent().catch((error: unknown) => {
      log('reconcileControlCohort: first self-record publish failed (continuing): %o', error);
      return 'skipped' as const;
    });
    log('reconcileControlCohort: first self-record publish: %s', outcome);
  }

  /**
   * Collect this node's current dialable addresses for publication, ranked by
   * {@link orderRelayedFirst}: the plain relayed addresses, then the direct ones,
   * then any that needs ICE after its relay hop. Prefers the best
   * invite/NAT-resolved set and folds in this node's relayed address
   * ({@link getRelayAddress}) when not already present.
   */
  private async collectSelfAddrs(): Promise<string[]> {
    const resolved = await this.resolveInviteAddresses();
    const relay = await this.getRelayAddress();
    const merged = relay && !resolved.includes(relay) ? [...resolved, relay] : resolved;
    return orderRelayedFirst([...new Set(merged)]);
  }

  /**
   * Wire the ongoing self-record refresh: re-publish whenever libp2p reports an
   * address change (relay reservation rotation, NAT change) and on a TTL
   * heartbeat at half the freshness ceiling. Idempotent — repeated calls do not
   * stack listeners/timers.
   */
  private startRecordRefresh(): void {
    if (!this.controlNode || this.recordRefreshTimer) {
      return;
    }

    const republish = (reason: string) => {
      void this.publishSelfRecordInBackground(reason, () => this.registerSelf()).catch((error) => {
        log('Record refresh (%s) failed: %o', reason, error);
        // The only failure in this file that degrades the whole party on its own, so it is
        // the only one that escalates past `debug`. See escalateIfSelfRecordStale.
        this.escalateIfSelfRecordStale(reason, error);
      });
    };
    const backstopMs = this.controlReconcileBackstopMs();
    // The pass's schedule. A run never joins a pass already in flight: that pass may have
    // read its rows before the change that woke this run, so joining it would drop the
    // change until the backstop. It waits for the pass, then starts its own.
    this.controlReconcileRuns = scheduleRuns(async () => {
      await this.reconcileControlCohortInFlight?.catch(() => undefined);
      await this.reconcileControlCohort().catch((error) =>
        log('Control-cohort reconcile (scheduled) failed: %o', error));
    }, { label: 'control-reconcile', backstopMs });

    // Address churn re-publishes the self record AND re-checks the control cohort:
    // a relay-reservation rotation / NAT change can drop a sibling connection, so
    // the next pass should re-observe and re-dial it. Only address churn: libp2p also
    // fires this for a protocol handler registered or removed (see selfAddressesChanged).
    this.selfPeerUpdateHandler = (event) => {
      if (!selfAddressesChanged(event.detail)) return;
      republish('self:peer:update');
      this.controlReconcileRuns?.trigger(0);
    };
    this.controlNode.addEventListener('self:peer:update', this.selfPeerUpdateHandler);

    // A node AUTHORIZED AFTER IT BOOTED (seeded, claimed, invited) gets its first
    // publish from the reconcile pass ({@link publishFirstSelfRecord}), not from the
    // two triggers wired here. `registerSelf` no-ops while a node has no readable
    // `CadrePeer` row, so its boot-time publish does nothing, and neither trigger is
    // dependable after that: `self:peer:update` needs an ADDRESS CHANGE, and a
    // relay-only node's addresses stop changing the moment its reservation lands —
    // inside `start()`, before this listener exists (on the `network.requireRelay:
    // false` posture the reservation may instead land LATER, from the retry
    // supervisor, and then this listener is what publishes the `/p2p-circuit` address
    // the boot-time publish could not carry); the heartbeat is 7.5 min away. Nor is
    // the membership-change seam (`ControlDatabase.setMembershipChangeListener`): it
    // fires on LOCAL commits only, and the row a late-authorized node waits for is
    // written elsewhere. Measured while writing `relay-only-control-addr.integration.ts`
    // case 4, which drives `registerSelf()` explicitly because neither trigger is
    // dependable there.
    this.recordRefreshTimer = setInterval(() => republish('heartbeat'), DEFAULT_PEER_RECORD_HEARTBEAT_MS);
    (this.recordRefreshTimer as { unref?: () => void } | null)?.unref?.();

    log('Record refresh wired (heartbeat=%dms, cohortReconcileBackstop=%dms)',
      DEFAULT_PEER_RECORD_HEARTBEAT_MS, backstopMs);
  }

  /** The reconcile schedule's backstop: `network.controlCohort.reconcileMs`, default `DEFAULT_CONTROL_COHORT_RECONCILE_MS`. */
  private controlReconcileBackstopMs(): number {
    return this.config.network?.controlCohort?.reconcileMs ?? DEFAULT_CONTROL_COHORT_RECONCILE_MS;
  }

  /**
   * The gate watch's run ({@link membershipGateWatch}): re-materialize the gate, so a
   * replicated revocation hangs up the removed machine now (`hangUpRevokedControlPeers`
   * ends every refresh), then start a reconcile pass for whatever else the change means
   * (a new sibling to dial, a tombstoned row to reap). A local membership write refreshes
   * the gate twice — once from the awaited membership listener, so the writer sees its
   * change before returning, and once here, 50 ms later. The listener's refresh runs under
   * the write lock, so its reads take the committed-read path and the view keeps nothing
   * from them; this refresh is the read that refills the view after the write, which some
   * later caller would otherwise pay. Accepted: one reload per change, not two.
   */
  private async onMembershipGateTablesChanged(): Promise<void> {
    await this.refreshMembershipGate('table-change');
    this.controlReconcileRuns?.trigger(0);
  }

  /**
   * A strand node of this machine has just started listening — a launch
   * ({@link startOrFoundStrand}) or a hibernation wake's rebuild
   * ({@link resumeStrandRuntime}) — so start a reconcile pass for it.
   *
   * Without this the launch's own sibling ask ({@link resolveSiblingSeed}) is the ONLY ask:
   * it records no due time, so an empty answer schedules no retry and arms no wake, and a
   * strand coming up is otherwise not among the things that start a pass. Two machines of
   * one party launching the same strand within a second of each other can each ask while
   * the other's node is still coming up — both get "no addresses", neither asks again, and
   * neither holds an address for the other until something unrelated starts a pass, in the
   * worst case the two-minute backstop. A strand move makes that likely, because both
   * machines launch off the same control row arriving.
   *
   * Everything after the trigger is existing machinery: a strand that just came up has no
   * (sibling, strand) due time, so every connected sibling is asked, each answer is
   * scheduled by `nextStrandAddrAsk`, and the pass arms its own wake for the earliest retry
   * ({@link armReconcileWake}) — which is what starts the 1 s, 2 s, 4 s … ladder. See
   * `docs/network/strand-addressing.md` → "Asked again while the strand runs".
   *
   * Cost is one pass per launch at most: the schedule is single-flight with a 50 ms
   * coalescing window and folds triggers raised during a run into one follow-up run, so a
   * node launching several strands at once pays two passes, not one per strand.
   *
   * NOTE: a hibernation check-in is a full resume, so it comes through here too, and
   * check-ins are spread out by their backoff rather than coalesced. A node holding many
   * hibernating strands therefore pays about one extra pass per check-in. That is wanted
   * while the window is open — the climbing ladder is what lets a check-in reach a sibling
   * whose node only just came up — but if check-in volume ever shows up as control-network
   * load, pass the reason in and raise the strand-address work alone on a check-in resume.
   * A landed `hibernation-control-network-pending-precheck` removes the resume, and this
   * pass with it, for the check-ins a sibling can answer.
   */
  private reconcileForStartedStrandNode(strandId: string): void {
    log('Strand %s is listening; triggering a reconcile pass to resolve its sibling addresses', strandId);
    this.controlReconcileRuns?.trigger(0);
  }

  /** Tear down the self-record refresh timers, the reconcile schedule and the listeners (see {@link cleanup}). */
  private stopRecordRefresh(): void {
    if (this.selfRegistrationTimer) {
      clearTimeout(this.selfRegistrationTimer);
      this.selfRegistrationTimer = null;
    }
    if (this.recordRefreshTimer) {
      clearInterval(this.recordRefreshTimer);
      this.recordRefreshTimer = null;
    }
    if (this.controlReconcileRuns) {
      this.controlReconcileRuns.dispose();
      this.controlReconcileRuns = null;
    }
    if (this.membershipViewReloadTimer) {
      clearTimeout(this.membershipViewReloadTimer);
      this.membershipViewReloadTimer = null;
    }
    this.reconcileRedialStreak = 0;
    if (this.controlNode) {
      if (this.selfPeerUpdateHandler) {
        this.controlNode.removeEventListener('self:peer:update', this.selfPeerUpdateHandler);
      }
      if (this.controlPeerIdentifyHandler) {
        this.controlNode.removeEventListener('peer:identify', this.controlPeerIdentifyHandler);
      }
      if (this.controlConnectionCloseHandler) {
        this.controlNode.removeEventListener('connection:close', this.controlConnectionCloseHandler);
      }
    }
    this.selfPeerUpdateHandler = null;
    this.controlPeerIdentifyHandler = null;
    this.controlConnectionCloseHandler = null;
    this.identifiedControlPeers.clear();

    // Reset the write-while-alone re-replication state so a stop()→start() cycle
    // re-arms the growth edge and re-runs BOTH one-shot passes. Any queued
    // local-only writes are moot once the node is torn down: owner inserts are
    // re-covered by the next start's reconstruction, and delete tombstones by its
    // first-growth revocation sweep — which is why the sweep flag must reset too,
    // or the second lifetime would skip the sweep and strand exactly the
    // committed-alone tombstones it exists to carry.
    this.controlSiblingReachable = false;
    this.reconstructedLocalOnlyWrites = false;
    this.reissuedHeldRevocations = false;
    this.pendingPeerWrites.clear();
    this.pendingRevocations.clear();
    this.pendingSelfPeerWrite = false;
    this.selfPeerPublishDeferred = false;
    this.pendingSelfDeviceWrite = false;
    this.deferredStrandPeerWrites.clear();
    this.strandPeerRowsHeld.clear();
    // Self-record publication history is per-session too: a restarted node re-publishes
    // from scratch, and carrying the previous lifetime's stamp forward would either
    // suppress the stale-record warning or fire it on a node that just came up.
    this.lastSelfRecordPublishAt = null;
    this.lastSignedSelfRecord = null;
    this.selfRecordStaleWarned = false;
  }

  /**
   * Resolve a peer's current, signed, trust-checkable multiaddrs from only its
   * PeerId — the transport-agnostic input a NAT-to-NAT WebRTC (or any) dial path
   * consumes, with no copy/paste of a relayed dial string.
   *
   * Reads the peer's `CadrePeer` record and gates it through, in order:
   *   1. record present (else `[]`),
   *   2. `publicKey <-> peerId` binding (the stored key's libp2p identity must be
   *      the requested peerId),
   *   3. self-signature verifies against `publicKey`,
   *   4. freshness — rejected once older than `maxAgeMs` (never a dead relay
   *      reservation),
   *   5. the pluggable trust gate (`opts.trustPolicy`).
   * Survivors are returned in {@link orderRelayedFirst} order — plain relayed,
   * then direct, then WebRTC — filtered to the addresses reaching through a relay
   * when `signalingOnly` is set, as parsed `Multiaddr`s (unparsable addrs
   * dropped). Any gate failure yields an empty array rather than throwing.
   *
   * Every returned address is normalized to terminate in `/p2p/<peerId>` — see
   * {@link normalizeDialAddrs} for why that invariant, not each dial site's own
   * handling, is what keeps a mixed list from taking a whole peer offline.
   */
  async resolvePeerAddrs(peerId: string, opts: ResolveOpts = {}): Promise<Multiaddr[]> {
    return (await this.resolvePeerRecord(peerId, opts))?.addrs ?? [];
  }

  /**
   * {@link resolvePeerAddrs} with the record's `UpdatedAt` and the machine's always-on
   * declaration (`decodeAlwaysOn`; a row with no published profile is not always on) kept beside
   * the addresses, for a caller that ranks peers. `null` wherever that returns `[]` for a failed
   * gate.
   */
  private async resolvePeerRecord(peerId: string, opts: ResolveOpts): Promise<{ addrs: Multiaddr[]; updatedAt: number; alwaysOn: boolean } | null> {
    if (!this.controlDatabase) {
      throw new Error('CadreNode must be started before resolving peer addrs');
    }

    const record = await this.controlDatabase.queryPeerRecord(peerId);
    if (!record) {
      log('resolvePeerAddrs: no record for %s', peerId);
      return null;
    }

    // publicKey <-> peerId binding: the stored key must be the one embedded in
    // the requested Ed25519 peer id (also rejects a non-Ed25519 / missing key).
    if (!record.publicKey || ed25519PublicKeyB64FromPeerId(peerId) !== record.publicKey) {
      log('resolvePeerAddrs: publicKey does not match peerId for %s', peerId);
      return null;
    }

    // Self-signature over (peerId, addrs, updatedAt, profile), so the always-on declaration
    // returned below is the machine's own.
    if (!verifyPeerRecordSignature(this.partyId, record)) {
      // Field detail distinguishes "holding the owner-vouch revision (Sig null,
      // no addrs — a not-yet-self-published row)" from a genuinely corrupt or
      // mixed-revision row. Sig/addrs are public replicated data.
      log('resolvePeerAddrs: signature verification failed for %s (updatedAt=%d, addrs=%o, sig=%s)',
        peerId, record.updatedAt, record.addrs,
        record.sig ? `${record.sig.slice(0, 16)}…` : '(empty)');
      return null;
    }

    // Freshness: never hand back a dead relay reservation.
    const maxAgeMs = opts.maxAgeMs ?? DEFAULT_PEER_RECORD_MAX_AGE_MS;
    if (!isPeerRecordFresh(record.updatedAt, maxAgeMs, Date.now())) {
      log('resolvePeerAddrs: record for %s is stale (updatedAt=%d, maxAgeMs=%d)', peerId, record.updatedAt, maxAgeMs);
      return null;
    }

    // Pluggable trust gate (defaults to current-member).
    const trustPolicy = opts.trustPolicy ?? currentMemberTrustPolicy();
    const trusted = await trustPolicy.evaluate({
      peerId,
      publicKey: record.publicKey,
      partyId: this.partyId,
      record,
    });
    if (!trusted) {
      log('resolvePeerAddrs: trust policy rejected %s', peerId);
      return null;
    }

    // Order relayed-first, WebRTC last (the on-record order was what we verified
    // above), optionally restrict to the addresses that reach through a relay, then
    // parse — dropping any addr that does not parse as a multiaddr — and finally
    // normalize every survivor onto `/p2p/<peerId>` so no caller ever sees a mixed list.
    let addrs = orderRelayedFirst(record.addrs);
    if (opts.signalingOnly) {
      addrs = addrs.filter(isSignalingAddr);
    }
    return {
      addrs: this.normalizeDialAddrs(this.parseMultiaddrs(addrs), peerId),
      updatedAt: record.updatedAt,
      alwaysOn: decodeAlwaysOn(record.profile) === true,
    };
  }

  /**
   * Guarantee every address handed to a control-network dial terminates in
   * `/p2p/<peerId>`, with no duplicates — the invariant every dial path
   * downstream relies on.
   *
   * `libp2p.dial(addrs)` requires that the addresses in ONE dial either all name
   * a peer id or none do; a list mixing a circuit address (which ends in
   * `/p2p/<target>`) with a bare direct one (which ends in `/tcp/…`) makes that
   * call throw, and the whole peer is then silently skipped rather than one bad
   * address.
   *
   * Applied by ALL THREE sources of control-dial candidates, so no call site
   * invents its own rule and none can produce a mixed list: the signed record
   * ({@link resolvePeerAddrs}), the libp2p address book
   * ({@link peerStoreAddrs}), and a retained out-of-band dial target
   * ({@link bootstrapDialAddrs}).
   *
   * An address naming a DIFFERENT trailing peer id is dropped: it does not reach
   * `peerId`, so it does not belong in this peer's candidate list (`dialPeerAddrs`
   * binds every address to the peer it is given and drops the same shape one
   * layer lower; here it is dropped before it can reach the address book).
   */
  private normalizeDialAddrs(addrs: Multiaddr[], peerId: string): Multiaddr[] {
    // Keyed by the NORMALIZED string, so two entries differing only by the suffix
    // (`/ip4/…/tcp/4001` and `/ip4/…/tcp/4001/p2p/<peerId>`) collapse into one.
    // Normalization is what makes them equal; a surviving duplicate would cost a
    // real dial attempt — a whole slice of `dialWake`'s budget — on an address
    // already being tried.
    const out = new Map<string, Multiaddr>();
    for (const addr of addrs) {
      const bound = this.bindAddrToPeer(addr, peerId);
      if (bound) {
        out.set(bound.toString(), bound);
      }
    }
    return [...out.values()];
  }

  /**
   * One address bound to `peerId`, or `null` when it cannot be — logged either
   * way, never thrown, so every caller's list-shaping stays total.
   *
   * Used both to normalize addresses this node DIALS (a `CadrePeer` row, a
   * retained bootstrap addr) and to normalize the ones it ANNOUNCES
   * ({@link getStrandMultiaddrs}); the rule is the same either way — an address
   * that does not reach `peerId` is not an address for `peerId`.
   *
   * `withTrailingPeerId` encapsulates `/p2p/<peerId>`, which throws on a peer id
   * that does not parse. Unreachable for a `CadrePeer` row (the binding gate
   * above parsed it already) and for our own node's id, reachable for a
   * retained one ({@link bootstrapDialAddrs}).
   */
  private bindAddrToPeer(addr: Multiaddr, peerId: string): Multiaddr | null {
    try {
      const bound = withTrailingPeerId(addr, peerId);
      if (!bound) {
        log('bindAddrToPeer: dropping addr %s — it names a peer other than %s', addr.toString(), peerId);
      }
      return bound;
    } catch (error) {
      log('bindAddrToPeer: cannot bind %s to %s: %o', addr.toString(), peerId, error);
      return null;
    }
  }

  /** Parse multiaddr strings, dropping (and logging) any that fail to parse. */
  private parseMultiaddrs(addrs: string[]): Multiaddr[] {
    const out: Multiaddr[] = [];
    for (const addr of addrs) {
      try {
        out.push(multiaddr(addr));
      } catch (error) {
        log('resolvePeerAddrs: dropping unparsable multiaddr %s: %o', addr, error);
      }
    }
    return out;
  }

  // ============================================================================
  // Proactive control-cohort dial
  //
  // The control collections only replicate once a party's nodes are
  // transport-connected (so FRET seats each peer in the others' keyspace cohort)
  // AND a write happens while that cohort has ≥2 members. There is no production
  // mechanism that makes a party's control nodes actively connect to each other;
  // the convergence test does it by hand with a manual dial(). reconcileControlCohort
  // productionizes that: each node resolves its known siblings' control addresses
  // and proactively dials a bounded, backbone-preferential set, re-observing and
  // re-dialing dropped connections on each pass. See docs/cadre/control-convergence.md
  // ("Cohort auto-connect") and control-cohort.ts for the selection policy.
  // ============================================================================

  /**
   * Run one proactive control-cohort dial pass to keep this node connected to its
   * cadre siblings (so the `CadreControl` collections form a replicating cohort).
   * Public so the cohort-growth-driven re-replication path
   * (`control-write-ensure-replicated`), `addDrone`'s callers, `claimNode`,
   * `redeemCadreInvitation` and tests can run a pass on demand. On its own a pass
   * runs when something it acts on changes, and otherwise at a backstop
   * ({@link controlReconcileRuns}): once after start; on `self:peer:update`; when a
   * membership table changes, local commit or replicated ({@link membershipGateWatch});
   * when a control connection to an authorized sibling opens or closes
   * ({@link onControlSiblingConnectionChange}); when a strand node of this machine
   * starts listening, launched or woken ({@link reconcileForStartedStrandNode}); on the
   * redial and strand-address wakes a pass arms for itself ({@link armReconcileWake});
   * and at the backstop,
   * `network.controlCohort.reconcileMs` (default `DEFAULT_CONTROL_COHORT_RECONCILE_MS`,
   * 2 minutes) after the last pass settled. A connection to a relay, a bootstrap node or
   * another party's machine starts no pass: the pass acts on none of them, beyond
   * counting them as "connected" for its write steps, which therefore run at the next
   * membership change or backstop on a one-machine party whose only connection is a
   * relay.
   *
   * Concurrent triggers collapse into a single in-flight pass
   * (see {@link reconcileControlCohortInFlight}) so two passes never double-dial;
   * a call that joins an in-flight pass resolves to THAT pass's result (a scheduled
   * run waits for it instead, so the change that woke the run is seen).
   * Best-effort throughout: a failure to resolve/dial any one sibling is logged
   * and the pass continues; the whole pass is a no-op when the node is alone.
   *
   * Resolves to the peers the pass dialled ({@link ControlCohortReconcileResult}),
   * so a caller can tell a link this pass opened from one something else opened —
   * the pass skips a peer that is already connected. The scheduled runs discard it.
   */
  async reconcileControlCohort(): Promise<ControlCohortReconcileResult> {
    if (this.reconcileControlCohortInFlight) {
      return this.reconcileControlCohortInFlight;
    }
    const op = this.runReconcileControlCohortAndArmWake();
    this.reconcileControlCohortInFlight = op;
    try {
      return await op;
    } finally {
      this.reconcileControlCohortInFlight = null;
    }
  }

  /** One pass, then the wake it earns ({@link armReconcileWake}); the public result is the pass's `dialed`. */
  private async runReconcileControlCohortAndArmWake(): Promise<ControlCohortReconcileResult> {
    const startedAt = Date.now();
    const outcome = await this.runReconcileControlCohort();
    this.armReconcileWake(outcome, startedAt);
    return { dialed: outcome.dialed };
  }

  /**
   * After every pass, explicit or scheduled: advance or reset the redial streak and
   * `trigger` the schedule for the earliest of the pass's own reasons to run again
   * (`nextReconcileWakeMs`): a redial for a sibling or bootstrap peer it left
   * unconnected, or a strand-address ask falling due before the backstop. Nothing else
   * the pass does needs a wake sooner than the backstop: delegate grants re-announce
   * every 15 minutes inside a 30-minute TTL, the FRET and formation address re-merges
   * guard a one-hour expiry, and the self record has its own heartbeat. A pass that
   * runs before the schedule exists (an explicit call during the first second after
   * start) still counts for the streak.
   */
  private armReconcileWake(outcome: ControlCohortPassOutcome, startedAt: number): void {
    this.reconcileRedialStreak = outcome.unconnected ? this.reconcileRedialStreak + 1 : 0;
    const runs = this.controlReconcileRuns;
    if (!runs) {
      return;
    }
    const wakeMs = nextReconcileWakeMs({
      redialStreak: this.reconcileRedialStreak,
      passStartedAt: startedAt,
      strandAddrDueAt: this.strandAddrAskDueAt.values(),
      now: Date.now(),
      backstopMs: this.controlReconcileBackstopMs(),
    });
    if (wakeMs !== undefined) {
      log('reconcileControlCohort: next pass in %dms (redial streak %d)', wakeMs, this.reconcileRedialStreak);
      runs.trigger(wakeMs);
    }
  }

  /** Body of {@link reconcileControlCohort}; serialised by its single-flight guard. */
  private async runReconcileControlCohort(): Promise<ControlCohortPassOutcome> {
    // Shutdown / not-yet-started guard (mirrors publishSelfRecord). A pass that
    // fires after stop() began must early-return rather than touch a torn-down node.
    if (!this._running || !this.controlNode || !this.controlDatabase) {
      return { dialed: [], unconnected: false };
    }
    // Refresh the per-stream gate's materialized authorized set at the head of every
    // pass, so the sibling enumeration below judges rows the same way the gate does.
    // Changes reach the gate on their own through the gate watch; this refresh is the
    // backstop's, for a change this node's storage never heard of.
    // NOTE: this refresh and the sibling enumeration below each run their own
    // CadrePeer query (two reads per pass), plus a third from
    // `refreshStrandPeerAddrs` on every pass where a strand is running AND this
    // node holds a control connection (one read for the whole pass, not one per
    // strand; it runs even when no sibling is due, because pruning departed
    // siblings needs the current target set). Each also reads Revocation first.
    // All of them are served from the control database's membership views
    // (`ControlDatabase.readMembershipRows`): an in-memory scan while the view is
    // current, storage only for the first read after the table changed or after
    // `MEMBERSHIP_VIEW_MAX_AGE_MS`, and an idle pass makes no cohort consult
    // (pinned in control-founding-consult-budget.spec.ts). Threading one row set
    // through the refresh, the reap, the enumeration and the strand-address targets
    // would save no storage read and was declined
    // (`control-reconcile-woken-by-changes-reads-once`); rows going stale during a
    // pass is harmless, since a change during the pass starts another one.
    await this.refreshMembershipGate('reconcile');
    if (!this._running || !this.controlNode || !this.controlDatabase) {
      return { dialed: [], unconnected: false };
    }
    await this.publishFirstSelfRecord();
    if (!this._running || !this.controlNode || !this.controlDatabase) {
      return { dialed: [], unconnected: false };
    }
    // Refresh relay delegate grants BEFORE the sibling enumeration below: a
    // solo cadre with a party relay has no siblings to dial but must still keep
    // its running strands' grants alive (a dropped relay connection re-dials
    // the reservation and faces the connection gate again).
    await this.refreshDelegateGrants();
    if (!this._running || !this.controlNode || !this.controlDatabase) {
      return { dialed: [], unconnected: false };
    }
    // Re-publish the addresses this machine is reachable at, before the address work
    // below: what this node tells its peers about ITSELF is the half of reachability the
    // address book cannot supply.
    this.vouchPublicAddrsEverywhere();
    // Then re-warm each running strand's own address book from its FRET address
    // records and from whichever siblings are due an ask. Same reasoning as
    // warmSiblingAddrBook below, one layer down: replication runs on the STRAND
    // network, and every layer under cadre-core dials strand peers by bare peer id.
    await this.refreshStrandPeerAddrs();
    if (!this._running || !this.controlNode || !this.controlDatabase) {
      return { dialed: [], unconnected: false };
    }
    const selfPeerId = this.controlNode.peerId.toString();

    // Reap guarded rows this node still holds for incarnations an already-committed
    // Revocation tombstone retires — the half of a removal replication cannot carry
    // (a delete of an already-absent row replays as nothing). Only while a sibling is
    // reachable (hasReachableControlSibling, not merely connected): a reap is a write, and a
    // write committed alone is local-only and forks this node's own history, which is the
    // condition this work exists to stop creating
    // (tickets/blocked/forked-control-collection-sync-livelocks.md). Nothing is urgent
    // here — the stale row already reads as absent everywhere — so waiting for
    // connectivity costs nothing and keeps the reap fork-CLOSING rather than
    // fork-creating.
    //
    // BEFORE step 1, not after: the pass early-returns when it finds no siblings, and a
    // cadre whose only sibling row is the tombstoned one lands in exactly that branch
    // (listMembers() filters retired stamps, so the row needing the reap is invisible to
    // the sibling count). Placed after step 1 it would never run for the smallest and
    // most likely case.
    //
    // Shares no mutable state with drainPendingRevocations, which re-issues tombstones
    // while this consumes them: different tables (Revocation update vs guarded-row
    // delete) and both take the write lock per statement. The two can overlap freely —
    // do not add a mutex.
    //
    // NOTE: the gate is sampled ONCE for the whole sweep, so a disconnect landing
    // mid-sweep lets the remaining rows commit alone — the fork this gate exists to
    // avoid. Bounded by how long a sweep runs, which is bounded by the backlog of
    // unreaped rows (0 in steady state). If that backlog can ever be large, move the
    // check inside reapRevokedRows' loop via an injected predicate.
    if (this.hasReachableControlSibling()) {
      try {
        const reaped = await this.controlDatabase.reapRevokedRows(selfPeerId);
        if (reaped > 0) {
          log('reconcileControlCohort: reaped %d revoked control row(s)', reaped);
        }
      } catch (error) {
        // Best-effort like every other step in this pass: reconnecting siblings
        // outranks garbage collection, so a reap failure never aborts the reconcile.
        log('reconcileControlCohort: reap pass failed (continuing): %o', error);
      }
      if (!this._running || !this.controlNode || !this.controlDatabase) {
        return { dialed: [], unconnected: false };
      }

      // Publish this machine's unpublished cross-party joins party-wide and remove the rows a
      // self-revocation queued (JoinedStrandSession.syncWithParty). Behind the reap's gate,
      // for its reason; owner-only by the session's own signer check. Nothing is urgent:
      // a join recorded locally starts no pass of its own. In practice the launch that
      // follows the join starts one, because a strand node coming up does
      // ({@link reconcileForStartedStrandNode}); failing that it reaches the party at a
      // membership change, a sibling connecting, or the backstop, 2 minutes at most.
      try {
        await this.joinedStrands?.syncWithParty();
      } catch (error) {
        log('reconcileControlCohort: joined-strand sync failed (retrying next pass): %o', error);
      }
      if (!this._running || !this.controlNode || !this.controlDatabase) {
        return { dialed: [], unconnected: false };
      }
    }

    // 1. Enumerate known siblings. This membership read is itself a pull-on-read
    //    that helps the CadrePeer table converge — a reader-only node converges
    //    purely by these reads.
    const members = await this.listMembers();
    const siblings = members.filter((m) => m.peerId !== selfPeerId);
    if (siblings.length === 0) {
      // No rows to dial from. Either a solo cadre (nothing to do) or a COLD
      // START whose seed dial never landed — and those look identical from here,
      // because filling this table needs a connection and getting a connection
      // needs this table. Fall back to the seed's bootstrap addresses; a solo
      // cadre has none and this is a no-op. Must not throw or busy-loop.
      return this.dialColdStartBootstrap();
    }
    // Re-guard after the await: a stop() may have raced the membership read.
    if (!this._running || !this.controlNode || !this.controlDatabase) {
      return { dialed: [], unconnected: false };
    }

    // 2. Classify backbone (always-on) members and select a bounded dial set.
    const targetDegree = this.config.network?.controlCohort?.targetDegree
      ?? DEFAULT_CONTROL_COHORT_TARGET_DEGREE;
    const { dials, cappedNonBackbone } = selectControlCohortDials(controlCohortSiblingsOf(siblings), targetDegree);
    if (cappedNonBackbone > 0) {
      // Don't silently bound coverage — surface what the out-degree cap dropped.
      log('reconcileControlCohort: capped %d non-backbone sibling(s) at targetDegree=%d',
        cappedNonBackbone, targetDegree);
    }

    // 3. Warm the libp2p address book with EVERY sibling's verified addresses,
    //    keeping what resolved for the dial loop below.
    const resolved = await this.warmSiblingAddrBook(siblings);
    if (!this._running || !this.controlNode || !this.controlDatabase) {
      return { dialed: [], unconnected: false };
    }

    // 4. Skip already-connected peers (no re-dial / churn for live connections).
    const connected = new Set(this.controlNode.getConnections().map((c) => c.remotePeer.toString()));

    // 5. Dial each selected, not-yet-connected sibling, best-effort, from the
    //    addresses step 3 already resolved for it. A failed dial earns the pass a
    //    redial wake (armReconcileWake); a sibling with nothing to dial does not.
    const dialed: string[] = [];
    let unconnected = false;
    for (const sibling of dials) {
      if (!this._running || !this.controlNode) {
        return { dialed, unconnected: false };
      }
      if (connected.has(sibling.peerId)) {
        continue;
      }
      const outcome = await this.dialControlSibling(sibling, resolved.get(sibling.peerId) ?? []);
      if (outcome === 'connected') {
        dialed.push(sibling.peerId);
      } else if (outcome === 'failed') {
        unconnected = true;
      }
    }
    log('reconcileControlCohort: pass complete (siblings=%d, selected=%d, dialed=%d, unconnected=%s)',
      siblings.length, dials.length, dialed.length, unconnected);
    return { dialed, unconnected };
  }

  /**
   * Resolve every sibling's signed address record once and merge what resolves
   * into the control node's libp2p **address book** (peerStore). Returns the
   * resolved addresses per sibling so the dial loop reuses them rather than
   * re-resolving — one `queryPeerRecord` per sibling per pass, not two.
   *
   * Deliberately every sibling, not the {@link selectControlCohortDials} subset,
   * and deliberately including already-connected ones: everything below
   * cadre-core dials by bare peer id (Optimystic's cluster/repo clients, FRET
   * ping/announce), so the address book has to be warm BEFORE a live connection
   * drops, and a sibling the out-degree cap declines to dial is still one those
   * layers may need to reach.
   *
   * Only `resolvePeerAddrs` output is merged — never the cold-start
   * `peerStoreAddrs` fallback, which came out of the address book to begin with
   * and would keep unverified seed addresses alive indefinitely. A sibling that
   * resolves to nothing (revoked, stale, untrusted) is not written at all, so its
   * existing entry ages out on its own.
   *
   * The same resolution also keeps a sibling's retained out-of-band dial target
   * current ({@link refreshDialHint}).
   *
   * NOTE: this resolves EVERY sibling serially before the dial loop below runs,
   * so it costs one record query per sibling per reconcile pass (served from the
   * membership rows view while it is current) and each one delays the pass's first
   * dial. A cadre is a handful of devices, so today
   * that is a few extra local reads; if cadres ever grow large, batch the records
   * into one query, merge only on change, or move the warm pass after the dials.
   */
  private async warmSiblingAddrBook(siblings: CohortPeerRow[]): Promise<Map<string, Multiaddr[]>> {
    const resolved = new Map<string, Multiaddr[]>();
    const counts: Record<MergeAddrsResult, number> = { merged: 0, skipped: 0, failed: 0 };
    // One copy of the store's map for the whole loop; a refresh replaces an entry
    // rather than mutating it, so the copy stays a consistent "before" view.
    const hints = this.bootstrapPeerStore?.all();
    for (const sibling of siblings) {
      if (!this._running || !this.controlNode) {
        break;
      }
      const addrs = await this.resolveSiblingAddrs(sibling.peerId);
      resolved.set(sibling.peerId, addrs);
      // Re-guarded after the resolve await as well as before it: the write is
      // the half that matters, and a torn-down node must never be written to.
      const controlNode = this.controlNode;
      if (!this._running || !controlNode) {
        break;
      }
      this.refreshDialHint(sibling.peerId, addrs, hints?.get(sibling.peerId)?.addrs);
      // `mergePeerAddrs` owns the whole best-effort contract — including parsing
      // a malformed `CadrePeer.PeerId` — so one bad row cannot abort the pass.
      counts[await mergePeerAddrs(controlNode, sibling.peerId, addrs)]++;
    }
    log('reconcileControlCohort: address book warmed (siblings=%d, merged=%d, skipped=%d, failed=%d)',
      resolved.size, counts.merged, counts.skipped, counts.failed);
    return resolved;
  }

  /**
   * Replace a sibling's retained out-of-band dial target (see
   * {@link bootstrapPeerStore}) with the addresses its signed record just resolved
   * to, when the two differ — so an address change this node saw while the record
   * was fresh (a new port, a new LAN address) is what it dials after a relaunch
   * that outlives the record's freshness window.
   *
   * Only a sibling that already HAS an entry (`retained`) is refreshed: the store
   * holds peers learned out of band and must not grow into a copy of every
   * sibling's addresses. An empty resolution leaves the entry alone — a stale or
   * not-yet-signed record is exactly when the entry is needed. The comparison is
   * order-insensitive and runs on the retained addresses after binding them to the
   * peer id, so an entry recorded without `/p2p/` suffixes is not rewritten merely
   * for lacking them.
   *
   * NOTE: replaces rather than merges, so the entry becomes exactly what the
   * sibling announces. If a node's signed record ever lists fewer addresses this
   * node can reach than it was added with (say an announce override naming only a
   * public address, for a node added by its LAN address), a relaunch dials the
   * worse set; merge the two lists here if that shows up.
   */
  private refreshDialHint(peerId: string, resolved: Multiaddr[], retained: string[] | undefined): void {
    if (!retained || resolved.length === 0) {
      return;
    }
    // Both lists are de-duplicated by `normalizeDialAddrs`, so equal size plus
    // containment is set equality.
    const current = resolved.map((addr) => addr.toString());
    const previous = new Set(this.bootstrapDialAddrs(peerId, retained).map((addr) => addr.toString()));
    if (current.length === previous.size && current.every((addr) => previous.has(addr))) {
      return;
    }
    this.retainDialTarget(peerId, current, 'refreshDialHint');
  }

  /**
   * {@link resolvePeerAddrs} for one sibling, best-effort: a control-DB read
   * failure yields `[]` (and the cold-start fallback then gets its turn) rather
   * than aborting the whole pass, like every other step here.
   */
  private async resolveSiblingAddrs(peerId: string): Promise<Multiaddr[]> {
    try {
      return await this.resolvePeerAddrs(peerId);
    } catch (error) {
      log('reconcileControlCohort: resolving addrs for %s failed (continuing): %o', peerId, error);
      return [];
    }
  }

  /**
   * Time limits for dialing ONE control-network peer from its candidate
   * addresses ({@link dialPeerAddrs}): the reconcile pass's steady-state sibling
   * ({@link dialControlSibling}) and cold-start bootstrap peer
   * ({@link dialBootstrapPeer}) dials, and — handed to every
   * {@link SeedBootstrapService} this node builds — `applySeed`'s owner dials.
   *
   * See `peer-dial.ts`'s `DEFAULT_CONTROL_COHORT_DIAL_TIMEOUT_MS` for why a peer's dial is
   * bounded as a whole, and `DEFAULT_CONTROL_COHORT_PER_ADDRESS_DIAL_TIMEOUT_MS` for why each
   * address is bounded as well.
   *
   * Both are DERIVED from `network.linkRoundTripMs` rather than fixed, because the slowest
   * address either has to cover is a relayed dial and that costs a fixed number of exchanges —
   * `link-budget.ts` has the counts. A host's explicit `controlCohort` values still win, so a
   * test that drives dead addresses on purpose keeps the duration it chose.
   */
  private controlDialBudget(): PeerDialBudget {
    const cohort = this.config.network?.controlCohort;
    const perAddressMs = cohort?.perAddressDialTimeoutMs
      ?? relayedDialBudgetMs(this.config.network?.linkRoundTripMs);
    return {
      perAddressMs,
      totalMs: cohort?.dialTimeoutMs ?? CONTROL_COHORT_DIAL_ADDRESS_ATTEMPTS * perAddressMs,
    };
  }

  /**
   * The link-derived limits shared by every {@link SeedBootstrapService} this node builds: its
   * owner and invite dials ({@link controlDialBudget}) and its seed delivery deadline, derived
   * from `network.linkRoundTripMs`. One helper so the four construction sites cannot drift.
   */
  private seedServiceBudgets(): Pick<SeedBootstrapConfig, 'dialBudget' | 'linkRoundTripMs'> {
    return {
      dialBudget: this.controlDialBudget(),
      linkRoundTripMs: this.config.network?.linkRoundTripMs,
    };
  }

  /**
   * {@link collectStrandAddrs} at this node's declared `network.linkRoundTripMs`, so each ask's
   * deadline derives from it. One helper so the four call sites cannot drift.
   */
  private async collectSiblingStrandAddrs(
    controlNode: Libp2p,
    peers: StrandAddrPeer[],
    strandId: string,
    delegatePeerId?: string
  ): Promise<StrandAddrCollection> {
    return await collectStrandAddrs(controlNode, peers, strandId, {
      delegatePeerId,
      linkRoundTripMs: this.config.network?.linkRoundTripMs,
    });
  }

  /**
   * Dial one sibling from its already-resolved addresses, best-effort.
   *
   * A per-peer failure (NAT, offline, relay down, connection-gater denial, or
   * the {@link controlDialBudget} expiring) is logged and swallowed so one
   * unreachable sibling never aborts the pass — exactly like
   * {@link SeedBootstrapService.applySeed}'s owner-dial loop. A failed dial is
   * retried on the pass's redial ladder ({@link armReconcileWake}: 15 s, 30 s, 60 s,
   * then every backstop) and on any pass a change starts sooner. A sibling with no
   * dialable address, or whose every address relays through this node
   * ({@link SelfRelayOnlyError}), is not dialed at all and is `undialable`: it gets a
   * one-line log and no redial, since only a change — its record replicating in, or
   * the sibling connecting — can make it dialable, and each of those starts a pass.
   */
  private async dialControlSibling(sibling: CohortPeerRow, resolved: Multiaddr[]): Promise<SiblingDialOutcome> {
    const controlNode = this.controlNode;
    if (!controlNode) {
      return 'undialable';
    }
    const addrs = await this.resolveControlDialAddrs(sibling.peerId, resolved);
    if (addrs.length === 0) {
      log('reconcileControlCohort: no dialable control address for sibling %s; skipping', sibling.peerId);
      return 'undialable';
    }
    try {
      log('reconcileControlCohort: dialing sibling %s (%d addr(s))', sibling.peerId, addrs.length);
      await dialPeerAddrs(
        controlNode,
        sibling.peerId,
        addrs,
        this.controlDialBudget(),
        `reconcileControlCohort dial of sibling ${sibling.peerId}`
      );
      return 'connected';
    } catch (error) {
      if (error instanceof SelfRelayOnlyError) {
        log('reconcileControlCohort: sibling %s is reachable only by relaying through this node; waiting for it to reconnect', sibling.peerId);
        return 'undialable';
      }
      log('reconcileControlCohort: dial of sibling %s failed (continuing): %o', sibling.peerId, error);
      return 'failed';
    }
  }

  /**
   * A sibling's control-network dial addresses for the reconcile pass, from the
   * first of three sources that yields any:
   *
   *  1. the signed, fresh, trust-gated control addresses `resolved` for it by
   *     {@link warmSiblingAddrBook} — passed in rather than re-resolved, so the
   *     pass makes one record query per sibling;
   *  2. the libp2p address book ({@link peerStoreAddrs}) — the entries `applySeed`
   *     and identify put there, until they age out;
   *  3. the sibling's retained out-of-band dial target ({@link retainedDialAddrs}).
   *     For a node that cannot listen, this is the only source for a sibling it
   *     added but has not yet connected to: the added node's row stays unsigned
   *     until it self-publishes, which needs the connection this dial opens. It is
   *     also what a relaunch that outlived the record's freshness window uses.
   *
   * Returns `[]` (never throws) when none yields an address — that sibling is
   * skipped this pass.
   *
   * The list may name transports this node cannot dial (a lent node reports TCP
   * and `/ws` addresses to a phone that dials WebSockets only). That needs no
   * filtering here: libp2p's transport manager rejects an address no transport
   * can dial before touching the network (`TransportUnavailableError`), so such
   * an address costs a log line.
   *
   * The list is NOT handed to one `dial()`. libp2p tries a multi-address dial's
   * addresses one after another under a single deadline, and sorts loopback
   * addresses last — so one or two addresses that never answer use up most of
   * the deadline before the address that works is tried. libp2p 3.3's
   * per-address `addressDialTimeout` does not prevent that: cadre sizes it for a
   * cold relayed open through two admission decisions (`optimysticDialLimits`,
   * 39 s at the default declared link).
   * {@link dialPeerAddrs} dials each address on its own time limit instead.
   */
  private async resolveControlDialAddrs(peerId: string, resolved: Multiaddr[]): Promise<Multiaddr[]> {
    if (resolved.length > 0) {
      return resolved;
    }
    const booked = await this.peerStoreAddrs(peerId);
    if (booked.length > 0) {
      return booked;
    }
    return this.retainedDialAddrs(peerId);
  }

  /**
   * A sibling's retained out-of-band dial target (see {@link bootstrapPeerStore}),
   * bound to its peer id through {@link bootstrapDialAddrs}; `[]` when it has none.
   *
   * These addresses are never merged into the libp2p address book: they are
   * unverified, and the address book takes only verified ones (see
   * `mergePeerAddrs`). Layers that dial by bare peer id use the connection this
   * dial opens, and after it drops the reconcile pass the close starts dials again.
   *
   * NOTE: an entry is consulted here only for a current sibling, so a peer revoked
   * by another owner is not dialed from it, even though the entry stays (only this
   * node's own {@link removePeer} forgets one). The cold-start branch
   * ({@link dialColdStartBootstrap}) still dials every entry while there are no
   * siblings at all; if entries for revoked peers ever cause dial churn there,
   * prune entries whose peer has a retired `CadrePeer` row during the membership
   * refresh.
   */
  private retainedDialAddrs(peerId: string): Multiaddr[] {
    const entry = this.bootstrapPeerStore?.all().get(peerId);
    return entry ? this.bootstrapDialAddrs(peerId, entry.addrs) : [];
  }

  /**
   * Cold-start fallback: the libp2p peerStore multiaddrs for `peerId` (seeded by
   * {@link SeedBootstrapService.applySeed}). Returns `[]` on a missing entry or any
   * parse/lookup failure — never throws.
   *
   * Normalized through {@link normalizeDialAddrs} for the same reason
   * {@link resolvePeerAddrs} is, and with more cause: nothing the address book
   * hands back is bound to the sibling. `@libp2p/peer-store`'s
   * `dedupeFilterAndSortAddresses` strips a trailing `/p2p/<peerId>` from every
   * address whose last component is that id, so a direct address comes back bare
   * and a relayed one comes back cut off at its `p2p-circuit` (the same stripping
   * `peer-addr-book.ts`'s `addrKey` models). An unbound address accepts whoever
   * answers at it, so each one has to be re-bound before it can be dialed.
   */
  private async peerStoreAddrs(peerId: string): Promise<Multiaddr[]> {
    if (!this.controlNode) {
      return [];
    }
    try {
      const peer = await this.controlNode.peerStore.get(peerIdFromString(peerId));
      // Re-parse through the top-level multiaddr parser so the returned type matches
      // resolvePeerAddrs (the peerStore bundles its own @multiformats/multiaddr copy).
      return this.normalizeDialAddrs(
        this.parseMultiaddrs(peer.addresses.map((a) => a.multiaddr.toString())),
        peerId
      );
    } catch (error) {
      log('reconcileControlCohort: peerStore lookup for %s failed: %o', peerId, error);
      return [];
    }
  }

  /**
   * Retain a just-applied seed's preferred peers (`SeedPeer.preferred`) as cold-start
   * bootstrap dial targets (see {@link bootstrapPeerStore}).
   *
   * Called for every seed this node accepts, on BOTH intake paths — the
   * {@link applySeed} wrapper (which may run on a throwaway service, so the
   * service itself is the wrong place to keep this) and the inbound
   * `/sereus/seed/1.0.0` handler via `onSeedApplied`.
   *
   * `preferred` is the seed's own claim about its peers, exactly as
   * `SeedBootstrapService.applySeed` uses it to choose its dial targets. That is
   * sound here for the same reason it is sound there — the whole seed is
   * signature-checked against a trust-anchored signer before this runs, and the
   * flag only *selects a dial target*; a dial grants no authority.
   *
   * The peers retained are `seedDialTargets` (addressless peers and self dropped), the same
   * ones the service dials; they are returned for the `seed:applied` payload.
   */
  private recordSeedBootstrapPeers(seed: ControlNetworkSeed): SeedDialTarget[] {
    const targets = seedDialTargets(seed, this.controlNode?.peerId.toString());
    for (const { peerId, multiaddrs } of targets) {
      this.retainDialTarget(peerId, multiaddrs, 'recordSeedBootstrapPeers');
    }
    return targets;
  }

  /**
   * Retain (or replace) one peer's out-of-band dial target in
   * {@link bootstrapPeerStore}. Shared by every writer: seed intake, {@link addDrone}
   * and {@link refreshDialHint}.
   *
   * Fire-and-log: the entry is visible synchronously by the store's contract, and
   * the promise tracks durability only. A persist failure costs restart survival,
   * never this session's dial set — the same trade
   * `SeedBootstrapService.anchorAcceptedSigner` makes — so it is logged rather than
   * failing a seed or an add that has already been accepted.
   *
   * Two peers are never retained. One with no address: there is nothing to dial.
   * And self: `addDrone` could be handed this node's own id (seed intake arrives
   * already filtered by `seedDialTargets`). Retaining self would make the cold-start
   * pass dial this node forever (the steady-state pass filters self out of its
   * sibling list for the same reason).
   */
  private retainDialTarget(peerId: string, addrs: readonly string[], caller: string): void {
    const store = this.bootstrapPeerStore;
    if (!store) {
      // Unreachable in production: start() builds the store before any network
      // bring-up, and every caller needs a started node (an uninitialized
      // SeedBootstrapService rejects a seed or an add, and the reconcile pass
      // needs a running one).
      log('%s: no bootstrap-peer store yet; not retaining %s', caller, peerId);
      return;
    }
    if (addrs.length === 0 || peerId === this.controlNode?.peerId.toString()) {
      return;
    }
    void store.record(peerId, addrs).catch((error: unknown) => {
      log('%s: persisting dial target %s failed (retained in memory): %o', caller, peerId, error);
    });
  }

  /**
   * Cold-start branch of the reconcile pass: re-dial every retained out-of-band
   * dial target (see {@link bootstrapPeerStore}) — in practice the preferred peers
   * of the seeds this node applied — while the control database still has no
   * siblings to dial.
   *
   * `SeedBootstrapService.applySeed` dials those peers exactly ONCE, best-effort.
   * When that single dial fails — peer momentarily down, relay reservation not
   * up yet, NAT traversal lost the race — the joining node has an empty
   * `CadrePeer` table and no connection, and the steady-state pass above cannot
   * help: it dials only siblings enumerated from that very table. Retrying here
   * is the only way back in.
   *
   * Unbounded: the branch is already gated by "the control database has no
   * siblings", so it stops the moment the node is actually in the party, and a node
   * that is stranded MUST keep trying — a give-up rule would turn a transient outage
   * into a permanent one. A failed dial earns the pass a redial wake on the ladder
   * {@link armReconcileWake} runs (15 s, 30 s, 60 s, then every backstop, 2 minutes
   * by default), so the steady cost is one dial per bootstrap peer per backstop (a
   * seed prefers its minter and the party's always-on machines, a few at most), each
   * failing fast against an unreachable address.
   * NOTE: the ladder is per pass, not per peer; if seeds ever carry many preferred
   * peers, add per-peer backoff here.
   *
   * Best-effort per peer, exactly like {@link dialControlSibling}: one dead
   * address never aborts the pass.
   */
  private async dialColdStartBootstrap(): Promise<ControlCohortPassOutcome> {
    const controlNode = this.controlNode;
    // Snapshot up front: the store hands back a copy, so a seed applied mid-pass
    // cannot mutate what we are iterating.
    const targets = this.bootstrapPeerStore?.all();
    if (!controlNode || !targets || targets.size === 0) {
      return { dialed: [], unconnected: false };
    }
    // Same skip rule as step 3 of the steady-state pass: no churn on live links.
    const connected = new Set(controlNode.getConnections().map((c) => c.remotePeer.toString()));
    const dialed: string[] = [];
    let unconnected = false;
    for (const [peerId, entry] of targets) {
      if (!this._running || !this.controlNode) {
        return { dialed, unconnected: false };
      }
      // NOTE: a connection this node still holds in `status: 'open'` after the remote
      // has already aborted it counts as connected here, so the cold-start retry stays
      // suppressed for that peer until the connection monitor's next ping notices the
      // abort — measured at ~9 s in `control-cohort-cold-start-retry.integration.ts`.
      // Bounded and self-healing today; it would start to matter if the connection
      // monitor's ping interval were lengthened, or if recovery ever had to meet a
      // deadline tighter than one ping interval.
      if (connected.has(peerId)) {
        continue;
      }
      if (await this.dialBootstrapPeer(peerId, entry.addrs)) {
        dialed.push(peerId);
      } else {
        unconnected = true;
      }
    }
    log('reconcileControlCohort: cold-start pass complete (bootstrap=%d, connected=%d, dialed=%d, unconnected=%s)',
      targets.size, connected.size, dialed.length, unconnected);
    return { dialed, unconnected };
  }

  /**
   * Bind a retained dial target's addresses (see {@link bootstrapPeerStore}) to
   * its peer id, so the dial authenticates the peer it is aiming at rather than
   * trusting whoever answers.
   *
   * The same {@link normalizeDialAddrs} rule the resolved and address-book paths
   * use, on the third and last source of control-dial candidates: an address that
   * already terminates in `/p2p/<id>` must carry THIS peer's id or it is dropped
   * (an entry that disagrees with itself is not a dial target); one that does not —
   * a bare listen addr, or a relay hop with the destination missing — gets the id
   * encapsulated; an unencapsulatable one is dropped rather than dialed bare.
   */
  private bootstrapDialAddrs(peerId: string, addrs: string[]): Multiaddr[] {
    return this.normalizeDialAddrs(this.parseMultiaddrs(addrs), peerId);
  }

  /**
   * Dial one peer from its retained dial target's addresses, best-effort: a cold-start bootstrap
   * peer, or a just-claimed node ({@link redialClaimedNode}), which `context` names in the logs.
   * Returns whether it connected.
   */
  private async dialBootstrapPeer(peerId: string, addrs: string[], context = 'reconcileControlCohort(cold-start)'): Promise<boolean> {
    const controlNode = this.controlNode;
    if (!controlNode) {
      return false;
    }
    const parsed = this.bootstrapDialAddrs(peerId, addrs);
    if (parsed.length === 0) {
      log('%s: no dialable address for bootstrap peer %s; skipping', context, peerId);
      return false;
    }
    try {
      log('%s: dialing bootstrap peer %s (%d addr(s))', context, peerId, parsed.length);
      await dialPeerAddrs(
        controlNode,
        peerId,
        parsed,
        this.controlDialBudget(),
        `${context} dial of bootstrap peer ${peerId}`
      );
      return true;
    } catch (error) {
      if (error instanceof SelfRelayOnlyError) {
        log('%s: bootstrap peer %s is reachable only by relaying through this node; waiting for it to reconnect', context, peerId);
      } else {
        log('%s: dial of bootstrap peer %s failed (continuing): %o', context, peerId, error);
      }
      return false;
    }
  }

  // ============================================================================
  // Write-while-alone re-replication (control-write-ensure-replicated)
  //
  // Optimystic's coordinator commits a control write WITHOUT broadcasting when the
  // block's cluster has ≤1 member. An owner that authorizes/removes a peer or
  // (re)publishes its own record while no sibling is reachable therefore writes a
  // row that exists ONLY in its local control DB — a sibling that connects later
  // never observes it (pull-on-read routes to the block's cluster, which never
  // learned of the write). reconcileControlCohort shrinks the alone window but
  // cannot close it (a write in the instant before any sibling identifies is still
  // local-only). The remedy: detect "wrote while alone" (no identified sibling the
  // cohort would admit: committedAlone), queue the affected row, and RE-ISSUE the write
  // once one is reachable, as an idempotent monotonic update that now broadcasts.
  // See docs/cadre/control-convergence.md ("Writes made while alone").
  // ============================================================================

  /**
   * Whether a control write happening now would commit local-only: no sibling is reachable
   * ({@link hasReachableControlSibling}, the public form, so the two cannot drift). A relay, a
   * bootstrap node or a peer that has not identified yet holds a connection without being in the
   * write's cohort, so a write made with only those connected is queued too. One made alone at
   * the revision the cohort reached meanwhile is a fork no later consult sees, because a consult
   * compares revision numbers only; the re-issue on the growth edge is what conflicts with the
   * cohort's copy and pulls it in.
   *
   * Still a proxy for the precise signal (the block's own cohort): a reachable sibling outside
   * this block's cohort leaves the write local-only, caught by the cohort's pull-on-read. On the
   * control network every block's cohort is the whole party, so that gap is a party larger than
   * `CONTROL_REPLICATION_BREADTH`. Re-issuing a replicated row is harmless (an idempotent
   * monotonic bump).
   */
  private committedAlone(): boolean {
    return !this.hasReachableControlSibling();
  }

  /**
   * Record (or clear) a just-committed owner membership write in the
   * write-while-alone re-replication queue. If the control node had no connections
   * at commit, the Optimystic write was local-only and must be re-issued once the
   * cohort grows; otherwise the write replicated and any stale queue entry for this
   * subject is dropped.
   *
   * A `remove` never queues here — a delete's re-replicable half is its
   * `Revocation` tombstone, which the committed-delete seam routes into
   * {@link pendingRevocations} ({@link noteGuardedDelete}). The `remove` arm only
   * drops any queued authorize for the subject (the row is gone; re-issuing the
   * insert would resurrect it) and, when the commit was alone, logs the
   * security-relevant window loudly.
   */
  private noteControlWrite(peerId: string, kind: 'authorize' | 'remove'): void {
    if (kind === 'remove') {
      this.pendingPeerWrites.delete(peerId);
      if (this.committedAlone()) {
        log('removePeer(%s) committed while ALONE (0 control connections): the deletion is ' +
          'local-only, so a revoked peer may persist in the cohort until the queued ' +
          'Revocation tombstone is re-issued on cohort growth (drainPendingRevocations).', peerId);
      }
      return;
    }
    if (!this.committedAlone()) {
      this.pendingPeerWrites.delete(peerId);
      return;
    }
    this.pendingPeerWrites.set(peerId, 'authorize');
    log('authorizePeer(%s) committed while alone (0 control connections); queued for ' +
      're-replication on cohort growth', peerId);
  }

  /**
   * Committed-delete seam handler ({@link GuardedDeleteListener}, wired in
   * {@link start}): a guarded-table delete and its `Revocation` tombstone
   * committed. If the node was alone the tombstone is local-only — queue it for
   * an owner-signed re-issue on cohort growth; otherwise it broadcast, so drop
   * any stale queue entry for the stamp. Synchronous by contract — bookkeeping
   * only, never throws into the delete path.
   */
  private noteGuardedDelete(revocation: RevokedRowRef): void {
    if (!this.committedAlone()) {
      this.pendingRevocations.delete(revocation.stampId);
      return;
    }
    this.pendingRevocations.set(revocation.stampId, revocation);
    log('%s tombstone for %s committed while alone (0 control connections); Revocation tombstone ' +
      '(stamp %s) queued for re-issue on cohort growth', revocation.tableName, revocation.rowKey, revocation.stampId);
  }

  /**
   * Drain the write-while-alone re-replication queue: re-issue the writes that
   * committed local-only now that the cohort can broadcast them. Public so the
   * growth trigger ({@link updateControlSiblingReachability}) and tests can drive
   * it; concurrent calls collapse into one in-flight drain
   * ({@link drainControlReplicationInFlight}) so two growth signals never
   * double-issue. Best-effort throughout — a per-row failure leaves that entry
   * queued for the next growth rather than aborting the drain.
   */
  async drainPendingControlReplication(reason: string): Promise<void> {
    if (this.drainControlReplicationInFlight) {
      return this.drainControlReplicationInFlight;
    }
    const op = this.runDrainControlReplication(reason);
    this.drainControlReplicationInFlight = op;
    try {
      await op;
    } finally {
      this.drainControlReplicationInFlight = null;
    }
  }

  /** Body of {@link drainPendingControlReplication}; serialised by its single-flight guard. */
  private async runDrainControlReplication(reason: string): Promise<void> {
    // Shutdown / not-yet-started guard (mirrors runReconcileControlCohort).
    if (!this._running || !this.controlNode || !this.controlDatabase) {
      return;
    }
    const firstGrowth = !this.reconstructedLocalOnlyWrites;
    log('Draining control re-replication (reason=%s, firstGrowth=%s, pendingPeers=%d, pendingRevocations=%d, self=%s, deviceToken=%s)',
      reason, firstGrowth, this.pendingPeerWrites.size, this.pendingRevocations.size,
      this.pendingSelfPeerWrite, this.pendingSelfDeviceWrite);

    // 1. Revocation tombstones FIRST: a removal that never reached the cohort
    //    leaves a revoked peer live elsewhere, which outranks every re-touch
    //    below. Ordering is not cosmetic — every `CadrePeer` write here (self row
    //    included) can burn tens of seconds in upstream retry livelock after a
    //    collection fork, while the tombstone lives in a different collection
    //    that is merely behind, not forked. No membership-gate refresh around
    //    this step: a re-issue only bumps `ReissuedAt` — LOCAL membership
    //    visibility changed at delete time (deleteCadrePeer already notified),
    //    and receiving-node staleness is the pre-existing pull-on-read /
    //    periodic-refresh property.
    await this.drainPendingRevocations();

    // 2. Self rows. A self write made while alone is always re-touched: the re-touch
    //    is what carries it to the cohort. Otherwise the first growth re-touches a row
    //    a prior process may have committed local-only, and a background publish deferred
    //    while alone is made now, each unless the row already holds a current record this
    //    process signed (a redeemed invitation's admission). Both flags are taken before
    //    the publish, so one set again while it runs (the write committed alone after all,
    //    a heartbeat deferred meanwhile) waits for the next growth.
    //    registerSelf is idempotent + single-flight, so this never races a
    //    duplicate publish with the heartbeat republish.
    const retouchSelf = this.pendingSelfPeerWrite;
    const publishDeferred = this.selfPeerPublishDeferred;
    this.pendingSelfPeerWrite = false;
    this.selfPeerPublishDeferred = false;
    if (firstGrowth || retouchSelf || publishDeferred) {
      const publish = retouchSelf ? this.registerSelf() : this.publishSelfRecordUnlessCurrent();
      await publish.catch((error) => log('drain: registerSelf failed: %o', error));
    }
    if (firstGrowth || this.pendingSelfDeviceWrite) {
      await this.retouchSelfDeviceToken();
      this.pendingSelfDeviceWrite = false;
    }
    //    This machine's `StrandPeer` rows deferred while alone or refused: each strand's
    //    launch made its publish, so only what that publish could not write is here.
    await this.publishDeferredStrandPeers();
    //    A party key rotation whose control swap was deferred while alone, or whose pending
    //    row this node could not act on before: re-driven for every closed strand running here.
    await this.driveTrackedPendingRotations('cohort growth');

    // 3. First growth: an owner reconstructs membership rows it may have
    //    authored that never replicated (covers writes from before this process
    //    started). Rows already tracked in the in-memory queue are handled by
    //    step 4 — skipped here to avoid a double re-touch.
    if (firstGrowth) {
      this.reconstructedLocalOnlyWrites = true;
      await this.reconstructAuthoredMembership();
    }

    // 4. In-session pending owner authorize writes.
    await this.drainPendingPeerWrites();

    // 5. Pending joins this process wrote while alone (their tombstones went out in step 1),
    //    then the background attempts it deferred while alone.
    await this.pendingJoinRunner?.reissueWritesMadeAlone();
    this.pendingJoinRunner?.resumeDeferredWrites();
  }

  /**
   * Re-touch this node's own `DeviceToken` row (re-sign + bump `UpdatedAt` via
   * {@link registerDeviceToken}) so a self device-token that committed local-only
   * re-broadcasts on cohort growth. No-op when no row exists (nothing to
   * re-replicate) or the stored platform is unknown. Best-effort — never throws to
   * the drain.
   */
  private async retouchSelfDeviceToken(): Promise<void> {
    if (!this._running || !this.controlNode || !this.controlDatabase) {
      return;
    }
    const peerId = this.controlNode.peerId.toString();
    try {
      const existing = await this.controlDatabase.queryDeviceToken(peerId);
      if (!existing || !isPushPlatform(existing.platform)) {
        return;
      }
      await this.registerDeviceToken(existing.platform, existing.token);
    } catch (error) {
      log('drain: retouch self DeviceToken failed: %o', error);
    }
  }

  /**
   * Re-issue `Revocation` tombstones so a removal that committed while alone
   * still reaches the cohort. Two regimes, one method:
   *
   * - **First successful pass per process** ({@link reissuedHeldRevocations}
   *   false): sweep EVERY locally-held tombstone from `queryRevocations()` — the
   *   only cover for a removal made before this process started, since the
   *   in-memory queue does not survive a restart. Queued stamps are part of that
   *   same batch (exactly once — one transaction, no double bump).
   * - **Later passes**: only the tombstones queued in-session by
   *   {@link noteGuardedDelete}.
   *
   * Owner-gated: a node with no owner key cannot sign a re-issue, so stray queue
   * entries are dropped (mirrors {@link drainPendingPeerWrites}). Best-effort — a
   * failure is logged and leaves the queue (and the sweep flag) untouched for the
   * next growth edge. A successful `reissueRevocations` exec is NOT proof of
   * broadcast (the connection that fired the growth edge may not be in the
   * affected block's cluster — see
   * tickets/backlog/control-rereplication-broadcast-confirmation); the drain
   * inherits that known gap, and a full disconnect→reconnect (or the next
   * process's sweep) re-covers it.
   *
   * NOTE: the sweep is O(all tombstones ever) row-updates — plus one owner
   * signature each — in one transaction, once per lifetime. `Revocation` is
   * append-only and unbounded growth is declared acceptable for a cadre-sized
   * party. If the tombstone table ever gets large, bound the sweep (e.g. persist
   * a node-local high-water mark of what has been re-issued while connected)
   * instead of re-touching everything; note the `Math.max(...)` spread below also
   * caps out around 10^5 rows (V8 argument limit) before the size becomes merely
   * a latency problem.
   */
  private async drainPendingRevocations(): Promise<void> {
    const sweep = !this.reissuedHeldRevocations;
    // A removed machine is no longer a member, whatever owner key it holds: the others hang up
    // on it and refuse its control streams, so a re-issue it signs reaches no one.
    // reconstructAuthoredMembership and drainPendingPeerWrites stop on the same test.
    if (this.removal !== null || (!sweep && this.pendingRevocations.size === 0)) {
      return;
    }
    if (!this._running || !this.controlNode || !this.controlDatabase) {
      return;
    }
    if (!this.seedBootstrapService?.canAuthorize()) {
      // A non-owner node cannot sign a re-issue; drop any stray entries.
      this.pendingRevocations.clear();
      return;
    }
    try {
      const held = await this.controlDatabase.queryRevocations();
      const rows = sweep ? held : held.filter((r) => this.pendingRevocations.has(r.stampId));
      if (rows.length > 0) {
        const reissuedAt = Math.max(Date.now(), Math.max(...rows.map((r) => r.reissuedAt)) + 1);
        await this.seedBootstrapService.reissueRevocations(rows, reissuedAt);
        log('drain: re-issued %d revocation tombstone(s)%s', rows.length, sweep ? ' (first-growth sweep)' : '');
      }
      this.reissuedHeldRevocations = true;
      // Per-stamp clear (not clear()) so an entry queued concurrently mid-drain
      // survives for the next growth edge.
      for (const row of rows) {
        this.pendingRevocations.delete(row.stampId);
      }
    } catch (error) {
      // NOTE: a machine whose owner key was removed (`removeOwner`; the machine stays a member,
      // so this is not a removal it reports) keeps running these drains, and every attempt
      // fails the schema's live-owner clause and lands here on each growth edge. Noise, not
      // harm; if it shows up, gate the drains on this node's key being a live owner.
      log('drain: revocation re-issue failed; leaving queued for next growth: %o', error);
    }
  }

  /**
   * One-shot, first-cohort-growth reconstruction of the write-while-alone queue for
   * an OWNER node: re-touch every membership row that may be an unreplicated
   * owner insert. A row is a candidate iff it is not self (handled by
   * {@link registerSelf}), is not already tracked in the in-memory queue (handled by
   * {@link drainPendingPeerWrites}), and carries no self-`Sig` yet (an
   * owner-authored row the peer has not self-published — the only kind safe to
   * bump without invalidating a self-signature). O(rows) on the small control
   * tables; safe to over-apply (a monotonic owner bump on an already-replicated
   * row is a no-op-equivalent).
   *
   * A node with no owner private key skips this entirely — it cannot re-sign
   * rows for other peers, and rows it merely holds are not its to re-issue.
   * DELETEs are not reconstructed here — the `Revocation` tombstone sweep in
   * {@link drainPendingRevocations} covers them (a removed row leaves no
   * `CadrePeer` trace, but its tombstone is re-issuable).
   */
  private async reconstructAuthoredMembership(): Promise<void> {
    if (!this.controlDatabase || !this.controlNode || this.removal !== null) {
      return;
    }
    if (!this.seedBootstrapService?.canAuthorize()) {
      return;
    }
    const selfPeerId = this.controlNode.peerId.toString();
    const members = await this.controlDatabase.queryCadrePeers();
    // One gate refresh for the whole sweep: every re-touch is a notifying
    // `CadrePeer` write, and these rows are already in the local snapshot (they
    // committed here, just local-only), so per-row refreshes would be O(rows)
    // membership reads for a snapshot that does not change.
    const touched = await this.deferMembershipGateRefresh(
      'drain-reconstruct',
      () => this.reissueAuthoredMembershipRows(selfPeerId, members)
    );
    if (touched > 0) {
      log('drain: reconstructed %d owner-authored membership row(s) on first cohort growth', touched);
    }
  }

  /**
   * Body of {@link reconstructAuthoredMembership}'s sweep: re-issue each candidate
   * owner-authored row, returning how many were re-touched. A row the sweep already holds as
   * self-published is skipped without a call; the re-touch itself decides again over the row
   * it reads under the lock, so a row that vanished or was self-published since the sweep's
   * read is reported, not written. A per-row failure is logged and skipped; a teardown
   * mid-sweep stops it.
   */
  private async reissueAuthoredMembershipRows(selfPeerId: string, members: CadrePeerRow[]): Promise<number> {
    let touched = 0;
    for (const member of members) {
      if (!this._running || !this.controlNode || !this.controlDatabase) {
        return touched;
      }
      // Self, queued for the drain (step 4 re-touches it once), or peer-owned (self-Sig
      // present) → not this sweep's to bump.
      if (member.peerId === selfPeerId || this.pendingPeerWrites.has(member.peerId) || member.sig) {
        continue;
      }
      try {
        if (await this.reissuePeerAuthorize(member.peerId) === 'retouched') {
          touched++;
        }
      } catch (error) {
        log('drain: reconstruction re-touch of %s failed (continuing): %o', member.peerId, error);
      }
    }
    return touched;
  }

  /**
   * Drain the in-session write-while-alone queue: re-issue each pending owner
   * authorize as an idempotent monotonic owner UPDATE
   * ({@link reissuePeerAuthorize}) now that the cohort can broadcast it.
   * Sequential (no fan-out) to avoid a thundering re-touch; an entry is cleared
   * only on success, so a failure (or a still-alone re-commit) leaves it queued
   * for the next growth. An entry is skipped (and cleared) if the row vanished
   * (raced a delete) or now carries a self-`Sig` (the peer self-published and owns
   * its republish). Removals are drained by {@link drainPendingRevocations}, not
   * here.
   */
  private async drainPendingPeerWrites(): Promise<void> {
    if (this.pendingPeerWrites.size === 0 || this.removal !== null) {
      return;
    }
    if (!this.seedBootstrapService?.canAuthorize()) {
      // A non-owner node cannot have authored these writes; drop any stray entries.
      this.pendingPeerWrites.clear();
      return;
    }
    // One gate refresh for the whole drain, not one per entry: these re-issues
    // replay writes this node already applied locally (and already refreshed
    // for), so the snapshot only has to be correct once the drain settles.
    await this.deferMembershipGateRefresh('drain-reissue', () => this.reissuePendingPeerWrites());
  }

  /**
   * Body of {@link drainPendingPeerWrites}' loop. An entry is cleared on every outcome the
   * re-touch reports — re-touched, or nothing left to re-issue because the row was removed
   * since or the peer self-published; the re-touch decides which over the row it reads under
   * the lock. A failure is logged and the entry stays queued for the next cohort growth.
   */
  private async reissuePendingPeerWrites(): Promise<void> {
    for (const peerId of [...this.pendingPeerWrites.keys()]) {
      if (!this._running || !this.controlNode || !this.controlDatabase || !this.seedBootstrapService) {
        return;
      }
      try {
        const outcome = await this.reissuePeerAuthorize(peerId);
        log('drain: re-issue of %s (authorize): %s', peerId, outcome);
        this.pendingPeerWrites.delete(peerId);
      } catch (error) {
        log('drain: re-issue of %s (authorize) failed; leaving queued for next growth: %o', peerId, error);
      }
    }
  }

  /**
   * Re-issue an owner membership row as a monotonic owner UPDATE: bump
   * `UpdatedAt` strictly above the stored value (and the wall clock) and re-sign via
   * the owner branch of `CadrePeer.AuthorizedUpdate`. The row already exists
   * locally (it committed there, just local-only), so this is an UPDATE, not the
   * original INSERT. The bump, and whether the row is still the owner's to re-issue, are
   * decided over the row as read inside the write ({@link SeedBootstrapService.reauthorizePeer}'s
   * re-broadcast mode).
   */
  private async reissuePeerAuthorize(peerId: string): Promise<CadrePeerRetouchOutcome> {
    if (!this.seedBootstrapService) {
      throw new Error('Seed bootstrap service not initialized. Call initializeSeedBootstrap() first.');
    }
    return await this.seedBootstrapService.reauthorizePeer(peerId, 'rebroadcast');
  }

  /**
   * Tell the holdings prober which of the party's machines are online, and the records of extensions
   * and of added machines that this may have changed, then re-evaluate {@link hasReachableControlSibling} and act on its
   * edges: on false→true, drain the write-while-alone re-replication queue (single-flight;
   * best-effort, a drain failure is logged, not thrown); on true→false, re-arm, so the next
   * reachable sibling drains again.
   * Called when a peer identifies, when a connection closes, and after every membership refresh,
   * where a sibling that connected before this node authorized it (the production join order)
   * becomes reachable. A device counted in for its admission ({@link admittingDevices}) is not
   * a trigger: the admission's own writes are in flight, and its row landing refreshes
   * membership.
   */
  private updateControlSiblingReachability(): void {
    if (!this._running || !this.controlNode) {
      return;
    }
    this.blockHoldingsProber?.machinesOnline(
      [...this.identifiedControlPeers].filter((peerId) => this.authorizedControlPeers.has(peerId)));
    this.extensionWrites?.machinesChanged();
    this.machineAdditions?.machinesChanged();
    this.extensionHost?.notifySiblingsChanged();
    const reachable = this.hasReachableControlSibling();
    if (reachable === this.controlSiblingReachable) {
      return;
    }
    this.controlSiblingReachable = reachable;
    // Both directions, before the early return below: the extension queues' gate answers on this
    // predicate, so a transaction held while this node was alone drains on the rise, and one
    // about to be sent re-checks on the fall rather than committing into a fork.
    this.extensions?.notifyCohortChanged();
    if (!reachable) {
      return;
    }
    // A FIRST open of an extension on this machine is refused while it can reach none of the
    // party's others, so a package idle on that refusal is retried from here rather than waiting
    // out the host's backstop.
    this.extensionHost?.notifyChanged('a control sibling is reachable');
    log('Control cohort grew (a sibling is reachable); draining write-while-alone re-replication queue');
    void this.drainPendingControlReplication('sibling-reachable')
      .catch((error) => log('Control re-replication drain (sibling-reachable) failed: %o', error));
  }

  /**
   * A connected peer identified as serving the control database: count it
   * ({@link identifiedControlPeers}), re-evaluate the growth edge, and run the sibling-open
   * reactions, once per connected period. libp2p re-emits `peer:identify` on every
   * identify-push from a connected peer, and those repeats start nothing.
   */
  private onControlPeerIdentified(peerId: PeerId): void {
    const id = peerId.toString();
    // An identify that reports after its connection closed counts nobody.
    if (this.identifiedControlPeers.has(id) || !this.controlNode || this.controlNode.getConnections(peerId).length === 0) {
      return;
    }
    this.identifiedControlPeers.add(id);
    this.updateControlSiblingReachability();
    this.invitationActions?.machineOnline(id);
    this.onControlSiblingConnectionChange(id, 'open');
  }

  /**
   * A control connection closed: `remotePeer` stops counting once it has none left, and the
   * growth edge re-arms if no reachable sibling remains. The sibling-close reaction runs on every
   * close. libp2p's connection manager drops the closed connection from `getConnections` before
   * this listener runs: libp2p dispatches each event on its internal bus, where the connection
   * manager listens, before re-dispatching it to the node's own listeners.
   */
  private onControlConnectionClosed(remotePeer: PeerId): void {
    const id = remotePeer.toString();
    if (!this.controlNode || this.controlNode.getConnections(remotePeer).length === 0) {
      this.identifiedControlPeers.delete(id);
    }
    this.updateControlSiblingReachability();
    this.onControlSiblingConnectionChange(id, 'close');
  }

  /**
   * Count the peers that identified before {@link wireControlConnectionListeners} ran, whose
   * `peer:identify` has already fired, from their peer-store records. Updates the growth edge
   * but runs no sibling-open reaction, as a connection that predates the listeners never did. A
   * peer not yet in the peer store is still identifying, and its own event counts it.
   */
  private async noteIdentifiedControlPeers(): Promise<void> {
    const node = this.controlNode;
    if (!node) {
      return;
    }
    const connected = new Map<string, PeerId>();
    for (const connection of node.getConnections()) {
      connected.set(connection.remotePeer.toString(), connection.remotePeer);
    }
    const partyId = this.config.controlNetwork.partyId;
    await Promise.all([...connected.values()].map(async (peerId) => {
      try {
        const { protocols } = await node.peerStore.get(peerId);
        // Still wired to this node: a stop while the read was out cleared the set.
        const wired = this.controlPeerIdentifyHandler !== null && this.controlNode === node;
        if (wired && servesControlDatabase(partyId, protocols) && node.getConnections(peerId).length > 0) {
          this.identifiedControlPeers.add(peerId.toString());
        }
      } catch (error) {
        if ((error as Error).name !== 'NotFoundError') {
          log('Peer store read for connected control peer %s failed — left to its identify: %o', peerId.toString(), error);
        }
      }
    }));
    this.updateControlSiblingReachability();
  }

  /**
   * An AUTHORIZED sibling became reachable (its identify, once per connected period:
   * {@link onControlPeerIdentified}) or one of its connections closed: start a reconcile
   * pass. On open the pass asks the new sibling for strand addresses and re-arms the
   * delegate grants; on close it re-dials. First, on open, drop the membership rows
   * views: a machine that was offline while a sibling committed learns of the commit
   * only when it next reads the block from storage, and dropping the views makes the
   * pass's reads do that now rather than after the views' maximum age. Those reads can
   * fall inside the read-repair window, so the open also arms a second drop past it
   * ({@link armMembershipViewReload}). Any other
   * peer — a relay, a bootstrap node, another party's machine — starts nothing.
   *
   * On identify rather than `connection:open` because, until the sibling identifies,
   * Optimystic's cohort for every control block is this node alone: a pass started at the
   * open writes (the first self-record publish) and reads on a cohort of one.
   */
  private onControlSiblingConnectionChange(remotePeer: string, change: 'open' | 'close'): void {
    if (!this.authorizedControlPeers.has(remotePeer)) {
      return;
    }
    if (change === 'open') {
      // NOTE: a machine removed from the cadre that has not learned of it keeps redialing
      // its siblings, each of which admits it provisionally and hangs up at the deadline
      // (28.5 s at the default link), and every such open drops the views here and once
      // more past the read-repair window: two storage reloads, with their cohort consults
      // refused, per cycle until it learns. If a removed machine's churn ever shows up,
      // skip both drops for a peer whose previous connection the remote closed inside the
      // provisional deadline.
      this.controlDatabase?.invalidateMembershipViews();
      this.armMembershipViewReload();
    }
    // NOTE: a close starts a pass at once, and a sibling in its bring-up quiet period lets the
    // dial resolve and then drops the connection (`createMembershipConnectionGater`'s deny
    // timing), so a restarting sibling costs one dial-connect-close pass after another for its
    // whole bring-up (5-6 passes in ~200 ms against a claimed node restarting locally). If a
    // slow device's bring-up ever makes that churn show up, delay the pass a close starts when
    // the previous connection to that sibling lived only a few milliseconds.
    log('Control connection to sibling %s %s; reconcile pass triggered', remotePeer, change);
    this.controlReconcileRuns?.trigger(0);
  }

  /**
   * Drop the membership views again {@link MEMBERSHIP_VIEW_RECONNECT_RELOAD_MS} after a
   * sibling connects, and start a pass whose reads reload them. This node's reads before
   * the connection stamped Optimystic's read-repair window on the control blocks, so the
   * reload the open itself starts is served from the local copy with no cohort consult,
   * and the view would keep rows that predate the sibling's commits until its maximum age.
   * The reload past the window starts the consults; one that brings a newer revision
   * raises the table change that drops the view and refreshes the gate. Re-armed by every
   * open, so it runs one window after the latest.
   *
   * NOTE: a consult Optimystic defers (16 already in flight) starts nothing and leaves the block
   * unstamped, so the view keeps its rows until the first read past its maximum age, which on an
   * idle node is the reconcile backstop. If `cluster-tx:read-repair-deferred` lines show at a
   * reconnect, re-arm this reload once more instead of waiting for the backstop.
   */
  private armMembershipViewReload(): void {
    if (this.membershipViewReloadTimer) {
      clearTimeout(this.membershipViewReloadTimer);
    }
    this.membershipViewReloadTimer = setTimeout(() => {
      this.membershipViewReloadTimer = null;
      log('Read-repair window passed since a sibling connected; reloading the membership views');
      this.controlDatabase?.invalidateMembershipViews();
      this.controlReconcileRuns?.trigger(0);
    }, MEMBERSHIP_VIEW_RECONNECT_RELOAD_MS);
    // Node-only: don't keep the event loop alive solely for this timer.
    (this.membershipViewReloadTimer as { unref?: () => void } | null)?.unref?.();
  }

  /**
   * Wire the control-connection listeners, which keep {@link identifiedControlPeers}: the
   * growth edge that drives write-while-alone re-replication, and the sibling reconcile
   * trigger ({@link onControlSiblingConnectionChange}). Wired in {@link start} (not the
   * delayed refresh path) so no early identify is missed, and reads back the peers that
   * identified before it ran ({@link noteIdentifiedControlPeers}); torn down in
   * {@link stopRecordRefresh}. Idempotent.
   */
  private wireControlConnectionListeners(): void {
    if (!this.controlNode || this.controlPeerIdentifyHandler) {
      return;
    }
    const partyId = this.config.controlNetwork.partyId;
    this.controlPeerIdentifyHandler = (event) => {
      if (servesControlDatabase(partyId, event.detail.protocols)) {
        this.onControlPeerIdentified(event.detail.peerId);
      }
    };
    this.controlConnectionCloseHandler = (event) => this.onControlConnectionClosed(event.detail.remotePeer);
    this.controlNode.addEventListener('peer:identify', this.controlPeerIdentifyHandler);
    this.controlNode.addEventListener('connection:close', this.controlConnectionCloseHandler);
    void this.noteIdentifiedControlPeers();
  }

  // ============================================================================
  // Device-token registry (control-network push-token publish + resolve)
  //
  // The control network is the only network a hibernating peer keeps connected,
  // so it is where a mobile peer self-publishes its FCM/APNs push token and where
  // a server peer resolves it to deliver a push-wake to a suspended app. The write
  // + gate paths mirror registerSelf / resolvePeerAddrs (see DeviceToken in
  // control-schema.ts and device-token.ts).
  // ============================================================================

  /**
   * Publish (or refresh) this node's own self-signed `DeviceToken` row so a server
   * peer can resolve its FCM/APNs push token from its PeerId alone. Mirrors
   * {@link registerSelf}:
   *
   * - If the row already exists: a self-signed UPDATE bumping `UpdatedAt` (works
   *   for any member — the `AuthorizedUpdate` self-branch verifies the new `Sig`
   *   against the bound `CadrePeer.PublicKey`). Platform/Token may change here
   *   (rotation / platform switch / reinstall are all normal self-updates).
   * - If not, and the node holds an owner service: an owner-signed INSERT
   *   that also carries the self-signature.
   * - Otherwise: throws. Like `CadrePeer`, the first `DeviceToken` row requires an
   *   owner signature; a non-owner peer (e.g. a phone) must have its row
   *   seeded by an owner — typically the server it enrolled with — before it
   *   can self-refresh. (Establishing that phone→server registration handshake is
   *   the downstream "RN registration" ticket; this node only owns the cadre-core
   *   write path.)
   *
   * `UpdatedAt` strictly increases on every publish (even a same-millisecond
   * re-publish), so a replayed older record is rejected by the schema.
   *
   * @param platform - `'fcm'` (Android/Firebase) or `'apns'` (Apple).
   * @param token - the opaque platform device/registration token.
   * @throws if the node is not started, exposes no self-signing key, or has no
   *   existing row and no owner service to self-insert.
   */
  async registerDeviceToken(platform: PushPlatform, token: string): Promise<void> {
    if (!this._running || !this.controlNode || !this.controlDatabase) {
      throw new Error('CadreNode must be started before registering a device token');
    }
    const signingKey = this.getSelfSigningKey();
    if (!signingKey) {
      throw new Error(
        'Cannot register device token: no self-signing key available ' +
        '(node identity unavailable or not matching the node PeerId).'
      );
    }

    const peerId = this.controlNode.peerId.toString();
    const existing = await this.controlDatabase.queryDeviceToken(peerId);
    // Strictly increase UpdatedAt even on a same-millisecond re-publish (rotation).
    const updatedAt = Math.max(Date.now(), (existing?.updatedAt ?? 0) + 1);
    const record = signDeviceTokenRecord(
      this.partyId,
      { peerId, platform, token, updatedAt },
      signingKey.privateKeyB64
    );

    if (existing) {
      await this.controlDatabase.updateSelfDeviceToken(record);
      if (this.committedAlone()) this.pendingSelfDeviceWrite = true;
      log('registerDeviceToken: refreshed own DeviceToken (platform=%s, updatedAt=%d)', platform, updatedAt);
      return;
    }
    if (this.seedBootstrapService) {
      // NOTE: the `CadrePeer` twin of this read-then-insert needed race recovery because an
      // owner `authorizePeer` can seat a peer's row for it. Nothing seats a `DeviceToken`
      // row on a peer's behalf, and this insert has no in-lock existence check, so a lost
      // race would THROW rather than silently drop the record. If an owner-driven
      // device-token seeding path is ever added, or two first-publishes can run
      // concurrently (this method has no single-flight guard, unlike `registerSelf`),
      // revisit — see `publishSelfRecord`'s fall-through.
      await this.seedBootstrapService.insertSelfDeviceToken(record);
      if (this.committedAlone()) this.pendingSelfDeviceWrite = true;
      log('registerDeviceToken: inserted own DeviceToken (owner-signed, platform=%s, updatedAt=%d)', platform, updatedAt);
      return;
    }
    throw new Error(
      `Cannot register device token for ${peerId}: no existing row to self-update and no ` +
      'owner service to self-insert. An owner must seed this peer\'s DeviceToken ' +
      'row first (mirrors CadrePeer enrollment).'
    );
  }

  /**
   * Resolve a cadre peer's FCM/APNs push token from only its PeerId — the input a
   * server's push-wake fan-out consumes to deliver a platform push to a suspended
   * app. Applies the same gating shape as {@link resolvePeerAddrs}, returning
   * `null` (never throwing) on any failure:
   *
   *   1. membership — the peer has a `CadrePeer` row with a `PublicKey`,
   *   2. `publicKey <-> peerId` binding — the stored key's libp2p identity is the
   *      requested peerId,
   *   3. a `DeviceToken` row exists with a known {@link PushPlatform},
   *   4. the row's `StampId` is NOT retired in `CadreControl.Revocation` — the
   *      read-side half of the clear (see below),
   *   5. self-signature verifies against the bound `CadrePeer.PublicKey`,
   *   6. freshness — `updatedAt` is positive and within `opts.maxAgeMs` (default:
   *      no ceiling, since a push token is valid until it rotates).
   *
   * A peer that is not a current member, or whose token has no backing `CadrePeer`
   * record, resolves to `null` — a server must not attempt to push to a non-cadre
   * peer.
   */
  async resolveDeviceToken(peerId: string, opts: ResolveDeviceTokenOpts = {}): Promise<DeviceTokenRecord | null> {
    if (!this.controlDatabase) {
      throw new Error('CadreNode must be started before resolving a device token');
    }

    // Membership + publicKey<->peerId binding: read the peer's CadrePeer row and
    // confirm the stored key is the one embedded in the requested Ed25519 peer id.
    const peerRecord = await this.controlDatabase.queryPeerRecord(peerId);
    if (!peerRecord || !peerRecord.publicKey) {
      log('resolveDeviceToken: no CadrePeer/PublicKey for %s', peerId);
      return null;
    }
    if (ed25519PublicKeyB64FromPeerId(peerId) !== peerRecord.publicKey) {
      log('resolveDeviceToken: publicKey does not match peerId for %s', peerId);
      return null;
    }

    const record = await this.controlDatabase.queryDeviceToken(peerId);
    if (!record) {
      log('resolveDeviceToken: no device token for %s', peerId);
      return null;
    }
    if (!isPushPlatform(record.platform)) {
      log('resolveDeviceToken: unknown platform %s for %s', record.platform, peerId);
      return null;
    }

    // Retired stamp: the read-side mitigation for the write-time race, mirroring what
    // listAuthorizedMembers does for CadrePeer. Clearing a token retires its StampId
    // into Revocation, but the schema's NotRevoked CHECK only sees LOCALLY visible
    // tombstones — a node that converged on a replayed insert before the tombstone can
    // hold both rows, so the reader must drop the resurrected one.
    //
    // NOTE: the freshness ceiling below defaults to INFINITE by design (a suspended
    // phone must stay push-reachable long after it published), so unlike a peer address
    // record a stale token never ages out. Stamp retirement is the ONLY thing that
    // retires a cleared token — do not weaken this check on the assumption that
    // staleness will eventually cover it.
    const revokedStamps = await this.controlDatabase.queryRevokedStamps('DeviceToken');
    if (revokedStamps.has(record.stampId)) {
      log('resolveDeviceToken: StampId for %s is retired (cleared token, resurrected row)', peerId);
      return null;
    }

    // Self-signature over (peerId, platform, token, updatedAt), verified against the
    // CadrePeer.PublicKey bound to this peerId.
    if (!verifyDeviceTokenSignature(this.partyId, record, peerRecord.publicKey)) {
      log('resolveDeviceToken: signature verification failed for %s', peerId);
      return null;
    }

    // Freshness: a positive stamp, optionally bounded. No ceiling by default — a
    // suspended phone's token must stay resolvable for push-wake long after publish.
    const maxAgeMs = opts.maxAgeMs ?? Number.POSITIVE_INFINITY;
    if (!isPeerRecordFresh(record.updatedAt, maxAgeMs, Date.now())) {
      log('resolveDeviceToken: record for %s is stale (updatedAt=%d, maxAgeMs=%d)', peerId, record.updatedAt, maxAgeMs);
      return null;
    }

    return record;
  }

  /**
   * Delete this node's own `DeviceToken` row (logout / token invalidation). No-op
   * when no row exists. Like {@link registerDeviceToken}'s first insert, the delete
   * is gated on an owner signature (`DeviceToken.AuthorizedInsert` covers insert
   * AND delete), so it requires this node's owner service; a non-owner peer
   * must route the clear through its owner (downstream RN registration path).
   *
   * @throws if the node is not started, or a row exists but no owner service is
   *   available to sign the delete.
   */
  async clearDeviceToken(): Promise<void> {
    if (!this._running || !this.controlNode || !this.controlDatabase) {
      throw new Error('CadreNode must be started before clearing a device token');
    }
    const peerId = this.controlNode.peerId.toString();
    const existing = await this.controlDatabase.queryDeviceToken(peerId);
    if (!existing) {
      log('clearDeviceToken: no DeviceToken row for %s; no-op', peerId);
      return;
    }
    if (!this.seedBootstrapService) {
      throw new Error(
        `Cannot clear device token for ${peerId}: delete requires an owner signature ` +
        'and no owner service is initialized.'
      );
    }
    await this.seedBootstrapService.deleteDeviceToken(peerId);
    log('clearDeviceToken: deleted DeviceToken for %s', peerId);
  }

  /**
   * Expire ANOTHER peer's stale `DeviceToken` after a platform reported it
   * unregistered during a push-wake fan-out. Unlike {@link clearDeviceToken}
   * (self-only — it hardcodes the local peerId), this takes an arbitrary peerId.
   *
   * - When this node holds an owner seed service, it deletes the row
   *   (`deleteDeviceToken` is owner-gated and accepts any peerId), so the peer
   *   is not retried until it re-registers.
   * - When this node is NOT an owner it cannot delete the row, so it only logs
   *   that a re-registration is needed. The fan-out's own in-memory dead-token set
   *   is what actually stops re-pushing to the dead token this process — see
   *   {@link PushFanoutService}. That set is acceptably lossy across restarts (a
   *   restart re-learns staleness on the next failed send).
   *
   * Best-effort: never throws to the (best-effort) fan-out caller.
   */
  async expireDeviceToken(peerId: string): Promise<void> {
    if (this.seedBootstrapService) {
      try {
        await this.seedBootstrapService.deleteDeviceToken(peerId);
        log('expireDeviceToken: owner-deleted stale DeviceToken for %s', peerId);
      } catch (error) {
        log('expireDeviceToken: owner delete for %s failed: %o', peerId, error);
      }
      return;
    }
    log('expireDeviceToken: %s token is stale but this node is not an owner; re-registration required', peerId);
  }

  private async handleStrandAdded(strand: StrandRow): Promise<void> {
    log('Handling strand added from control network: %s', strand.Id);

    // A replicated row carries whatever id the founding node wrote, and the id becomes a
    // storage scope key and a libp2p protocol prefix. Checked FIRST — above the
    // discovery branch below — so a malformed id is never offered to the hosting app as
    // a strand it could join; that app's `addStrand` could only fail on it.
    //
    // Suppressed rather than retried: the id is a property of the row, so every later
    // attempt fails identically, and without this the watcher's ladder would re-emit
    // `strand:error` every five minutes for the life of the process. The throw still
    // matters — the watcher's catch runs `forgetStrand`, dropping the id from
    // `knownStrands`, so its removed-strand loop never detaches a strand that never ran.
    if (!isValidStrandScopeKey(strand.Id)) {
      const error = new InvalidStrandIdError(strand.Id);
      log('Refusing strand %s: %s', strand.Id, error.message);
      this.emit('strand:error', { strandId: strand.Id, error });
      this.strandWatcher?.suppressStrand(strand.Id);
      throw error;
    }

    // Check if we have sApp config for this strand
    const sAppConfig = this.sAppConfigs.get(strand.Id);
    if (!sAppConfig) {
      this.announceDiscoveredStrand(strand);
      // Announce-only unless this node hosts storage replicas. Also skipped when a
      // listener claimed the strand synchronously (an `addStrand` call registers its
      // config before its first await): that claim is launching it with the app's schema,
      // and a replica launch here would only race it.
      if (!this.hostUnclaimedStrands || this.sAppConfigs.has(strand.Id)) {
        return;
      }
    }

    try {
      const instance = await this.launchStrand(strand, sAppConfig);
      if (!sAppConfig) {
        void this.recordReplicaSAppId(instance.strandId);
      }
    } catch (error) {
      log('Error starting strand %s: %o', strand.Id, error);
      this.emit('strand:error', {
        strandId: strand.Id,
        error: toError(error)
      });
      this.suppressIfAppSchemaRefused(strand.Id, sAppConfig, error);
      // Rethrow after the event: the only caller is the StrandWatcher's
      // onStrandAdded callback, which uses the rejection to decide whether the
      // strand was really added. Swallowing it here would have the watcher mark
      // the strand as known-and-added, so no later poll would ever retry it.
      // The watcher catches and logs, so this never escapes as an unhandled
      // rejection.
      throw error;
    }
  }

  /**
   * Stop the watcher relaunching a strand whose launch failed on an app schema that can never apply
   * to its tables (`AppSchemaRefusedError`, e.g. a `not null` column with no default added to a table
   * with rows): every relaunch would build the strand node and compose the database only to fail at the
   * same statement (gotchoices/sereus#57). The next {@link addStrand} lifts it, since a claim is the only
   * way the registered schema changes. Any other failure is left to the retry ladder.
   *
   * Not suppressed when a claim registered another config while this launch ran (`launchedWith` is
   * no longer the registered one): that claim already lifted any suppression, and its own call only
   * waited on this launch, so its schema has not been tried yet and the ladder must try it.
   * Returns whether it suppressed.
   */
  private suppressIfAppSchemaRefused(strandId: string, launchedWith: SAppConfig | undefined, error: unknown): boolean {
    const refusal = appSchemaRefusalOf(error);
    if (!refusal || this.sAppConfigs.get(strandId) !== launchedWith) {
      return false;
    }
    log('Strand %s: app schema refused, not relaunching until the strand is claimed again: %s', strandId, refusal.message);
    this.strandWatcher?.suppressStrand(strandId);
    return true;
  }

  /**
   * Stop a running strand whose `App` schema can no longer be used here: another member recorded a
   * higher App schema version than the one its database runs (`onAppSchemaSuperseded`), so its writes
   * would erase what the newer version added, or a rebuild after hibernation was refused the schema
   * (`AppSchemaRefusedError`), which every later rebuild would be too. Leaves what a refused launch
   * leaves (docs/strands/app-schema.md → "A running member stops"): no instance, the sApp config registered, the
   * strand suppressed in the watcher until the next {@link addStrand}, which launches through the
   * connect's version gate. Storage, saved network state and control rows stay. Emits
   * `strand:stopped`, then `strand:error` with the refusal, so an app tells its user to update on
   * `error instanceof AppSchemaOutdatedError`.
   *
   * Through the manager's stop rather than {@link detachStrand}, which drops the sApp config the next
   * claim replaces. A claim that registered another config meanwhile is not suppressed but handed to the
   * watcher's relaunch, since its schema has not been tried ({@link suppressIfAppSchemaRefused}).
   * A second report for the strand while one stop runs joins it. Never rejects.
   */
  private stopAppSchemaRefusedStrand(strandId: string, error: AppSchemaRefusedError): Promise<void> {
    const running = this.appSchemaStops.get(strandId);
    if (running) {
      return running;
    }
    const stop = this.runAppSchemaRefusedStop(strandId, error).finally(() => this.appSchemaStops.delete(strandId));
    this.appSchemaStops.set(strandId, stop);
    return stop;
  }

  private async runAppSchemaRefusedStop(strandId: string, error: AppSchemaRefusedError): Promise<void> {
    if (!this._running || !this.strandManager.hasStrand(strandId)) {
      log('Strand %s: app schema refused, and the strand is already down: %s', strandId, error.message);
      return;
    }
    log('Strand %s: stopping it, its app schema is refused: %s', strandId, error.message);
    const launchedWith = this.strandManager.launchedSAppConfig(strandId);
    this.hibernationManager.untrackStrand(strandId);
    try {
      await this.strandManager.stopStrand(strandId);
    } catch (stopError) {
      log('Strand %s: stopping it after its app schema was refused failed: %o', strandId, stopError);
    }
    if (!this.releasePackageClaim(strandId) && !this.suppressIfAppSchemaRefused(strandId, launchedWith, error)) {
      this.strandWatcher?.forgetStrand(strandId);
    }
    this.emit('strand:stopped', { strandId });
    this.emit('strand:error', { strandId, error });
  }

  /**
   * {@link stopAppSchemaRefusedStrand} for a wake or check-in whose rebuild was refused the strand's
   * `App` schema, in place of re-hibernating it for a later wake to be refused again. Returns whether it
   * stopped the strand.
   */
  private async stopIfRebuildRefusedAppSchema(instance: StrandInstance, error: unknown): Promise<boolean> {
    const refusal = appSchemaRefusalOf(error);
    if (!refusal || instance.status !== 'error') {
      return false;
    }
    await this.stopAppSchemaRefusedStrand(instance.strandId, refusal);
    return true;
  }

  /**
   * Offer a strand no local config claims to the hosting app as `strand:discovered`, so
   * it can decide whether to join (register a config + addStrand); the strand-agnostic
   * seam keeps this class free of any app's join policy.
   *
   * Once per strand: a storage-replica launch that fails is retried by the watcher
   * (`StrandWatcher.forgetStrand` + backoff), and each retry comes back through
   * {@link handleStrandAdded} with no config — the app must still see one announcement.
   * The other thing that un-retains a strand in the watcher (a failed `addStrand`) leaves
   * the sApp config registered, so that retry takes the claimed branch instead.
   *
   * Recorded BEFORE the emit so a handler that synchronously drains
   * `getDiscoveredStrands()` sees this strand too. So this map — not the event — is what
   * a late subscriber reads. See the `strand:discovered` doc in types.ts.
   *
   * NOTE: a replica launch that keeps failing leaves the watcher not tracking the strand,
   * so if its control row is removed during the backoff no `handleStrandRemoved` arrives
   * and this entry outlives the row. Needs a persistently failing launch AND a removal
   * inside the backoff; if it is ever seen, have the watcher report removal of rows it
   * forgot, since `detachStrand` is already a no-op for an untracked instance.
   */
  private announceDiscoveredStrand(strand: StrandRow): void {
    if (this.discoveredStrands.has(strand.Id)) {
      return;
    }
    log('No sAppConfig registered for strand %s - emitting strand:discovered', strand.Id);
    this.discoveredStrands.set(strand.Id, strand);
    this.emit('strand:discovered', { strandId: strand.Id, strand });
  }

  /**
   * Record the sApp id a storage replica's `Strand.Header` names, for {@link getSAppId}.
   * Runs whenever a replica's database may have just been published (launch, the
   * first-sync gate opening, a wake); a no-op for a claimed strand, an unpublished
   * database, or an id already recorded. Never throws: a failed read logs and leaves the
   * id unknown, so an `sAppId` filter keeps the strand provisionally admitted — a
   * syncing replica, which is harmless.
   */
  private async recordReplicaSAppId(strandId: string): Promise<void> {
    const database = this.strandManager.getInstance(strandId)?.database;
    if (!database || this.sAppConfigs.has(strandId) || this.replicaSAppIds.has(strandId)) {
      return;
    }
    try {
      const sAppId = await readStrandHeaderSAppId(database.getDatabase());
      if (sAppId !== undefined) {
        this.replicaSAppIds.set(strandId, sAppId);
        log('Storage replica %s serves sApp %s', strandId, sAppId);
        this.strandWatcher?.sAppIdLearned(strandId);
      }
    } catch (error) {
      log('Could not read the sApp id of storage replica %s (left unknown): %o', strandId, error);
    }
  }

  private async handleStrandRemoved(strandId: string): Promise<void> {
    log('Handling strand removed: %s', strandId);

    try {
      // Same local teardown the explicit stop performs — deliberately NOT stopStrand
      // itself, whose `_running` guard would throw on a poll that lands during shutdown.
      await this.detachStrand(strandId);
    } catch (error) {
      log('Error stopping strand %s: %o', strandId, error);
      this.emit('strand:error', {
        strandId,
        error: toError(error)
      });
    }
  }

  /**
   * Return this node to its pre-{@link start} state. The ONE teardown — `stop()` and
   * a failed `start()` both come here, so anything a stopped node must not still be
   * doing belongs in this method and not in `stop()`. `stop()` adds only the
   * `control:disconnected` emit, which a never-connected start has no edge for.
   */
  private async cleanup(): Promise<void> {
    // Open the connection gate's bring-up quiet period unconditionally: teardown
    // must never be gated, and this is the path a FAILED start() takes.
    this.controlBringUpInFlight = false;

    // Stop the relay retry loop BEFORE tearing the node down, not after: the control
    // node is stopped partway through below, and a tick that fires during it would
    // dial and then poll a half-torn-down node for the whole reserve timeout —
    // logging spurious dial failures on a `.unref()`'d timer that nothing ever
    // clears. `driveControlRelayReservation` starts this supervisor from inside
    // `start()`, so a start that fails ON the reservation leaves one running unless
    // it is stopped here.
    this.relayReserveSupervisor?.stop();
    this.relayReserveSupervisor = null;
    // Before anything it reads is torn down. An attempt in flight is not awaited (NOTE at
    // `PendingJoinRunner.stop`).
    this.pendingJoinRunner?.stop();
    this.pendingJoinRunner = null;
    // Drop the rest of the relay-reservation posture: a torn-down node holds no
    // reservation, so neither a restarted instance nor a caller inspecting a failed
    // start reports the previous attempt's `reserved`.
    this.relayReserveAddrs = [];
    this.relayReserveError = null;

    // An app waiting on an action hears now that this node will not get it there.
    this.actionTracker?.close();
    this.blockHoldingsProber?.stop();
    this.blockHoldingsProber = null;
    this.invitationActions?.stop();
    this.invitationActions = null;
    this.machineAdditions = null;

    // Resolve + clear any in-flight wake windows first, so an in-flight check-in
    // or serviceWake unblocks and tears down cleanly rather than firing a stale
    // window timer (or hanging) after the strand manager is stopped below.
    this.clearWindowWaiters();

    // Stop self-record refresh timers + address-change listener (before the
    // control node is torn down, so removeEventListener has a live target).
    this.stopRecordRefresh();

    // Stop hibernation manager
    this.hibernationManager.stop();

    // Stop seed bootstrap service
    if (this.seedBootstrapService) {
      await this.seedBootstrapService.shutdown();
      this.seedBootstrapService = null;
    }

    // Stop strand wake service (unregister the WAKE_PROTOCOL handler)
    if (this.strandWakeService) {
      await this.strandWakeService.shutdown();
      this.strandWakeService = null;
    }

    // Stop strand-addr service (unregister the STRAND_ADDR_PROTOCOL handler so a
    // restart does not hit DuplicateProtocolHandlerError).
    if (this.strandAddrService) {
      await this.strandAddrService.shutdown();
      this.strandAddrService = null;
    }

    // Stop the formation-readiness responder, for the same reason.
    if (this.formationReadinessService) {
      await this.formationReadinessService.shutdown();
      this.formationReadinessService = null;
    }
    // Dropped with it: a restarted node reads through a recorder over its new control database.
    this.formationReadinessReader = null;
    this.controlGenesis = null;

    // Before the control scope's storage, which it reads, is released.
    if (this.blockHoldingsService) {
      await this.blockHoldingsService.shutdown();
      this.blockHoldingsService = null;
    }

    // Unregister the two redemption handlers, for the same reason.
    if (this.cadreInviteHandler && this.controlNode) {
      await this.cadreInviteHandler.unregister(this.controlNode);
    }
    this.cadreInviteHandler = null;
    if (this.ownerGrantHandler && this.controlNode) {
      await this.ownerGrantHandler.unregister(this.controlNode);
    }
    this.ownerGrantHandler = null;

    // Tear down the push-wake fan-out (releases the notifier's APNs HTTP/2 session).
    if (this.pushFanoutService) {
      await this.pushFanoutService.close().catch((err) => log('Push fan-out close failed: %o', err));
      this.pushFanoutService = null;
    }

    // Unregister the formation responder once any queued swap has run, so no swap
    // registers a handler after this. A restarted node installs a fresh one.
    await this.solicitationSwaps;
    if (this.registeredSolicitation && this.controlNode) {
      await this.registeredSolicitation.unregisterResponder(this.controlNode);
    }
    this.registeredSolicitation = null;
    this.strandSolicitationService = null;

    // After the service above is dropped, which is what stops a session still inside the
    // unregistered handler from arming a second hold ({@link holdRedemptionForRecords}): ends
    // every held redemption and drops the store subscription that would wake one. A hold left
    // waiting on a feed nobody feeds would sit out its whole allowance and hold the stream
    // with it.
    this.formationHold?.stop();
    this.formationHold = null;

    // Stop strand watcher, and the storage trigger that wakes it first — a listener left
    // registered would hold a closure over a disposed watch for the life of the node object,
    // and `refresh()` is a no-op once stopped, so the leak would never show as a fault.
    this.disarmStrandWatchStorageTrigger();
    if (this.strandWatcher) {
      await this.strandWatcher.stop();
      this.strandWatcher = null;
    }

    // Stop all strand instances
    await this.strandManager.stopAll();

    // Then the shared WebSocket port they were published on — after them, so each strand's
    // listener has already released its path and no upgrade can be routed to a node being torn
    // down. Stopping it destroys the sockets of every strand at once, which is only sound here
    // (`strand-shared-ws.ts` → `stop`). A failed start that never bound is a no-op.
    if (this.config.network?.strandWsListener) {
      await this.config.network.strandWsListener.stop()
        .catch((error: unknown) => log('Stopping the shared strand WebSocket listener failed: %o', error));
    }

    // Clear sApp configs, recorded launch refusals and the unclaimed-strand backlog
    this.sAppConfigs.clear();
    this.strandLaunchRefusals.clear();
    this.discoveredStrands.clear();
    this.replicaSAppIds.clear();
    this.formedPartyKeys.clear();

    // Drop delegate-admission state: the grants are scoped to the session that
    // recorded them, so a stop()/start() cycle on this object must not keep
    // admitting delegates announced under the previous one, nor carry stale
    // announce timestamps or relay refusals that would suppress the next
    // session's announcements.
    this.delegateAdmission.clear();
    this.delegateAnnounceAt.clear();
    this.relaysRefusingStrandAddr.clear();

    // Control backfill first — before the database closes and the control node
    // stops — so no NEW catch-up push is issued against a torn-down transport.
    // A push already in flight is not awaited; it fails into the module's own
    // per-chunk catch. (Mirrors releaseRuntime in strand-instance-manager.ts.)
    if (this.controlBackfill) {
      this.controlBackfill.stop();
      this.controlBackfill = null;
    }

    // The WebRTC upgrade service with it, and for the same reason: no new upgrade dial against a
    // transport being torn down. Its stop() also aborts the attempt in flight, which otherwise
    // holds an ICE negotiation — and the timer bounding it — past the node's own stop.
    if (this.webrtcUpgrade) {
      this.webrtcUpgrade.stop();
      this.webrtcUpgrade = null;
    }

    // Every open extension, BEFORE the control database closes and the control node stops: each
    // extension rides that node's repo and its storage, and its own release order is its queue,
    // then its transaction bridge, then its collection factory (`connectToExtension`). Here
    // rather than in `stop()` for the reason this method's own comment gives — a failed `start()`
    // comes here too.
    this.extensionWatch?.dispose();
    this.extensionWatch = null;
    // Every loaded package stops BEFORE the handles close, so a package that flushes in `stop()`
    // still has its database and the control node it serves its protocols on. A failed `start()`
    // comes here too, where the host may never have been armed; stopping it then does nothing.
    if (this.extensionHost) {
      await this.extensionHost.stop().catch((error: unknown) =>
        log('Stopping the loaded extension packages failed: %o', error));
    }
    if (this.extensions) {
      const extensions = this.extensions;
      this.extensions = null;
      this.extensionWrites = null;
      await extensions.closeAll().catch((error: unknown) => log('Closing the open extensions failed: %o', error));
    }

    // Close control database (this also shuts down the collection factory).
    // Detach the membership hub first: nothing this teardown does should drive a
    // gate refresh, and a notification arriving after this point is a no-op.
    if (this.controlDatabase) {
      // The database's registry would dispose the gate watch too; disposing it here, before
      // the listener goes, keeps a closing commit from scheduling a gate refresh.
      this.membershipGateWatch?.dispose();
      this.membershipGateWatch = null;
      this.strandPartyPeersWatch?.dispose();
      this.strandPartyPeersWatch = null;
      this.strandPartyKeyWatch?.dispose();
      this.strandPartyKeyWatch = null;
      this.controlDatabase.setMembershipChangeListener(null);
      this.controlDatabase.setGuardedDeleteListener(null);
      this.controlDatabase.setControlWriteAbandonedListener(null);
      await this.controlDatabase.close();
      this.controlDatabase = null;
    }

    // Stop control node
    if (this.controlNode) {
      await this.controlNode.stop();
      this.controlNode = null;
    }

    // Release the control scope's lease on its block cache LAST — after the database and
    // node that write through it are down. The cache is emptied and unregistered from the
    // shared pool only if no other scope still holds a lease over that location. Dropping
    // the field is what lets a stop()/start() cycle re-open the scope and take a fresh
    // lease; a lease held past stop() would keep the cache claimed but unreleasable by the
    // next open. Nothing is closed here — `StorageConfig.open` returns a `NodeStorage`,
    // whose handle stays the embedder's (`types.ts`).
    if (this.controlStorage) {
      const controlStorage = this.controlStorage;
      this.controlStorage = null;
      await releaseReadCacheLease(controlStorage.lease, 'the control database', log);
    }

    // LAST, so every step above still ran against a node that considered itself up
    // (several of them early-return while `_running` is false). A failed `start()`
    // that had already flipped it — the reservation drive throws after that point —
    // must not leave `isRunning` true over a torn-down node, which would report
    // healthy and make the embedder's retry a no-op ("already running").
    this._running = false;
  }

  /**
   * A gated joiner's database was just published, or this party's seat in a closed strand
   * changed on a database the app already holds (`StartStrandConfig.onWritable`): the instance is
   * `'active'` now, so re-arm its idle timer as any activity would. Nothing records activity on a
   * gated joiner, so its idle timer may already have fired — the instance read `'idle'` with a
   * hibernate timer pending — and without this the flip back to `'active'` would leave that timer
   * to quiesce a strand the app just started using.
   *
   * Everything above the event is about a database that now EXISTS, not about writability, so it
   * runs for either seat: the replica's sApp id and a pending key rotation both wait on the
   * database, whether or not this party is seated on the strand.
   *
   * The event is the one thing the seat picks. `strand:writable` means the app may write, so an
   * unobtainable seat emits `strand:seat-unobtainable` instead — the strand is readable and its
   * writes are refused, and the reason says which remedy applies. No de-duplication here: the
   * manager announces only a CHANGE of the recorded seat (`strand-instance-manager.ts`), which is
   * what keeps a loop re-deciding every poll interval from re-emitting all day.
   */
  private handleStrandWritable(strandId: string, seat?: StrandSeat): void {
    const instance = this.strandManager.getInstance(strandId);
    if (instance) {
      this.hibernationManager.recordActivity(instance);
    }
    void this.recordReplicaSAppId(strandId);
    // A rotation pending for a strand that was still syncing when its row was written waits
    // for the database; this is the moment it exists.
    void this.driveRotationIfPending(strandId, 'strand writable');
    if (seat?.outcome === 'unobtainable') {
      this.emit('strand:seat-unobtainable', { strandId, reason: seat.reason });
      return;
    }
    this.emit('strand:writable', { strandId });
  }

  /**
   * A status from a strand's offline queue (`StartStrandConfig.offline`). The queue sending counts
   * as activity ({@link isSendingStatus}), so a check-in window that finds the cohort reachable stays
   * up while the queue drains, and the idle timer does not cut a drain short. Recorded through the
   * hibernation manager, not {@link recordStrandActivity}, whose push fan-out would wake other phones.
   *
   * Not on a strand being quiesced: activity there wakes it again once the quiesce ends, which would
   * undo a `hibernateAll` made as the app went to the background. A send that quiesce cuts short was
   * journaled before it went out, and the next build's restore re-sends it under the same action id.
   */
  private handleOfflineStatus(event: StrandOfflineStatus): void {
    const instance = this.strandManager.getInstance(event.strandId);
    if (instance && isSendingStatus(event.status) && !this.strandManager.isQuiescing(event.strandId)) {
      this.hibernationManager.recordActivity(instance);
    }
    this.emit('strand:offline-status', event);
  }

  /**
   * The state of a strand's offline queue. An empty queue is when a party key rotation it held up
   * can run: every membership write is refused while it lists a transaction
   * (`StrandOfflineQueueBusyError`), which is how a machine removal made on a held queue leaves its
   * strand `pending`.
   *
   * NOTE: a queue held for another reason (a second machine still unreachable) keeps the removed
   * machine a member of a closed strand until it drains, unless another owner machine drives the
   * rotation. If a lost phone's removal must not wait on that, let the rotation's writes past the
   * refusal, with the bounded wait the refusal exists to avoid.
   */
  private handleQueueState(event: StrandQueueState): void {
    this.emit('strand:queue-state', event);
    if (event.state.depth === 0) {
      void this.driveRotationIfPending(event.strandId, 'offline queue drained');
    }
  }

  // Hibernation callbacks
  private async handleStrandIdle(strandId: string): Promise<void> {
    const instance = this.strandManager.getInstance(strandId);
    if (instance) {
      instance.status = 'idle';
      log('Strand %s transitioned to idle', strandId);
      this.emit('strand:idle', { strandId });
    }
  }

  /**
   * Hibernate a strand: release its strand-network resources via the strand
   * manager (stop the libp2p node, close the StrandDatabase), which marks it
   * `hibernating`. A quiesced strand holds no open strand-network connections,
   * transports, or DB handles. No-ops if the strand is missing; one already quiesced
   * is only marked, and still emits.
   */
  private async handleStrandHibernate(strandId: string): Promise<void> {
    if (!this.strandManager.getInstance(strandId)) {
      log('handleStrandHibernate: strand %s not found', strandId);
      return;
    }

    log('Hibernating strand %s — releasing strand-network resources', strandId);
    await this.strandManager.quiesceStrand(strandId);
    this.emit('strand:hibernating', { strandId });
    log('Strand %s hibernating (resources released)', strandId);
  }

  /**
   * Wake a strand. If it was hibernating (quiesced — no libp2p node), re-resolve
   * the cohort discovery seed exactly as `launchStrand` does and rebuild
   * its runtime via the strand manager. If it is still live (e.g. waking an idle
   * strand, which retains its resources), just flip the status. Overlapping wake
   * triggers are coalesced upstream by `HibernationManager`, so this runs once
   * per wake; a wake racing a check-in joins the check-in's rebuild in `resumeStrand`.
   *
   * A failed rebuild re-hibernates the strand (see {@link rehibernateIfResumeFailed}), except one
   * refused the strand's `App` schema, which stops it ({@link stopIfRebuildRefusedAppSchema});
   * every failure rethrows, so the waker still sees the error.
   *
   * Records no activity itself: whoever asked for the wake did ({@link wakeStrand},
   * `HibernationManager.recordActivity`), and {@link serviceWake}'s own probe must not.
   */
  private async handleStrandWake(strandId: string): Promise<void> {
    const instance = this.strandManager.getInstance(strandId);
    if (!instance) {
      log('handleStrandWake: strand %s not found', strandId);
      return;
    }

    // Still live (idle wake, or defensive double-wake): no rebuild needed. A joiner
    // still behind its first-sync gate wakes back to `'syncing'`, not `'active'`. A
    // `'starting'` strand is mid-build (a check-in's resume, or its launch) with the node
    // attached before the database: not live yet, so it falls through and joins that build.
    // A strand being quiesced still holds its handles but is on its way down: it falls
    // through too, and its resume runs after the quiesce.
    if (instance.status !== 'starting' && (instance.libp2pNode || instance.database)
      && !this.strandManager.isQuiescing(strandId)) {
      instance.status = liveStrandStatus(instance);
      log('Strand %s woke (already live)', strandId);
      this.emit('strand:waking', { strandId });
      return;
    }

    // Quiesced: re-resolve the volatile cohort input (the seed may have grown)
    // and rebuild the runtime.
    log('Waking strand %s — rebuilding strand-network resources', strandId);
    try {
      await this.resumeStrandRuntime(strandId);
    } catch (error) {
      if (!await this.stopIfRebuildRefusedAppSchema(instance, error)) {
        await this.rehibernateIfResumeFailed(instance, 'Wake', error);
      }
      throw error;
    }
    this.emit('strand:waking', { strandId });
    log('Strand %s awake (resources rebuilt)', strandId);
  }

  /**
   * Undo a failed {@link resumeStrandRuntime}, but only when the rebuild itself failed — this
   * caller's, or the one it joined in `resumeStrand` — which leaves the instance `'error'`. A
   * failure before the rebuild (the cohort seed read) built nothing, and may find the strand
   * mid-build or just brought up by a concurrent wake or check-in; that runtime belongs to
   * whoever is building or holding it, so quiescing it here would stop a node still in use.
   */
  private async rehibernateIfResumeFailed(instance: StrandInstance, context: string, error: unknown): Promise<void> {
    if (instance.status !== 'error') {
      log('%s of strand %s failed before its rebuild (status=%s); leaving the strand as it is: %o',
        context, instance.strandId, instance.status, error);
      return;
    }
    log('%s of strand %s failed; re-hibernating so a later wake or check-in retries: %o', context, instance.strandId, error);
    await this.rehibernateAfterFailedResume(instance, context);
  }

  /**
   * Put a strand whose rebuild or wake window failed back to `'hibernating'`, through a
   * best-effort quiesce that releases any runtime left up. `resumeStrand` leaves a failed
   * strand `'error'`, which nothing retries: `HibernationManager` wakes only
   * `idle`/`hibernating` strands, and reads any other status after a check-in as "woke",
   * ending its chain. Safe to run twice for one failure (a wake that joined a failed
   * check-in's rebuild): quiescing a quiesced strand only marks it.
   *
   * The quiesce writes the status itself, ordered before any resume requested meanwhile;
   * this writes it only when the quiesce failed, since a failed release leaves the status
   * alone.
   */
  private async rehibernateAfterFailedResume(instance: StrandInstance, context: string): Promise<void> {
    try {
      await this.strandManager.quiesceStrand(instance.strandId);
    } catch (cleanupErr) {
      log('%s cleanup quiesce for strand %s failed: %o', context, instance.strandId, cleanupErr);
      instance.status = 'hibernating';
    }
  }

  /**
   * Run {@link rebuildWithoutRemovedMachine} after any rebuild already queued for `strandId`, so
   * two removals give two rebuilds in turn. A later removal needs its own: the first may have
   * resolved its seed before the second's row was written. Never rejects.
   */
  private queueSeedRemovalRebuild(strandId: string): void {
    const rebuild: Promise<void> = (this.seedRemovalRebuilds.get(strandId) ?? Promise.resolve())
      .then(() => this.rebuildWithoutRemovedMachine(strandId))
      .catch((error: unknown) => {
        log('Rebuilding strand %s without a removed machine failed; a later wake resolves a fresh seed: %o', strandId, error);
      })
      .finally(() => {
        if (this.seedRemovalRebuilds.get(strandId) === rebuild) {
          this.seedRemovalRebuilds.delete(strandId);
        }
      });
    this.seedRemovalRebuilds.set(strandId, rebuild);
  }

  /**
   * Replace a running strand node whose launch seed names a machine removed from the cadre with one
   * built from a fresh seed, which a removed machine is not in, so an offline queue stops waiting
   * for it (`docs/strands/writes.md` → Waiting for the party's own machines). The same pair hibernation
   * runs, so the app sees what it sees on a wake, and a queue is restored from its journal; the
   * quiesce waits for a build in flight. A strand that went down meanwhile takes a fresh seed at its
   * next wake, so it is left down.
   *
   * NOTE: accepted tradeoff — the rebuild drops the running database's in-memory followed commits.
   * An upstream "forget this peer" call would avoid the rebuild, but needs an Optimystic change for
   * a case a removal hits rarely. If rebuilds prove disruptive, ask for that call.
   *
   * NOTE: a force-hibernate landing between the quiesce and the resume is undone by the resume, and
   * its cancelled timers leave the strand up until the next activity. If a backgrounded phone is
   * seen holding a strand up after a removal, make the two steps one transition in the manager.
   */
  private async rebuildWithoutRemovedMachine(strandId: string): Promise<void> {
    const instance = this.strandManager.getInstance(strandId);
    if (!this._running || !instance || instance.status === 'hibernating' || this.strandManager.isQuiescing(strandId)) {
      log('Strand %s went down before its rebuild without a removed machine; leaving it down', strandId);
      return;
    }
    log('Strand %s: a machine removed from the cadre is in its launch seed; rebuilding its runtime', strandId);
    await this.handleStrandHibernate(strandId);
    await this.handleStrandWake(strandId);
  }

  /**
   * Rebuild a quiesced strand's runtime, re-resolving the volatile cohort input
   * first: the discovery seed may have grown since the strand last ran. Shared by
   * the wake (`handleStrandWake`) and check-in (`handleStrandCheckIn`) paths so both
   * apply the same fresh resolution. `resumeStrand` returns a live instance unchanged
   * and joins a rebuild already in flight, so the two paths never build twice.
   */
  private async resumeStrandRuntime(strandId: string): Promise<void> {
    // Re-derive the transport peerId (deterministic and cheap — a quiesced
    // instance has no `libp2pNode` to read it from) so the seed pass announces
    // the delegate before `resumeStrand` runs `libp2p.start()`.
    const delegatePeerId = this.identityKey
      ? peerIdFromPrivateKey(await strandTransportKey(this.identityKey, strandId)).toString()
      : undefined;
    const bootstrapNodes = await this.resolveCohortSeed(strandId, delegatePeerId);
    // The party's membership key as the control record names it now: a party key rotation can
    // finish while the strand hibernates, and the retained config would rebuild the reconciler
    // under the key that left the strand. A row that cannot be read keeps the retained key.
    const partyMemberPrivateKey = await this.storedStrandPartyKey(strandId);
    // NOTE: no `servingMachines` override — see `launchStrand` for why a strand node
    // declares no repair yardstick, and `StartStrandConfig.servingMachines` for the
    // count that would legitimately go here once one exists.
    const instance = await this.strandManager.resumeStrand(strandId, { bootstrapNodes, ...(partyMemberPrivateKey !== undefined && { partyMemberPrivateKey }) });
    // Same reason as the launch path: `bootstrapNodes` only reaches the address
    // book through @libp2p/bootstrap discovery, so merge it directly as well.
    if (instance.libp2pNode) {
      await this.mergeStrandPeerAddrs(instance.libp2pNode, bootstrapNodes, strandId);
      this.reconcileForStartedStrandNode(strandId);
    }
    void this.recordReplicaSAppId(strandId);
    void this.driveRotationIfPending(strandId, 'strand resumed');
  }

  /**
   * The party's `StrandPartyKey.PrivateKey` for `strandId` as stored now, for a resume;
   * `undefined` when there is none or the read fails (logged), so the caller keeps what it has.
   */
  private async storedStrandPartyKey(strandId: string): Promise<string | undefined> {
    if (!this.controlDatabase) {
      return undefined;
    }
    try {
      return await this.controlDatabase.queryStrandPartyKey(strandId) ?? undefined;
    } catch (error) {
      log('Resume of strand %s: the party key row could not be read; resuming under the retained key: %o', strandId, error);
      return undefined;
    }
  }

  /**
   * Real cohort check-in for a hibernating strand (the `onCheckIn` callback).
   *
   * Optimystic syncs pull-on-read, not on connect, and exposes no cheap
   * repo-level "pull pending" hook (`IRepo` is get/pend/commit/cancel only —
   * see the review handoff). So "query the cohort for pending activity" is
   * realized as a resume → bounded window → re-hibernate-if-idle cycle that
   * reuses the existing quiesce/resume primitives rather than a bespoke probe:
   *
   *   1. Resume the strand (rebuild node + db, re-resolve the cohort seed) so
   *      its strand network can reach cohort peers — exactly as a wake does.
   *   2. Hold it resumed for a bounded window, during which the app may drive
   *      reads (pull-on-read) and record activity.
   *   3. If activity was recorded during the window, leave the strand `active`
   *      (the idle/hibernate timers + backoff reset take over). Otherwise
   *      quiesce again and leave it `hibernating`, so `HibernationManager`
   *      schedules the next, longer-delayed check-in.
   *
   * No-ops unless the strand is currently `hibernating` — a concurrent wake may
   * have already resumed it.
   */
  private async handleStrandCheckIn(strandId: string): Promise<void> {
    const instance = this.strandManager.getInstance(strandId);
    if (!instance) {
      log('handleStrandCheckIn: strand %s not found', strandId);
      return;
    }
    if (instance.status !== 'hibernating') {
      log('handleStrandCheckIn: strand %s not hibernating (status=%s); skipping', strandId, instance.status);
      return;
    }

    // Before the resume, so a wake that joins this rebuild, or activity recorded while it
    // runs, counts: the window then leaves the strand up for it.
    const activityMark = instance.lastActivity;

    // 1. Resume exactly as a wake does: re-resolve the (possibly grown) cohort
    //    seed, then rebuild the runtime.
    log('Check-in: resuming strand %s to probe the cohort for pending activity', strandId);
    try {
      await this.resumeStrandRuntime(strandId);
    } catch (err) {
      // Every failure resolves: `HibernationManager.runCheckIn` decides wake-vs-escalate
      // from `instance.status` alone. A failed rebuild — on a flaky network, the very
      // scenario hibernation targets — leaves `resumeStrand`'s `error`, which reads as
      // "woke" and would STOP the chain with no runtime and no future check-in, so it goes
      // back to `hibernating` and the manager escalates the backoff and retries. A failure
      // before the rebuild (the seed read) built nothing: the strand is still `hibernating`
      // (the manager escalates), or a wake that began meanwhile is building or holding it,
      // and the manager hands the chain to that wake, whose outcome restores or ends it.
      if (!await this.stopIfRebuildRefusedAppSchema(instance, err)) {
        await this.rehibernateIfResumeFailed(instance, 'Check-in', err);
      }
      return;
    }

    // 2-3. Bounded window for the strand network to connect + the app to act,
    //      then re-hibernate-if-idle. Shared with the on-demand serviceWake.
    const windowMs = this.config.hibernation?.checkInWindowMs ?? DEFAULT_CHECKIN_WINDOW_MS;
    try {
      await this.runWakeWindow(instance, activityMark, windowMs);
    } catch (err) {
      // The window's quiesce threw with the rebuilt runtime up: release it best-effort and
      // leave the strand `hibernating`, for the same reason as a failed rebuild above.
      log('Check-in window failed for strand %s; re-hibernating to retry on backoff: %o', strandId, err);
      await this.rehibernateAfterFailedResume(instance, 'Check-in');
    }
  }

  /**
   * Window-then-decide for a just-resumed strand, shared by the check-in timer
   * path ({@link handleStrandCheckIn}) and the on-demand {@link serviceWake}:
   *
   *   1. Hold the strand live for `windowMs` so its strand network reaches the
   *      cohort and the app can drive pull-on-read activity.
   *   2. If activity landed since `activityMark`, leave the strand `active` (return
   *      `true`); otherwise quiesce it, which marks it `hibernating` again (return `false`).
   *      A wake or activity that lands during that quiesce rebuilds the strand after it.
   *
   * @param activityMark - `instance.lastActivity` as the caller read it BEFORE bringing the
   *   strand up. The bring-up records none, and every writer assigns a FRESH `Date`, so a
   *   changed reference means a wake or activity landed during the resume or the window —
   *   not millisecond-resolution noise.
   * @returns whether activity was observed (strand left active).
   */
  private async runWakeWindow(instance: StrandInstance, activityMark: Date, windowMs: number): Promise<boolean> {
    const strandId = instance.strandId;

    // NOTE: activity during the window arms the idle countdown, so a window longer than the
    // hint's idle + hibernate timeouts (only reachable with a custom `windowMs`; the shortest
    // default pair, archive's, is 40 s vs a 15 s window) can let the timer path quiesce the
    // strand mid-window, which this then marks live. If such windows become real, suspend the
    // idle countdown while a window holds the strand.
    await this.holdWakeWindow(instance, windowMs);

    const sawActivity = instance.lastActivity !== activityMark;
    if (sawActivity) {
      // A force-hibernate during the window has released the runtime and marked the strand
      // `hibernating`, which stands; a wake queued behind it writes its own status.
      if (instance.libp2pNode || instance.database) {
        instance.status = liveStrandStatus(instance);
        this.emit('strand:waking', { strandId });
      }
      log('Wake window: strand %s saw activity during the window; not re-hibernating', strandId);
      return true;
    }

    log('Wake window: no activity for strand %s; re-hibernating', strandId);
    await this.strandManager.quiesceStrand(strandId);
    return false;
  }

  /**
   * Hold a just-resumed strand live for `windowMs` (default
   * {@link DEFAULT_CHECKIN_WINDOW_MS} is applied by callers). A non-positive
   * window resolves immediately. The pending timer is tracked in
   * {@link windowWaiters} so {@link cleanup} can both clear it and resolve the
   * promise on teardown — a `stop()` during an in-flight window must neither fire
   * the timer afterward nor hang the awaiting check-in/serviceWake. Extracted as
   * its own method so tests can stub the wait (and inject activity during it).
   */
  private async holdWakeWindow(_instance: StrandInstance, windowMs: number): Promise<void> {
    if (windowMs <= 0) return;
    await new Promise<void>((resolve) => {
      const waiter = { timer: undefined as unknown as ReturnType<typeof setTimeout>, resolve };
      waiter.timer = setTimeout(() => {
        this.windowWaiters.delete(waiter);
        resolve();
      }, windowMs);
      this.windowWaiters.add(waiter);
    });
  }

  /**
   * Clear every in-flight wake window: cancel its timer and resolve its promise
   * so any awaiting check-in/serviceWake completes promptly rather than hanging
   * past teardown. Called from {@link cleanup}.
   */
  private clearWindowWaiters(): void {
    for (const waiter of this.windowWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
    this.windowWaiters.clear();
  }

  /**
   * Add a strand with its sApp configuration.
   * The hosting application must provide the sApp schema when creating a strand.
   *
   * This is the ATTACH half only — it starts the local instance and never publishes the
   * `Strand` row. A joiner (the row arrived over the control network) wants exactly this; a
   * FOUNDER wants {@link foundStrand}, which publishes and attaches in one resumable call.
   * With no explicit `founder` flag, founder-ness is derived from the row's
   * `FounderPeerId` (see {@link StrandConfig.founder}) — so attaching a row THIS machine
   * published (e.g. re-attaching its own orphan after a restart) founds it, and attaching
   * anyone else's row joins, without the caller needing to know which it is.
   *
   * A joined row (no `founder: true`) this party's control database does not name — a
   * strand joined from another party — is remembered in the node's joined-strand store, so it
   * is re-offered as `strand:discovered` after a restart, and published party-wide by an
   * owner machine's reconcile pass (see {@link forgetJoinedStrand}).
   *
   * A rejected call leaves nothing running but DOES leave the sApp config
   * registered, deliberately: both an explicit retry and the {@link StrandWatcher}'s
   * automatic relaunch need it. A failed launch here hands the strand back to that
   * relaunch — `StrandWatcher.forgetStrand` drops the id from the watcher's
   * `knownStrands`, records the backoff and wakes the watcher when it expires, so the
   * strand is re-attempted on the same ladder a watcher-driven failure gets
   * (`min(strandWatchInterval, 5 s) * 2^(failures-1)`, capped at 5 minutes). Because the
   * config stays registered, the retry takes `handleStrandAdded`'s auto-launch branch:
   * what the app sees is `strand:error` per failed retry and `strand:started` when one
   * succeeds, never a second `strand:discovered`. {@link detachStrand} (reached via
   * {@link stopStrand}) is what abandons a strand for good, and its stop suppresses the
   * strand in the watcher so this retry cannot resurrect it — a call to THIS method lifts
   * that suppression again, since an explicit claim is a deliberate reversal of the
   * deliberate stop.
   *
   * A launch refused on its app schema (`AppSchemaRefusedError`: the schema can never apply
   * to the tables the strand holds, such as a `not null` column with no default added to a
   * table with rows) is not handed to the relaunch, since every relaunch would fail the same
   * way after a full start-up. The strand is suppressed in the watcher instead, and the next
   * call to this method lifts that: a claim is the only way the registered schema changes,
   * so a different schema launches, and the same one makes one more attempt. A storage
   * replica this claim tried to give the schema in place keeps running and stays known to
   * the watcher.
   */
  async addStrand(config: StrandConfig): Promise<StrandInstance> {
    if (!this._running) {
      throw new Error('CadreNode not running');
    }

    const { strandRow, sAppConfig, founder, partyMemberPrivateKey } = config;
    // Before anything is recorded: an unusable id must not leave a registered sApp
    // config behind, and must not lift a suppression this node set deliberately.
    assertStrandScopeKey(strandRow.Id);
    if (partyMemberPrivateKey !== undefined && strandRow.Type !== 'c') {
      // Only a closed strand seats a Member/Manager, so an open launch would drop this
      // key silently. Refuse instead: the caller has confused the party identity key
      // with something an open strand uses, and a silent drop hides that.
      throw new Error(
        `addStrand(${strandRow.Id}): partyMemberPrivateKey belongs to a CLOSED strand ` +
        `(Type 'c'), but this row is Type '${strandRow.Type}' — an open strand seats no ` +
        'Member/Manager, so the key would be ignored.'
      );
    }

    // A row this node offered itself came from the control table or is already a
    // remembered join, and a row this node founds is not a join, so only a joined row
    // from elsewhere can be a new join to remember. A founded row recorded here would
    // come back after a restart with null founder columns and relaunch as a joiner.
    // Captured before the backlog delete below.
    const rememberable = founder !== true && !this.discoveredStrands.has(strandRow.Id);

    // Store sApp config for this strand. The strand is claimed now, so it leaves the
    // unclaimed backlog — a later `getDiscoveredStrands()` drain must not re-offer it.
    this.sAppConfigs.set(strandRow.Id, sAppConfig);
    this.discoveredStrands.delete(strandRow.Id);
    // A claim also overrides any earlier `stopStrand` of this id: the watcher must track
    // the strand again, or a party-wide removal would never stop it here.
    this.strandWatcher?.unsuppressStrand(strandRow.Id);
    this.strandWatcher?.sAppIdLearned(strandRow.Id);
    log('Registered sAppConfig for strand %s (sApp: %s, founder: %s)',
      strandRow.Id, sAppConfig.id, founder ?? 'derived');

    // Before the launch, so a foreign strand whose launch fails, or whose app is killed
    // mid-launch, is still offered again: by the watcher's retry and by the next start.
    if (rememberable) {
      await this.rememberForeignStrand(strandRow);
    }

    // An unset `founder` is DERIVED from the row inside launchStrand (this node founds
    // iff the row's FounderPeerId is its own peer id); an explicit flag wins — the
    // formation/responder flows pass one deliberately, since their consent-seated rows
    // carry a null column. See StrandConfig.founder. Same rule for the explicit
    // partyMemberPrivateKey: it wins over the StrandPartyKey control-row read.
    // Only the launch is wrapped, NOT the first-sync wait below: a wait that times out
    // rejects with the retryable StrandAwaitingFirstSyncError and deliberately leaves the
    // instance running, so there is nothing to re-offer and forgetting it would only have
    // the watcher re-enter a launch for a strand that is already up.
    let instance: StrandInstance;
    try {
      instance = await this.launchStrand(strandRow, sAppConfig, founder, partyMemberPrivateKey);
    } catch (error) {
      // Hand the strand back to the watcher's retry ladder. Harmless on the founder path
      // (`foundStrand` → `publishStrand` + this call), where the watcher may never have
      // offered the strand: the `knownStrands` delete is a no-op and the recorded backoff
      // only delays the watcher's own first attempt by one ladder step, which is what
      // should happen right after an attempt that just failed.
      //
      // NOTE: the retry relaunches from the CONTROL row (or, for a strand joined from
      // another party, the remembered join) plus the registered config, not
      // from the row and arguments passed here — so a caller that enriched either (a
      // synthetic `MemberPrivateKey`, an explicit `founder` or `partyMemberPrivateKey`)
      // is retried with less than it asked for. Inert today: founder-ness re-derives from
      // `FounderPeerId`, the party key re-reads from `StrandPartyKey`, and the row's
      // shared `MemberPrivateKey` is read only by the founder bootstrap. If a joiner
      // launch ever starts depending on that key, gate this hand-back on the passed row
      // matching the control one.
      if (this.suppressIfAppSchemaRefused(strandRow.Id, sAppConfig, error) && this.strandManager.getInstance(strandRow.Id)) {
        // A storage replica this claim tried to give the schema in place keeps running, so the
        // watcher keeps it known: its removed-strand loop must still detach it on a party-wide removal.
        throw error;
      }
      this.strandWatcher?.forgetStrand(strandRow.Id);
      throw error;
    }

    // The first-sync write gate: a JOINING machine's database is withheld until it has
    // received the strand's Header from another member, because a write before that
    // forks every table it touches (see strand-first-sync-gate.ts). Waiting here is what
    // lets an app write straight after `addStrand` resolves — the reference chat apps
    // do — so the default is to wait, bounded by `strandFirstSync.timeoutMs`. A timeout
    // rejects with the retryable `StrandAwaitingFirstSyncError` and leaves the launch
    // up: this same call, made again once a member is reachable, completes the attach
    // (the tracked-instance path above returns the still-syncing instance, and this
    // wait picks it up). Founders and machines that already hold the Header resolve at
    // once. Only a LIVE gated instance is waited on — a hibernating one is returned as
    // it always was (no database either; a wake publishes it).
    //
    // A strand whose database is already out but whose party the membership loop found no seat
    // for is waited on too, so this call rejects with `StrandSeatUnobtainableError` rather than
    // resolving a strand every write to which is refused: `isAwaitingFirstSync` answers false
    // once the database goes to the app, and the wait's own fast path is what turns the recorded
    // seat into that rejection. `publishedWithoutSeat` and not the recorded seat alone, so a
    // HIBERNATING strand carrying the seat its last run established is still returned rather
    // than waited on — see that predicate.
    if (config.awaitFirstSync !== false
      && (this.strandManager.isAwaitingFirstSync(strandRow.Id) || publishedWithoutSeat(instance))) {
      await this.strandManager.whenWritable(strandRow.Id, { timeoutMs: this.config.strandFirstSync?.timeoutMs });
    }
    return instance;
  }

  /**
   * Resolve once a launched strand is writable — its database published to the app and
   * its status `'active'` — or reject with the retryable `StrandAwaitingFirstSyncError`
   * after `timeoutMs` (default `strandFirstSync.timeoutMs`, else
   * `DEFAULT_STRAND_FIRST_SYNC_TIMEOUT_MS`). The promise form of the `strand:writable`
   * event, for a caller that attached without waiting ({@link StrandConfig.awaitFirstSync}
   * `false`) or that holds a strand the watcher launched. Resolves immediately for a
   * strand that is already writable; rejects immediately for one this node does not run.
   * A hibernating strand is not woken — wake it first if that is what is wanted.
   *
   * On a closed strand whose seat the membership loop cannot obtain it rejects with
   * `StrandSeatUnobtainableError` instead: the strand is readable, its writes are refused, and
   * `reason` names the remedy. Unlike the first-sync rejection that is NOT answered by calling
   * again, so a caller that retries one must tell the two apart.
   */
  async whenStrandWritable(strandId: string, options?: { timeoutMs?: number }): Promise<StrandInstance> {
    return await this.strandManager.whenWritable(strandId, {
      timeoutMs: options?.timeoutMs ?? this.config.strandFirstSync?.timeoutMs
    });
  }

  /**
   * Switch a strand between offline mode, where a commit resolves once the transaction is queued on
   * this machine, and online mode (docs/strands/writes.md → "Offline mode"). Affects transactions begun from
   * now on; one already open keeps the acknowledgement it began with. The mode belongs to the strand:
   * a hibernating strand takes it at its next build, and it lasts across hibernation and every
   * rebuild until the process exits, after which the strand starts in `strandOffline.initialMode`.
   *
   * @throws StrandOfflineUnavailableError when `CadreNodeConfig.strandOffline` is not configured.
   * @throws when this node does not run the strand.
   */
  setStrandOfflineMode(strandId: string, mode: StrandOfflineMode): void {
    if (!this.config.strandOffline) {
      throw new StrandOfflineUnavailableError(strandId);
    }
    this.strandManager.setOfflineMode(strandId, mode);
  }

  /**
   * A strand's offline mode ({@link setStrandOfflineMode}); `'online'` on a node without
   * `strandOffline`. The queue's own view, with what it holds, is `strand.database.offline.queueState()`.
   *
   * @throws when this node does not run the strand.
   */
  getStrandOfflineMode(strandId: string): StrandOfflineMode {
    return this.strandManager.offlineMode(strandId);
  }

  /**
   * The party's other machines known to STORE `strandId` (each has a `StrandPeer` row for it whose
   * role says it serves; a client's row is read and skipped) with no open connection from this
   * node's strand node: what a queued transaction reporting
   * `waitingFor: 'cohort'` may be waiting for, by control peer id (`listMachines`, `removeMachine`)
   * and strand peer id (docs/strands/writes.md → "Waiting for the party's own machines"). Empty on a
   * strand not running here, and on a node offering no offline mode. Nothing releases the wait on
   * its own: the transaction is safe in the journal, and removing the machine is the user's call.
   */
  getUnreachedStrandMachines(strandId: string): readonly PartyStrandPeer[] {
    return this.strandManager.unreachedPartyMachines(strandId);
  }

  /**
   * Publish a strand row to the shared control database under this node's own
   * owner identity, so other cadre members discover it via control-network
   * sync (their {@link StrandWatcher} fires `strand:discovered`).
   *
   * **Founding a strand is TWO steps** — this one (publish the row cadre-wide) and
   * {@link addStrand} (start the local instance, `founder: true` to write the strand's
   * `Header`/founding membership). `addStrand` deliberately omits the insert: it only
   * starts the LOCAL instance, whereas publishing makes the strand visible cadre-wide. A
   * discovering peer only does `addStrand` (the row already exists). Callers founding a
   * strand should use {@link foundStrand}, which performs both steps and is safe to
   * re-run — hand-rolling the pair is what left strands half-founded when an app was
   * killed between them.
   *
   * **Idempotent for identical content.** A live row whose `(Type, MemberPrivateKey)` match
   * the arguments is the state this call would have produced, so the call logs and returns
   * that row instead of writing — a publish interrupted after it committed can be repeated.
   * DIFFERENT content on the same id throws, naming the columns that differ, rather than
   * surfacing the raw `UNIQUE constraint failed: Strand.Id`: silently accepting it would
   * let a retry reopen a closed strand or swap the key gating its reads. The read and the
   * insert are not atomic, so a concurrent founder (two machines of one party, same id) is
   * caught on the insert's uniqueness rejection and resolved the same way — re-read, no-op
   * on a match, rethrow otherwise. Never an overwrite either way.
   *
   * A tombstoned strand is NOT resurrected here: {@link unpublishStrand} deletes the row, so
   * the idempotent branch is unreachable and the ordinary publish path re-seats it, exactly
   * as that method documents.
   *
   * **Already stuck on `UNIQUE constraint failed: Strand.Id`?** The row is already published
   * — attach, do NOT republish: `addStrand` (or {@link foundStrand}) with the id and, for a
   * closed strand, the `MemberPrivateKey` read back from the row. `unpublishStrand` + a
   * fresh publish also clears it for an OPEN strand, but is destructive for a closed one
   * (the key exists nowhere else). No app-data wipe is needed for either.
   *
   * The insert is signed through this node's owner signer ({@link getOwnerSigner}), in one
   * approval and one control transaction with a closed strand's party key
   * ({@link ControlDatabase.insertFoundingRows}). The signer's key is persisted on the row
   * as `FounderOwnerKey` (the schema pins the column to the verified signer), and this node's
   * peer id as `FounderPeerId` (bound into the signature), which is what later lets any
   * launch derive "this machine is the founder" from the row alone.
   * The key must be enrolled in `OwnerKey` (e.g. via {@link ControlDatabase.ensureOwnerKey}
   * at genesis) or the schema's `Strand.AuthorizedInsert` constraint rejects the write.
   * Failing loudly here is intentional: a silently-unpublished strand would run
   * as a local-only island that no peer could ever discover or join.
   *
   * A CLOSED strand's publish also seats this party's own membership identity key —
   * the `StrandPartyKey` row {@link ensureStrandPartyKey} documents — which is what the
   * founder bootstrap derives `Member.Key`/`Manager.MemberKey` from; a key the party already
   * holds for the id is kept. The
   * `memberPrivateKey` ARGUMENT stays the strand-wide read secret formation hands to
   * joiners; it derives nobody's identity.
   *
   * @param strandId - Unique strand identifier (typically the same id passed to
   *   {@link addStrand}).
   * @param type - `'o'` for open (default) or `'c'` for closed.
   * @param memberPrivateKey - Optional shared membership (read) key for a closed strand.
   * @param sign - The `sign` of an owner approval the caller already holds
   *   ({@link getOwnerSigner}), so a larger action asks once; omitted, this asks for its own.
   * @returns The live `Strand` row — the one just inserted, or the matching one already
   *   there. A closed strand's caller should carry THIS row's `MemberPrivateKey` forward:
   *   on a repeat it is the stored key, not the argument.
   * @throws if the node is not started, has no owner signer wired, the id is blank or
   *   unusable as a storage scope key (`InvalidStrandIdError` — see `storage-scope.ts`), a
   *   row with the same id holds different content, or the control DB rejects the
   *   (unauthorized) insert.
   */
  async publishStrand(strandId: string, type: 'o' | 'c' = 'o', memberPrivateKey?: string, sign?: OwnerSign): Promise<StrandRow> {
    const signer = this.requireOwnerSigner(`publish strand ${strandId}`);
    const desired = this.founderStrandRow(strandId, type, memberPrivateKey, signer);
    const trimmed = desired.Id;

    // Read first rather than leaning on the insert's collision for BOTH readings. The
    // ordinary resume (an app killed after its own publish committed) then needs no error
    // matching at all: the collision path can only recognise itself by the engine's message
    // TEXT (see isStrandIdConflict), and an upstream reword there must degrade the RARE race,
    // not the common resume. It also spends no stamp or signature on a known no-op.
    const existing = await this.controlDatabase!.queryStrand(trimmed);
    if (existing) {
      // NOTE: reads local converged state, and `queryStrand` does not filter rows whose
      // StampId a Revocation has retired. So on a sibling that still physically holds a row
      // deleted elsewhere while ALONE (the delete-while-alone gap in docs/cadre/control-convergence.md),
      // an owner-signed republish now no-ops onto that doomed row instead of re-seating the
      // id under a fresh stamp. Harmless while that gap is itself unresolved — both
      // behaviours end at the same unconverged state — but if delete-while-alone ever gains
      // real replay, filter retired stamps here (queryStrandStampId + the Revocation read)
      // so a re-seat is not mistaken for a repeat.
      const matched = requireMatchingStrandRow(existing, desired, 'is already published');
      log('publishStrand(%s): already published (type %s) with identical content — no-op', trimmed, type);
      // A closed strand THIS machine published must hold a party key (its own membership
      // identity — see ensureStrandPartyKey). Insert-if-absent, so the ordinary repeat
      // is a read-only no-op and a closed row stored without its key heals here. A row
      // another machine published is that machine's to mint for.
      if (type === 'c' && this.isSelfFoundedRow(matched)) {
        await this.ensureStrandPartyKey(trimmed, undefined, sign);
      }
      return matched;
    }

    return (await this.writeFoundingRows(desired, undefined, signer, sign)).strandRow;
  }

  /**
   * The `Strand` row this machine publishes for `strandId`, as {@link publishStrand} and
   * {@link foundStrand} write it: the id trimmed and checked, this node's owner key and peer id
   * as its founder.
   */
  private founderStrandRow(strandId: string, type: 'o' | 'c', memberPrivateKey: string | undefined, signer: OwnerSigner): StrandRow {
    // Trim/reject here so the id that lands matches the one unpublishStrand looks up: it
    // trims too, and an untrimmed row would be unreachable by the same string.
    const trimmed = requireNonBlank(strandId, 'strand id');
    // Refuse an unusable id HERE, not only at launch. `addStrand` already asserts, but it
    // runs after this row is written, and this row replicates: an id no node can turn into
    // a storage scope key would otherwise reach the whole party's control database and be
    // declined once per member. Asserted after the trim so the id checked is the id stored.
    assertStrandScopeKey(trimmed);
    // FounderPeerId records THIS machine as the founder, which is what later lets a relaunch
    // derive founder-ness; ControlDatabase.insertFoundingRows writes the same id (its own node's).
    return {
      Id: trimmed,
      Type: type,
      MemberPrivateKey: memberPrivateKey ?? null,
      FounderOwnerKey: signer.publicKey,
      FounderPeerId: this.controlNode!.peerId.toString(),
    };
  }

  /**
   * The write half of {@link publishStrand} and {@link foundStrand}: under one owner approval,
   * insert `desired`, a closed strand's party key and the requested invitation in one control
   * transaction ({@link ControlDatabase.insertFoundingRows}), adopting a matching row a
   * concurrent founder landed first. Reads nothing first: the caller has just read the
   * `Strand` row, and a stored key or row is resolved from the insert's own rejection.
   */
  private async writeFoundingRows(
    desired: StrandRow,
    invite: FoundingInvite | undefined,
    signer: OwnerSigner,
    sign?: OwnerSign
  ): Promise<FoundingWrite> {
    const action = invite
      ? `Publish the strand ${desired.Id} to the cadre, with an invitation to the app ${invite.sAppId}`
      : `Publish the strand ${desired.Id} to the cadre`;
    return await withinOwnerApproval(signer, { partyId: this.partyId, action }, sign,
      (approved) => this.insertOrAdoptFounding(desired, invite, signer, approved));
  }

  /** {@link writeFoundingRows} inside its approval. */
  private async insertOrAdoptFounding(
    desired: StrandRow,
    invite: FoundingInvite | undefined,
    signer: OwnerSigner,
    sign: OwnerSign
  ): Promise<FoundingWrite> {
    let partyKey: string | undefined;
    try {
      partyKey = await this.seatFoundingRows(desired, invite, signer, sign);
    } catch (error) {
      // Only the uniqueness collision is a candidate for the idempotent reading; every
      // other rejection (unauthorized signer, retired stamp) must keep surfacing.
      if (!isStrandIdConflict(error, 'Strand')) {
        throw error;
      }
      const strandRow = await this.adoptConcurrentFounding(desired, error);
      // The rejection rolled the invitation back with the row; a caller asking for one gets one.
      if (invite) {
        await this.publishFoundingInviteIfAbsent(strandRow.Id, invite, sign);
      }
      return { strandRow };
    }
    log('Published strand %s (type %s) to control DB under owner %s', desired.Id, desired.Type, signer.publicKey);
    if (invite) {
      this.invitationPublished(invite.token, invite.expiresAtMs);
    }
    return { strandRow: desired, partyKey };
  }

  /**
   * Insert `desired`'s founding rows, minting a closed strand's party key — this party's own
   * membership identity, which the founder bootstrap derives `Member`/`Manager` from, distinct
   * from the row's shared `MemberPrivateKey` read secret. A key already stored for the id with
   * no strand row (one {@link ensureStrandPartyKey} seated, which it would adopt too) refuses
   * that transaction whole; the rows are then written again without a key.
   *
   * @returns The party key this seated; undefined when it seated none, so the launch reads the stored one.
   */
  private async seatFoundingRows(
    desired: StrandRow,
    invite: FoundingInvite | undefined,
    signer: OwnerSigner,
    sign: OwnerSign
  ): Promise<string | undefined> {
    const controlDatabase = this.controlDatabase!;
    const strand = { id: desired.Id, type: desired.Type, memberPrivateKey: desired.MemberPrivateKey ?? undefined };
    // A plain `publishStrand` begins no founding, and the commit then counts toward none.
    const actionIds = [actionId('strand-founding', desired.Id), ...(invite ? [invitationActionId(invite)] : [])];
    if (desired.Type !== 'c') {
      await controlDatabase.insertFoundingRows({ strand, formationInvite: invite }, signer.publicKey, sign, { actionIds });
      return undefined;
    }
    const partyKey = await generateStrandMemberKey();
    try {
      await controlDatabase.insertFoundingRows({ strand, partyKey, formationInvite: invite }, signer.publicKey, sign, { actionIds });
      return partyKey;
    } catch (error) {
      if (!isStrandIdConflict(error, 'StrandPartyKey')) {
        throw error;
      }
      log('publishStrand(%s): this party already holds a key for the id; publishing the row and adopting that key', desired.Id);
      await controlDatabase.insertFoundingRows({ strand, formationInvite: invite }, signer.publicKey, sign, { actionIds });
      return undefined;
    }
  }

  /**
   * Resolve a founding refused on `Strand.Id`: re-read the row that landed and adopt it when it
   * matches `desired` — a concurrent founder, such as two machines of one party on one id —
   * or throw naming the columns that differ.
   */
  private async adoptConcurrentFounding(desired: StrandRow, error: unknown): Promise<StrandRow> {
    const landed = await this.controlDatabase!.queryStrand(desired.Id);
    if (!landed) {
      // Collided, yet no row is readable: not the race this branch handles (a row
      // deleted between the rejection and the re-read, or a stale local view). Surface
      // the original rather than guessing.
      throw error;
    }
    log('publishStrand(%s): lost a concurrent founding race; re-read the landed row', desired.Id);
    return requireMatchingStrandRow(landed, desired, 'landed concurrently from another founder');
  }

  /**
   * Publish a founding's invitation on its own, bound to `strandId`, for a founding that adopted
   * a stored row rather than writing its own — unless the invitation is already stored, bound to
   * this strand, as a repeat of a founding whose transaction committed leaves it.
   *
   * @param sign - The open approval's `sign`; omitted, the publish asks for its own.
   */
  private async publishFoundingInviteIfAbsent(strandId: string, invite: FoundingInvite, sign?: OwnerSign): Promise<void> {
    if ((await this.controlDatabase!.queryFormationInvite(invite.token))?.strandId === strandId) {
      log('foundStrand(%s): the invitation is already published', strandId);
      this.invitationPublished(invite.token, invite.expiresAtMs);
      return;
    }
    const { token, sAppId, ...options } = invite;
    await this.publishFormationInvite(token, sAppId, { ...options, strandId }, sign);
  }

  /**
   * Found a strand — publish its row cadre-wide AND start the local instance as its
   * founder — in one resumable call. The single entry point for creating a strand; a
   * caller joining one someone else founded uses {@link addStrand} alone.
   *
   * The publish is one control transaction under one owner approval: the `Strand` row, a
   * closed strand's `StrandPartyKey` row, and the invitation in
   * {@link FoundStrandConfig.formationInvite} when one is given. The start then uses the party
   * key the publish seated rather than reading it back.
   *
   * Safe to re-run from any point of interruption, which hand-rolling
   * {@link publishStrand} + {@link addStrand} is not. Either half can already have
   * happened:
   *
   * - **row already published** → the stored row is adopted rather than re-published, so a
   *   run killed after the insert committed no longer dies on
   *   `UNIQUE constraint failed: Strand.Id`. For a closed strand the row's STORED
   *   `MemberPrivateKey` wins over `config.memberPrivateKey`: a caller that mints a key per
   *   attempt (as the reference apps do) would otherwise present a key that does not match
   *   the membership already seated in the strand.
   * - **instance already running** → the tracked instance is returned, and — because the
   *   `Strand` row records its founding machine (`FounderPeerId`) — a founder request
   *   against an instance that was first launched as a joiner now runs the (idempotent,
   *   insert-if-absent) founder bootstrap on it rather than silently skipping it
   *   ({@link StrandInstanceManager.foundExistingStrand}). So a strand that something else
   *   attached first — the reference RN app's `strand:discovered` handler after a restart,
   *   or this node's own {@link StrandWatcher} poll winning `launchStrand`'s
   *   `resolveCohortSeed` window — still ends up with its `Strand.Header` written.
   *
   * Founder-ness is resolved FROM THE ROW, not assumed: this machine founds iff the
   * resolved row's `FounderPeerId` is its own peer id. A fresh publish records this
   * machine, so the common path founds; a machine that lost a concurrent founding race to
   * a sibling adopts the sibling's row and ATTACHES instead — deliberately, since two
   * machines bootstrapping the same strand on separate replicas is the double-`Header`
   * hazard. The returned {@link FoundStrandResult.founded} says which happened.
   *
   * `Type` is compared, not adopted: a stored row of the other type means the caller and
   * the control plane disagree about what this strand IS, so it throws.
   *
   * **Returning after the publish.** `foundStrand(config, { background: true })` resolves
   * once the row is published and continues the local start in
   * {@link FoundStrandBackgroundResult.ready}, for a caller that needs only the row (an
   * invitation reads just its id and membership key). Publish errors still reject the call
   * itself. A joiner that redeems an invitation to a closed strand before its start finishes
   * is refused with the retryable `host-strand-not-running` and the token stays unspent:
   * {@link requestJoin} retries that on its backoff, while {@link formStrand} throws it to its
   * caller once every machine the invitation names has refused.
   *
   * @returns The instance AND the row the strand actually runs under — read the membership
   *   key from the returned row, not from a freshly minted one ({@link FoundStrandResult}).
   * @throws if the node is not started, the id is blank, a published row of the same id has
   *   a different `Type`, or either half rejects.
   */
  foundStrand(config: FoundStrandConfig): Promise<FoundStrandResult>;
  /**
   * Publish the strand's row as {@link foundStrand} does, and resolve once it is published;
   * the local start continues in {@link FoundStrandBackgroundResult.ready}.
   *
   * @throws as the default form does for the publish half; the start's own failure rejects
   *   `ready` instead.
   */
  foundStrand(config: FoundStrandConfig, options: FoundStrandOptions): Promise<FoundStrandBackgroundResult>;
  async foundStrand(
    config: FoundStrandConfig,
    options?: FoundStrandOptions
  ): Promise<FoundStrandResult | FoundStrandBackgroundResult> {
    const tTotal = performance.now();
    const published = await this.publishFoundingRow(config);
    const { strandRow, founded, actionId } = published;
    const logTotal = () => timing(`[foundStrand:${strandRow.Id}] total: ${Math.round(performance.now() - tTotal)}ms`);
    if (options?.background) {
      const ready = this.attachFoundingRow(published, config);
      // Without a handler here, a caller that only wanted the row would get an unhandled
      // rejection. The caller still sees the rejection on `ready` itself.
      void ready.catch((error: unknown) => {
        log('foundStrand(%s): background start did not complete; the strand stays published: %o',
          strandRow.Id, error);
      });
      logTotal();
      return { strandRow, founded, actionId, ready };
    }
    const instance = await this.attachFoundingRow(published, config);
    logTotal();
    return { instance, strandRow, founded, actionId };
  }

  /**
   * The publish half of {@link foundStrand}: adopt the stored row or publish a new one, and
   * derive whether this machine founds it. Every check that can refuse the founding is here,
   * so both forms of `foundStrand` reject on it before returning.
   */
  private async publishFoundingRow(config: FoundStrandConfig): Promise<FoundingPublish> {
    const { strandId, type = 'o', memberPrivateKey, formationInvite, sAppConfig } = config;
    if (!this._running || !this.controlDatabase) {
      throw new Error(`CadreNode must be started before attempting to found strand ${strandId}`);
    }
    const controlDatabase = this.controlDatabase;
    const trimmed = requireNonBlank(strandId, 'strand id');
    const invite: FoundingInvite | undefined = formationInvite && { ...formationInvite, sAppId: sAppConfig.id };
    const timed = <T>(step: string, op: () => Promise<T>) => timedStep('foundStrand', trimmed, step, op);
    const published = await timed('queryStrand', () => controlDatabase.queryStrand(trimmed));
    const { strandRow, partyKey } = published
      ? await this.resumeFounding(published, type, memberPrivateKey, invite)
      : await timed('publishStrand', () => this.publishFoundingStrand(trimmed, type, memberPrivateKey, invite));
    // Derived, not hardcoded `true`: adopting a row another machine published means that
    // machine runs the bootstrap — this one must attach or it would write a second Header.
    const founded = this.isSelfFoundedRow(strandRow);
    if (!founded) {
      log('foundStrand(%s): the stored row names a different machine as founder ' +
        '(FounderPeerId is not this node\'s peer id) — attaching as a joiner; ' +
        'the founder bootstrap runs on that machine', trimmed);
      this.strandFoundings?.withdraw(trimmed);
    }
    return { strandRow, founded, partyKey, actionId: founded ? this.strandFoundings?.published(trimmed) : undefined };
  }

  /** {@link publishFoundingRow} when no row is stored: write the founding rows under this node's owner. */
  private async publishFoundingStrand(
    strandId: string,
    type: 'o' | 'c',
    memberPrivateKey: string | undefined,
    invite: FoundingInvite | undefined
  ): Promise<FoundingWrite> {
    const signer = this.requireOwnerSigner(`publish strand ${strandId}`);
    const desired = this.founderStrandRow(strandId, type, memberPrivateKey, signer);
    // Before the commit, which is counted toward the actions as it lands.
    this.strandFoundings?.begin(strandId);
    if (invite) {
      this.invitationActions?.begin(invite.token, invite.expiresAtMs);
    }
    try {
      return await this.writeFoundingRows(desired, invite, signer);
    } catch (error) {
      this.strandFoundings?.withdraw(strandId);
      if (invite) {
        this.invitationActions?.withdraw(invite.token);
      }
      throw error;
    }
  }

  /**
   * {@link publishFoundingRow} over a stored row: adopt it ({@link adoptPublishedStrand}), then
   * publish the requested invitation on its own, under its own approval.
   */
  private async resumeFounding(
    published: StrandRow,
    type: 'o' | 'c',
    memberPrivateKey: string | undefined,
    invite: FoundingInvite | undefined
  ): Promise<FoundingWrite> {
    const strandRow = this.adoptPublishedStrand(published, type, memberPrivateKey);
    if (invite) {
      await timedStep('foundStrand', strandRow.Id, 'publishFormationInvite',
        () => this.publishFoundingInviteIfAbsent(strandRow.Id, invite));
    }
    return { strandRow };
  }

  /**
   * The start half of {@link foundStrand}. Its timing lines (`addStrand: start`, then the
   * duration or `failed after`) are logged when the start settles, also in the background
   * form, so a start that hangs still shows as a start line with no end line.
   *
   * A party key the publish half just seated is handed to the launch, which would otherwise
   * read back the row the same founding wrote.
   */
  private async attachFoundingRow(
    { strandRow, founded, partyKey }: FoundingPublish,
    { sAppConfig, awaitFirstSync }: FoundStrandConfig
  ): Promise<StrandInstance> {
    const instance = await timedStep('foundStrand', strandRow.Id, 'addStrand',
      () => this.addStrand({ strandRow, sAppConfig, founder: founded, awaitFirstSync, partyMemberPrivateKey: partyKey }));
    if (founded) {
      await this.listBlocksOfRunningFounder(instance);
    }
    return instance;
  }

  /**
   * Have the blocks of a strand listed for its founding record when this machine was already running
   * it as its founder: its bootstrap ran before the record began. Running it again writes nothing
   * and reports it complete. A strand with no live database is listed when it is next built.
   */
  private async listBlocksOfRunningFounder({ strandId, database }: StrandInstance): Promise<void> {
    if (!database || !this.strandFoundings?.blocksDue(strandId)) {
      return;
    }
    try {
      await this.strandManager.ensureFounderBootstrap(strandId);
    } catch (error) {
      log('foundStrand(%s): the strand runs, but its blocks could not be listed for its action; the next launch lists them: %o', strandId, error);
    }
  }

  /**
   * Resume onto an already-published `Strand` row: keep its stored content, reject a type
   * disagreement. The stored `MemberPrivateKey` is authoritative — see {@link foundStrand}
   * for why a caller-minted key must lose here (and why that is NOT the same rule as
   * {@link publishStrand}'s, which throws on a key mismatch because it is being asked to
   * WRITE that key, not to resume onto what already exists).
   */
  private adoptPublishedStrand(
    published: StrandRow,
    type: 'o' | 'c',
    memberPrivateKey?: string
  ): StrandRow {
    if (published.Type !== type) {
      throw new Error(
        `Cannot found strand ${published.Id} as type '${type}': it is already published as ` +
        `type '${published.Type}'. Reconcile deliberately rather than re-founding — a ` +
        'published open strand cannot be closed, nor a closed one opened, by re-publishing.'
      );
    }
    if (memberPrivateKey !== undefined && memberPrivateKey !== published.MemberPrivateKey) {
      log('foundStrand(%s): already published — resuming on the STORED MemberPrivateKey; ' +
        'the supplied key is discarded (read it back from the returned instance)', published.Id);
    } else {
      log('foundStrand(%s): already published (type %s) — adopting the stored row', published.Id, type);
    }
    return published;
  }

  /**
   * Remove this party's `Strand` row from the shared control database — the owner-signed
   * inverse of {@link publishStrand}.
   *
   * Party-wide, unlike {@link stopStrand}, which only stops the strand on THIS node: every
   * cadre node watching the table hears the row's removal and stops its own instance (a
   * machine outside the `Strand` block's cohort, on a cadre larger than 16, only at its
   * watcher's backstop read, default 5 minutes). This node converges immediately — the
   * method forces a watcher run and stops any still-running local instance before resolving. Removing the row
   * removes OUR party's participation only: other parties in the strand keep their own
   * rows and the strand network carries on, so no cross-party sign-off is involved — this
   * is an owner-signed control-plane write like every other, not "destroy the network".
   *
   * Irreversible for a closed strand (`Type='c'`): the row carries `MemberPrivateKey`,
   * this party's read secret for that network, and the strand's `StrandPartyKey` row —
   * this party's own membership identity, removed (and tombstoned) in the SAME
   * transaction — is stored nowhere else either. With both gone the party can never
   * again sign as its seated member/manager there, and a re-published row mints a fresh
   * identity that does not match the membership already written into the strand's RBAC
   * layer. The strand id itself is NOT
   * blacklisted: a fresh owner-signed {@link publishStrand} re-seats it under a new
   * stamp — only the unsigned consent re-seat is permanently foreclosed (the removal's
   * `Revocation` tombstone names the id, which the consent branch of
   * `Strand.AuthorizedInsert` refuses ever after). Outstanding `FormationInvite` rows
   * bound to the removed strand are unredeemable while the row is absent (the formation
   * recorder resolves the strand as missing and rejects cleanly).
   *
   * Convergence caveats, same class as {@link enrollValidationKey}'s: a sibling that has
   * not yet synced keeps running the strand until its own watcher observes the missing
   * row; a sibling whose `strandFilter` never admitted this strand never observes the
   * removal AT ALL and keeps running its instance indefinitely — opting out of watching a
   * strand is also opting out of its party-wide removal, so such a node's only stop is its
   * own local {@link stopStrand}/`unpublishStrand` call; and a removal committed while
   * ALONE (0 control connections) deletes the row local-only. The accompanying
   * `Revocation` tombstone IS queued and re-issued on the next cohort-growth edge
   * ({@link noteGuardedDelete}/{@link drainPendingRevocations}), so the stamp retirement
   * — and with it the consent re-seat foreclosure — does propagate; but the physical row
   * deletion cannot be replayed, and `queryStrands` reads raw (no retired-stamp filter),
   * so siblings that already hold the row keep running the strand until the collection
   * itself converges (logged loudly; see "Deletes made while alone" in
   * docs/cadre/control-convergence.md).
   *
   * A no-op (no throw, no tombstone) when the row is already absent — but a
   * locally-running instance of that id is still stopped.
   *
   * NOTE: control-plane only — the strand's local durable storage is retained. Stopping the
   * instance closes the `StrandDatabase` and its libp2p node but purges no blocks, so a
   * closed strand's content stays readable on disk to anyone with the data directory. If a
   * caller ever needs removal to mean "and erase the local copy", that is a separate purge
   * step, not a widening of this method.
   *
   * Refuses while the strand's offline queue on this machine holds transactions, unless
   * `options.discardQueued` (docs/strands/writes.md → "Leaving a strand with unsent transactions"). The
   * check and the discard run before the control-plane delete, so a delete refused afterwards
   * leaves the discarded transactions discarded.
   *
   * @param strandId - The `Strand` row id to remove (as passed to {@link publishStrand}).
   * @param options - `discardQueued`: withdraw the queued transactions that were never sent, and remove.
   * @throws StrandQueueNotEmptyError when the queue holds transactions and `discardQueued` is not
   *   set; nothing was removed.
   * @throws if the node is not started, has no owner signer wired, the id is blank, or
   *   the signer is not an enrolled owner (the schema's `Strand.AuthorizedDelete` rejects
   *   the write and the row survives). A rejection does NOT imply the row survived: the
   *   local stop runs after the control-plane delete has already committed, so a failure
   *   there throws over a completed removal.
   */
  async unpublishStrand(strandId: string, options?: StrandLeaveOptions): Promise<void> {
    const signer = this.requireOwnerSigner(`unpublish strand ${strandId}`);
    const trimmed = requireNonBlank(strandId, 'strand id');
    await this.settleQueueBeforeLeave(trimmed, options);
    // One approval: the strand delete and its party key's, each with its tombstone.
    const removed = await signer.approve({ partyId: this.partyId, action: `Remove the strand ${trimmed} from the cadre` },
      (sign) => this.controlDatabase!.deleteStrand(trimmed, signer.publicKey, sign));
    // Gate on `removed`: the absent-row no-op wrote nothing, so warning about an
    // unreplicated deletion there would send an operator chasing a phantom.
    if (removed && this.committedAlone()) {
      log('unpublishStrand(%s) committed while ALONE (0 control connections): the deletion is ' +
        'local-only. Its Revocation tombstone is queued for re-issue on cohort growth, but the ' +
        'row deletion itself cannot be replayed, so other nodes may keep running the strand ' +
        'until the collection converges.', trimmed);
    }
    // A refused pre-split launch left no tracked instance, so the stop below never
    // reaches detachStrand for it — clear the refusal here so a re-founded id starts clean.
    this.strandLaunchRefusals.delete(trimmed);
    // A party-wide removal: the strand's peers must not stay dial targets for a strand
    // that no longer exists (a re-published id is a fresh strand with fresh peers).
    this.forgetStrandPeers(trimmed, 'unpublishStrand');
    // Clear THIS machine's own MemberPeer binding while the strand runtime — and the
    // retained party key — is still live: the delete above already destroyed the
    // party's StrandPartyKey row, so once this process forgets the key nothing can
    // ever sign the removal again. Runs AFTER the control delete so a rejected
    // unpublish (unauthorized signer) never strips a binding the party still needs;
    // best-effort by contract (never throws) — a hibernating or unreachable strand
    // keeps the stale binding, which grants nothing today. Sibling machines observing
    // this removal via their watchers do NOT clear their own bindings (see the NOTE on
    // StrandInstanceManager.clearOwnMemberPeerBinding).
    //
    // NOTE: this makes unpublishStrand await a STRAND-NETWORK write it never used to —
    // however long that write takes to reject or commit is now added to unpublish's
    // wall-clock. Fine while strand writes fail fast on an unreachable quorum; if
    // unpublish ever starts hanging on an isolated strand, give this call its own
    // deadline rather than dropping it (a binding cleared late is still worth more than
    // one never cleared).
    await this.strandManager.clearOwnMemberPeerBinding(trimmed);
    // Converge locally before resolving rather than when the write wakes the watcher. The
    // watcher fires onStrandRemoved for a strand it tracked; the explicit teardown below
    // covers a node whose strandFilter never admitted this strand (the watcher never knew
    // it, so it will never fire). StrandInstanceManager.stopStrand no-ops on an unknown id, so the two
    // paths cannot double-stop into an error.
    //
    // detachStrand, NOT stopStrand: this is a party-wide removal, not a local abandonment
    // of a strand that still exists, so it must not SUPPRESS the id in the watcher. The
    // row is already gone — there is nothing to suppress — and an id re-published before
    // the next run's suppression cleanup would then never be offered again this session.
    // (Same reasoning as handleStrandRemoved, which also avoids stopStrand's `_running`
    // guard; here the guard is already satisfied by requireOwnerSigner above.)
    await this.strandWatcher?.forcePoll();
    if (this.strandManager.getInstance(trimmed)) {
      await this.detachStrand(trimmed);
    }
    log('Unpublished strand %s from control DB under owner %s', trimmed, signer.publicKey);
  }

  /**
   * Seat this party's own strand membership identity key — the `StrandPartyKey` row —
   * for `strandId`, minting a fresh one when none is given, and adopting the stored one
   * when a row already exists. Insert-if-absent and stable thereafter: the founding
   * `Member.Key` must not change across restarts, or the bootstrap's insert-if-absent
   * guards stop matching.
   *
   * This is the identity half of the closed-strand key split: the row's `PrivateKey` —
   * NOT the strand row's shared `MemberPrivateKey`, which formation hands to every
   * joining party — is what the founder bootstrap derives `Member.Key`/`Manager.MemberKey`
   * from. It replicates to every machine this party owns (same plaintext-at-rest stance
   * as `MemberPrivateKey`; docs/strands/keys.md → "Closed-strand member key handling") and is
   * never put on the formation wire.
   *
   * A founding seats the key in the same transaction as the strand row, not through here.
   * Called internally by {@link publishStrand}'s repeat of a published closed strand and by a
   * founder launch that finds no row, which heal a closed strand row stored without its key
   * (one seated by `ControlDatabase.insertStrand` directly, or whose key was removed); public
   * so a test harness — or a joiner flow that persists a formation-issued identity — can seat
   * a specific key deliberately.
   *
   * @param strandId - The strand the key is this party's identity for.
   * @param partyMemberPrivateKey - Optional specific key (base64 protobuf, as
   *   `generateStrandMemberKey` mints). When a row already holds a DIFFERENT key this
   *   throws — a party has one identity per strand; rotation is a deliberate
   *   remove-then-insert, not a silent swap.
   * @param sign - The `sign` of an owner approval the caller already holds; omitted, a
   *   mint asks for its own (a stored key asks for none).
   * @returns The live party key: the one just seated, or the stored one.
   */
  async ensureStrandPartyKey(strandId: string, partyMemberPrivateKey?: string, sign?: OwnerSign): Promise<string> {
    const trimmed = requireNonBlank(strandId, 'strand id');
    const signer = this.requireOwnerSigner(`seat a party key for strand ${trimmed}`);
    const existing = await this.controlDatabase!.queryStrandPartyKey(trimmed);
    if (existing !== null) {
      if (partyMemberPrivateKey !== undefined && partyMemberPrivateKey !== existing) {
        // Neither key is included: the party key is this party's membership identity secret.
        throw new Error(
          `Strand ${trimmed} already has a party key and the supplied one differs. The stored ` +
          'key is the identity the strand membership was seated under; to rotate it, remove ' +
          'the row deliberately (deleteStrandPartyKey) rather than overwriting it.'
        );
      }
      return existing;
    }
    const key = partyMemberPrivateKey ?? await generateStrandMemberKey();
    try {
      await withinOwnerApproval(signer, { partyId: this.partyId, action: `Seat this cadre's membership key for the strand ${trimmed}` }, sign,
        (approved) => this.controlDatabase!.insertStrandPartyKey(trimmed, key, signer.publicKey, approved));
    } catch (error) {
      // The read and the insert are not atomic; a concurrent seat of the same strand's
      // key can land in between. Adopt the landed row when it satisfies this request —
      // the same resolution publishStrand applies to its own read-then-insert window —
      // and rethrow every other rejection (unauthorized signer, retired stamp).
      const landed = await this.controlDatabase!.queryStrandPartyKey(trimmed);
      if (landed === null || (partyMemberPrivateKey !== undefined && partyMemberPrivateKey !== landed)) {
        throw error;
      }
      log('ensureStrandPartyKey(%s): lost a concurrent seat race; adopting the landed key', trimmed);
      return landed;
    }
    log('Seated strand party key for %s under owner %s', trimmed, signer.publicKey);
    return key;
  }

  /**
   * Resolve the party membership key a closed strand's launch threads into the founder
   * bootstrap: the explicit attach-time key when given, else the party's persisted
   * `StrandPartyKey` row, else — on the one machine the row names as founder (`FounderPeerId`)
   * — a freshly minted-and-persisted key, which seats the identity for a closed row stored
   * without one (see {@link ensureStrandPartyKey}). Everyone else resolves undefined: non-founding
   * machines never mint (no mint race between a party's machines), and only a founder
   * bootstrap needs the key at all.
   *
   * Minting does NOT repair a strand founded before the key split: its founding
   * membership was seated under the shared `MemberPrivateKey`, and nothing re-seats it —
   * the founder bootstrap refuses such a strand (`PreSplitStrandIdentityError`) instead.
   *
   * NOTE: "founding machine" here is the ROW's provenance, not the launch's resolved
   * `founder` flag — so an explicit `founder: false` over a row this machine published
   * still mints, an owner-signed write a caller that said "I am not founding" did not ask
   * for. Reached by a storage replica of a row this machine published (always a joiner,
   * see {@link launchStrand}) and kept on purpose: the party needs that identity for the
   * strand either way, the mint is insert-if-absent, and a closed-strand replica runs its
   * membership reconciler — which seats its own `MemberPeer` binding — only with a party key.
   */
  private async resolveStrandPartyKey(strand: StrandRow, explicitKey?: string): Promise<string | undefined> {
    if (explicitKey !== undefined) {
      return explicitKey;
    }
    const formed = this.formedPartyKeys.get(strand.Id);
    if (formed !== undefined) {
      this.formedPartyKeys.delete(strand.Id);
      return formed;
    }
    if (!this.controlDatabase) {
      return undefined;
    }
    const stored = await this.controlDatabase.queryStrandPartyKey(strand.Id);
    if (stored !== null) {
      return stored;
    }
    if (!this.isSelfFoundedRow(strand)) {
      return undefined;
    }
    // NOTE: founder-ness no longer waits for the owner signer, so a founding machine's launch
    // that runs before the embedder wires it throws here and the watcher retries on its backoff;
    // if that shows up as restart noise, skip the heal until `getOwnerSigner()` is set.
    // NOTE: a control write the strand watcher's launch makes in the background, not deferred
    // while a write could fork the party (`controlWriteCouldFork`): only the row's founder mints,
    // and only for a closed row stored without its key, so two machines forking `StrandPartyKey`
    // at once needs two such rows launching alone together. If this heal comes to run routinely
    // at boot, defer it the same way.
    return await this.ensureStrandPartyKey(strand.Id);
  }

  /**
   * Publish an owner-signed `FormationInvite` (open-invitation token) to the
   * shared control database, so a later {@link formStrand} redemption can be
   * validated against it (the consent branch of `Strand.AuthorizedInsert`).
   *
   * Counterpart to {@link createOpenInvitation}, which only mints the
   * out-of-band {@link OpenInvitation} envelope: persisting the matching
   * `FormationInvite` row is what makes the token *redeemable* — the host's
   * {@link ControlFormationUsageRecorder} reads it (`readToken`) to check a
   * redemption. A host minting a closed-strand invite does both (mint +
   * publish), exactly as the integration harness's `createInvitation` does.
   *
   * Signs through the same owner signer as {@link publishStrand}, whose key must be an
   * enrolled `OwnerKey`. Throws loudly if the node isn't started or has no owner signer wired.
   *
   * @param token - Invitation token (the `FormationInvite` primary key); use the
   *   `token` of the {@link OpenInvitation} from {@link createOpenInvitation}.
   * @param sAppId - The sApp a redeemed strand will use.
   * @param options - Optional `expiresAtMs` (epoch ms), `totalUses`, `validationUrl`,
   *   `strandId` (bind a closed/pre-existing host strand for provision-then-record).
   * @param sign - The `sign` of an owner approval the caller already holds; omitted, this
   *   asks for its own.
   * @returns The id of the action that follows the invitation until another machine it names could
   *   answer the guest (docs/cadre/action-progress.md → "Invitations"), for {@link actionProgress} and
   *   {@link whenActionReaches}. {@link invitationActionId} gives the same id for an invitation.
   */
  async publishFormationInvite(
    token: string,
    sAppId: string,
    options: { expiresAtMs?: number; totalUses?: number; validationUrl?: string; strandId?: string } = {},
    sign?: OwnerSign
  ): Promise<string> {
    const signer = this.requireOwnerSigner(`publish formation invite tag=${secretTag(token)}`);
    await withinOwnerApproval(signer, { partyId: this.partyId, action: `Publish an invitation to the app ${sAppId}` }, sign,
      async (approved) => {
        // Before the commit, which is counted toward the action as it lands.
        this.invitationActions?.begin(token, options.expiresAtMs);
        try {
          await this.controlDatabase!.insertFormationInvite(token, sAppId, signer.publicKey, approved, options,
            { actionIds: [invitationActionId({ token })] });
        } catch (error) {
          this.invitationActions?.withdraw(token);
          throw error;
        }
      });
    this.invitationPublished(token, options.expiresAtMs);
    log('Published formation invite tag=%s (sApp %s) under owner %s', secretTag(token), sAppId, signer.publicKey);
    return invitationActionId({ token });
  }

  /**
   * Say which addresses an invitation is handed out with, when that is not the list
   * {@link createOpenInvitation} gave it on this node since it started: an app that replaces the list,
   * publishes an invitation minted elsewhere, or publishes one it minted before a restart. The
   * published row does not carry the list, so without this the action asks the wrong machines, or takes
   * the invitation to name this one alone. Before or after publishing; an action that finished on the
   * word of a machine no longer named asks again.
   */
  setInvitationBootstrap(invitation: Pick<OpenInvitation, 'token' | 'bootstrap'>): void {
    if (!this.invitationActions) {
      throw new Error('CadreNode must be started to set an invitation\'s bootstrap list');
    }
    this.invitationActions.names(invitation);
  }

  /** The invitation's row is stored, written now or found there: open the gate for its guest, and follow it. */
  private invitationPublished(token: string, expiresAtMs: number | undefined): void {
    this.registerPublishedInvitation(token, expiresAtMs);
    this.invitationActions?.published(token, expiresAtMs);
  }

  /**
   * Register an invitation this node just published with the strand solicitation service. A
   * host may publish one whose token was minted elsewhere; registering it locally opens the
   * connection gate's formation exemption immediately rather than waiting for the durable row
   * to become readable. A token {@link createOpenInvitation} minted here is already registered,
   * and this records the same expiry again.
   */
  private registerPublishedInvitation(token: string, expiresAtMs: number | undefined): void {
    this.strandSolicitationService?.registerMintedInvitation(token, expiresAtMs ?? Number.POSITIVE_INFINITY);
  }

  /**
   * Enroll an approver public key allowed to sign off on `ValidationUrl` redemptions.
   *
   * A `FormationInvite` carrying a `ValidationUrl` is only redeemable when the approval
   * that comes back from that URL is signed by a key present in `CadreControl.ValidationKey`
   * — this is how a party says which outside approver it trusts. Without an enrollment,
   * every such invitation is unredeemable.
   *
   * Signs through the same owner signer as {@link publishStrand}, whose key must be an
   * enrolled `OwnerKey`. Throws loudly if the node isn't started, has no owner signer wired,
   * or the key is blank — a blank key would reach the database and fail the signature CHECK
   * as an opaque constraint error.
   *
   * Enrolling this node's OWN owner key is permitted and harmless: the domain/action tags
   * baked into each authorization digest mean an owner-key signature can never satisfy the
   * approval rule and an approval can never satisfy an owner rule. No guard is needed.
   *
   * NOTE: enrollment is replicated control state, so a key enrolled here is visible to a
   * sibling cadre node only once control replication converges. A redemption that arrives
   * at a node which has not caught up is refused as not-enrolled — the same convergence
   * gap the schema records on `Strand.StampId`. Enroll before circulating the invitations
   * that depend on the key.
   *
   * @param key - Approver public key to enroll (base64url ed25519 public key).
   */
  async enrollValidationKey(key: string): Promise<void> {
    const signer = this.requireOwnerSigner('enroll a validation key');
    const trimmed = requireEd25519PublicKeyB64(key, 'validation key');
    await signer.approve({ partyId: this.partyId, action: `Trust the approver key ${trimmed}` },
      (sign) => this.controlDatabase!.insertValidationKey(trimmed, signer.publicKey, sign));
    log('Enrolled validation key %s under owner %s', trimmed, signer.publicKey);
  }

  /**
   * Remove an approver public key.
   *
   * Narrows who may approve FUTURE redemptions ONLY. The schema's approval CHECKs run at
   * write time, so a join that was already approved by this key stays valid — removal is
   * not retroactive and does not re-examine committed rows.
   *
   * Rotation is therefore add-then-remove, in that order: removing the only enrolled key
   * while `ValidationUrl` invitations are outstanding makes every one of them unredeemable
   * until a new key is enrolled.
   *
   * Removing a key that is not enrolled is a silent no-op (no throw, no `Revocation`
   * tombstone) — see {@link ControlDatabase.deleteValidationKey}.
   *
   * @param key - Approver public key to remove (base64url ed25519 public key).
   */
  async removeValidationKey(key: string): Promise<void> {
    const signer = this.requireOwnerSigner('remove a validation key');
    const trimmed = requireNonBlank(key, 'validation key');
    await signer.approve({ partyId: this.partyId, action: `Stop trusting the approver key ${trimmed}` },
      (sign) => this.controlDatabase!.deleteValidationKey(trimmed, signer.publicKey, sign));
    log('Removed validation key %s under owner %s', trimmed, signer.publicKey);
  }

  /**
   * The approver keys currently enrolled, sorted. Read-only, so unlike
   * {@link enrollValidationKey} / {@link removeValidationKey} it needs no owner signer —
   * only a started node.
   */
  async listValidationKeys(): Promise<string[]> {
    if (!this._running || !this.controlDatabase) {
      throw new Error('CadreNode must be started before listing validation keys');
    }
    return await this.controlDatabase.queryValidationKeys();
  }

  // ============================================================================
  // Control database extensions (docs/cadre/extensions.md)
  // ============================================================================

  /**
   * Install one extension in this party — a named, versioned set of tables kept on the party's
   * control network, reaching exactly the machines the control database reaches — and return the
   * open handle.
   *
   * An owner machine only: the party's consent is an owner-signed `CadreControl.Extension` row.
   * An id this party already has a live row for is not installed twice; the call is then
   * {@link openExtension}, so a repeat install writes and creates nothing.
   *
   * Refused while this machine can reach none of the party's other machines and the party has
   * others, because the empty collections an install creates would fork if another machine
   * created them too ({@link ExtensionInstallRefusedError}, code `alone`). A party with no other
   * machines cannot fork, so a founder on its own installs at once.
   *
   * @throws ExtensionInstallRefusedError `alone`, before any write; ExtensionsUnreadableError
   *   when this party's installed extensions could not be read at all; InvalidExtensionIdError;
   *   or when the node is not started or holds no owner signer.
   */
  async installExtension(def: ExtensionDefinition): Promise<ExtensionHandle> {
    return await this.requireExtensions(`install extension ${def.id}`).install(def);
  }

  /**
   * Open an extension this party has installed, and return the handle its app reads and writes
   * through. One handle per id per node: a second call for an id this node already has open
   * answers with the same handle, and closing is the node's job — `stop()` closes them all.
   *
   * Refused with `ExtensionNotInstalledError` when the party has no live row for the id.
   *
   * Refused with {@link ExtensionOpenRefusedError} (code `alone`) when this is the FIRST open on
   * this machine and it can reach none of the party's other machines: a first open applies the
   * extension's schema to this machine's own catalog, which creates the tables and so could
   * invent a second copy of collections the installer already created. Retryable — try again once
   * {@link hasReachableControlSibling} answers true, for which `control:connected` is the coarse
   * signal. A later open on this machine is never refused this way.
   */
  async openExtension(def: ExtensionDefinition): Promise<ExtensionHandle> {
    return await this.requireExtensions(`open extension ${def.id}`).open(def);
  }

  /**
   * Withdraw this party's consent for an extension: the owner-signed tombstone over its
   * `CadreControl.Extension` row. Every machine of the party then stops opening it, and this
   * node's own handle is closed (`extension:uninstalled`).
   *
   * Refuses while the extension's write queue on this machine holds transactions, unless
   * `options.discardQueued` — the app was told each of those writes was saved, so dropping them
   * is the user's choice. The check and the discard run before the control write, so an uninstall
   * refused afterwards leaves them discarded. Same rule as leaving a strand
   * (docs/strands/writes.md → "Leaving a strand with unsent transactions").
   *
   * The extension's stored tables and their collections STAY: Optimystic cannot drop a
   * collection, so this hides the extension rather than erasing it, and installing the same id
   * again resumes the same rows (docs/cadre/extensions.md → "Limits and accepted tradeoffs").
   *
   * @throws ExtensionQueueNotEmptyError when the queue holds transactions and `discardQueued` is
   *   not set; nothing was written. Or when the node is not started or holds no owner signer.
   */
  async uninstallExtension(id: string, options?: ExtensionUninstallOptions): Promise<void> {
    await this.requireExtensions(`uninstall extension ${id}`).uninstall(id, options);
  }

  /**
   * Every extension this node has OPEN, in id order, each with the definition it was opened under
   * — its id, its schema text and the version that text declares.
   *
   * The schema text is what this exists for: moving an extension into another party of the same
   * owner creates its tables there from that text (`extension-move.ts`), and the text lives only in
   * the application's build, never in anything the party replicates. So an extension no process on
   * this machine has opened cannot be moved.
   */
  async openedExtensions(): Promise<readonly OpenedExtension[]> {
    return await this.requireExtensions('list the open extensions').opened();
  }

  /**
   * Every extension this party has installed, in id order. Read-only, so unlike the three above it
   * needs no owner signer.
   *
   * @throws ExtensionsUnreadableError when the read reached no answer at all, rather than
   *   answering with an empty list — an app that treated that as "none installed" would offer to
   *   re-install an extension the party already has.
   */
  async listExtensions(): Promise<readonly InstalledExtension[]> {
    return await this.requireExtensions('list extensions').list();
  }

  /** The extensions seam, which exists from the moment the control database is up in {@link start}. */
  private requireExtensions(action: string): ExtensionManager {
    if (!this._running || !this.extensions) {
      throw new Error(`CadreNode must be started before attempting to ${action}`);
    }
    return this.extensions;
  }

  /**
   * What each extension package this machine's operator loaded is doing: running for the party,
   * idle (the party has not installed its extension, or it could not be opened yet), or disabled
   * because it threw (docs/cadre/extensions.md → "Packages an operator loads on a machine").
   *
   * An empty array on a node configured with no packages, and before and after a run, so a reader
   * — `cadre start`'s `/status` — has one shape to render.
   */
  extensionStatus(): readonly NodeExtensionStatus[] {
    return this.extensionHost?.status() ?? [];
  }

  /**
   * The arrival feed a loaded extension package subscribes to, which is this node's own
   * `strand:activity-detected` with the strand's app id added where this node knows it and the
   * time the report was raised. The package is given no way to read the strand — the id is all
   * {@link StrandActivityDetected} carries, and the feed has no writer identity to carry
   * (`blocked/report-change-event-carries-no-writer-identity`).
   */
  private subscribeExtensionStrandActivity(listener: (activity: NodeExtensionStrandActivity) => void): () => void {
    const relay = (detected: StrandActivityDetected): void => {
      const sAppId = this.getSAppId(detected.strandId);
      listener({ strandId: detected.strandId, ...(sAppId !== undefined && { sAppId }), at: new Date() });
    };
    this.on('strand:activity-detected', relay);
    return () => this.off('strand:activity-detected', relay);
  }

  /** Every strand this node runs whose app it knows, for a package's strand access (docs/cadre/extensions.md → "Strand access"). */
  private packageStrandList(): NodeExtensionStrand[] {
    return [...this.strandManager.getInstances().keys()].flatMap((strandId) => {
      const sAppId = this.getSAppId(strandId);
      if (sAppId === undefined) {
        return [];
      }
      const attached = this.sAppConfigs.get(strandId);
      return [{ strandId, sAppId, ...(attached && { claimed: { version: attached.version, schemaVersion: attached.schemaVersion } }) }];
    });
  }

  /**
   * A package's claim of a strand this node runs: {@link addStrand} with the strand's own row,
   * recorded in {@link packageStrandClaims}. A claim of the config already attached does nothing;
   * a strand an app on this machine or another package claimed is refused. A refused claim takes
   * its config back out, so the strand stays the storage replica it was, and the watcher may
   * relaunch it as one.
   */
  private async claimStrandForPackage(strandId: string, sApp: SAppConfig, extensionId: string): Promise<void> {
    const strandRow = this.strandWatcher?.getKnownStrands().get(strandId);
    if (!strandRow || !this.strandManager.getInstance(strandId)) {
      throw new Error(`Cannot claim strand ${strandId}: this node does not run it`);
    }
    const claimedBy = this.packageStrandClaims.get(strandId);
    const attached = this.sAppConfigs.get(strandId);
    if (attached && claimedBy !== extensionId) {
      throw new Error(`Cannot claim strand ${strandId}: ${claimedBy === undefined ? 'an app on this machine' : `extension ${JSON.stringify(claimedBy)}`} claimed it`);
    }
    if (attached && sameSApp(attached, sApp) && this.strandManager.getInstance(strandId)?.sAppInfo) {
      return;
    }
    this.packageStrandClaims.set(strandId, extensionId);
    try {
      await this.addStrand({ strandRow, sAppConfig: sApp });
    } catch (error) {
      if (this.sAppConfigs.get(strandId) === sApp) {
        this.sAppConfigs.delete(strandId);
        this.packageStrandClaims.delete(strandId);
        this.strandWatcher?.unsuppressStrand(strandId);
      }
      throw error;
    }
  }

  /**
   * A claimed strand's database for a package: woken first if it hibernates, otherwise its use
   * counted as activity so it does not hibernate under the package, and returned once writable.
   */
  private async packageStrandDatabase(strandId: string, timeoutMs: number | undefined): Promise<Database> {
    const instance = this.strandManager.getInstance(strandId);
    if (!instance || !this.sAppConfigs.has(strandId)) {
      throw new Error(`Strand ${strandId} has no app schema on this machine: claim it first`);
    }
    if (instance.status === 'hibernating') {
      await this.wakeStrand(strandId);
    } else {
      this.hibernationManager.recordActivity(instance);
    }
    const database = (await this.whenStrandWritable(strandId, { timeoutMs })).database?.getDatabase();
    if (!database) {
      throw new Error(`Strand ${strandId} has no database: it stopped while waking`);
    }
    return database;
  }

  /**
   * A package's claim, given up because the strand moved to a schema version the claim does not
   * have: on a node that hosts storage replicas the strand is handed back to the watcher with no
   * app config, which relaunches it as one, so the party keeps this machine's copy. Returns
   * whether it did; on a node that hosts none the strand stops as an app's would.
   */
  private releasePackageClaim(strandId: string): boolean {
    if (!this.packageStrandClaims.delete(strandId) || !this.hostUnclaimedStrands) {
      return false;
    }
    this.sAppConfigs.delete(strandId);
    this.strandWatcher?.unsuppressStrand(strandId);
    this.strandWatcher?.forgetStrand(strandId);
    log('Strand %s: a package\'s claim no longer applies; relaunching it as a storage replica', strandId);
    return true;
  }

  /**
   * The owner signer every owner-signed strand write needs — {@link publishStrand},
   * {@link unpublishStrand}, {@link ensureStrandPartyKey}, {@link publishFormationInvite},
   * {@link enrollValidationKey}, {@link removeValidationKey} — failing loudly in one two-part
   * shape (not started / no signer wired, naming the wiring call as the fix). Enrollment is the
   * schema's to judge. Narrows `controlDatabase` for the caller: a return means
   * `this.controlDatabase` is non-null too.
   *
   * @param action - Infinitive phrase naming the attempted write, e.g. `'enroll a
   *   validation key'`; interpolated into both messages.
   */
  private requireOwnerSigner(action: string): OwnerSigner {
    if (!this._running || !this.controlDatabase) {
      throw new Error(`CadreNode must be started before attempting to ${action}`);
    }
    const signer = this.getOwnerSigner();
    if (!signer) {
      throw new Error(
        `Cannot ${action}: the owner signer is not initialized. Wire this node's owner key ` +
        '(useOwnerSigner, or initializeSeedBootstrap for a key held in memory) before writing ' +
        'owner-signed control state.'
      );
    }
    return signer;
  }

  /**
   * Shared strand launch path for both the explicit (`addStrand`) and the
   * control-discovered (`handleStrandAdded`) entry points. Resolves the cohort
   * seed, starts the strand, and registers it with the hibernation manager
   * before emitting `strand:started`.
   *
   * Founder-ness: an explicit `founder` argument wins (the formation/responder flows pass
   * one deliberately — their consent-seated rows carry a null `FounderPeerId`); when
   * unset it is DERIVED from the row, so the control-discovered path
   * (`handleStrandAdded`) and a restart's re-attach found this machine's own strands
   * without the caller having to know. The derivation is a pure peer-id comparison — no I/O.
   *
   * Idempotent when the strand manager already tracks `strand.Id` — the watcher
   * rediscovers a row this node already started and calls this again via
   * `handleStrandAdded`; without the guard that re-entry would resolve a fresh
   * (already-connected) cohort seed and re-emit `strand:started` for an
   * instance that never stopped. The guard runs before the cohort-seed RPC
   * fan-out, so a rediscovery costs nothing beyond the map lookup plus the (pure)
   * founder derivation. NOT a silent no-op any more when the launch resolves as a
   * FOUNDER: the tracked instance may have been launched first as a joiner (an app
   * attach, or this node's own watcher run winning the `resolveCohortSeed` window
   * below), which used to drop the founder request and leave the strand headerless —
   * now the tracked instance is founded in place
   * ({@link StrandInstanceManager.foundExistingStrand}), waking it first if quiesced
   * so the bootstrap actually runs before this resolves.
   *
   * A founder launch refused as pre-split (`PreSplitStrandIdentityError`) is recorded in
   * {@link strandLaunchRefusals} for the formation arm, then rethrown; a founder launch
   * that succeeds clears the record (it ran the bootstrap's pre-split check and passed).
   *
   * An absent `sAppConfig` launches a storage replica ({@link CadreNodeConfig.hostUnclaimedStrands}),
   * which is ALWAYS a joiner whatever the row says: the founder bootstrap writes the sApp
   * into `Strand.Header`, and a replica has none. So a self-founded row whose watcher run
   * wins the race against its app's `addStrand` after a restart comes up as a replica — and
   * so does a `foundStrand` whose publish a watcher run saw before its attach. A claim
   * that finds a tracked replica upgrades it in place, over the same node and store
   * ({@link StrandInstanceManager.attachSApp}), BEFORE any founding: the founder bootstrap
   * needs the sApp the attach supplies.
   */
  private async launchStrand(
    strand: StrandRow,
    sAppConfig: SAppConfig | undefined,
    founder?: boolean,
    explicitPartyKey?: string
  ): Promise<StrandInstance> {
    const resolvedFounder = sAppConfig ? (founder ?? this.isSelfFoundedRow(strand)) : false;
    try {
      const instance = await this.startOrFoundStrand(strand, sAppConfig, resolvedFounder, explicitPartyKey);
      if (resolvedFounder) {
        this.strandLaunchRefusals.delete(strand.Id);
      }
      return instance;
    } catch (error) {
      if (error instanceof PreSplitStrandIdentityError) {
        this.strandLaunchRefusals.set(strand.Id, error);
      }
      throw error;
    }
  }

  /**
   * The launch itself, for {@link launchStrand} (which documents the behaviour): found a
   * tracked instance in place, or start a fresh one.
   */
  private async startOrFoundStrand(
    strand: StrandRow,
    sAppConfig: SAppConfig | undefined,
    resolvedFounder: boolean,
    explicitPartyKey: string | undefined
  ): Promise<StrandInstance> {
    const timed = <T>(step: string, op: () => Promise<T>) => timedStep('startOrFoundStrand', strand.Id, step, op);
    if (this.strandManager.getInstance(strand.Id)) {
      return this.claimTrackedStrand(strand, sAppConfig, resolvedFounder, explicitPartyKey);
    }

    // A closed strand's launch carries the party's OWN membership identity key: the
    // explicit attach-time key, else the control-layer StrandPartyKey row — minted here
    // when this machine is the row-derived founder and no row exists yet (a closed row
    // stored without its key). A joiner with no persisted key threads undefined;
    // only a FOUNDER bootstrap needs the key, and that path throws loudly without one
    // (StrandDatabase).
    const partyMemberPrivateKey = strand.Type === 'c'
      ? await timed('resolveStrandPartyKey', () => this.resolveStrandPartyKey(strand, explicitPartyKey))
      : undefined;

    // Each strand node gets its own transport identity, derived from the cadre
    // identity key + strandId (see strand-transport-key.ts). Sharing the
    // control node's key here gave every node one peerId, which collides at a
    // shared circuit relay (github.com/gotchoices/sereus/issues/1). The
    // retained launch config carries this derived key, so hibernate → wake
    // (resumeStrand) reuses the same peerId.
    //
    // Without an identity key (a node configured with neither `keyStore` nor
    // `privateKey` — tests, and an embedder that opted out of a stable identity) the
    // strand node still runs under a key CADRE-CORE HOLDS: a fresh random Ed25519 key,
    // exactly what libp2p would generate internally if handed none, except that the
    // delegate announcement below can name the strand peer id before the node exists and
    // the retained launch config keeps that id across a hibernation resume. Stability
    // across RESTARTS still needs an identity key.
    //
    // NOTE: derivation requires an Ed25519 identity key, so a node configured
    // with some other key type now fails strand launch outright (surfaced as
    // `strand:error` / a rejected addStrand) where it previously started the
    // strand on that key. Ed25519 is already required for every control-DB
    // signing path, so nothing reachable today hits this; if a non-Ed25519
    // identity is ever supported, take the random-key branch below for it — it
    // still avoids the collision, and gives up only peerId stability across restarts.
    const identityKey = this.identityKey;
    const transportKey = identityKey
      ? await timed('strandTransportKey', () => strandTransportKey(identityKey, strand.Id))
      : await generateKeyPair('Ed25519');

    // Derived BEFORE seed resolution so the seed pass doubles as the delegate
    // announcement and every grant is recorded before `startStrand` runs
    // `libp2p.start()` (the responder records the grant before replying; the
    // client awaits the replies).
    const delegatePeerId = transportKey ? peerIdFromPrivateKey(transportKey).toString() : undefined;
    const bootstrapNodes = await timed('resolveCohortSeed', () => this.resolveCohortSeed(strand.Id, delegatePeerId));

    // Checked again after the awaits above: another launch of this strand may have started
    // meanwhile (a replica's watcher launch racing an app's claim, in either order), and
    // `startStrand` would hand its instance back unchanged — a claim holding a replica with
    // no `App` tables, a founder request dropped. Nothing awaits between this check and
    // `startStrand`'s own, so no third launch can slip in.
    if (this.strandManager.getInstance(strand.Id)) {
      return this.claimTrackedStrand(strand, sAppConfig, resolvedFounder, explicitPartyKey);
    }

    const instance = await timed('strandManager.startStrand', () => this.strandManager.startStrand({
      strandRow: strand,
      sAppConfig,
      storage: this.config.storage,
      network: this.config.network,
      roles: this.roles,
      defaultLatencyHint: this.config.hibernation?.defaultLatencyHint ?? 'interactive',
      privateKey: transportKey,
      bootstrapNodes,
      requireSignedSchemas: this.config.requireSignedSchemas,
      clusterSize: this.config.strandClusterSize,
      // NOTE: deliberately NO `servingMachines`, so the strand node declares no repair
      // yardstick and runs the frozen STRAND_CLUSTER_POLICY. The only count this node holds
      // is the party's enrolled machines (`authorizedControlPeers`), and passing that here
      // is the regression `bug-strand-yardstick-counts-party-machines` removed — a strand
      // runs on a subset of the party, and over-declaring makes repair impossible rather
      // than merely weak. The full argument, and the count that will legitimately go here,
      // are on `StartStrandConfig.servingMachines`.
      backfill: this.config.strandBackfill,
      reactivity: this.config.strandReactivity,
      revocationEnforcement: this.config.strandRevocationEnforcement,
      membershipReconciliation: this.config.strandMembershipReconciliation,
      onSelfRevoked: (revokedStrandId) => {
        this.forgetRevokedJoin(revokedStrandId);
        this.emit('strand:revoked', { strandId: revokedStrandId });
      },
      onPartyMachineRefused: (refusal) => this.emit('strand:refusing-party-machine', refusal),
      onAdmissionStalled: (stall) => this.emit('strand:admission-stalled', stall),
      // Where the strand node saves its network state and what it re-imports when it is
      // built. Retained with the launch config, so a hibernation wake rebuilds the node
      // over the table the quiesced node last saved. `?? undefined`: the field is `null`
      // before start(), and a strand cannot launch before start(), so this is belt and
      // braces.
      networkState: this.strandNetworkStateStore ?? undefined,
      // The port the strand node asks for when it is built, and where it records the one it
      // bound. Retained with the launch config like the state above, so a hibernation wake
      // rebinds the port the quiesced node had. Same `?? undefined` for the same reason.
      listenPorts: this.strandListenPortStore ?? undefined,
      onRejoinBlocked: (blockedStrandId) => this.emit('strand:rejoin-blocked', { strandId: blockedStrandId }),
      // The joiner's first-sync write gate (strand-first-sync-gate.ts): a launch that
      // comes up `'syncing'` announces the moment its database is published.
      firstSync: this.config.strandFirstSync,
      onWritable: (writableStrandId, seat) => this.handleStrandWritable(writableStrandId, seat),
      // Which of the three waits a withheld database is in, each time that changes. Reported
      // straight through: the manager already announces only a change, and unlike a publish
      // nothing on this node has to react to a phase — it is a progress report for the app.
      onSyncPhase: (syncingStrandId, phase) => this.emit('strand:syncing', { strandId: syncingStrandId, phase }),
      onCommitDurability: (commit) => {
        this.strandFoundings?.committed(commit);
        this.emit('strand:commit-durability', commit);
      },
      onCommitHeld: (held) => this.emit('strand:commit-held', held),
      onFounderBootstrapped: async (foundedStrandId) => await this.strandFoundings?.bootstrapped(foundedStrandId),
      onBlocksArrived: (arrivedStrandId) => this.blockHoldingsProber?.blocksArrived(arrivedStrandId),
      // Data another machine wrote landing on a strand this node stores. Passed unconditionally:
      // the handler is cheap without push credentials, and the event is for the app either way.
      onActivityDetected: (detected) => this.handleStrandActivityDetected(detected),
      offline: this.config.strandOffline && {
        ...this.config.strandOffline,
        onOfflineStatus: (event) => this.handleOfflineStatus(event),
        onQueueState: (event) => this.handleQueueState(event)
      },
      appSchema: {
        onAppSchemaDeferred: (event) => this.emit('strand:app-schema-deferred', event),
        onAppSchemaApplied: (event) => this.emit('strand:app-schema-applied', event),
        onAppSchemaFailed: (event) => this.emit('strand:error', event),
        onAppSchemaSuperseded: (event) => void this.stopAppSchemaRefusedStrand(event.strandId, event.error)
      },
      // Re-announce the delegate to ONE relay before the strand node's reservation
      // supervisor re-drives it (see announceDelegateToRelay). Retained with the
      // launch config, so a hibernation wake's rebuilt supervisors get it too.
      announceDelegateToRelay: (announcedStrandId, relayAddr, announcedDelegatePeerId) =>
        this.announceDelegateToRelay(announcedStrandId, relayAddr, announcedDelegatePeerId),
      // The staged formation invitation seam for the bring-up membership
      // reconciler: read lazily per pass (a re-formation replaces the entry) and
      // cleared once spent, burned, or dead — see pendingMembershipInvites.
      pendingMembershipInvite: {
        get: () => this.pendingMembershipInvites.get(strand.Id),
        clear: (settled) => this.unstageMembershipInvite(strand.Id, settled)
      },
      // The party's machines in this strand, for every strand whether or not this machine
      // holds the party key: a replica publishes its own StrandPeer row through it and, on a
      // closed strand, is bound by its siblings, while a machine with the key also binds them.
      // On a node offering offline mode the row is also what a sibling's queue waits for.
      partyPeers: this.partyStrandPeerSource(strand.Id),
      // The reconciler saw the party's pending key seated in the strand (it redeemed the host's
      // invitation under it, or another party's manager admitted it): the rotation driver can
      // now finish the move, when this is an owner machine the key is sealed to.
      onPartyKeySeated: (seatedStrandId) => void this.driveRotationIfPending(seatedStrandId, 'the pending key is seated in the strand'),
      onRemovedMachineInSeed: (seededStrandId) => this.queueSeedRemovalRebuild(seededStrandId),
      // The RESOLVED flag, never the raw argument — see the doc comment above.
      founder: resolvedFounder,
      // Retained with the launch config, so a hibernation wake rebuilds under the
      // same identity without re-reading the control DB.
      partyMemberPrivateKey
    }));

    // The seed reached the node as `bootstrapNodes`, which only enters the
    // address book via @libp2p/bootstrap discovery. Merge it directly too, so a
    // sibling is dialable by bare peer id from the first moment (see
    // mergeStrandPeerAddrs; refreshStrandPeerAddrs keeps it warm from here on).
    const strandNode = instance.libp2pNode;
    if (strandNode) {
      await timed('mergeStrandPeerAddrs', () => this.mergeStrandPeerAddrs(strandNode, bootstrapNodes, strand.Id));
      this.reconcileForStartedStrandNode(strand.Id);
    }

    this.hibernationManager.trackStrand(instance);
    this.emit('strand:started', { strandId: strand.Id });
    // A rotation left pending for this strand (a removal made while it was not running here,
    // or on another machine) is finished here when this is an owner machine; a launch still
    // syncing has no database yet and is driven when it becomes writable.
    void this.driveRotationIfPending(strand.Id, 'strand launched');
    return instance;
  }

  /**
   * {@link startOrFoundStrand} for a strand the manager already tracks: a claim of a
   * storage replica gives it the app's schema in place, then a founder request founds it,
   * waking a quiesced instance so the bootstrap has run before this resolves. Emits
   * nothing — `strand:started` fired when the instance launched.
   *
   * A launch of the strand still in flight (the watcher's launch racing an app's
   * `addStrand`, in either order) is waited out first: until its build settles the tracked
   * instance is `'starting'` with no database, and returning it would resolve `addStrand`
   * with a strand the app cannot use — and skip that call's first-sync wait, which only a
   * `'syncing'` instance gets. If that launch fails, this rejects too: its record is gone.
   */
  private async claimTrackedStrand(
    strand: StrandRow,
    sAppConfig: SAppConfig | undefined,
    resolvedFounder: boolean,
    explicitPartyKey: string | undefined
  ): Promise<StrandInstance> {
    const timed = <T>(step: string, op: () => Promise<T>) => timedStep('startOrFoundStrand', strand.Id, step, op);
    const existing = await this.strandManager.whenRuntimeBuilt(strand.Id);
    if (!existing) {
      throw new Error(`Strand ${strand.Id}: the launch this one waited on failed (reported by the call that started it)`);
    }
    // Before the founder branch: the founder bootstrap writes the sApp into Strand.Header,
    // so it must run against the attached config.
    if (sAppConfig && !existing.sAppInfo) {
      const attached = await timed('attachSApp', () => this.strandManager.attachSApp(strand.Id, sAppConfig,
        { requireSignedSchemas: this.config.requireSignedSchemas }));
      log('launchStrand: strand %s was running as a storage replica — sApp %s claimed it (%s)',
        strand.Id, sAppConfig.id, attached);
    }
    if (!resolvedFounder) {
      log('launchStrand: strand %s already tracked locally — skipping re-launch', strand.Id);
      return existing;
    }
    // The resolver runs only when the retained config lacks a party key for a
    // closed strand (see foundExistingStrand), so the common watcher re-entry
    // ('already-founder') still costs no control read.
    const outcome = await timed('foundExistingStrand', () => this.strandManager.foundExistingStrand(strand.Id,
      () => this.resolveStrandPartyKey(strand, explicitPartyKey)));
    if (outcome === 'needs-resume') {
      try {
        // Quiesced instance: the retained config now founds, but founding promises
        // the bootstrap has RUN by the time the caller resolves — wake through the
        // hibernation manager (coalesced with any in-flight wake, timer-aware) so
        // the rebuild executes it now rather than at some eventual wake.
        await timed('wakeStrand', () => this.wakeStrand(strand.Id));
        // The wake's rebuild founds — UNLESS a wake was already in flight when the
        // config flipped, in which case it had already read the pre-flip config and
        // rebuilt as a joiner, and `wakeStrand` merely coalesced onto it. Re-run the
        // (insert-if-absent) bootstrap so founding never resolves headerless.
        await timed('ensureFounderBootstrap', () => this.strandManager.ensureFounderBootstrap(strand.Id));
      } catch (error) {
        // The founding did not happen (e.g. the rebuild refused a pre-split strand and
        // rolled back, leaving the instance tracked with no runtime): withdraw the flip
        // so the next attempt re-runs the founding instead of resolving
        // 'already-founder' over an instance that never founded.
        this.strandManager.withdrawFounderRequest(strand.Id);
        throw error;
      }
    }
    log('launchStrand: strand %s already tracked — founder request honored (%s)',
      strand.Id, outcome);
    return existing;
  }

  /**
   * Resolve a strand's discovery seed — the dialable strand-network multiaddr
   * strings for cohort siblings. Membership comes from the control network's
   * CadrePeer rows; the **strand-network** bootstrap addresses are resolved on
   * demand over the control mesh via the strand-addr RPC — deliberately NOT
   * from `CadrePeer.Multiaddr`, which carries *control* addresses that must not
   * seed the strand mesh.
   *
   * Only siblings we already hold an open control connection to are RPC'd: they
   * are the ones that can answer right now, and dialing them by peerId reuses the
   * live connection. When no connected sibling yet runs the strand the seed is
   * empty (`[]`) — the empty seed self-heals on the next resume / check-in pass.
   * Returns an empty seed when the control DB or node is absent (not yet
   * started / torn down).
   *
   * When `delegatePeerId` is given (a strand launch/resume is imminent), the
   * pass doubles as the delegate ANNOUNCEMENT: our circuit relays are merged
   * into the RPC targets and every request carries the delegate peerId, so each
   * receiver records an admission grant BEFORE `libp2p.start()` (re-)dials the
   * relay reservation — the gate denial there is fatal, not degraded. A
   * party-member relay answers the RPC (its control node admits us as a
   * member); a dedicated ops/ relay does not speak the protocol, comes back
   * `unsupported`, and is left out of later passes
   * ({@link relaysRefusingStrandAddr}) — it has no membership gate and needs no
   * grant. The relay's direct addr rides along as the dial fallback for a relay
   * we are not yet connected to.
   *
   * Every WebRTC address is left out of the result (`peer-addr-book.ts` →
   * `withoutWebrtcAddrsPerPeer`, per machine, so a machine reachable no other way keeps
   * its own). The seed is read by four consumers inside the strand runtime and by the
   * address-book merge below, and the one that cannot be ordered is decisive: the seed
   * becomes the strand node's `bootstrapNodes`, whose once-per-start dial is BY PEER ID and
   * so sorted by libp2p, which puts a `/p2p-circuit/webrtc` address first. Nothing waits on
   * that dial's result, but libp2p's dial queue keys its jobs by peer id and joins every
   * later dial of that machine to the queued job — so with ICE unable to connect, the job
   * holds the joiner's admission proof, and everything waiting behind the proof, for the
   * 23 s the WebRTC transport takes to give up. Nothing downstream wants the WebRTC
   * address: the direct path is negotiated from what identify carries
   * (`webrtc-upgrade.ts`), not from the seed. The whole argument is on `peer-dial.ts` →
   * `withoutWebrtcAddrs`; the rule it serves is `docs/network/relay.md` → "Direct
   * connections over WebRTC".
   */
  private async resolveCohortSeed(strandId: string, delegatePeerId?: string): Promise<string[]> {
    const siblings = await this.resolveSiblingSeed(strandId, delegatePeerId);
    // Sibling answers FIRST: they were resolved just now, while the formation-carried
    // addresses are as old as the formation. `unionAddrs` appends only what the siblings
    // did not already name, so a fresher answer is never displaced and each source keeps
    // its own ordering.
    const resolved = unionAddrs(siblings, this.formationStrandAddrs.get(strandId) ?? []);
    return withoutWebrtcAddrsPerPeer(resolved, `strand ${strandId} cohort seed`);
  }

  /**
   * The own-party half of {@link resolveCohortSeed}: strand-network addresses resolved
   * from CONNECTED cohort siblings over the control-mesh strand-addr RPC, doubling as
   * the delegate announcement when `delegatePeerId` is given. Empty when the control DB
   * or node is absent (not yet started / torn down).
   */
  private async resolveSiblingSeed(strandId: string, delegatePeerId?: string): Promise<string[]> {
    if (!this.controlDatabase || !this.controlNode) {
      return [];
    }
    const targets = await this.connectedSiblingTargets();
    const relays = delegatePeerId === undefined ? [] : this.circuitRelayTargets();
    for (const relay of relays) {
      if (!targets.some((t) => t.peerId === relay.relayPeerId)) {
        targets.push(relayStrandAddrPeer(relay));
      }
    }
    if (targets.length === 0) {
      return [];
    }
    const { addrs, outcomes } = await this.collectSiblingStrandAddrs(this.controlNode, targets, strandId, delegatePeerId);
    // Throttle state for the RELAY targets only — refreshDelegateGrants never
    // looks up a sibling key, so recording one would only be dead weight. The
    // siblings' refresh due times are deliberately left alone too: stamping here
    // would race the refresh pass's pruning while the strand node is still coming
    // up. That leaves this ask a single shot which schedules no retry of its own, so
    // the strand node coming up triggers a pass instead
    // ({@link reconcileForStartedStrandNode}) — the one thing that starts the climbing
    // retry for a sibling whose answer here was empty.
    this.recordDelegateAnnounces(relays.map((r) => r.relayPeerId), strandId, outcomes);
    return addrs;
  }

  /**
   * The co-cadre siblings worth sending a strand-addr RPC to right now: cohort
   * members (self excluded) we already hold an open control connection to. They
   * are the ones that can answer immediately, and dialing them by peerId reuses
   * the live connection instead of opening a second one.
   *
   * Shared by {@link resolveCohortSeed} (launch/resume) and
   * {@link refreshStrandPeerAddrs} (the periodic pass) so both ask the same set.
   * Empty when the control DB or node is absent (not yet started / torn down).
   *
   * The read below is issued even when the node holds no control connection and
   * the answer is therefore empty by construction. That is deliberate on the
   * launch path: `control-database-solo-warm-start.spec.ts` exists to prove this
   * exact read does not stall as an embedder's FIRST awaited control operation,
   * on a warm cohort no one can reach. A caller that re-enters often enough for
   * the read to matter should skip the call itself, as
   * {@link refreshStrandPeerAddrs} does.
   *
   * NOTE: this read is UNBOUNDED and sits on the critical path an embedding app
   * awaits during startup — `addStrand` cannot resolve until it does, and it is
   * the first control operation an embedder's boot order issues (before genesis,
   * before seed bootstrap). Measured fine today: the warm-start-alone shape a
   * report pointed at — a `CadrePeer` list naming peers that are all gone, read
   * off real files after a restart — completes in milliseconds, and
   * `control-database-solo-warm-start.spec.ts` covers it under a deadline. If a
   * control read ever CAN stall (a transactor change that consults the network
   * for a local row, a storage backend with blocking I/O), give this one a
   * timeout — and decide then whether the breach fails `addStrand` or degrades
   * to an empty seed, because those promise callers different things.
   */
  private async connectedSiblingTargets(): Promise<StrandAddrPeer[]> {
    const controlNode = this.controlNode;
    if (!this.controlDatabase || !controlNode) {
      return [];
    }
    const peers = await this.controlDatabase.queryCadrePeers();
    const connected = new Set(controlNode.getConnections().map((c) => c.remotePeer.toString()));
    return deriveCohortMembers(peers, controlNode.peerId.toString())
      .filter((id) => connected.has(id))
      .map((peerId) => ({ peerId }));
  }

  /**
   * The circuit relays this node's strand nodes would reserve through: the
   * union of CONFIGURED relays — `network.relayAddrs`, plus any hand-written
   * `network.listenAddrs` circuit entry, both of which a strand node inherits
   * verbatim — and the control node's own live `/p2p-circuit` multiaddrs (a
   * reservation this node discovered rather than configured).
   *
   * The CONFIGURED half reads `network.relayAddrs` and `network.listenAddrs`
   * directly rather than going through {@link resolveListenAddrs}: the control
   * node's resolution takes the `'search'` route, whose bare `/p2p-circuit` entry
   * names no relay, so a configured relay would be unannounceable here until this
   * node's own reservation landed — and the announce must be in place BEFORE a
   * strand node dials its reservation, since the relay's membership gate does not
   * know the strand's derived peerId (see delegate-admission.ts). Configuration is
   * authoritative; the live multiaddrs only ADD relays nobody configured.
   *
   * The `listenAddrs` half is now unreachable on a control node — `relay-addrs.ts`
   * rejects a hand-written `<relay>/p2p-circuit` listen entry outright, because the
   * bring-up quiet period denies the dial that listener makes from inside
   * `libp2p.start()`. Kept because it costs one spread and this is the one place
   * that would silently stop announcing if that rejection is ever relaxed.
   *
   * Less the relays remembered as refusing the strand-addr protocol
   * ({@link relaysRefusingStrandAddr}): both callers are announcement passes, and
   * those relays hold no grant.
   *
   * NOTE: a relay the STRAND node discovers on its own (autorelay — in neither
   * source) gets no announcement, and a membership-gated one will deny it; fine
   * now, every realistic topology feeds one of the two sources.
   */
  private circuitRelayTargets(): CircuitRelayTarget[] {
    const relays = extractCircuitRelayTargets([
      ...relayCircuitAddrs(this.config.network?.relayAddrs ?? []),
      ...(this.config.network?.listenAddrs ?? []),
      ...(this.controlNode?.getMultiaddrs().map(String) ?? [])
    ]);
    return relaysNotRefusing(relays, this.relaysRefusingStrandAddr);
  }

  /**
   * Record what a delegate-carrying announce pass learned about the relays it
   * dialed: the announce timestamps {@link refreshDelegateGrants} throttles on,
   * and from `outcomes` which relays refuse the strand-addr protocol
   * ({@link relaysRefusingStrandAddr}). Every announce site records through here.
   *
   * Timestamps are recorded OPTIMISTICALLY, whatever `collectStrandAddrs` reports
   * per peer: recording only on success would re-announce to an unreachable relay
   * on every reconcile pass, one dial timeout each. A failed INITIAL announce costs
   * the strand supervisor its first attempt only (the relay denies the
   * reservation; every re-drive re-announces first through
   * {@link announceDelegateToRelay}); a failed REFRESH retries within
   * `DELEGATE_GRANT_TTL_MS / 2` (15 min), still inside the 30 min TTL.
   */
  private recordDelegateAnnounces(
    relayPeerIds: readonly string[],
    strandId: string,
    outcomes: ReadonlyMap<string, StrandAddrOutcome>,
    now = Date.now()
  ): void {
    for (const relayPeerId of relayPeerIds) {
      this.delegateAnnounceAt.set(peerStrandKey(relayPeerId, strandId), now);
    }
    recordRelayRefusals(this.relaysRefusingStrandAddr, relayPeerIds, outcomes);
  }

  /**
   * Re-announce every running strand's delegate peerId to this node's circuit
   * relays, throttled to once per `DELEGATE_GRANT_TTL_MS / 2` per
   * (relay, strand). A grant must outlive the reservation: a dropped relay
   * connection makes the strand's circuit-relay transport re-dial and face the
   * connection gate again, so the relay must still hold a live grant then.
   * RELAY targets only — siblings get their announce on every launch/resume
   * seed pass, and a grant only matters where a reservation can be re-dialed.
   *
   * Strands announce CONCURRENTLY: this runs ahead of the reconcile pass's
   * sibling enumeration, and one unreachable relay costs a dial timeout per
   * target, which must not stack up per strand.
   */
  private async refreshDelegateGrants(now = Date.now()): Promise<void> {
    if (!this.controlNode) {
      return;
    }
    // A running strand's delegate peerId is simply its live node's peerId — no
    // re-derivation here.
    const running = new Map<string, string>();
    for (const [strandId, instance] of this.strandManager.getInstances()) {
      if (instance.libp2pNode) {
        running.set(strandId, instance.libp2pNode.peerId.toString());
      }
    }
    prunePeerStrandKeys(this.delegateAnnounceAt, new Set(running.keys()));
    if (running.size === 0) {
      return;
    }
    const relays = this.circuitRelayTargets();
    if (relays.length === 0) {
      return;
    }
    await Promise.all([...running].map(
      ([strandId, delegatePeerId]) => this.announceDelegateToDueRelays(strandId, delegatePeerId, relays, now)
    ));
  }

  /**
   * Announce ONE strand's delegate peerId to ONE relay, UNTHROTTLED — the
   * `beforeRedrive` hook of that strand node's per-relay reservation supervisor
   * (`strand-instance-manager.ts` → `buildStrandRuntime`), run before every
   * re-drive after the first attempt.
   *
   * Why a re-drive must re-announce first: a party control node running the relay
   * server admits the strand node's derived peerId on an in-memory delegate grant
   * (`delegate-admission.ts`), and a relay restart drops every grant it held
   * without telling the announcer. {@link refreshDelegateGrants} would re-announce
   * on its own at most every `DELEGATE_GRANT_TTL_MS / 2` (15 min) per (relay,
   * strand) — far slower than the supervisor's backoff — so without this the first
   * re-drives after a relay restart would be denied at the relay's connection gate.
   * The throttle map is updated afterwards, so the periodic pass does not announce
   * again right away.
   *
   * Unlike the other announce passes, this asks a relay remembered in
   * {@link relaysRefusingStrandAddr} too, and its reply clears the entry — see
   * there for why. Against a dedicated ops relay (no strand-addr RPC) that costs
   * one refused protocol negotiation (`unsupported`) per re-drive attempt, bounded
   * by the supervisor's backoff. Never throws on that path; a relay addr that names
   * no peer id is logged and skipped (the hook's caller runs the drive regardless).
   *
   * NOTE: against a relay that is DOWN this hook costs up to two strand-addr
   * timeouts (dial by peer id, then by addr; 28.5 s each at the default declared link round trip)
   * before the reservation drive even starts, so one failed re-drive holds the supervisor
   * `driving` for those 57 s plus the drive's own deadline — 75 s at the default, and longer on
   * a host that declared a slower one (`link-budget.ts`).
   * Bounded and harmless while the relay is unreachable anyway; if recovery
   * latency after a relay comes back ever matters, skip the announce when the
   * control node holds no connection to the relay (the drive's own dial fails
   * faster) rather than shortening the strand-addr timeout.
   */
  private async announceDelegateToRelay(strandId: string, relayAddr: string, delegatePeerId: string): Promise<void> {
    const controlNode = this.controlNode;
    if (!controlNode) {
      return;
    }
    const relayPeerId = trailingPeerId(multiaddr(relayAddr));
    if (relayPeerId === null) {
      log('announceDelegateToRelay: relay addr %s names no peer id; strand %s not announced', relayAddr, strandId);
      return;
    }
    const { outcomes } = await this.collectSiblingStrandAddrs(
      controlNode,
      [{ peerId: relayPeerId, addrs: [multiaddr(relayAddr)] }],
      strandId,
      delegatePeerId
    );
    this.recordDelegateAnnounces([relayPeerId], strandId, outcomes);
  }

  /** One strand's share of {@link refreshDelegateGrants}: announce to the relays whose grant is due. */
  private async announceDelegateToDueRelays(
    strandId: string,
    delegatePeerId: string,
    relays: readonly CircuitRelayTarget[],
    now: number
  ): Promise<void> {
    const controlNode = this.controlNode;
    if (!controlNode) {
      return;
    }
    const due = dueRelayAnnounces(this.delegateAnnounceAt, relays, strandId, now);
    if (due.length === 0) {
      return;
    }
    const { outcomes } = await this.collectSiblingStrandAddrs(controlNode, due.map(relayStrandAddrPeer), strandId, delegatePeerId);
    this.recordDelegateAnnounces(due.map((relay) => relay.relayPeerId), strandId, outcomes, now);
  }

  /**
   * Re-publish the addresses this MACHINE is reachable at from outside — on the control
   * node and on every running strand node — by re-confirming them with libp2p
   * (`public-address.ts`). The counterpart of {@link refreshStrandPeerAddrs}, which keeps
   * the addresses of OTHER nodes usable: this one keeps this node's own usable.
   *
   * Repeated on every reconcile pass as insurance against AutoNAT, which re-tests an
   * address once its confirmation lapses and withdraws it after eight failed
   * verifications — and because a strand node that launched since the last pass has bound
   * ports no earlier pass could expand a declared host against. Re-confirming is
   * idempotent and costs no I/O, so there is nothing to throttle; the one observable
   * effect is libp2p re-signing this node's self record when a confirmation actually
   * changes something.
   *
   * Synchronous, and never throws: `vouchPublicAddrs` logs its own failures, which is the
   * right posture for a node that is otherwise healthy.
   */
  private vouchPublicAddrsEverywhere(): void {
    vouchPublicAddrs(this.controlNode, this.publicReach, 'control');
    for (const [strandId, instance] of this.strandManager.getInstances()) {
      // A hibernating or quiescing strand has no node to publish for. One being built has no
      // node yet either; its own vouch reads {@link publicReach} when it has one.
      if (instance.libp2pNode) {
        vouchPublicAddrs(instance.libp2pNode, this.publicReach, `strand ${strandId}`);
      }
    }
  }

  /**
   * Keep each running strand's own libp2p address book warm: re-merge the address
   * records its FRET routing table holds on every pass
   * ({@link remergeStrandFretRecords}), and re-ask each connected SIBLING for its
   * strand addresses over the control mesh when that (sibling, strand) is due
   * ({@link strandAddrAskDueAt}).
   *
   * Without this, cadre-core writes a strand's address book exactly once — the
   * launch/resume seed — and everything below cadre-core that dials a strand peer
   * by bare peer id (Optimystic's cluster and repo clients, FRET ping/announce)
   * loses its address for any peer it is not currently connected to: a sibling
   * that restarted its strand node or rotated its relay reservation is never
   * re-resolved, and every address, another party's included, falls off at the
   * peerStore's one-hour expiry (see `peer-addr-book.ts`).
   *
   * Due times are per (sibling, strand) and set from each sibling's own outcome, so
   * a sibling that connects late — a phone joining after the party's always-on
   * machines — is asked on the pass its connection starts, and one that gave no
   * address (it is restarting, its strand has not launched, or its view of the
   * membership does not include us yet) is retried within seconds, on the climbing
   * wait of {@link nextStrandAddrAsk}; the pass that stamped the retry arms a wake for
   * it ({@link armReconcileWake}).
   *
   * Distinct from {@link refreshDelegateGrants}, deliberately: that pass covers
   * RELAYS on a `DELEGATE_GRANT_TTL_MS / 2` throttle to keep circuit-relay
   * admission grants alive, this one covers SIBLINGS on an address-expiry
   * throttle to keep the address book warm. They overlap only in that both carry
   * `delegatePeerId`, so a sibling that also runs a relay gets its grant
   * refreshed here as a side effect. Merging them would tie an admission-grant
   * TTL to an address-expiry window that has nothing to do with it.
   *
   * Strands refresh CONCURRENTLY, like `refreshDelegateGrants`, so one
   * unreachable sibling's dial timeout does not stack up per strand.
   */
  private async refreshStrandPeerAddrs(now = Date.now()): Promise<void> {
    if (!this._running || !this.controlNode) {
      return;
    }
    // A hibernating / quiescing strand has no node to seed, so it is not running
    // for this pass's purposes even though its instance is still tracked.
    const running = new Set<string>();
    for (const [strandId, instance] of this.strandManager.getInstances()) {
      if (instance.libp2pNode) {
        running.add(strandId);
      }
    }
    if (running.size === 0) {
      this.strandAddrAskDueAt.clear();
      this.strandAddrAskStreak.clear();
      return;
    }
    const targets = await this.strandAddrRefreshTargets();
    // A shutdown landed mid-enumeration.
    if (!this._running || !this.controlNode) {
      return;
    }
    // Drop due times for strands no longer running and siblings no longer connected:
    // the map must not grow for the node's lifetime, a resumed strand must not
    // inherit its previous incarnation's due times, and a sibling that reconnects (a
    // phone restart, a new relay reservation) must be asked on its next connected
    // tick. An enumeration failure prunes everything, which costs one extra round of
    // asks, never a missed one.
    const connected = new Set(targets.map((t) => t.peerId));
    prunePeerStrandKeys(this.strandAddrAskDueAt, running, connected);
    prunePeerStrandKeys(this.strandAddrAskStreak, running, connected);
    await Promise.all([...running].map((strandId) => this.refreshOneStrandPeerAddrs(strandId, targets, now)));
  }

  /**
   * The siblings {@link refreshStrandPeerAddrs} may ask this pass: the connected
   * cohort, or none when enumeration fails (logged, never thrown).
   *
   * `connectedSiblingTargets`' membership read is unbounded, and with zero
   * connections its answer is empty whatever the table holds, so decide it from the
   * connection list instead of paying for the read once a pass.
   *
   * NOTE: otherwise the read runs on EVERY pass with a running strand, not only when
   * some (sibling, strand) is due: pruning a departed sibling needs the current
   * target set, and whether anyone is due cannot be told without it (a connected
   * non-member never gets a due time to compare). One more `CadrePeer` read per
   * pass, on top of the two `runReconcileControlCohort` already makes, all served
   * from the membership rows view: an in-memory scan while the view is current,
   * storage only after the table changed or the view's maximum age passed. Sharing
   * one row set across the pass would save no storage read and was declined (see
   * the NOTE there).
   *
   * NOTE: one strand-addr RPC per (running strand × due sibling) — each a tiny
   * request/response on an already-open control connection. If a node ever runs
   * MANY strands at once, batch the RPC to carry several strand ids per request
   * rather than one fan-out per strand.
   */
  private async strandAddrRefreshTargets(): Promise<StrandAddrPeer[]> {
    if (this.controlNode?.getConnections().length === 0) {
      return [];
    }
    return this.connectedSiblingTargets().catch((error): StrandAddrPeer[] => {
      log('refreshStrandPeerAddrs: sibling enumeration failed (asking nobody this pass): %o', error);
      return [];
    });
  }

  /**
   * One strand's share of {@link refreshStrandPeerAddrs}: RPC the siblings that are
   * due and merge their answers into the strand's address book, then re-merge the
   * address records the strand node's FRET table holds. Errors are logged and
   * swallowed so one strand's failure never costs the others their refresh.
   *
   * The sibling half runs first, so a failure reading the FRET table cannot cost a
   * sibling answer its merge. The FRET half, and the formation-carried addresses of
   * the peers it holds no record for, run on EVERY pass, whether or not any sibling is
   * due or connected — see {@link remergeStrandFretRecords} and
   * {@link remergeUnrecordedFormationAddrs} for why.
   */
  private async refreshOneStrandPeerAddrs(
    strandId: string,
    targets: readonly StrandAddrPeer[],
    now: number
  ): Promise<void> {
    const controlNode = this.controlNode;
    const strandNode = this.strandManager.getInstance(strandId)?.libp2pNode;
    if (!controlNode || !strandNode) {
      return;
    }
    try {
      // Inside the try: a strand node torn down mid-pass may throw on any read, and one
      // strand's failure must never cost the others their refresh.
      const strandPeerId = strandNode.peerId.toString();
      const due = targets.filter(
        (target) => now >= (this.strandAddrAskDueAt.get(peerStrandKey(target.peerId, strandId)) ?? 0)
      );
      // The running strand node's own peerId is the delegate to announce — see
      // the relationship note on refreshStrandPeerAddrs.
      const siblingAddrs = due.length === 0
        ? []
        : await this.askSiblingsForStrandAddrs(controlNode, due, strandId, strandPeerId, now);
      if (!this.isRunningStrandNode(strandId, strandNode)) {
        return;
      }
      if (siblingAddrs.length > 0) {
        await this.mergeStrandPeerAddrs(strandNode, siblingAddrs, strandId);
      }
      const recorded = await this.remergeStrandFretRecords(strandNode, strandId);
      await this.remergeUnrecordedFormationAddrs(strandNode, strandId, recorded);
    } catch (error) {
      log('refreshStrandPeerAddrs: strand %s refresh failed (continuing): %o', strandId, error);
    }
  }

  /**
   * Is `strandNode` still the node `strandId` runs on? Asked again after every await
   * in a refresh pass: a strand stopped mid-pass, or one already restarted onto a new
   * node, must never have its store written to.
   */
  private isRunningStrandNode(strandId: string, strandNode: Libp2p): boolean {
    return this._running && this.strandManager.getInstance(strandId)?.libp2pNode === strandNode;
  }

  /**
   * Re-merge, into a running strand node's address book, the addresses of every peer
   * its FRET routing table holds a signed address record for (`strand-fret-addrs.ts`).
   *
   * This is what keeps ANOTHER PARTY's strand nodes dialable from a node that stays
   * up. Nothing re-resolves their addresses — the strand-addr RPC answers own-party
   * siblings only — and the peerStore hides an address one hour after it was first
   * observed. FRET keeps each peer's record but hands it to the peerStore only when it
   * arrives or is imported, so without this pass a connection to another party that
   * drops after the first hour could not be redialed by either side.
   *
   * A record is held while FRET holds the peer's table entry, and at most 14 days after
   * it was last confirmed, so that is also how long a wrong address can keep being
   * re-merged. Each record is signed by the peer it names and verified before use, so
   * the exposure is failed dials to an address that peer itself published.
   *
   * NOTE: every pass serialises the whole FRET table (`exportTable()`), verifies one
   * signature per record and makes one `peerStore.merge` per peer, per running strand
   * per pass — every change-driven pass and the 2-minute backstop. Fine at strand table
   * sizes, and an unchanged address set writes nothing in libp2p's persistent peer store. If many strands or large tables make it
   * show up, read only the entries whose address stamp is near the one-hour mark.
   *
   * @returns the ids of the peers the table holds a usable record for.
   */
  private async remergeStrandFretRecords(strandNode: Libp2p, strandId: string): Promise<ReadonlySet<string>> {
    const { peers, rejected } = await strandFretPeerAddrs(strandNode);
    const recorded = new Set(peers.keys());
    if ((peers.size === 0 && rejected === 0) || !this.isRunningStrandNode(strandId, strandNode)) {
      return recorded;
    }
    const counts: Record<MergeAddrsResult, number> = { merged: 0, skipped: 0, failed: 0 };
    for (const [peerId, addrs] of peers) {
      // Same WebRTC rule as `mergeStrandPeerAddrs` below, and for the same reason: FRET
      // distributes a peer's signed record through its neighbours' snapshots, so this can be
      // the first and only thing naming a peer this node has never connected to — exactly the
      // window where a dial by peer id reads these addresses and nothing else has ordered them.
      // A record carries one peer's whole published set, so the keep-them-if-that-is-all-it-has
      // half of the rule is answered correctly here.
      counts[await mergePeerAddrs(strandNode, peerId, withoutWebrtcAddrs(addrs, `strand ${strandId} FRET record for ${peerId}`))]++;
    }
    log('strand %s FRET address records re-merged (peers=%d, merged=%d, failed=%d, rejected=%d)',
      strandId, peers.size, counts.merged, counts.failed, rejected);
    return recorded;
  }

  /**
   * Re-merge the addresses this strand's formation carried ({@link formationStrandAddrs})
   * for every peer the strand node's FRET table holds no record for (`recorded`).
   *
   * Until the first connection to the responder, the carried addresses are the only
   * thing naming it, and the launch seed writes them once. FRET's `bootstraps` keep only
   * the peer id, so if the responder stays unreachable past the peerStore's one-hour
   * expiry, nothing could dial it when it returns. Once FRET holds the peer's own signed
   * record, that record supersedes what the formation carried and this stops.
   */
  private async remergeUnrecordedFormationAddrs(
    strandNode: Libp2p,
    strandId: string,
    recorded: ReadonlySet<string>
  ): Promise<void> {
    const carried = this.formationStrandAddrs.get(strandId);
    if (!carried) {
      return;
    }
    const unrecorded = [...groupAddrsByPeerId(carried)]
      .filter(([peerId]) => !recorded.has(peerId))
      .flatMap(([, addrs]) => addrs.map((addr) => addr.toString()));
    if (unrecorded.length === 0 || !this.isRunningStrandNode(strandId, strandNode)) {
      return;
    }
    await this.mergeStrandPeerAddrs(strandNode, unrecorded, strandId);
  }

  /**
   * RPC `due` siblings for `strandId` and set each one's next due time from its own
   * outcome ({@link nextStrandAddrAsk}). Stamped before the caller re-checks that the
   * strand is still running, so a strand torn down mid-pass still records who was asked.
   * Stamped from the pass's `now`, taken before the ask, so an ask that outlasted its wait
   * is due at once; that cannot spin, because the next ask has to outlast a wait at least as
   * long.
   */
  private async askSiblingsForStrandAddrs(
    controlNode: Libp2p,
    due: readonly StrandAddrPeer[],
    strandId: string,
    delegatePeerId: string,
    now: number
  ): Promise<string[]> {
    const { addrs, outcomes } = await this.collectSiblingStrandAddrs(controlNode, [...due], strandId, delegatePeerId);
    const refreshMs = this.config.network?.controlCohort?.strandAddrRefreshMs ?? STRAND_PEER_ADDR_REFRESH_MS;
    for (const [peerId, outcome] of outcomes) {
      const key = peerStrandKey(peerId, strandId);
      const { waitMs, streak } = nextStrandAddrAsk(outcome, this.strandAddrAskStreak.get(key) ?? 0, refreshMs);
      this.strandAddrAskStreak.set(key, streak);
      this.strandAddrAskDueAt.set(key, now + waitMs);
    }
    return addrs;
  }

  /**
   * Merge strand-network addresses into ONE strand node's libp2p address book,
   * attributed per peer. Best-effort throughout: an address-book write must never
   * fail a launch, a resume, or a reconcile pass.
   *
   * `addrs` is a peer-agnostic list — the union the strand-addr RPC returns, or the
   * addresses a formation carried — so {@link groupAddrsByPeerId} attributes each
   * entry to the **strand transport** peerId in its final `/p2p/` component — never
   * the sibling's control peerId, which names a different libp2p node entirely.
   * Entries that name no peer are dropped there and counted here, once per pass.
   *
   * NOTE: a member could answer with arbitrary multiaddrs bound to arbitrary peer
   * ids and poison this address book. That is the same exposure the launch-time
   * `bootstrapNodes` seeding already accepts, and the cost is bounded: an address
   * grants no authority, the dialed peer authenticates by peer id at the
   * handshake, and a bad entry costs one failed dial that ages out at the
   * peerStore's one-hour expiry. No new gating here — cross-party strand trust is
   * `backlog/strand-network-nat-relay-reachability`.
   *
   * NOTE: one input outlives that hour — a formation's carried addresses
   * ({@link formationStrandAddrs}) are in every launch and resume seed for as long as
   * this process remembers the formation, and re-merged on every refresh pass until the
   * strand node's FRET table holds the peer's own record, so a junk address from a
   * responder that is never met keeps being re-merged. Bounded by `sanitizeStrandAddrs`,
   * replaced by a re-formation, dropped on `unpublishStrand` / `forgetJoinedStrand`, and
   * still authority-free — so the exposure is a handful of failed dials, not a trust hole.
   *
   * Each peer's group is written WITHOUT its WebRTC addresses, unless they are all it has
   * (`peer-dial.ts` → {@link withoutWebrtcAddrs}). What reads this store is every dial by bare
   * peer id below cadre-core — FRET's maintenance pings, Optimystic's stream paths — and those
   * are sorted by libp2p, which puts a `/p2p-circuit/webrtc` address first and then holds every
   * other dial of that peer behind the same dial-queue job while ICE fails to connect. Strand
   * callers that order their own dials lose nothing by it: `strand-peer-redial.ts` reads this
   * store and tries WebRTC last anyway, and the background upgrade judges only CONNECTED peers,
   * whose stored addresses identify has already written.
   *
   * What this bounds is the window BEFORE the first connection to a peer, which is where the
   * cost this filter was added for falls. It is not an invariant on the store: libp2p's identify
   * replaces a peer's stored addresses with the set that peer publishes, WebRTC address included,
   * as soon as the two have connected (measured on both strand nodes of
   * `webrtc-ice-failure-falls-back-to-relay`). Ordering every dial by peer id needs libp2p's own
   * `connectionManager.addressSorter`, which `createLibp2pNode` does not forward — ticket
   * `debt-dials-by-peer-id-are-sorted-by-libp2p-not-by-us`.
   */
  private async mergeStrandPeerAddrs(strandNode: Libp2p, addrs: string[], strandId: string): Promise<void> {
    const counts: Record<MergeAddrsResult, number> = { merged: 0, skipped: 0, failed: 0 };
    let grouped = 0;
    let peers = 0;
    try {
      const groups = groupAddrsByPeerId(addrs);
      peers = groups.size;
      const selfId = strandNode.peerId.toString();
      for (const [peerId, peerAddrs] of groups) {
        grouped += peerAddrs.length;
        // We never RPC ourselves, so self should never appear — belt and braces:
        // a node must not write its own addresses into its own address book.
        if (peerId === selfId) {
          continue;
        }
        counts[await mergePeerAddrs(strandNode, peerId, withoutWebrtcAddrs(peerAddrs, `strand ${strandId} address book`))]++;
      }
    } catch (error) {
      // `mergePeerAddrs` folds its own failures, so reaching here means the node
      // itself is unusable (torn down mid-merge). Never fail a launch/resume or a
      // reconcile pass over an address book.
      log('strand %s address book merge failed (continuing): %o', strandId, error);
    }
    log('strand %s address book merged (peers=%d, merged=%d, skipped=%d, failed=%d, dropped=%d)',
      strandId, peers, counts.merged, counts.skipped, counts.failed,
      addrs.length - grouped);
  }

  /**
   * The local strand instance's dialable strand-network multiaddrs, ordered relayed-first
   * and WebRTC last (reusing the control node's {@link orderRelayedFirst}), then narrowed to
   * what `audience` may be told, and for another party reordered so the addresses dialable from
   * anywhere lead ({@link strandAddrsForAudience}). Returns `[]` when the
   * strand is not running locally or has no live libp2p node (hibernating / quiescing /
   * never participated) — a node only answers for a strand it is actively meshing,
   * regardless of the strand's mode. A `bootstrap`-mode first node still has a
   * live node, so it answers and a later sibling can dial in.
   *
   * `audience` is required because the two consumers differ: the strand-addr RPC answers
   * this party's own machines, and a formation result goes to another party, which must not
   * be handed this machine's loopback and private interfaces. An empty answer is not a
   * failure for either — see `docs/network/strand-addressing.md` → "Another party's nodes:
   * addresses carried by formation".
   */
  private getStrandMultiaddrs(strandId: string, audience: StrandAddrAudience): string[] {
    const node = this.strandManager.getInstance(strandId)?.libp2pNode;
    if (!node) {
      return [];
    }
    // Every entry is bound to THIS strand node's id, because both consumers — the
    // strand-addr RPC answer and the formation result's `strandAddrs` — are attributed
    // per peer on arrival (`groupAddrsByPeerId`) and an entry naming no destination is
    // dropped there. libp2p already appends the id to its announced addresses, so this
    // is normally a no-op; it is the guard for a bare listen addr and for a relay hop
    // whose trailing `/p2p/` names the RELAY. An addr terminating in a DIFFERENT id is
    // dropped rather than announced — it does not reach this node, and announcing it
    // would file our address under someone else's id in the receiver's address book.
    //
    // Re-parsed through this package's own `multiaddr` rather than passed straight in:
    // libp2p hands back its nested `@multiformats/multiaddr` copy, a structurally
    // different type from the one `withTrailingPeerId` takes (see
    // `backlog/reference-app-web-libp2p-interface-dedup`). Re-parsing a string libp2p
    // itself produced cannot fail.
    const selfId = node.peerId.toString();
    const addrs: string[] = [];
    for (const ma of node.getMultiaddrs()) {
      const bound = this.bindAddrToPeer(multiaddr(ma.toString()), selfId);
      if (bound !== null) {
        addrs.push(bound.toString());
      }
    }
    const selection = strandAddrsForAudience(orderRelayedFirst(addrs), audience);
    if (selection.withheld.length > 0) {
      log('strand %s addrs: withheld %d of %d from audience %o: %s', strandId,
        selection.withheld.length, selection.withheld.length + selection.addrs.length,
        audience, selection.withheld.join(', '));
    }
    return selection.addrs;
  }

  /**
   * Leave a strand joined from another party, for the whole party: remove its party-wide
   * `JoinedStrand` row (owner-signed, with a `Revocation` tombstone), then this machine's
   * unpublished record, its formation-carried addresses, its saved network state and any
   * session-kept entry, then
   * {@link stopStrand} it here. Every other machine's watcher then sees the row gone and
   * detaches the strand, a storage replica included; a machine offline at the time reaps the
   * row once the tombstone reaches it. The joiner's counterpart of {@link unpublishStrand},
   * which only works on a row the party's own `Strand` table holds. For one of those, or for
   * a join still local-only, there is no party-wide row and this is a local forget plus
   * {@link stopStrand}.
   *
   * The other members of the strand are not told, and this party's membership row in the
   * strand stays, so a later re-formation reuses the same identity.
   *
   * Refuses while the strand's offline queue on this machine holds transactions, unless
   * `options.discardQueued` (docs/strands/writes.md → "Leaving a strand with unsent transactions"). The
   * check and the discard run before the party-wide row is removed, so a removal refused
   * afterwards leaves the discarded transactions discarded.
   *
   * @param options - `discardQueued`: withdraw the queued transactions that were never sent, and leave.
   * @throws StrandQueueNotEmptyError when the queue holds transactions and `discardQueued` is not
   *   set; nothing was left.
   * @throws when a party-wide row exists and this machine cannot sign its removal (not an
   *   enrolled owner) — {@link stopStrand} stops the strand on this machine only — or when
   *   the party-wide table cannot be read.
   */
  async forgetJoinedStrand(strandId: string, options?: StrandLeaveOptions): Promise<void> {
    if (!this._running) {
      throw new Error('CadreNode not running');
    }
    await this.settleQueueBeforeLeave(strandId, options);
    await this.joinedStrands!.leave(strandId);
    this.forgetStrandPeers(strandId, 'forgetJoinedStrand');
    await this.stopStrand(strandId);
  }

  /**
   * Before a leave changes anything: refuse while the strand's offline queue holds transactions,
   * unless the app asked to discard them (docs/strands/writes.md → "Leaving a strand with unsent
   * transactions"). Transactions Optimystic will not withdraw stay in the journal, named in one
   * warning, and the leave goes on: they may already be saved, and a cohort that never returns
   * would otherwise block the leave forever.
   *
   * @throws StrandQueueNotEmptyError when the queue holds transactions and `discardQueued` is not set.
   * @throws when a hibernating strand has to be woken to discard and the wake fails.
   */
  private async settleQueueBeforeLeave(strandId: string, options: StrandLeaveOptions | undefined): Promise<void> {
    const queued = this.strandManager.queuedTransactionIds(strandId);
    if (queued.length === 0) {
      return;
    }
    if (options?.discardQueued !== true) {
      throw new StrandQueueNotEmptyError(strandId, queued);
    }
    const kept = await this.discardQueuedForLeave(strandId);
    if (kept === undefined) {
      console.warn(
        `[sereus] strand ${strandId}: leaving with ${queued.length} queued transaction(s) not discarded ` +
        `(${queued.join(', ')}): the strand's database could not be built to reach its queue. They stay in ` +
        'this machine\'s offline journal and come back if this machine attaches the strand again.'
      );
    } else if (kept.length > 0) {
      console.warn(
        `[sereus] strand ${strandId}: leaving with ${kept.length} queued transaction(s) that could not be ` +
        `discarded (${kept.join(', ')}): each was sent, or is being sent, and the strand's members may already ` +
        'hold it. They stay in this machine\'s offline journal and settle if this machine attaches the strand again.'
      );
    }
  }

  /**
   * Discard from the strand's live queue, waking a hibernating strand first (its queue is back
   * once a build restores it from the journal), and return what was kept. `undefined` when the
   * wake built no database (no seed peer has answered), so there was no queue to discard from.
   */
  private async discardQueuedForLeave(strandId: string): Promise<readonly string[] | undefined> {
    const kept = this.strandManager.discardQueuedTransactions(strandId);
    if (kept !== undefined) {
      return kept;
    }
    await this.wakeStrand(strandId);
    return this.strandManager.discardQueuedTransactions(strandId);
  }

  /**
   * Record `row` as a join from another party when this party's control database names it
   * neither as its own strand nor as a party-wide join — the one case nothing else would
   * re-offer after a restart (`JoinedStrandSession.rememberForeign`).
   *
   * Best-effort, for {@link addStrand}: a failure costs the strand its re-offer after the
   * next restart, not this attach, so it is reported and the attach goes on.
   * {@link formStrand}, whose join nothing else would name, fails loudly instead.
   *
   * NOTE: "no control row" also describes a row the party has just unpublished. A claim
   * of such a row the app kept from an earlier offer, made after the watcher already
   * withdrew it, is remembered as a join and survives the removal on this machine until
   * {@link forgetJoinedStrand}. Contrived today (a claim of a row the node itself is still
   * offering skips this method); if it shows up, check the strand's `Revocation`
   * tombstone here before recording.
   */
  private async rememberForeignStrand(row: StrandRow): Promise<void> {
    if (!this.joinedStrands || !this.controlDatabase) {
      return;
    }
    try {
      await this.joinedStrands.rememberForeign(row);
    } catch (error) {
      console.warn(`addStrand(${row.Id}): could not remember this strand as joined from another party, ` +
        'so it will not be re-offered after a restart:', error);
    }
  }

  /**
   * Self-revocation arm of the joined-strand records: a party removed from a strand must
   * not re-attach it on every launch of every machine. The strand keeps running this
   * session here — the `strand:revoked` contract is that nothing is torn down for the app —
   * and its party-wide row is queued for removal by the next connected owner reconcile pass
   * (`JoinedStrandSession.forgetAfterThisSession`). A no-op for this party's own strands,
   * which have neither record; the formation-carried addresses and the saved network
   * state are forgotten either way, since a removed party must not keep dialing the
   * strand's peers.
   *
   * NOTE: accepted tradeoff — a sibling machine that has not raised `strand:revoked` itself
   * detaches the strand (`strand:stopped`) when the party-wide removal reaches it, instead
   * of keeping it for the session, which weakens "nothing is stopped on the removed
   * machine's behalf" for siblings. Weighed against a party-wide row that brings a revoked
   * strand back on every start of every machine. Revisit if apps need the "you were
   * removed" screen on every device: the sibling could re-check its own revocation state
   * (`refreshRevocationEnforcement`) before detaching a vanished joined row.
   *
   * NOTE: a manager can re-admit a removed party directly (`addMemberByManager`), and the
   * membership loop then finishes the join on its own — but the records are gone by then,
   * so the next start does not re-attach the strand. Re-forming records it again. If direct
   * re-admission becomes a routine flow, re-record the join when the revoked-peer gate
   * clears for this node.
   */
  private forgetRevokedJoin(strandId: string): void {
    void this.joinedStrands?.forgetAfterThisSession(strandId).catch((error: unknown) => {
      log('forgetting revoked joined strand %s failed; it will be re-offered on the next start: %o',
        strandId, error);
    });
    // The strand's peers go with the join: a removed party must not keep dialing them.
    this.forgetStrandPeers(strandId, 'self-revocation');
  }

  /**
   * Forget what this node holds about a strand's peers: the addresses its formation
   * carried (see {@link formationStrandAddrs}), its saved network state (see
   * {@link strandNetworkStateStore}) and the listen ports its node bound (see
   * {@link strandListenPortStore}) — the last so a re-published strand id inherits no port
   * claim of its predecessor's. Each store write is fire-and-log — the removal is visible
   * synchronously by the store's contract, and a failed persist only leaves the entry on
   * disk for the next start.
   *
   * Only a FORGET drops the ports: a stop or a hibernation keeps them, so a strand that wakes
   * comes back on the port other parties already hold for it.
   */
  private forgetStrandPeers(strandId: string, caller: string): void {
    this.formationStrandAddrs.delete(strandId);
    void this.strandNetworkStateStore?.forget(strandId).catch((error: unknown) => {
      log('%s: forgetting strand %s network state failed (continuing): %o', caller, strandId, error);
    });
    void this.strandListenPortStore?.forget(strandId).catch((error: unknown) => {
      log('%s: forgetting strand %s listen ports failed (continuing): %o', caller, strandId, error);
    });
  }

  /**
   * Stop a strand on THIS node only: untrack it from hibernation, drop its sApp config,
   * stop the local instance, and emit `strand:stopped`. The shared `Strand` row is left
   * intact, so on the next node RESTART the strand is rediscovered and surfaces as
   * `strand:discovered` again — but never again in THIS session: the stop suppresses the
   * id in the watcher (`StrandWatcher.suppressStrand`) and drops it from
   * {@link getDiscoveredStrands}, so neither a later poll nor a drain can undo a
   * deliberate stop. Only an explicit {@link addStrand} does, which is the caller
   * reversing its own decision. Party-wide removal is {@link unpublishStrand}. A strand
   * joined from another party comes back the same way, from its remembered join;
   * {@link forgetJoinedStrand} is how to leave one for good.
   */
  async stopStrand(strandId: string): Promise<void> {
    if (!this._running) {
      throw new Error('CadreNode not running');
    }

    // Suppressed HERE and not in detachStrand: the other caller of that method is
    // `handleStrandRemoved`, which arrives precisely because the control row is gone, and
    // a row that later reappears is a fresh strand that should be offered again.
    this.strandWatcher?.suppressStrand(strandId);
    await this.detachStrand(strandId);
  }

  /**
   * Local teardown for one strand, shared by the caller-driven {@link stopStrand} and the
   * watcher-driven `handleStrandRemoved`: untrack hibernation, drop the sApp config and any
   * recorded launch refusal, stop the instance, emit `strand:stopped`. Touches no
   * control-plane row — which side of the removal the node is on is the caller's concern,
   * not this method's.
   *
   * The stop + emit are skipped when the strand manager holds no instance for `strandId` —
   * e.g. a party owner that published a strand's row but never ran it locally, or an
   * explicit {@link stopStrand} for an id this node never started. `hibernationManager`
   * untrack and the `sAppConfigs` / {@link strandLaunchRefusals} / {@link discoveredStrands} /
   * {@link formedPartyKeys} deletes stay unconditional (all no-ops when there is nothing to remove), so a launch
   * that failed before an instance was ever tracked still gets its stray entries cleared.
   *
   * Dropping the {@link discoveredStrands} entry here covers both callers, and both
   * readings are the intended one: `handleStrandRemoved` arrives because the control row
   * is gone, and an explicit {@link stopStrand} is a deliberate abandonment — neither
   * strand may be re-offered to a later `getDiscoveredStrands()` drain.
   *
   * The watcher-level suppression that makes a stop permanent is deliberately NOT here,
   * only in {@link stopStrand}: the two callers diverge on it. A vanished control row
   * that reappears is a fresh strand and must be offered again.
   */
  private async detachStrand(strandId: string): Promise<void> {
    this.hibernationManager.untrackStrand(strandId);
    this.sAppConfigs.delete(strandId);
    this.strandLaunchRefusals.delete(strandId);
    this.discoveredStrands.delete(strandId);
    this.formedPartyKeys.delete(strandId);
    if (!this.strandManager.hasStrand(strandId)) {
      log('detachStrand: strand %s not tracked locally — no-op (no stop, no strand:stopped)', strandId);
      return;
    }
    await this.strandManager.stopStrand(strandId);
    this.emit('strand:stopped', { strandId });
  }

  /**
   * Record activity on a strand (resets hibernation timer).
   *
   * Also drives the server push-wake fan-out: whatever already drives activity on
   * this node's strand (its relay/app layer doing pull-on-read) additionally wakes
   * hibernating mobile peers — the same imperative seam local-wake uses, with no
   * new contract. No-op for the fan-out when push is not configured.
   */
  recordStrandActivity(strandId: string): void {
    const instance = this.strandManager.getInstance(strandId);
    if (instance) {
      this.hibernationManager.recordActivity(instance);
    }
    this.notifyStrandActivity(strandId);
  }

  /**
   * Explicit fan-out trigger: an always-on host/relay/sApp calls this when it
   * observes activity for a strand this node participates in, to wake hibernating
   * mobile members over a direct control-network dial (falling back to FCM/APNs
   * for suspended phones). No-op when push is not configured; best-effort (never
   * throws — the check-in wake is the backstop).
   *
   * Not the only trigger: a node that stores the strand's blocks also detects an arrival it did
   * not write and triggers the fan-out itself ({@link handleStrandActivityDetected}). Both arrive
   * at the same `PushFanoutService.notify`, so a strand triggered both ways is merged by its
   * debounce. This call stays because a program can see use of a strand the storage feed cannot
   * — a read, an app-level event — and because it is what an app on this node calls.
   *
   * @param strandId - the strand that saw activity.
   * @param reason - free-form cause hint carried in the wake (default `activity`).
   */
  notifyStrandActivity(strandId: string, reason?: string): void {
    void this.pushFanoutService?.notify(strandId, reason);
  }

  /**
   * Data another machine wrote landed on a strand this node stores
   * (`strand-activity-detector.ts`). What the node does with it, in order: records activity on
   * the strand, emits the report for the app, and triggers the push fan-out — which is what wakes
   * the party's sleeping phones without the embedder calling anything.
   *
   * The fan-out is called with the reason `detected`, NOT through
   * {@link recordStrandActivity}, so a wake says which trigger sent it.
   *
   * The activity record does nothing while the hibernation timers are off, which is how cadre-host
   * and cadre-provider run their nodes; that is pre-existing and owned by
   * `backlog/bug-activity-recorded-with-hibernation-timers-off-is-dropped`. The wake does not
   * depend on it.
   */
  private handleStrandActivityDetected(detected: StrandActivityDetected): void {
    const instance = this.strandManager.getInstance(detected.strandId);
    if (instance) {
      this.hibernationManager.recordActivity(instance);
    }
    this.emit('strand:activity-detected', detected);
    this.notifyStrandActivity(detected.strandId, 'detected');
  }

  /**
   * Force wake a hibernating strand. A requested wake is activity, recorded before the
   * wake starts: a check-in holding the strand — or rebuilding it, a rebuild this wake then
   * joins — leaves it up instead of re-quiescing it at the end of its window. Once awake the
   * strand's idle countdown runs, so it hibernates again if nothing uses it.
   */
  async wakeStrand(strandId: string): Promise<void> {
    const instance = this.strandManager.getInstance(strandId);
    if (!instance) {
      log('wakeStrand: strand %s not found; nothing to wake', strandId);
      return;
    }
    instance.lastActivity = new Date();
    await this.hibernationManager.wakeStrand(instance);
  }

  // ============================================================================
  // Mobile background lifecycle primitives
  //
  // Imperative control a mobile BackgroundRunner drives from OS app-state and
  // push events, rather than from the internal idle/hibernate/check-in timers.
  // ============================================================================

  /**
   * Force a single strand to hibernate immediately, bypassing the idle/hibernate
   * timers — the background-entry path. No-op if the strand is realtime
   * (never-hibernate latency hint), already hibernating, or unknown.
   *
   * Routes through {@link HibernationManager.forceHibernate}, which cancels the
   * strand's pending idle/hibernate (and check-in) timers — so a stale timer
   * can't re-fire on or resurrect the strand — then runs the same `onHibernate`
   * path as the timer (`quiesceStrand`, which marks it `hibernating`, then
   * `strand:hibernating`). Unlike the timer path it does NOT re-arm check-ins:
   * the strand stays down until the caller drives a wake (e.g. {@link serviceWake}).
   */
  async hibernateStrand(strandId: string): Promise<void> {
    const instance = this.strandManager.getInstance(strandId);
    if (!instance) {
      log('hibernateStrand: strand %s unknown; no-op', strandId);
      return;
    }
    if (!this.hibernationManager.hibernates(instance)) {
      log('hibernateStrand: strand %s is realtime; no-op', strandId);
      return;
    }
    if (instance.status === 'hibernating') {
      log('hibernateStrand: strand %s already hibernating; no-op', strandId);
      return;
    }
    await this.hibernationManager.forceHibernate(instance);
  }

  /**
   * Force-hibernate every tracked strand whose latency hint is not realtime,
   * tolerating per-strand failure (one strand failing to quiesce never aborts
   * the others). Realtime strands are left running — the caller keeps the control
   * connection and realtime strands alive for as long as the OS permits.
   *
   * @returns the strandIds actually hibernated (now in `hibernating` status);
   *   realtime strands are excluded.
   */
  async hibernateAll(): Promise<string[]> {
    const hibernated: string[] = [];
    for (const [strandId, instance] of this.strandManager.getInstances()) {
      if (!this.hibernationManager.hibernates(instance)) {
        log('hibernateAll: skipping realtime strand %s', strandId);
        continue;
      }
      try {
        await this.hibernateStrand(strandId);
        if (instance.status === 'hibernating') {
          hibernated.push(strandId);
        }
      } catch (error) {
        // Collect-and-continue: a single strand's quiesce failure must not strand
        // the rest of the background-entry sweep.
        log('hibernateAll: strand %s failed to hibernate (continuing): %o', strandId, error);
      }
    }
    log('hibernateAll: hibernated %d strand(s)', hibernated.length);
    return hibernated;
  }

  /**
   * On-demand equivalent of a check-in cycle, for a push-delivered wake on
   * mobile: resume the strand, hold it live for `windowMs` so its strand network
   * reaches the cohort and the app can pull pending activity, then re-hibernate
   * if no activity was recorded (else leave it active).
   *
   * Idempotent / coalesced two ways: concurrent `serviceWake`s for the same
   * strand share one in-flight operation ({@link serviceWakePromises}), and the
   * underlying resume coalesces with a racing push-wake via
   * {@link HibernationManager}'s wake coalescing — one runtime build, one window,
   * one re-hibernate decision. A wake or activity from elsewhere that lands during
   * the resume or the window leaves the strand up; this call's own wake does not.
   * Afterwards a strand left up has its idle countdown running, and a re-hibernated one
   * gets back the check-in chain this call interrupted — it never gains one it lacked,
   * so a strand the mobile runner force-hibernated stays down until the next push.
   * Returns `{ serviced: false }` (never throws) when
   * the node is not running or the strand is unknown, and surfaces a wake or
   * window failure as `{ serviced: true, hadActivity: false }`.
   *
   * @param strandId - the strand a push said has pending activity.
   * @param opts.windowMs - override the live-window duration (defaults to the
   *   configured `checkInWindowMs` / {@link DEFAULT_CHECKIN_WINDOW_MS}).
   */
  async serviceWake(strandId: string, opts?: { windowMs?: number }): Promise<ServiceWakeResult> {
    const existing = this.serviceWakePromises.get(strandId);
    if (existing) {
      log('serviceWake: joining in-flight wake for strand %s', strandId);
      return existing;
    }
    const op = this.runServiceWake(strandId, opts);
    this.serviceWakePromises.set(strandId, op);
    try {
      return await op;
    } finally {
      this.serviceWakePromises.delete(strandId);
    }
  }

  /** Body of {@link serviceWake}; serialised per-strand by its coalescing guard. */
  private async runServiceWake(strandId: string, opts?: { windowMs?: number }): Promise<ServiceWakeResult> {
    // Not-running / control-absent guard (mirrors pushWake): a background task
    // must get a branchable result, never a throw.
    if (!this._running || !this.controlNode) {
      log('serviceWake: node not running; not serviced (strand %s)', strandId);
      return { strandId, serviced: false, hadActivity: false };
    }

    const instance = this.strandManager.getInstance(strandId);
    if (!instance) {
      log('serviceWake: strand %s unknown to this node; not serviced', strandId);
      return { strandId, serviced: false, hadActivity: false };
    }

    // Already live (active or idle — both retain their runtime) or coming up (a launch,
    // or a check-in with its own window): servicing is a no-op success. Do NOT run a
    // window that would re-hibernate a strand the app may be actively using, and do NOT
    // rebuild a second runtime. `'starting'` counts before any handle is attached. A strand
    // being quiesced does not count: the wake below rebuilds it after the quiesce.
    if (!this.strandManager.isQuiescing(strandId)
      && (instance.status === 'starting' || instance.libp2pNode || instance.database)) {
      log('serviceWake: strand %s already live; no-op success', strandId);
      return { strandId, serviced: true, hadActivity: true };
    }

    // Before the resume, as the check-in takes it (see handleStrandCheckIn).
    // NOTE: a `wakeStrand` already resuming when this runs stamped its activity before this
    // mark, so the probe joins it without counting it and the window can re-hibernate a strand
    // that wake asked to keep up; if foreground wakes and serviceWake overlap in practice, mark
    // before the joined wake's stamp instead.
    const activityMark = instance.lastActivity;
    const windowMs = opts?.windowMs ?? this.config.hibernation?.checkInWindowMs ?? DEFAULT_CHECKIN_WINDOW_MS;
    try {
      return await this.wakeAndHoldForService(instance, activityMark, windowMs);
    } finally {
      // After the window (or a failure) decided the state: the idle countdown if the strand
      // stayed up, else the check-in chain this probe interrupted, if any.
      this.hibernationManager.endProbe(instance);
    }
  }

  /**
   * The wake and window of {@link runServiceWake}. A failure in either — the network
   * unreachable inside a Doze grant, say — must not throw out of a background task, so it
   * reports no activity. Each stage cleans up only what it owns.
   */
  private async wakeAndHoldForService(instance: StrandInstance, activityMark: Date, windowMs: number): Promise<ServiceWakeResult> {
    const { strandId } = instance;
    try {
      // Coalesced resume: HibernationManager.beginWake, so a racing push-wake shares this
      // single runtime build. Not through `wakeStrand`, which records the wake as activity:
      // this probe's own wake must not count as a reason to stay up.
      await this.hibernationManager.probeWake(instance);
    } catch (error) {
      // handleStrandWake has already re-hibernated a failed rebuild, and left alone a strand
      // it failed before building, which may be a check-in's.
      log('serviceWake: wake of strand %s failed: %o', strandId, error);
      return { strandId, serviced: true, hadActivity: false };
    }
    try {
      const hadActivity = await this.runWakeWindow(instance, activityMark, windowMs);
      return { strandId, serviced: true, hadActivity };
    } catch (error) {
      log('serviceWake: strand %s failed during wake window; re-hibernating: %o', strandId, error);
      await this.rehibernateAfterFailedResume(instance, 'serviceWake');
      return { strandId, serviced: true, hadActivity: false };
    }
  }

  /**
   * Get the control network node (for advanced use)
   */
  getControlNode(): Libp2p | null {
    return this.controlNode;
  }

  /**
   * The boot-path half of {@link reserveRelays}: reserve through every
   * `network.relayAddrs` entry, or fail `start()`.
   *
   * WHY IT RUNS HERE, AT THE END. `network.relayAddrs` used to resolve to a
   * CONFIGURED circuit listener, which libp2p dials from inside `libp2p.start()`
   * — so the relay was already a connected peer, and therefore already in this
   * node's Optimystic cohort, before `ControlDatabase.initialize()` ran. Building
   * that database is a long chain of cohort-consulting block probes (catalog
   * hydration, then one per table, then the indexes), and a sibling that has not
   * yet replicated this node's `CadrePeer` row correctly refuses every one of
   * them, so bring-up died on `BlockUnavailableError` — deterministically, on
   * every boot of a relay-only node. Retrying could not converge either: the
   * condition that clears the refusal is this node's own row reaching the
   * sibling, and writing that row needs the database the retry is building.
   *
   * So the invariant is ordering, not retrying: the control database is built
   * while this node holds ZERO control connections (a cohort of one, entirely
   * local), and only then does it reach out. Everything above in {@link start}
   * has completed by the time this runs.
   *
   * BUDGET: the supervisor's first attempt is what `start()` waits on — deliberately the drive's
   * ordinary deadline rather than a boot-specific one. That deadline is now COUNTED, four link
   * round trips at the declared `network.linkRoundTripMs` plus the relay's two admission
   * decisions (18 s at its default, where it was a fixed 10 s): a healthy dial-plus-reserve is sub-second even over a WAN, so this is slack for
   * a slow link, while going much longer would make a dead relay indistinguishable from a hung
   * start and much shorter would fail nodes on links that were merely slow. A host that declares
   * a slower link lengthens it without touching this path — `link-budget.ts`. The retries carry
   * on in the background after this resolves, exactly as they do for a {@link reserveRelays}
   * caller.
   *
   * `network.requireRelay === false` softens only the outcome below: a first
   * attempt that lands no `/p2p-circuit` address is logged instead of thrown, and
   * `start()` carries on with the retry supervisor already running in the
   * background (the same supervisor {@link reserveRelays} always starts).
   */
  private async driveControlRelayReservation(): Promise<void> {
    const relayAddrs = this.config.network?.relayAddrs ?? [];
    if (relayAddrs.length === 0) {
      return;
    }
    const t0 = performance.now();
    const state = await this.reserveRelays([...relayAddrs]);
    timing('[start] reserveRelays: %dms', Math.round(performance.now() - t0));
    if (state.status !== 'reserved') {
      if (this.config.network?.requireRelay === false) {
        log('Relay reservation did not land on the first attempt (status: %s); ' +
          'continuing without it because network.requireRelay is false: %o', state.status, state);
        return;
      }
      throw new RelayReservationFailedError(relayAddrs, state);
    }
    log('Reserved a relay slot: %o', state.circuitAddrs);
  }

  /**
   * Start keeping a relay reservation: dial the given relay(s) from the control
   * node, ask the first one that answers for a reservation slot, wait until the
   * resulting `/p2p-circuit` address makes this node dialable — and keep a
   * supervisor running that re-drives whenever the reservation is later lost.
   *
   * The FAIL-SOFT entry point, for a caller that discovers its relay at runtime
   * (a browser tab, a host UI). A node that names `network.relayAddrs` gets the
   * same drive from {@link driveControlRelayReservation} at the end of
   * {@link start}, which is fail-fast instead. Both fill the pending reservation
   * the bare `/p2p-circuit` search listener registered; calling this afterwards
   * simply replaces the supervisor with one over the new list.
   *
   * Resolves once the FIRST attempt has settled, exactly as it did when it drove
   * once; the retries continue in the background until {@link stop} or the next
   * `reserveRelays` call. Fail-soft — never throws. An unreachable relay, a
   * missing control node, or a timeout all resolve to a non-`reserved` status, so
   * a caller can await this during startup without a dead relay aborting the node.
   *
   * Passing an empty list stops the supervisor and resets the posture to `none`
   * without dialing or waiting.
   *
   * NOTE: on a node with no `network.relayAddrs` (a browser tab with a hand-written
   * bare `/p2p-circuit`), libp2p's relay discovery stays on, because it was the only
   * thing filling that slot before this call. Such a tab connected to some other
   * relay-capable peer it identifies (a party member running the relay server) can
   * lose its one slot to that peer before this supervisor's request runs, the theft
   * `nodeTransportsOption` prevents on configured nodes (`relay-reservation.ts`). If a
   * tab is ever seen reserved through a relay it was not asked to use, build that
   * node through `withoutRelayDiscovery` too, or have the tab configure `relayAddrs`.
   */
  async reserveRelays(
    addrs: string[],
    opts?: RelayReservationSupervisorOptions
  ): Promise<RelayReservationState> {
    // Stop first, unconditionally: a second call with a different list must not
    // leave two loops fighting over one pending reservation slot.
    this.relayReserveSupervisor?.stop();
    this.relayReserveSupervisor = null;
    this.relayReserveAddrs = [...addrs];
    this.relayReserveError = null;
    if (addrs.length === 0) {
      return this.getRelayReservationState();
    }
    if (!this.controlNode) {
      // No node to supervise, so this is the one failure the node records itself.
      this.relayReserveError = 'control node unavailable';
      return this.getRelayReservationState();
    }
    // The drive's deadline is counted in link round trips (`link-budget.ts`), so a host that
    // declared a slower link gets a longer drive without naming a number here. A caller's own
    // `timeoutMs` still wins.
    const supervisor = superviseRelayReservation(this.controlNode, addrs, {
      timeoutMs: relayReservationBudgetMs(this.config.network?.linkRoundTripMs),
      ...opts
    });
    this.relayReserveSupervisor = supervisor;
    await supervisor.firstAttempt;
    // Read through `this`, not `supervisor`: an overlapping call may have replaced
    // it while the first attempt was in flight, and the newest list is the truth.
    return this.getRelayReservationState();
  }

  /**
   * The node's CURRENT relay-reservation posture, recomputed from the control
   * node's live multiaddrs on every call.
   *
   * Deliberately not memoised: a reservation can be lost after
   * {@link reserveRelays} succeeds (the relay restarts, the connection drops) and
   * a cached `reserved` would let a caller mint invitations carrying circuit
   * addresses that no longer route.
   *
   * A lost reservation now recovers on its own — the supervisor {@link reserveRelays}
   * starts re-drives on a backoff, reporting `retrying` meanwhile. `error` here
   * means nothing is going to try again: no supervisor, or no control node.
   */
  getRelayReservationState(): RelayReservationState {
    const supervisor = this.relayReserveSupervisor;
    return resolveRelayReservationState(
      this.controlNode,
      this.relayReserveAddrs,
      supervisor ? supervisor.lastError : this.relayReserveError,
      supervisor?.driving ?? false,
      supervisor?.retryAtMs ?? null
    );
  }

  /**
   * Replace where this MACHINE is reachable from outside: the declared hosts, and which of
   * the ports this machine bound they reach and under which outside number. Returns the
   * validated value now in force.
   *
   * For a manager that learns the mapping at run time and whose knowledge of it changes — a
   * router entry that lands or lapses, a container's published ports, a `cadre-host` NAT pass
   * that re-maps a strand port. The config block cannot carry it: a strand node's direct port
   * is chosen by the operating system, so only something watching the running machine knows
   * which ports are actually reachable and under which numbers
   * (`docs/network/strand-addressing.md` → "A node's own public address").
   *
   * Applied at once while the node runs — to the control node and to every running strand
   * node — and the addresses the new value no longer produces are withdrawn, so a port that
   * moved stops being advertised at the old number. Callable before {@link start} and while
   * stopped, in which case the value is simply what the next start advertises.
   *
   * Throws on a malformed value, leaving the value in force untouched; the terms are
   * `network.publicHosts` and `network.publicPorts`' own (`public-address.ts`).
   */
  setPublicReach(reach: PublicReach): PublicReach {
    // Validated into a value of its own BEFORE anything is stored, so a throw changes nothing
    // and the caller keeps no handle on what the node advertises.
    this.publicReach = validatePublicReach(reach);
    this.publicReachReplaced = true;
    // Unconditional: with no control node and no running strand this is a no-op, which is the
    // same thing as "the next start uses it".
    this.vouchPublicAddrsEverywhere();
    return this.getPublicReach();
  }

  /**
   * Where this machine is currently advertising itself as reachable from outside — the value
   * {@link setPublicReach} last put in force, else what `network.publicHosts` and
   * `network.publicPorts` resolved to at the last start.
   *
   * A copy: mutating it changes nothing about what the node advertises.
   */
  getPublicReach(): PublicReach {
    return validatePublicReach(this.publicReach);
  }

  /**
   * Get the control database (for advanced queries)
   */
  getControlDatabase(): ControlDatabase | null {
    return this.controlDatabase;
  }

  /**
   * Open control-network connections right now, of every kind: siblings, relays, bootstrap
   * nodes and peers still identifying. A report of connectivity, not of replication reach: a
   * control write can commit local-only with connections open, and whether one would is
   * {@link hasReachableControlSibling}.
   */
  getControlConnectionCount(): number {
    return this.controlNode?.getConnections().length ?? 0;
  }

  /**
   * Whether a control write made now reaches another machine: a connected peer has identified
   * as serving the control database and is one this node sends control writes to (an
   * authorized member, or a device whose admission it is writing). Optimystic counts a peer
   * into a control block's cohort on those same terms; with none, a write commits on this node
   * alone and is queued for re-issue once one is reachable (docs/cadre/control-convergence.md → "Writes made
   * while alone").
   *
   * It exists so an embedder can warn an owner before a control write that this machine
   * currently reaches none of its siblings, and report after one that the write may not have
   * travelled; a warning shown unconditionally is a warning people learn to ignore. A caller
   * that samples it AFTER a write samples a slightly wider window than the write did.
   */
  hasReachableControlSibling(): boolean {
    for (const peerId of this.identifiedControlPeers) {
      if (this.isControlCohortMember(peerId)) {
        return true;
      }
    }
    return false;
  }

  /**
   * The party's machines a loaded package can reach now (`NodeExtensionContext.siblings`):
   * connected, identified as serving the control database, and authorized members. Narrower than
   * {@link hasReachableControlSibling}, which also counts a device whose admission this node is
   * writing: a package's calls go only to the party's machines.
   */
  private controlSiblings(): string[] {
    return [...this.identifiedControlPeers].filter((peerId) => this.authorizedControlPeers.has(peerId));
  }

  /**
   * A loaded package's call to its own protocol on one of {@link controlSiblings}, over the open
   * connection. With no `timeoutMs` from the package, the bound is one request on that connection
   * at this node's declared link round trip.
   */
  private async callControlSibling(peerId: string, protocolId: string, request: Uint8Array, timeoutMs: number | undefined): Promise<Uint8Array> {
    const node = this.controlNode;
    if (!node) {
      throw new Error(`Cannot call ${protocolId}: this node is not running`);
    }
    const bound = timeoutMs ?? circuitRequestBudgetMs(this.config.network?.linkRoundTripMs, 0);
    return await callExtensionProtocol(node, peerId, protocolId, request, bound);
  }

  /**
   * Force a poll of the strand watcher (for testing)
   */
  async forceStrandPoll(): Promise<void> {
    await this.strandWatcher?.forcePoll();
  }

  /**
   * Get the sApp configuration for a strand
   */
  getSAppConfig(strandId: string): SAppConfig | undefined {
    return this.sAppConfigs.get(strandId);
  }

  // ============================================================================
  // Seed Bootstrap API
  // ============================================================================

  /**
   * Make `signer` this node's owner signer (`owner-signer.ts`): every owner signature the node
   * produces from now on goes through it — seeds, vouches, removals, invitations, strand and
   * join rows, and the background re-issues. Builds the owner-capable seed bootstrap service
   * around it, so this must come before any of those. One signer per node; a node started
   * with `claim` is refused (its claimant owns it).
   *
   * Anchors the signer's key in the node-local trusted-owner store as `genesis`: wiring a key
   * declares it an authority of this party.
   *
   * @throws when the node is not started, was started with `claim`, or already holds the
   *   seed protocol handler (a second wiring, or {@link enableSeedListener} first).
   */
  async useOwnerSigner(signer: OwnerSigner): Promise<void> {
    if (!this.controlNode || !this.controlDatabase) {
      throw new Error('CadreNode must be started before initializing seed bootstrap');
    }
    // A hosted node waiting to be claimed never holds an owner key: the claim is its
    // one trust source, and genesis-anchoring a key here would mark it claimed by
    // itself. Refused here rather than in start() because this call comes after it.
    if (this.config.claim) {
      throw new Error('CadreNode: a node started with `claim` is owned by its claimant and cannot initialize seed bootstrap with an owner key');
    }

    // A node wiring an owner signer is declaring its key an authority of its own
    // party (founder genesis / self-signing owner) — anchor it in the node-local
    // store. The in-memory set updates
    // synchronously (see TrustedOwnerStore.trust); only the file persist is
    // fire-and-forget, logged on failure.
    // NOTE: wiring a key that is not a live owner here self-anchors a key that is
    // no party authority, and the anchor sync (`syncOwnerAnchor`) does not correct
    // it: a `genesis` entry is base, kept whether or not a live `OwnerKey` row
    // vouches it. A machine that joined by invitation reaches this only through
    // `wireOwnKeyIfOwner`, which checks the row first, so a joined non-owner never
    // self-anchors. The founded-party starts (cadre-cli `start-owner.ts`, the phone
    // kit's `runOwnerGenesis`, the web app's `cadre-web.ts`) wire a key only after
    // inserting it as the founding row or finding it a live owner, but they judge
    // "founding" on local rows, so one started on a store that has not synced a party
    // founded elsewhere genesis-inserts and self-anchors its key. Contained while the store does
    // not replicate and such a node cannot mint: `createCadreInvitation` hands out
    // the anchor as the device's pins, but the `CadreInvite` insert needs a live
    // owner as issuer. If anything hands out the anchor without that check, gate
    // this self-anchor on a live `OwnerKey` row instead. A non-owner needs no
    // owner key to publish its own address record: once an owner or a redemption
    // has written its `CadrePeer` row, `registerSelf` refreshes it with the
    // identity key alone.
    if (this.trustedOwnerStore) {
      void this.trustedOwnerStore
        .trust(signer.publicKey, 'genesis')
        .catch((error) => log('Trusted-owner genesis anchor persist failed: %o', error));
    }

    await this.installSeedBootstrapService(new SeedBootstrapService({
      partyId: this.config.controlNetwork.partyId,
      ownerSigner: signer,
      ...this.seedServiceBudgets(),
      trustPolicy: this.inboundSeedTrustPolicy(),
      // Seed trust anchors on the node-local store (seeded just above with this
      // node's own genesis key), never on the replicated OwnerKey table.
      ...(this.trustedOwnerStore ? { trustedOwners: this.trustedOwnerStore } : {}),
    }), this.controlNode, this.controlDatabase);
    log('Owner signer wired (owner key %s)', signer.publicKey);
    // Embedders wire the owner key after start(), so the runner's first pass usually found
    // this machine not yet an owner; wiring a signer writes no table it watches, so without
    // this it would wait for its backstop.
    this.pendingJoinRunner?.kick();
  }

  /**
   * {@link useOwnerSigner} with a software signer over `ownerPrivateKey` (`softwareOwnerSigner`):
   * the owner key held in this process's memory. Kept as a convenience because most tests and
   * the embedders that hold the key themselves wire it this way; one that keeps the key
   * elsewhere wires its own signer.
   *
   * @param ownerPrivateKey - The owner key's 32-byte Ed25519 seed, base64url.
   */
  async initializeSeedBootstrap(ownerPrivateKey: string): Promise<void> {
    await this.useOwnerSigner(softwareOwnerSigner(ownerPrivateKey));
  }

  /**
   * Push the multiaddrs that future invites should advertise. Pass `null` to
   * revert to the libp2p-reported addresses (the default). The host calls this
   * at spawn and on every NAT change.
   *
   * Entries need NOT carry a `/p2p/<peerId>` suffix — {@link resolveInviteAddresses}
   * appends this node's own before anything publishes or dials them (see
   * {@link normalizeSelfAddrs}). Passing them suffixed is equally fine.
   */
  setInviteAddresses(addresses: string[] | null): void {
    this.latestInviteAddresses = addresses;
    log('Invite addresses updated: %s', addresses ? `${addresses.length} pushed` : 'cleared (libp2p fallback)');
  }

  /**
   * Resolve the addresses to embed in invites. Prefers pushed addresses, then
   * any config-supplied resolver, then the libp2p-observed multiaddrs. The two
   * app-supplied sources are normalized onto `/p2p/<self>` (see
   * {@link normalizeSelfAddrs}) so neither hook has to remember the suffix;
   * libp2p's own addresses already carry it.
   */
  private async resolveInviteAddresses(): Promise<string[]> {
    if (this.latestInviteAddresses !== null) {
      return this.normalizeSelfAddrs(this.latestInviteAddresses);
    }
    if (this.config.network?.inviteAddressResolver) {
      return this.normalizeSelfAddrs(await this.config.network.inviteAddressResolver());
    }
    // Not normalized: this branch is libp2p's own output, which already
    // encapsulates the peer id into every address it reports. Only the two app
    // hooks above take arbitrary strings and therefore need the guarantee.
    return this.getMultiaddrs();
  }

  /**
   * Normalize addresses an app handed us for THIS node onto `/p2p/<self>`, the
   * same invariant {@link normalizeDialAddrs} enforces on the way out.
   *
   * `setInviteAddresses` (the admin API `PUT /admin/invite-addresses`) and
   * `network.inviteAddressResolver` both take arbitrary strings, and whatever
   * they return ends up in this node's published `CadrePeer` record — so ONE
   * unsuffixed entry from either hook is enough to give every sibling in the
   * party a mixed candidate list for this peer. Establishing the suffix here,
   * where those strings enter the system, means neither hook has to know the
   * rule; `cadre-host`'s `buildInviteAddresses` already appends it, and
   * re-normalizing an already-suffixed address is a no-op.
   *
   * Unparsable and other-peer-addressed entries are passed through untouched
   * rather than dropped: publication is not the place to police an address's
   * validity, and {@link resolvePeerAddrs} already drops both on the read side.
   * Before `start()` resolves an identity there is no peer id to append, so the
   * list is returned as given.
   */
  private normalizeSelfAddrs(addrs: string[]): string[] {
    const selfPeerId = this.peerId?.toString();
    if (!selfPeerId) {
      return addrs;
    }
    return addrs.map((addr) => {
      let parsed: Multiaddr;
      try {
        parsed = multiaddr(addr);
      } catch (error) {
        log('normalizeSelfAddrs: leaving unparsable multiaddr %s as-is: %o', addr, error);
        return addr;
      }
      return withTrailingPeerId(parsed, selfPeerId)?.toString() ?? addr;
    });
  }

  /**
   * Enumerate the cadre's `CadrePeer` membership — the ADDRESSABLE surface (see
   * {@link isMember}). Rows whose stamp is retired in `CadreControl.Revocation`
   * never reach here: {@link ControlDatabase.queryCadrePeers} excludes them, so a
   * revoked peer is not addressable either.
   *
   * NOTE: answers the whole row. The integration harness (`owner-cli-node.ts`,
   * `OwnerCliMemberRow.sig`) reads `sig` off it through the admin channel to tell a row
   * another member seated from one the subject published itself. Narrow this to fewer fields
   * only together with that reader.
   */
  async listMembers(): Promise<CadrePeerRow[]> {
    if (!this.controlDatabase) {
      throw new Error('CadreNode must be started before listing members');
    }
    return this.controlDatabase.queryCadrePeers();
  }

  /**
   * Probe whether a given peer is a `CadrePeer` member.
   *
   * This is the ADDRESSABLE surface ("do I have a dialable address record for this
   * peer") — it includes this node's own self-published row. Address resolution and
   * push fan-out use this. A peer whose stamp is retired in `CadreControl.Revocation`
   * is excluded here too (the filter lives in
   * {@link ControlDatabase.queryCadrePeers}): revocation removes a peer from the
   * addressable surface, not only the trust-facing one, so a revoked peer is no
   * longer dialed, RPC'd, or handed out as an address. The trust-facing gate is
   * {@link isAuthorizedMember}.
   */
  async isMember(peerId: string): Promise<boolean> {
    const members = await this.listMembers();
    return members.some(m => m.peerId === peerId);
  }

  /**
   * Enumerate the party's AUTHORIZED members — the trust-facing set, distinct from
   * the addressable set ({@link listMembers}). A peer is authorized iff ALL hold:
   *
   *  1. it is not this node itself — a node publishes its own `CadrePeer` address
   *     row so its dialable address rides in seeds, but "self" is not a peer this
   *     node authorized;
   *  2. its `CadrePeer` row carries a complete proof: EITHER an owner voucher
   *     (`StampId`, `VouchOwner`, `VouchSig` all non-null) OR an invitation admission
   *     (`VouchSig` null, `VouchUsage` naming a `CadreInviteUsage` row);
   *  3. `VouchOwner` is in the NODE-LOCAL trusted-owner anchor
   *     ({@link getTrustedOwnerStore}), which follows the replicated `OwnerKey` table
   *     only along chains that verify from this node's out-of-band keys
   *     ({@link syncOwnerAnchor}) — never the table itself, which any stranger can
   *     genesis-pollute; and
   *  4. the proof verifies: for a voucher, `VouchSig` is that owner's signature over
   *     the row's voucher digest ({@link verifyCadrePeerVoucher}), so the anchored
   *     owner really vouched THIS peer id under THIS row's nonce; for an admission,
   *     the chain row → usage → invitation → anchored issuer verifies link by link
   *     ({@link verifyInvitationAdmission} — the issuer is `VouchOwner`, the invitation's
   *     own owner signature, the holder's and the device's signatures, and the stored
   *     peer key really is the key behind the peer id); and
   *  5. the row's `StampId` is NOT retired in `CadreControl.Revocation` — enforced
   *     upstream in {@link ControlDatabase.queryCadrePeers}, which drops retired rows
   *     before ANY reader (this predicate included) sees them, so a row resurrected
   *     by replaying the captured admission approval on a node that had not yet
   *     converged on the tombstone (the write-time `NotRevoked` CHECK only sees
   *     local rows) is still inert to every reader that has the tombstone.
   *
   * Fail-closed at every step: a missing anchor (pre-start), an empty anchor (a
   * not-yet-enrolled node authorizes no one), a null/partial proof, an
   * unanchored `VouchOwner`, a bad signature, or a usage or invitation row this node
   * does not hold all yield "not authorized" — having an address row is NOT
   * membership. The protocol guard admits wake and strand-address requests by this set,
   * NOT the addressable one.
   *
   * The usage and invitation tables are read only when at least one row needs them,
   * so a cadre with no invitation-admitted member stays at one read per call.
   *
   * NOTE (rotation): if a party owner rotates keys and only the NEW key is pinned
   * in the anchor, rows the OLD key vouched fail check 3 until re-vouched — a
   * legit member goes un-authorized on readers that only pin the new key. Full
   * rotation handling (re-vouch on rotate) is the
   * `flip-strand-membership-rotation-known-gap` work, not this predicate's. The
   * `OwnerKey` table differs: an owner the rotated-out (or removed) key vouched keeps
   * its place in every anchor that had derived it ({@link syncOwnerAnchor}: a derived
   * entry stays while its own row is live), and is only out of reach for a machine that
   * never held it until a remaining owner re-adds it or an invitation pins it.
   *
   * @param retry - Whether the underlying membership reads may retry a transient cluster
   *   failure. Only {@link refreshAuthorizedControlPeers} passes `false`, because it runs
   *   as the control database's membership listener with that database's write lock held;
   *   see its comment.
   */
  async listAuthorizedMembers(retry = true): Promise<Array<{ peerId: string; multiaddr: string | null }>> {
    if (!this.controlDatabase) {
      throw new Error('CadreNode must be started before listing members');
    }
    return await this.collectAuthorizedMembers(this.controlDatabase, retry, this.invitationChainSource(this.controlDatabase, retry));
  }

  /**
   * The body of {@link listAuthorizedMembers}, with the invitation chain supplied as a
   * source so the membership refresh can share one load with {@link syncOwnerAnchor}.
   */
  private async collectAuthorizedMembers(
    controlDatabase: ControlDatabase,
    retry: boolean,
    loadChain: InvitationChainSource,
  ): Promise<Array<{ peerId: string; multiaddr: string | null }>> {
    const rows = await controlDatabase.queryCadrePeers(retry);
    return this.authorizedAmong(rows, await this.chainFor(rows, loadChain));
  }

  /** The invitation chain, loaded only when some row in `rows` is invitation-admitted. */
  private async chainFor(rows: readonly CadrePeerRow[], loadChain: InvitationChainSource): Promise<InvitationChain | null> {
    return rows.some(isConsentSeated) ? await loadChain() : null;
  }

  /**
   * The authorized members among `rows`, already read: checks 1 to 4 of
   * {@link listAuthorizedMembers}' predicate (check 5 is `queryCadrePeers`'s), so the membership
   * refresh can judge the rows it has to read anyway for the hang-up of removed peers.
   */
  private authorizedAmong(rows: readonly CadrePeerRow[], chain: InvitationChain | null): Array<{ peerId: string; multiaddr: string | null }> {
    const selfPeerId = this.peerId?.toString();
    const authorized = rows
      .filter(row => row.peerId !== selfPeerId && this.hasAnchoredProof(row, chain))
      .map(({ peerId, multiaddr }) => ({ peerId, multiaddr }));
    // A node whose anchor was never seeded (no invite pin, no operator pin, not a
    // founder) refuses every wake and strand-addr request, which from the outside
    // looks like an unexplained "non-member" rejection. Say so once per call rather
    // than leaving the operator to infer it from silence.
    if (authorized.length === 0 && rows.length > 0 && (this.trustedOwnerStore?.all().size ?? 0) === 0) {
      log('listAuthorizedMembers: %d CadrePeer row(s) but the node-local trusted-owner anchor is EMPTY — authorizing no one (this node has no invite/operator owner-key pin)', rows.length);
    }
    return authorized;
  }

  /**
   * Checks 2–4 of the authorized-membership predicate (see
   * {@link listAuthorizedMembers}) for one `CadrePeer` row, by the kind of proof it
   * carries: an owner voucher ({@link hasAnchoredVoucher}) or an invitation admission
   * ({@link verifyInvitationAdmission} over the usage and invitation rows in `chain`,
   * loaded only when some row needs them). A row with a `VouchSig` is judged as a
   * voucher even if it also names a usage — the signature is the stronger proof and the
   * one an owner re-vouch leaves behind.
   */
  private hasAnchoredProof(row: CadrePeerVoucherFields, chain: InvitationChain | null): boolean {
    if (!isConsentSeated(row)) {
      return this.hasAnchoredVoucher(row);
    }
    const usage = chain?.usages.get(row.vouchUsage!);
    const invite = usage === undefined ? undefined : chain?.invites.get(usage.inviteKey);
    if (usage === undefined || invite === undefined) {
      return false;
    }
    // NOTE: accepted tradeoff — three ed25519 verifies per invitation-admitted row on every
    // refresh, CPU only since the rows come from the membership views; a memo of verdicts would
    // also have to follow the trusted-owner anchor, which syncOwnerAnchor rewrites. Revisit if
    // the gate's admission deadline ever shows it.
    return verifyInvitationAdmission(this.partyId, row, usage, invite, key => this.trustedOwnerStore?.has(key) ?? false);
  }

  /**
   * Recompute the node-local trusted-owner anchor from the replicated `OwnerKey` table along
   * verifiable chains (`owner-anchor-sync.ts` → {@link deriveOwnerAnchor}), as the first step
   * of every membership refresh ({@link refreshAuthorizedControlPeers}) so the snapshot built
   * in the same pass judges `CadrePeer` rows against the updated anchor. A key whose live
   * row's stored proof verifies against a key already anchored enters under `chain` and
   * stays while its row is live; a key an anchored owner's verifiable tombstone names
   * leaves, base pins included — which is how a config pin of a removed key, re-anchored at
   * every start ({@link initializeTrustedOwnerStore}), is removed again. The derivation
   * refuses removals that would empty the anchor; they are logged here.
   *
   * With an EMPTY anchor the sync does nothing: there is no key to derive from, and a node
   * waiting to be claimed ({@link isAwaitingClaim}: claim secret set, anchor empty) must
   * stay empty until the claim anchors its claimant — the replicated table must never seat
   * the first key. The early return below is the seam that rests on.
   *
   * Any read failure skips the whole pass and leaves the anchor as it was; the refresh then
   * builds its snapshot against that anchor, which is also what its previous snapshot was
   * judged against. Caught here rather than failing the refresh, because the membership read
   * tolerates an unreachable `Revocation` block on an isolated node
   * (`ControlDatabase.readRevocationRowsOrNone`) and `queryRevocations` does not: failing the
   * whole refresh on that would freeze such a node's gate snapshot.
   * NOTE: on such a node the sync is skipped at every refresh until the block is held; if an
   * isolated node ever has to derive owner additions while cut off, give `queryRevocations`
   * the same cohort-unreachable fallback.
   *
   * NOTE: cost per membership refresh is one `OwnerKey` read and one `Revocation` read (the
   * tombstone list, whose `OwnerKey` stamps are handed to `queryOwnerKeyRows` so it does not
   * read the retired set again, and which the hang-up of removed peers shares through
   * `loadTombstones`), plus the owner-grant chain's two reads when some owner row is
   * grant-seated. All are served from the control database's membership views, so they reach
   * storage only after their table changed or the view's maximum age passed
   * (`control-founding-consult-budget.spec.ts` pins the counts). On a party founded before
   * genesis created every control collection, whose `Revocation` table has never been
   * written, each `Revocation` load is a cohort consult until the first tombstone.
   *
   * @param retry - forwarded to every read; `false` on the refresh path, for the reason on
   *   {@link refreshAuthorizedControlPeers}.
   * @param loadTombstones - the refresh's shared tombstone read ({@link revocationSource}).
   */
  private async syncOwnerAnchor(reason: string, retry: boolean, loadTombstones: RevocationSource): Promise<void> {
    const store = this.trustedOwnerStore;
    const controlDatabase = this.controlDatabase;
    if (!store || !controlDatabase) {
      return;
    }
    const before = store.sources();
    if (before.size === 0) {
      return;
    }
    let target: ReadonlySet<string>;
    try {
      const tombstones = await loadTombstones();
      const retired = new Set(tombstones.filter(tombstone => tombstone.tableName === 'OwnerKey').map(tombstone => tombstone.stampId));
      const rows = await controlDatabase.queryOwnerKeyRows(retry, retired);
      const grantChain = rows.some(isConsentSeated) ? await this.loadOwnerGrantChain(controlDatabase, retry) : null;
      const derivation = deriveOwnerAnchor({ partyId: this.partyId, anchor: before, rows, tombstones, grantChain });
      if (derivation.refusedRemovals.length > 0) {
        log('syncOwnerAnchor(%s): refused %d owner removal(s) that would empty the anchor: %o', reason, derivation.refusedRemovals.length, derivation.refusedRemovals);
      }
      target = derivation.target;
    } catch (error) {
      log('syncOwnerAnchor(%s): read failed — anchor left as it was: %o', reason, error);
      return;
    }
    await this.applyOwnerAnchor(store, before, target, reason);
  }

  /**
   * Apply one pass's result: `chain` entries for the keys it newly derived, removal of the keys
   * it started with that are outside `target` — base keys a verifiable tombstone named, and
   * `chain` entries whose row is gone.
   *
   * Diffed against `before`, the snapshot the derivation was computed from, NOT the live store:
   * the anchor is written out of band while the pass's reads are in flight (an invitation pin,
   * the genesis anchor, a claim, a seed), and such a key is outside `target` only because the
   * pass never saw it — judging the live store would remove it. Likewise a key removed
   * meanwhile (a claim rollback) must not come back as `chain`. Both are judged by the next
   * pass. Each change lands in memory synchronously (`TrustedOwnerStore.trust` / `remove`); a
   * failed PERSIST is logged and does not stop the pass or fail the refresh, as
   * `SeedBootstrapService.anchorAcceptedSigner` treats the same failure.
   */
  private async applyOwnerAnchor(
    store: TrustedOwnerStore,
    before: ReadonlyMap<string, TrustSource>,
    target: ReadonlySet<string>,
    reason: string,
  ): Promise<void> {
    for (const key of target) {
      if (!before.has(key) && !store.has(key)) {
        log('syncOwnerAnchor(%s): owner %s derived from the OwnerKey table', reason, key);
        await store.trust(key, 'chain').catch(error => log('syncOwnerAnchor(%s): anchor persist failed for %s: %o', reason, key, error));
      }
    }
    for (const key of before.keys()) {
      if (!target.has(key) && store.has(key)) {
        log('syncOwnerAnchor(%s): owner %s removed from the anchor', reason, key);
        await store.remove(key).catch(error => log('syncOwnerAnchor(%s): anchor persist failed for %s: %o', reason, key, error));
      }
    }
  }

  /**
   * A per-refresh {@link InvitationChainSource}: the first call loads the chain through
   * {@link loadInvitationChain}, every later call shares that load.
   */
  private invitationChainSource(controlDatabase: ControlDatabase, retry: boolean): InvitationChainSource {
    let loading: Promise<InvitationChain> | null = null;
    return () => (loading ??= this.loadInvitationChain(controlDatabase, retry));
  }

  /** A per-refresh {@link RevocationSource}: one `queryRevocations` read, shared by every caller in the pass. */
  private revocationSource(controlDatabase: ControlDatabase, retry: boolean): RevocationSource {
    let loading: Promise<RevocationRow[]> | null = null;
    return () => (loading ??= controlDatabase.queryRevocations(retry));
  }

  /**
   * The usage and invitation rows {@link hasAnchoredProof} resolves an invitation-admitted
   * `CadrePeer` row through, keyed for lookup. Both reads honour `retry` for
   * {@link listAuthorizedMembers}' reason. The rows come from the membership views, so they
   * reach storage only after the table changed or the view's maximum age passed.
   */
  private async loadInvitationChain(controlDatabase: ControlDatabase, retry: boolean): Promise<InvitationChain> {
    const [usages, invites] = await Promise.all([
      controlDatabase.queryCadreInviteUsages(retry),
      controlDatabase.queryCadreInvites(retry),
    ]);
    return {
      usages: new Map(usages.map(usage => [usage.usageStampId, usage])),
      invites: new Map(invites.map(invite => [invite.key, invite])),
    };
  }

  /**
   * The usage and grant rows {@link syncOwnerAnchor} resolves a grant-seated `OwnerKey` row
   * through, keyed for lookup: the owner-grant twin of {@link loadInvitationChain}, read only by
   * the anchor sync, since a grant admits no machine.
   */
  private async loadOwnerGrantChain(controlDatabase: ControlDatabase, retry: boolean): Promise<OwnerGrantChain> {
    const [usages, grants] = await Promise.all([
      controlDatabase.queryOwnerGrantUsages(retry),
      controlDatabase.queryOwnerGrants(retry),
    ]);
    return {
      usages: new Map(usages.map(usage => [usage.usageStampId, usage])),
      grants: new Map(grants.map(grant => [grant.key, grant])),
    };
  }

  /**
   * The owner-voucher half of {@link hasAnchoredProof}: complete voucher, `VouchOwner` in
   * the node-local anchor, signature valid over the row's (PeerId, StampId) voucher digest.
   *
   * NOTE: verifies the ed25519 signature on every call (no memo of already-
   * verified (peerId, stampId, vouchSig) triples). Cadres are a handful of
   * devices and the gates run per inbound request, so this is cheap today; if
   * membership or gate traffic ever grows, cache verified triples keyed on the
   * row's `StampId` (which rotates with every re-vouch).
   */
  private hasAnchoredVoucher(row: CadrePeerVoucherFields): boolean {
    if (row.stampId === null || row.vouchOwner === null || row.vouchSig === null) {
      return false;
    }
    if (!this.trustedOwnerStore?.has(row.vouchOwner)) {
      return false;
    }
    return verifyCadrePeerVoucher(this.partyId, row.peerId, row.stampId, row.vouchOwner, row.vouchSig);
  }

  /**
   * Probe whether a given peer is an AUTHORIZED party member (see
   * {@link listAuthorizedMembers}) — the check the protocol guard runs ahead of the
   * control-network wake and strand-address handlers, NOT {@link isMember} (the addressable
   * surface). Deliberately scans the full membership (one `CadrePeer` query)
   * rather than adding a single-row read path: cadres are small, and one code
   * path keeps the predicate impossible to drift from the list.
   */
  async isAuthorizedMember(peerId: string): Promise<boolean> {
    const members = await this.listAuthorizedMembers();
    return members.some(m => m.peerId === peerId);
  }

  /**
   * Push-wake a hibernating cadre peer over the control network.
   *
   * Resolves the target's signed control-network address from its `CadrePeer`
   * record (via {@link resolvePeerAddrs}, relayed first — so a NAT'd peer
   * is reachable through its circuit-relay address), dials `WAKE_PROTOCOL`, sends
   * the {@link WakeRequest}, and returns the peer's {@link WakeAck}. The receiver
   * only resumes a strand it already participates in; it acks once it has decided,
   * before the strand is up. The dial deadlines derive from this node's
   * `network.linkRoundTripMs`.
   *
   * @param targetPeerId - The hibernating cadre peer to wake.
   * @param strandId - The strand the caller knows has pending activity.
   * @param reason - Optional cause hint, e.g. `"activity"` or `"manual"`.
   * @throws if the node is not started, the target has no dialable address, or no
   *   attempt got an ack — including when the receiver does not count this node as an
   *   authorized member, since its protocol guard resets the stream without a reply.
   */
  async pushWake(targetPeerId: string, strandId: string, reason?: string): Promise<WakeAck> {
    if (!this.controlNode) {
      throw new Error('CadreNode must be started before pushing wakes');
    }
    const addrs = await this.resolvePeerAddrs(targetPeerId);
    if (addrs.length === 0) {
      throw new Error(`No dialable control-network address for peer ${targetPeerId}`);
    }
    const request: WakeRequest = { strandId, reason };
    return await dialWake(this.controlNode, addrs, request, { linkRoundTripMs: this.config.network?.linkRoundTripMs });
  }

  /**
   * Enable the seed listener for receiving seeds via the /sereus/seed/1.0.0 protocol.
   * This is for drone nodes that need to receive seeds without being an owner.
   * Does not require an owner key. Idempotent; a node started with `config.claim`
   * calls it itself inside {@link start}, so an embedder's own call is a no-op.
   */
  async enableSeedListener(): Promise<void> {
    if (!this.controlNode || !this.controlDatabase) {
      throw new Error('CadreNode must be started before enabling seed listener');
    }

    // Don't re-initialize if already has a service
    if (this.seedBootstrapService) {
      log('Seed bootstrap service already initialized');
      return;
    }

    await this.installSeedBootstrapService(new SeedBootstrapService({
      partyId: this.config.controlNetwork.partyId,
      // No owner key - this node only receives seeds
      ...this.seedServiceBudgets(),
      trustPolicy: this.inboundSeedTrustPolicy(),
      // A listener-only node accepts a wire-delivered seed solely against this
      // anchor (there is no per-call override on the inbound handler): with no
      // genesis/invite/operator pin it authorizes nobody, which is the point.
      ...(this.trustedOwnerStore ? { trustedOwners: this.trustedOwnerStore } : {}),
    }), this.controlNode, this.controlDatabase);
    log('Seed listener enabled');
  }

  /**
   * Get the seed bootstrap service (for advanced use)
   */
  getSeedBootstrapService(): SeedBootstrapService | null {
    return this.seedBootstrapService;
  }

  /**
   * Make `service` this node's seed service and register its inbound seed handler.
   * The field is set before the registration is awaited, so a concurrent
   * {@link enableSeedListener} finds it and does not register a second handler; a
   * failed registration puts the previous service back and rethrows.
   *
   * NOTE: libp2p's registrar stores the handler before its peer-store merge, so a
   * failed merge leaves SEED_PROTOCOL registered with no service owning it and a retry
   * here rejects as a duplicate; if peer-store writes can fail in practice, unhandle on
   * a non-duplicate failure (never on a duplicate — that handler belongs to someone else).
   */
  private async installSeedBootstrapService(
    service: SeedBootstrapService,
    controlNode: Libp2p,
    controlDatabase: ControlDatabase
  ): Promise<void> {
    service.setEventCallbacks(this.seedEventCallbacks());
    const previous = this.seedBootstrapService;
    this.seedBootstrapService = service;
    try {
      await service.initialize(controlNode, controlDatabase);
    } catch (error) {
      if (this.seedBootstrapService === service) this.seedBootstrapService = previous;
      throw error;
    }
  }

  /**
   * The event callbacks every {@link SeedBootstrapService} this node owns is
   * wired with — shared by the owner-capable service ({@link useOwnerSigner})
   * and the listener-only one ({@link enableSeedListener}) so the two cannot drift.
   *
   * A seed applied by the INBOUND protocol handler writes no `CadrePeer` row of
   * its own (it merges the libp2p peer store and dials the seed's preferred peers), so the automatic
   * write-driven refresh never fires for it — yet applying it can ANCHOR a new
   * owner key, which flips rows already present from unauthorized to authorized.
   * Hence the explicit refresh here; without it a peer the freshly anchored owner
   * vouched for stays denied until the next membership change or the backstop pass.
   */
  private seedEventCallbacks(): SeedEventCallbacks {
    return {
      onSeedReceived: (partyId, peerId) => this.emit('seed:received', { partyId, peerId }),
      onSeedApplied: (partyId, peersAdded, seed) => {
        // A wire-delivered seed never passes through the `applySeed` wrapper, so
        // this is where its preferred peers become cold-start bootstrap targets.
        const dialTargets = this.recordSeedBootstrapPeers(seed);
        this.emit('seed:applied', { partyId, peersAdded, dialTargets });
        void this.refreshMembershipGate('seed-applied');
      },
      onSeedError: (partyId, error) => this.emit('seed:error', { partyId, error }),
    };
  }

  /**
   * The node-wide default trust policy for INBOUND seeds, the one value every
   * {@link SeedBootstrapService} this node constructs is given — the owner service,
   * the listener, and `applySeed`'s temp service — so the three cannot drift. The
   * claim policy when the node was started with `config.claim` (the two are refused
   * together at start, so there is nothing to merge), otherwise the configured
   * `seedTrustPolicy`, and `undefined` for the service's anchored default.
   */
  private inboundSeedTrustPolicy(): SeedTrustPolicy | undefined {
    return this.claimTrustPolicy ?? this.config.seedTrustPolicy;
  }

  /**
   * Re-materialize the authorized-peer snapshot that the fail-closed per-stream
   * control-DB gate ({@link authorizeInboundControlStream}) judges against.
   *
   * NO `CadrePeer` writer needs to call this: the control database notifies it
   * after every committed member-row write (`ControlDatabase.mutateCadrePeer`,
   * wired in {@link start}), which is exactly what makes the refresh automatic
   * rather than a caller obligation. A membership row that arrived by REPLICATION
   * refreshes it too, through the gate watch {@link start} takes on the membership
   * tables (within its 50 ms window; a change this node's storage never hears of
   * waits for the reconcile pass's backstop). It stays public for the one change
   * that writes no row and raises no table event: a newly anchored trusted owner
   * key ({@link applySeed}), which flips rows ALREADY present from unauthorized to
   * authorized without touching them. A caller may also await it to observe a
   * refresh that began after its own change.
   *
   * Coalescing: marks the snapshot stale and resolves once a refresh that began
   * after this call has completed, so a caller that awaits it always observes
   * its own change. Concurrent callers share one read. Idempotent and
   * best-effort (a failed read keeps the previous snapshot); never rejects.
   */
  async refreshMembershipGate(reason = 'external-write'): Promise<void> {
    this.membershipGateDirty = true;
    if (this.membershipGateDeferDepth > 0) {
      // Flushed once when the enclosing scope exits.
      return;
    }
    while (this.membershipGateDirty) {
      // Re-checked after the await: the drain may have taken its last look at
      // the flag before we set it, in which case we need a fresh one.
      this.membershipGateDrain ??= this.drainMembershipGate(reason);
      await this.membershipGateDrain;
    }
  }

  /**
   * Re-materialize a CLOSED strand's revoked-peer deny set now, and hang up any
   * connected peer it newly covers — the strand-side counterpart to
   * {@link refreshMembershipGate}.
   *
   * The gate already refreshes on its own when the strand's `Member` or
   * `MemberPeer` table changes: at once for a `revokeMember` or `leaveStrand`
   * written on this machine, and when a replicated removal reaches this node's
   * storage. Call this to await the cut — it resolves after the sweep.
   *
   * Quiet no-op for a strand that is not running, is quiesced, is open, or has
   * the gate disabled. Never rejects; resolves once the sweep has finished.
   */
  async refreshRevocationEnforcement(strandId: string): Promise<void> {
    await this.strandManager.refreshRevocationEnforcement(strandId);
  }

  /**
   * The single in-flight refresh loop behind {@link refreshMembershipGate}: read
   * until the stale flag stays clear, then release the slot.
   *
   * NOTE: correct only because {@link membershipGateDirty} is guaranteed TRUE at
   * entry — its sole caller sets it synchronously, with no await in between. Were
   * this ever invoked with the flag already clear, the body would never suspend,
   * so the `finally` would null the slot BEFORE the caller's `??=` filled it, and
   * the slot would be left holding an already-settled drain that every later
   * refresh reuses — an unbreakable await/re-check spin. If a second caller is
   * ever added, have it mark the flag first (or assert it here).
   */
  private async drainMembershipGate(reason: string): Promise<void> {
    try {
      while (this.membershipGateDirty) {
        // Cleared BEFORE the read (not after) so a write landing mid-read marks
        // the snapshot stale again and earns another pass, and so a throw still
        // terminates the loop.
        this.membershipGateDirty = false;
        await this.refreshAuthorizedControlPeers(reason);
      }
    } catch (error) {
      // Upholds `refreshMembershipGate`'s never-rejects contract. The read helper
      // already swallows its own failures, so this is defensive — but a rejection
      // here would otherwise surface out of every awaiting writer.
      log('membership gate drain (%s) failed — keeping previous snapshot: %o', reason, error);
    } finally {
      this.membershipGateDrain = null;
    }
  }

  /**
   * Collapse a burst of `CadrePeer` writes into ONE gate refresh at scope exit.
   *
   * For loops that re-touch many rows (the write-while-alone drains), where a
   * per-row refresh would mean one full membership read per row for a snapshot
   * that only has to be correct once the loop settles.
   *
   * The depth counter is instance-level, so it also suppresses a genuinely
   * CONCURRENT external write's refresh for the life of the scope: that writer's
   * promise resolves before its peer is admitted, and admission lands at scope
   * exit instead. Acceptable — scope exit is milliseconds away (bounded by the
   * drain), versus the reconcile pass that was the alternative before any of this
   * existed — but it is the reason these scopes stay short and rare.
   */
  private async deferMembershipGateRefresh<T>(reason: string, body: () => Promise<T>): Promise<T> {
    this.membershipGateDeferDepth++;
    try {
      return await body();
    } finally {
      this.membershipGateDeferDepth--;
      if (this.membershipGateDeferDepth === 0 && this.membershipGateDirty) {
        await this.refreshMembershipGate(reason);
      }
    }
  }

  /**
   * Authorize a new peer to join the cadre.
   * Signs the peer ID with the owner key and inserts into CadrePeer table.
   *
   * @param peerId - The peer ID to authorize
   * @param multiaddrs - Optional multiaddrs for the peer
   */
  async authorizePeer(peerId: string, multiaddrs?: string[]): Promise<void> {
    await this.vouchPeer(peerId, multiaddrs);
  }

  /** {@link authorizePeer}'s body, signing inside the caller's owner approval when it passes `sign` ({@link claimNode}). */
  private async vouchPeer(peerId: string, multiaddrs: string[] | undefined, sign?: OwnerSign, write?: ControlWriteOptions): Promise<void> {
    if (!this.seedBootstrapService) {
      throw new Error('Seed bootstrap service not initialized. Call initializeSeedBootstrap() first.');
    }
    // The insert notifies the control DB's membership hub, so the per-stream gate
    // has already admitted the just-vouched peer by the time this resolves.
    await this.seedBootstrapService.authorizePeer({ peerId, multiaddrs }, sign, write);
    // Queue for re-replication if this committed local-only (no connected cohort).
    this.noteControlWrite(peerId, 'authorize');
    // NOTE: unlike addDrone, `multiaddrs` is not retained as a dial target: the
    // flows that vouch through here have the new peer reach this node (it applies a
    // seed naming the owners, or it dialed in with an invite). If one ever vouches a
    // peer that cannot reach this node, retain its addresses as addDrone does.
  }

  /**
   * Remove a previously-authorized peer from the cadre.
   * Signs the peer ID with the owner key and deletes the CadrePeer row.
   *
   * Removes the `CadrePeer` row only. The call that removes a machine completely (its push
   * token and the invitations it could come back through too, in one transaction) is
   * {@link removeMachine}.
   *
   * @param peerId - The peer ID to remove
   */
  async removePeer(peerId: string): Promise<void> {
    if (!this.seedBootstrapService) {
      throw new Error('Seed bootstrap service not initialized. Call initializeSeedBootstrap() first.');
    }
    // The delete notifies the membership hub, so the removed peer is out of the
    // per-stream gate by the time this resolves.
    await this.seedBootstrapService.removePeer(peerId);
    // Track + loudly flag a delete that committed local-only (security-relevant).
    this.noteControlWrite(peerId, 'remove');
    // A removed peer is no longer a dial target, however this node learned its
    // address. Gone from the store synchronously; a persist failure only lets the
    // entry reappear after a restart, so it is logged rather than failing a
    // removal that has already committed.
    void this.bootstrapPeerStore?.forget(peerId).catch((error: unknown) => {
      log('removePeer: persisting the removal of dial target %s failed (forgotten in memory): %o', peerId, error);
    });
  }

  /**
   * Seat another owner key, signed by this node's owner key (the signed-add branch of
   * `OwnerKey.Authorized`; the row stores the vouching pair). The write notifies the
   * membership hub, so the refresh it triggers has run by the time this resolves.
   *
   * Refused while alone ({@link controlWriteCouldFork}): an `OwnerKey` add has no re-issue path,
   * so one committed with no sibling reachable would stay on this node.
   *
   * @param ownerPublicKeyB64 - the new owner's ed25519 public key (base64url).
   * @param options.label - the user's name for the key ("phone", "paper backup"), bound into
   *   the signature; trimmed, at most 64 characters, blank meaning none.
   * @returns `true` when the row was seated, `false` when the key is already a live owner.
   * @throws OwnerKeyAddRefusedError `alone`, before any write.
   */
  async addOwner(ownerPublicKeyB64: string, options: { label?: string } = {}): Promise<boolean> {
    if (!this.seedBootstrapService) {
      throw new Error('Seed bootstrap service not initialized. Call initializeSeedBootstrap() first.');
    }
    const key = requireEd25519PublicKeyB64(ownerPublicKeyB64, 'owner key');
    if (await this.controlWriteCouldFork()) {
      throw new OwnerKeyAddRefusedError(key, 'alone');
    }
    const added = await this.seedBootstrapService.addOwner(key, options.label);
    // NOTE: the refusal is checked before the approval, and a connection can drop while the
    // user approves; an add that still commits alone is logged. If that window ever loses an
    // owner key in practice, re-check inside the write and roll back.
    if (added && this.committedAlone()) {
      log('addOwner(%s) committed while ALONE (the last control connection dropped during the add): ' +
        'the new owner row is local-only and is not re-issued on cohort growth.', key);
    }
    return added;
  }

  /**
   * Whether a control write made now could fork the party's history: no sibling is reachable
   * ({@link committedAlone}) while the party has other members. Such a write commits on this
   * node alone, and if another member writes the same collection meanwhile, both take it to the
   * same revision with different content, which no re-issue heals (docs/cadre/control-convergence.md →
   * "Writes made while alone"). A party with no other members cannot fork.
   *
   * What a caller does on `true` depends on the write. An `OwnerKey` add has no re-issue path at
   * all, so {@link addOwner} and a local owner grant redemption refuse it `alone`.
   * {@link removeOwner} refuses any re-vouch `alone`: an owner row's re-add has no re-issue path,
   * and a peer row's new voucher is lost to the fork above while the removal's tombstone, in
   * another collection, still arrives. A background write nothing waits on (the self-record publishes
   * {@link publishSelfRecordInBackground} makes, the pending-join runner's background attempts)
   * waits for a reachable sibling.
   *
   * Waits out an in-flight membership refresh first: until `start`'s first one lands the
   * member snapshot is empty, which would read as a party with no other members.
   *
   * NOTE: a snapshot that stays empty on a node that has members (a failed first membership
   * read keeps the empty snapshot; an anchor never seeded trusts no row) also reads as "no
   * other members", so such a node writes alone as before this check existed. If a fork is
   * ever traced to that state, count the party from the unfiltered `CadrePeer` rows here.
   */
  private async controlWriteCouldFork(): Promise<boolean> {
    await this.membershipGateDrain;
    return this.committedAlone() && this.authorizedControlPeers.size > 0;
  }

  /**
   * Every live owner key with its label, who vouched it, whether this node's owner signer
   * holds it and whether this node's trusted-owner anchor trusts it ({@link CadreOwnerKey}),
   * for an app's owner-key screen.
   */
  async listOwnerKeys(): Promise<CadreOwnerKey[]> {
    if (!this.controlDatabase) {
      throw new Error('CadreNode must be started before listing owner keys');
    }
    const rows = await this.controlDatabase.queryOwnerKeyRows();
    return describeOwnerKeys(rows, this.getOwnerSigner()?.publicKey ?? null, this.trustedOwnerStore?.all() ?? new Set());
  }

  /**
   * What {@link removeOwner} would do for `ownerPublicKeyB64`, read without writing, for an
   * app's confirmation step ({@link OwnerKeyRemovalPlan}): whether this node may remove it,
   * which rows the key vouched (so the app can offer to keep them by re-vouching), and how this
   * node's own rows depend on it (`planOwnerKeyRemoval` in `owner-keys.ts`).
   */
  async planOwnerKeyRemoval(ownerPublicKeyB64: string): Promise<OwnerKeyRemovalPlan> {
    if (!this.controlDatabase) {
      throw new Error('CadreNode must be started before planning an owner key removal');
    }
    const key = requireEd25519PublicKeyB64(ownerPublicKeyB64, 'owner key');
    return await this.planOwnerKeyRemovalWith(this.controlDatabase, key);
  }

  /**
   * Remove an owner key, signed by this node's owner key (which must be a different owner): the
   * `OwnerKey` row and its `Revocation` tombstone commit together, and the tombstone rides the
   * committed-delete seam ({@link noteGuardedDelete}), so one committed while alone is re-issued
   * on cohort growth like every other removal. The machines the key was used on stay members;
   * removing one is {@link removeMachine}. The owner grants the key issued stop being redeemable
   * (the plan's `grants` names the live ones) and are not withdrawn: a tombstone over a grant
   * nobody can redeem would add nothing.
   *
   * Steps: re-plan ({@link planOwnerKeyRemoval}) and throw {@link OwnerKeyRemovalRefusedError}
   * on a refusal; check `options.revouch` against the plan's dependents and throw before any
   * write when it names anything else; refuse `alone` ({@link controlWriteCouldFork}) when any
   * row is to be re-vouched, this node's own included, since the new voucher might never reach
   * the other machines; **re-vouch first**, under this node's key, the dependents the caller chose to keep and this node's own
   * row when the key vouched it (`ControlDatabase.revouchOwnerKey`, `reauthorizePeer`), so they
   * are never untrusted in between, and stop before the removal if one fails (re-vouches
   * already made stay, harmlessly); then the removal. The re-vouches and the removal are one owner approval. The
   * write notifies the membership hub, so the refresh it triggers has run by the time this
   * resolves.
   *
   * @param ownerPublicKeyB64 - the owner's ed25519 public key (base64url).
   * @returns what was written ({@link OwnerKeyRemovalResult}).
   * @throws {OwnerKeyRemovalRefusedError} `'not-an-owner'`, `'unknown'`, `'last-owner'`,
   *   `'self'` or `'alone'`, before any write. `'not-an-owner'` and `'last-owner'` can also come
   *   later, when another machine removes an owner during the call: the key is then still an owner
   *   unless that machine removed it, and re-vouches already made stay.
   */
  async removeOwner(ownerPublicKeyB64: string, options: RemoveOwnerOptions = {}): Promise<OwnerKeyRemovalResult> {
    const service = this.seedBootstrapService;
    if (!service || !this.controlDatabase) {
      throw new Error('Seed bootstrap service not initialized. Call initializeSeedBootstrap() first.');
    }
    const key = requireEd25519PublicKeyB64(ownerPublicKeyB64, 'owner key');
    const plan = await this.planOwnerKeyRemovalWith(this.controlDatabase, key);
    if (plan.refusal !== null) {
      throw new OwnerKeyRemovalRefusedError(key, plan.refusal);
    }
    const revouch = revouchWithinPlan(plan, options.revouch, this.peerId?.toString() ?? null);
    if ((revouch.owners.length > 0 || revouch.peers.length > 0) && await this.controlWriteCouldFork()) {
      throw new OwnerKeyRemovalRefusedError(key, 'alone');
    }
    // The plan already refused 'not-an-owner' when no enrolled signer is wired.
    const signer = service.ownerSigner;
    if (!signer) {
      throw new OwnerKeyRemovalRefusedError(key, 'not-an-owner');
    }
    const action = `Remove the owner key ${namedOwnerKey(key, plan.ownerKey?.label ?? null)} from the cadre`;
    const removed = await signer.approve({ partyId: this.partyId, action }, async (sign) => {
      await this.revouchDependents(service, revouch, sign);
      return await service.removeOwner(key, sign);
    }).catch(async (error: unknown) => {
      throw await this.ownerRemovalFailure(key, error);
    });
    log('removeOwner(%s): removed=%s revouched owners=%d peers=%d', key, removed, revouch.owners.length, revouch.peers.length);
    return { removed, revouched: revouch };
  }

  /**
   * `error` from {@link removeOwner}'s writes, or the refusal it amounts to: when another machine
   * removed this node's owner key during the call, a re-vouch fails on a schema check that names no
   * rule an app knows. Only the two refusals a concurrent removal causes are reported this way.
   */
  private async ownerRemovalFailure(key: string, error: unknown): Promise<unknown> {
    if (error instanceof OwnerKeyRemovalRefusedError || !this.controlDatabase) {
      return error;
    }
    try {
      const { refusal } = await this.planOwnerKeyRemovalWith(this.controlDatabase, key);
      return refusal === 'not-an-owner' || refusal === 'last-owner'
        ? new OwnerKeyRemovalRefusedError(key, refusal, { cause: error })
        : error;
    } catch (planError) {
      log('removeOwner(%s): could not re-read the owners after a failure: %o', key, planError);
      return error;
    }
  }

  /** {@link planOwnerKeyRemoval} over `controlDatabase`, for a caller that already holds it. */
  private async planOwnerKeyRemovalWith(controlDatabase: ControlDatabase, key: string): Promise<OwnerKeyRemovalPlan> {
    const [rows, owners, grants] = await Promise.all([
      controlDatabase.queryCadrePeers(), controlDatabase.queryOwnerKeyRows(), controlDatabase.listOwnerGrantStatuses()
    ]);
    return planOwnerKeyRemoval({
      key,
      rows,
      owners,
      grants,
      selfPeerId: this.peerId?.toString() ?? null,
      selfOwnerKey: this.ownerSignerEnrolledIn(new Set(owners.map((owner) => owner.key)))?.publicKey ?? null,
      anchor: this.trustedOwnerStore?.all() ?? new Set(),
    });
  }

  /**
   * The re-vouch step of {@link removeOwner}: every chosen dependent row is rebound to this
   * node's key BEFORE the removal, so no reader ever judges it against an owner that is gone.
   * Owners through `ControlDatabase.revouchOwnerKey` (a delete-and-re-add under a fresh stamp,
   * the only rebinding `OwnerKey.NoUpdate` allows); peers through the owner re-touch
   * (`reauthorizePeer`), which rewrites `VouchOwner`/`VouchSig` and clears `VouchUsage`.
   *
   * The peer re-touch is the re-vouch mode of `reauthorizePeer`, which leaves the row's
   * `UpdatedAt` untouched and writes whether or not the machine has self-published. The owner
   * branch of `CadrePeer.AuthorizedUpdate` does not require a bump, and bumping a self-published
   * row would leave its `Sig` unverifiable, so unresolvable and unlisted as self-published, until
   * the machine's next heartbeat (the NOTE on that constraint); the write-while-alone drain's
   * re-broadcast mode bumps because it re-issues an otherwise unchanged row, whereas here the
   * voucher itself changes. A dependent whose row vanished since the plan is reported absent and
   * skipped.
   *
   * A failure rethrows and stops the call before the removal; re-vouches already made stay
   * (the row is only re-signed by a current owner) and the caller retries. Any re-vouch is
   * refused alone before this runs; one whose last connection drops while it runs is logged,
   * as {@link addOwner}'s add is.
   */
  private async revouchDependents(
    service: SeedBootstrapService,
    revouch: OwnerKeyDependents,
    sign: OwnerSign,
  ): Promise<void> {
    for (const key of revouch.owners) {
      await service.revouchOwner(key, sign);
      if (this.committedAlone()) {
        log('removeOwner: re-vouch of owner %s committed while ALONE (the last control connection dropped during the call): ' +
          'the re-added owner row is local-only and is not re-issued on cohort growth.', key);
      }
    }
    for (const dependent of revouch.peers) {
      await service.reauthorizePeer(dependent, 'revouch', sign);
      if (this.committedAlone()) {
        log('removeOwner: re-vouch of machine %s committed while ALONE (the last control connection dropped during the call): ' +
          'another member\'s write to the collection meanwhile forks it, and the other machines then drop this row.', dependent);
      }
    }
  }

  /**
   * The cadre's machines as an app lists them ({@link CadreMachine}): one entry per live
   * `CadrePeer` row, judged by this node's membership predicate (`describeMachines` in
   * `machine-removal.ts`). Owner keys are not machines; {@link listOwnerKeys} lists them.
   * Unlocked reads with the default retry.
   */
  async listMachines(): Promise<CadreMachine[]> {
    if (!this.controlDatabase) {
      throw new Error('CadreNode must be started before listing machines');
    }
    return await this.readMachines(this.controlDatabase);
  }

  /**
   * What {@link removeMachine} would do for `peerId`, read without writing, for an app's
   * confirmation step ({@link MachineRemovalPlan}): whether this node may remove it, which
   * invitations it could come back through, and where the party's key in each closed strand is
   * replaced (`planMachineRemoval` in `machine-removal.ts`).
   */
  async planMachineRemoval(peerId: string): Promise<MachineRemovalPlan> {
    if (!this.controlDatabase) {
      throw new Error('CadreNode must be started before planning a machine removal');
    }
    return await this.planRemovalAmong(this.controlDatabase, peerId, await this.readMachines(this.controlDatabase));
  }

  /** {@link planMachineRemoval} over `machines` already read, for {@link removeMachine}, which also seals the pending keys to them. */
  private async planRemovalAmong(controlDatabase: ControlDatabase, peerId: string, machines: readonly CadreMachine[]): Promise<MachineRemovalPlan> {
    // NOTE: the invitation and usage lists come from the membership views, so on a node that
    // heard of a row with no storage event (outside the block's cohort) an invitation issued
    // elsewhere in the last MEMBERSHIP_VIEW_MAX_AGE_MS can be missing and left unwithdrawn. If
    // removal must close that window, read both tables fresh here.
    const [invites, usages, owners, strands] = await Promise.all([
      controlDatabase.listCadreInviteStatuses(),
      controlDatabase.queryCadreInviteUsages(),
      controlDatabase.getOwnerKeys(),
      this.readClosedStrandStates(controlDatabase),
    ]);
    return planMachineRemoval({
      peerId,
      machines,
      selfPeerId: this.peerId?.toString() ?? null,
      canSign: this.ownerSignerEnrolledIn(owners) !== null,
      invites,
      usages,
      strands,
    });
  }

  /** Every strand the party holds, own and joined. */
  private async heldStrandRows(controlDatabase: ControlDatabase) {
    return [...await controlDatabase.queryStrands(), ...await controlDatabase.queryJoinedStrands()];
  }

  /**
   * Every closed strand the party holds a membership key for, own and joined, as this node runs
   * it ({@link ClosedStrandState}): the input to the plan's per-strand rotation site.
   */
  private async readClosedStrandStates(controlDatabase: ControlDatabase): Promise<ClosedStrandState[]> {
    const rows = await this.heldStrandRows(controlDatabase);
    const states: ClosedStrandState[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      if (row.Type !== 'c' || seen.has(row.Id)) {
        continue;
      }
      seen.add(row.Id);
      const partyKey = await controlDatabase.queryStrandPartyKey(row.Id);
      if (partyKey !== null) {
        states.push(await this.closedStrandState(row.Id, partyKey));
      }
    }
    return states;
  }

  /**
   * {@link readClosedStrandStates} for one strand: its runtime here, and the party's manager seat
   * when a database is live and the party's key is known. A seat that cannot be read is `unknown`;
   * what acts on the strand finds out for itself.
   */
  private async closedStrandState(strandId: string, partyKey: string | null): Promise<ClosedStrandState> {
    const instance = this.strandManager.getInstance(strandId);
    const db = instance?.database?.getDatabase();
    if (db === undefined) {
      return { strandId, runtime: instance?.status === 'hibernating' ? 'hibernating' : 'none', managerSeat: 'unknown' };
    }
    if (partyKey === null) {
      return { strandId, runtime: 'live', managerSeat: 'unknown' };
    }
    try {
      return { strandId, runtime: 'live', managerSeat: await isStrandManager(db, strandMemberKeyPair(partyKey).publicKeyB64) };
    } catch (error) {
      log('The manager seat of strand %s could not be read: %o', strandId, error);
      return { strandId, runtime: 'live', managerSeat: 'unknown' };
    }
  }

  /**
   * The party key replacements still waiting, for an app to list until each one finishes
   * ({@link PendingPartyKeyRotation}): one entry per live `PendingStrandPartyKey` row whose strand
   * the party still holds, own or joined. A row left behind by a joined strand the party has left
   * waits for a re-formation and is not listed. Public columns only, so a row sealed to other
   * machines lists too. Empty on a machine removed from the cadre, which cannot act on what it holds.
   * A recipient the party lost but has not removed stays in `sealedTo`; removing it writes a
   * replacement sealed to the machines present (`ControlDatabase.removeMachine`).
   *
   * NOTE: no event announces a change here; an app reads this on `strand:party-key-rotation-blocked`,
   * `strand:party-key-rotated` and after its own {@link removeMachine}, so a second device of the
   * party sees a row replicated to it on its next read. If an app ever needs a push, emit from
   * {@link onPartyKeyTablesChanged}.
   */
  async listPendingPartyKeyRotations(): Promise<PendingPartyKeyRotation[]> {
    if (!this.controlDatabase) {
      throw new Error('CadreNode must be started before listing pending party key rotations');
    }
    if (this.removal !== null) {
      return [];
    }
    const controlDatabase = this.controlDatabase;
    const pending = await controlDatabase.queryPendingStrandPartyKeys();
    if (pending.size === 0) {
      return [];
    }
    const held = new Set((await this.heldStrandRows(controlDatabase)).map((row) => row.Id));
    const present = await this.presentMachinePeerIds(controlDatabase);
    const rotations: PendingPartyKeyRotation[] = [];
    for (const [strandId, row] of pending) {
      if (held.has(strandId)) {
        const partyKey = await controlDatabase.queryStrandPartyKey(strandId);
        const strand = await this.pendingRotationStrandState(strandId, partyKey, row.publicKey);
        rotations.push({
          strandId,
          publicKey: row.publicKey,
          superseded: row.superseded,
          waitingOn: pendingRotationWaitingOn(strand),
          sealedTo: this.pendingKeyRecipientsPresent(strandId, row, present),
        });
      }
    }
    return rotations;
  }

  /** The peer ids {@link listMachines} lists, and this node's own, which is a machine of the cadre before its `CadrePeer` row lands. */
  private async presentMachinePeerIds(controlDatabase: ControlDatabase): Promise<Set<string>> {
    const present = new Set((await controlDatabase.queryCadrePeers()).map((row) => row.peerId));
    const self = this.peerId?.toString();
    if (self !== undefined) {
      present.add(self);
    }
    return present;
  }

  /**
   * {@link PendingPartyKeyRotation.sealedTo}: the row's recipients still in the cadre. An envelope
   * that does not decode opens for nobody, so it lists none, logged; the rest of the listing stands.
   */
  private pendingKeyRecipientsPresent(strandId: string, row: PendingStrandPartyKeyRow, present: ReadonlySet<string>): string[] {
    try {
      return partyKeyRecipients(row.sealedKey).filter((peerId) => present.has(peerId));
    } catch (error) {
      log('The pending party key of strand %s does not decode, so no machine can open it: %o', strandId, error);
      return [];
    }
  }

  /** {@link closedStrandState} plus the strand reads only a pending replacement asks about; a read that fails is `unknown`, so one strand mid-teardown leaves the rest of the listing standing. */
  private async pendingRotationStrandState(strandId: string, partyKey: string | null, pendingPublicKey: string): Promise<PendingRotationStrandState> {
    const closed = await this.closedStrandState(strandId, partyKey);
    const db = this.strandManager.getInstance(strandId)?.database?.getDatabase();
    if (db === undefined) {
      return { ...closed, sealed: 'unknown', pendingKeySeated: 'unknown' };
    }
    try {
      return { ...closed, sealed: await isStrandSealed(db), pendingKeySeated: await isStrandMember(db, pendingPublicKey) };
    } catch (error) {
      log('The pending party key state of strand %s could not be read: %o', strandId, error);
      return { ...closed, sealed: 'unknown', pendingKeySeated: 'unknown' };
    }
  }

  /**
   * Remove a machine from the cadre completely, signed by this node's owner key: its
   * `CadrePeer` row, its `DeviceToken` row (a removed phone must not be push-woken), a
   * withdrawal of every live invitation it could redeem to come back, and a
   * `PendingStrandPartyKey` row per closed strand the party holds a key for, in ONE transaction
   * ({@link ControlDatabase.removeMachine}), with a `Revocation` tombstone per removed row so the
   * removal holds on every machine ("Deletes made while alone" in docs/cadre/control-convergence.md), under
   * one owner approval. The pending row reaches the removed machine in that same transaction, so
   * the fresh key rides in it sealed to the machines that remain
   * ({@link pendingPartyKeyRecipients}): the removed machine holds the row and cannot open it. Afterwards this node forgets the machine as a dial target, and the
   * refresh the write notifies hangs up its control connection ({@link hangUpRevokedControlPeers})
   * before this resolves.
   *
   * Then, for each closed strand that runs here (a hibernating one is woken first), the party
   * moves onto the fresh key in the strand's own rows and the control record
   * (`strand-party-key-rotation.ts`; a second owner approval for the swap), so the removed
   * machine is left holding a key that is no longer a member there and every machine's
   * revoked-peer gate denies it. The result says per strand whether that happened here
   * ({@link MachineRemovalResult.strands}): a strand not running here is finished by any owner
   * machine that runs it, and a strand the party does not manage waits for the other party's
   * manager.
   *
   * Owner keys stay: they are the person's, not the machine's. A lost phone that held one can
   * still sign, a fresh machine invitation it could redeem included, so removing that key
   * ({@link removeOwner}) is the step that locks it out.
   *
   * Not undone by this call: the machine keeps every row and strand block it already synced,
   * and each strand's read secret, so it can still read the blocks it holds. A fresh invitation
   * re-admits it later under fresh stamps.
   *
   * @returns what was written and rotated ({@link MachineRemovalResult}); all false and empty when
   *   no live row names the machine here (already removed elsewhere).
   * @throws {MachineRemovalRefusedError} `'not-an-owner'` or `'self'`, before any write.
   */
  async removeMachine(peerId: string): Promise<MachineRemovalResult> {
    const service = this.seedBootstrapService;
    if (!service || !this.controlDatabase) {
      throw new Error('Seed bootstrap service not initialized. Call initializeSeedBootstrap() first.');
    }
    const machines = await this.readMachines(this.controlDatabase);
    const plan = await this.planRemovalAmong(this.controlDatabase, peerId, machines);
    if (plan.refusal !== null) {
      throw new MachineRemovalRefusedError(peerId, plan.refusal);
    }
    if (plan.machine === null) {
      log('removeMachine(%s): no live row names it here; nothing to remove', peerId);
      return { removedPeer: false, removedDeviceToken: false, withdrawnInvitations: [], strands: [] };
    }
    const recipients = this.pendingPartyKeyRecipients(machines, peerId);
    const pendingPartyKeys = await Promise.all(plan.strands.map((strand) => this.mintPendingPartyKey(strand.strandId, recipients)));
    const writes = await service.removeMachine({ peerId, inviteKeys: plan.invitations, pendingPartyKeys });
    if (writes.removedPeer) {
      // Track + loudly flag a delete that committed local-only (security-relevant).
      this.noteControlWrite(peerId, 'remove');
    }
    // As removePeer: a removed machine is no longer a dial target, however this node learned
    // its address. A persist failure only lets the entry reappear after a restart.
    void this.bootstrapPeerStore?.forget(peerId).catch((error: unknown) => {
      log('removeMachine: persisting the removal of dial target %s failed (forgotten in memory): %o', peerId, error);
    });
    log('removeMachine(%s): peer=%s deviceToken=%s invitations=%d strands=%d', peerId,
      writes.removedPeer, writes.removedDeviceToken, writes.withdrawnInvitations.length, plan.strands.length);
    const strands = writes.removedPeer ? await this.rotateAfterRemoval(plan.strands) : plan.strands.map((strand) => ({ strandId: strand.strandId, outcome: 'pending' as const }));
    return { ...writes, strands };
  }

  /**
   * The strand side of {@link removeMachine}: every strand the plan placed here is woken if it
   * hibernates, then driven through the rotation; a strand placed `later` is reported `pending`
   * without being touched. Never rejects: a wake that fails leaves its strand `pending`, as does an
   * offline queue holding transactions, whose drain drives it ({@link handleQueueState}).
   */
  private async rotateAfterRemoval(plans: readonly StrandKeyRotationPlan[]): Promise<StrandKeyRotationOutcome[]> {
    const here = plans.filter((plan) => plan.rotation !== 'later').map((plan) => plan.strandId);
    for (const strandId of here) {
      await this.wakeForRotation(strandId);
    }
    const driven = new Map((await this.partyKeyRotation.drive(here, 'machine removal')).map((outcome) => [outcome.strandId, outcome.outcome]));
    return plans.map((plan) => ({ strandId: plan.strandId, outcome: driven.get(plan.strandId) ?? 'pending' }));
  }

  /** Wake a hibernating strand so a rotation can run against its database; a failure is logged, and the strand stays pending. */
  private async wakeForRotation(strandId: string): Promise<void> {
    const instance = this.strandManager.getInstance(strandId);
    if (!instance || instance.database || instance.status !== 'hibernating') {
      return;
    }
    try {
      await this.wakeStrand(strandId);
    } catch (error) {
      log('removeMachine: waking hibernating strand %s for its party key rotation failed (left pending): %o', strandId, error);
    }
  }

  /**
   * Who may open the pending keys a removal of `removedPeerId` writes: every live machine this
   * node trusts, and this node itself, the removed machine left out, each under the identity key
   * its peer id carries (`CadreMachine.publicKey`, derived from the id, never a stored column).
   * Which machines hold an owner key is recorded nowhere, so every one of them is a recipient.
   * This node is added from its own identity key, so it is a recipient before its own `CadrePeer`
   * row has landed.
   * NOTE: a node on an ephemeral identity (tests only; see {@link isControlNetworkMember}) seals to
   * the others alone and cannot drive what it wrote: logged, never a refusal, since locking out a
   * lost phone must not fail on it. If such a node ever becomes a supported deployment, it needs a
   * key to seal to.
   *
   * NOTE: a machine admitted after the removal is not a recipient, so an owner machine enrolled
   * while a rotation is pending cannot drive it or redeem the host's invitation under the new key;
   * a recipient owner machine has to. The app learns which machines those are from
   * {@link PendingPartyKeyRotation.sealedTo}. If a party is seen stuck that way, the remedy is the
   * replacement a second removal already writes (`ControlDatabase.removeMachine`), minted for the
   * machines present then.
   */
  private pendingPartyKeyRecipients(machines: readonly CadreMachine[], removedPeerId: string): PartyKeyRecipient[] {
    const recipients = new Map<string, PartyKeyRecipient>();
    for (const machine of machines) {
      if (machine.peerId !== removedPeerId && (machine.isSelf || machine.trusted) && machine.publicKey !== null) {
        recipients.set(machine.peerId, { peerId: machine.peerId, publicKeyB64: machine.publicKey });
      }
    }
    const self = this.selfPartyKeyIdentity();
    if (self === null) {
      log('removeMachine: this node runs on an ephemeral identity, so the pending party keys it writes are sealed to the other machines only and cannot be driven here');
    } else {
      recipients.set(self.peerId, { peerId: self.peerId, publicKeyB64: self.publicKeyB64 });
    }
    return [...recipients.values()];
  }

  /** This machine as a sealed party key sees it: its control peer id with the identity key behind it ({@link getSelfSigningKey}), or null on an ephemeral identity. */
  private selfPartyKeyIdentity(): (PartyKeyRecipient & PartyKeyOpener) | null {
    const peerId = this.controlNode?.peerId.toString();
    const key = this.getSelfSigningKey();
    return peerId !== undefined && key !== null ? { peerId, ...key } : null;
  }

  /** The `PendingStrandPartyKey` row a removal writes for one strand: a fresh key, its public half in the clear and its private half sealed to `recipients`. */
  private async mintPendingPartyKey(strandId: string, recipients: readonly PartyKeyRecipient[]): Promise<PendingPartyKeyEntry> {
    const privateKey = await generateStrandMemberKey();
    return { strandId, publicKey: strandMemberKeyPair(privateKey).publicKeyB64, sealedKey: sealPartyKey(privateKey, strandId, recipients) };
  }

  /**
   * {@link StrandPartyKeyRotationDeps.readPending}: the strand's pending row with its key opened
   * under this machine's identity key, or null when none is pending. Rejects when the row is not
   * sealed to this machine, or this node runs on an ephemeral identity and can open nothing; the
   * driver then reports the strand `pending` with a log, and a recipient owner machine finishes
   * it. The background triggers ask {@link isPendingPartyKeyRecipient} first, so only the
   * removal's own drive reaches that rejection.
   */
  private async openPendingPartyKey(strandId: string): Promise<OpenedPendingPartyKey | null> {
    const read = await this.readPendingPartyKey(strandId);
    switch (read.kind) {
      case 'none':
        return null;
      case 'opened':
        return read.key;
      case 'closed':
        throw new Error(read.why);
    }
  }

  /**
   * {@link PartyStrandPeerSource.pendingKey} for one strand: the same read as
   * {@link openPendingPartyKey}, answering a null key rather than rejecting when the row does not
   * open here, so the membership reconciler can tell "no rotation" from "a rotation this machine
   * cannot take part in" and neither consume nor burn an invitation in the latter case.
   */
  private async readPendingPartyKeyState(strandId: string): Promise<PendingPartyKeyState> {
    const read = await this.readPendingPartyKey(strandId);
    switch (read.kind) {
      case 'none':
        return { pending: false };
      case 'opened':
        return { pending: true, key: read.key };
      case 'closed':
        return { pending: true, key: null };
    }
  }

  /**
   * One strand's `PendingStrandPartyKey` row as this machine can read it, shared by the driver's
   * seam and the reconciler's. Rejects when the row cannot be read, or carries an envelope that
   * does not decode or was sealed for another strand (`openPartyKey` throws on both).
   */
  private async readPendingPartyKey(strandId: string): Promise<PendingPartyKeyRead> {
    const row = await this.requireControlDatabase('read a pending strand party key').queryPendingStrandPartyKey(strandId);
    if (row === null) {
      return { kind: 'none' };
    }
    const self = this.selfPartyKeyIdentity();
    if (self === null) {
      return { kind: 'closed', why: `the pending party key of strand ${strandId} cannot be opened: this node runs on an ephemeral identity` };
    }
    const privateKey = openPartyKey(row.sealedKey, strandId, self);
    if (privateKey === null) {
      return { kind: 'closed', why: `the pending party key of strand ${strandId} is sealed to other machines, not to this one` };
    }
    return { kind: 'opened', key: { privateKey, superseded: row.superseded, stampId: row.stampId } };
  }

  /**
   * Whether `row`'s key is sealed to this machine. The background triggers ask before driving, so
   * a machine the key was not sealed to (admitted after the removal, or on an ephemeral identity)
   * logs one line rather than a failed run on every change of the table.
   */
  private isPendingPartyKeyRecipient(strandId: string, row: PendingStrandPartyKeyRow): boolean {
    const peerId = this.controlNode?.peerId.toString();
    if (peerId !== undefined && partyKeyRecipients(row.sealedKey).includes(peerId)) {
      return true;
    }
    log('Party key rotation pending for strand %s is sealed to other machines; one of them finishes it', strandId);
    return false;
  }

  /**
   * Drive the rotation pending for `strandId`, if one is, when this is an owner machine with the
   * strand's database live (`strand-party-key-rotation.ts`) and the pending key is sealed to it.
   * Called in the background from the strand lifecycle (launch, resume, writable, queue drained); a strand with
   * nothing pending costs one control read. Never on a machine removed from the cadre
   * ({@link removedFromCadre}): it may hold an owner key and a key an earlier removal sealed to
   * it, and it is no longer a member whatever it holds, as the owner re-issue drains already
   * stop. Never rejects.
   */
  private async driveRotationIfPending(strandId: string, cause: string): Promise<void> {
    try {
      if (!this._running || !this.controlDatabase || this.removal !== null || !this.strandManager.getInstance(strandId)?.database) {
        return;
      }
      const pending = await this.controlDatabase.queryPendingStrandPartyKey(strandId);
      if (pending === null || !this.isPendingPartyKeyRecipient(strandId, pending)) {
        return;
      }
      if (await this.enrolledOwnerSigner() === null) {
        log('Party key rotation pending for strand %s; this machine holds no enrolled owner key, so an owner machine running the strand finishes it', strandId);
        return;
      }
      await this.partyKeyRotation.drive([strandId], cause);
    } catch (error) {
      log('Party key rotation of strand %s (%s) could not be driven: %o', strandId, cause, error);
    }
  }

  /** {@link driveRotationIfPending} for every closed strand running here, one run; for the watch and the growth drain. */
  private async driveTrackedPendingRotations(cause: string): Promise<void> {
    if (!this._running || !this.controlDatabase || this.removal !== null) {
      return;
    }
    const pending: string[] = [];
    for (const strandId of this.strandManager.trackedClosedStrandIds()) {
      try {
        if (!this.strandManager.getInstance(strandId)?.database) {
          continue;
        }
        const row = await this.controlDatabase.queryPendingStrandPartyKey(strandId);
        if (row !== null && this.isPendingPartyKeyRecipient(strandId, row)) {
          pending.push(strandId);
        }
      } catch (error) {
        log('Pending party key of strand %s could not be read (%s): %o', strandId, cause, error);
      }
    }
    if (pending.length === 0) {
      return;
    }
    if (await this.enrolledOwnerSigner() === null) {
      log('Party key rotation pending for %d strand(s); this machine holds no enrolled owner key, so an owner machine running them finishes it', pending.length);
      return;
    }
    await this.partyKeyRotation.drive(pending, cause);
  }

  /**
   * The party key watch's run: for every tracked closed strand, re-key the instance when the
   * `StrandPartyKey` row names a key other than the one it runs under (a rotation finished on
   * another machine), then drive whatever rotation is pending here.
   */
  private async onPartyKeyTablesChanged(): Promise<void> {
    if (!this._running || !this.controlDatabase) {
      return;
    }
    for (const strandId of this.strandManager.trackedClosedStrandIds()) {
      try {
        const stored = await this.controlDatabase.queryStrandPartyKey(strandId);
        if (stored !== null && await this.strandManager.rekeyParty(strandId, stored) !== 'unchanged') {
          log('Strand %s re-keyed to the party key the control record names', strandId);
        }
      } catch (error) {
        log('Re-keying strand %s from the control record failed (retried on the next change): %o', strandId, error);
      }
    }
    await this.driveTrackedPendingRotations('party key tables changed');
  }

  /**
   * Step 6 of a party key rotation ({@link StrandPartyKeyRotationDeps.swapKeys}): the control
   * swap for every entry under one owner approval, deferred while a control write could fork the
   * party ({@link controlWriteCouldFork}); the growth drain re-drives it. The tombstones it files
   * ride the committed-delete seam like every other removal's.
   */
  private async swapStrandPartyKeys(entries: readonly StrandPartyKeySwapEntry[]): Promise<readonly string[] | 'deferred'> {
    const service = this.seedBootstrapService;
    if (!service || !this._running) {
      throw new Error('CadreNode is stopped: no owner service to swap a strand party key');
    }
    if (await this.controlWriteCouldFork()) {
      return 'deferred';
    }
    return await service.swapStrandPartyKeys(entries);
  }

  /**
   * The read behind {@link listMachines}: the live `CadrePeer` rows projected as machines, with
   * this node's membership predicate as the `trusted` test.
   */
  private async readMachines(controlDatabase: ControlDatabase): Promise<CadreMachine[]> {
    return await this.describeMachineRows(controlDatabase, await controlDatabase.queryCadrePeers());
  }

  /** {@link readMachines} over `rows` already read, for a caller that read them fresh. */
  private async describeMachineRows(controlDatabase: ControlDatabase, rows: readonly CadrePeerRow[]): Promise<CadreMachine[]> {
    const chain = await this.chainFor(rows, this.invitationChainSource(controlDatabase, true));
    const selfPeerId = this.peerId?.toString() ?? null;
    return describeMachines({
      partyId: this.partyId,
      selfPeerId,
      rows,
      trusted: (row) => row.peerId !== selfPeerId && this.hasAnchoredProof(row, chain),
    });
  }

  /**
   * The control-database seam of one strand's launch for the party's machines in it
   * (`StartStrandConfig.partyPeers`, `strand-party-peers.ts`): this machine's own `StrandPeer`
   * row, the party's other machines' peer ids, and the party's pending key in the strand as this
   * machine can read it. The reads reject rather than answer "nothing" when the control database
   * is gone, which the reconciler and the offline queue's machine tracker treat as "unknown".
   */
  private partyStrandPeerSource(strandId: string): PartyStrandPeerSource {
    return {
      publishOwn: (strandPeerId) => this.publishStrandPeer(strandId, strandPeerId),
      read: () => this.readPartyStrandPeers(strandId),
      pendingKey: () => this.readPendingPartyKeyState(strandId),
      isCurrentBindingKey: (memberPublicKey) => this.partyKeyBindsStrand(strandId, memberPublicKey),
    };
  }

  /**
   * {@link PartyStrandPeerSource.isCurrentBindingKey}: the `StrandPartyKey` row for `strandId`
   * names `memberPublicKey` and no `PendingStrandPartyKey` row stands for the strand. No key row
   * at all is `false` — the honest answer for a machine that cannot say.
   */
  private async partyKeyBindsStrand(strandId: string, memberPublicKey: string): Promise<boolean> {
    const control = this.requireControlDatabase('read the party\'s strand key');
    const current = await control.queryStrandPartyKey(strandId);
    if (current === null || strandMemberKeyPair(current).publicKeyB64 !== memberPublicKey) {
      return false;
    }
    return await control.queryPendingStrandPartyKey(strandId) === null;
  }

  /** The control database, or a throw naming what `purpose` needed it for, for a seam whose caller contains the throw. */
  private requireControlDatabase(purpose: string): ControlDatabase {
    if (!this._running || !this.controlDatabase) {
      throw new Error(`CadreNode is stopped: no control database to ${purpose}`);
    }
    return this.controlDatabase;
  }

  /**
   * Publish this machine's peer id in `strandId` to the party's control database — its
   * `StrandPeer` row, signed by the identity key as the self record is
   * ({@link ControlDatabase.insertStrandPeer}). Insert-if-absent, and remembered once present
   * ({@link strandPeerRowsHeld}), so the per-pass re-attempt the membership reconciler makes
   * costs nothing after the first. A background write like the self-record publish: nothing is
   * written while a write could fork the party ({@link controlWriteCouldFork}), and a refusal —
   * the schema wants this machine's own `CadrePeer` row, which may not have reached this node —
   * is logged; either leaves the row in {@link deferredStrandPeerWrites} for the growth drain,
   * the party-machine watch and the next reconciler pass. Written regardless of whether this machine holds the party's
   * member key: a storage replica is bound by its siblings. A node on an ephemeral identity
   * cannot sign the row and writes nothing. Never rejects.
   *
   * The row's role is this node's own: null when it serves the blocks of the strands it runs,
   * `'client'` when it runs them without storing any (`NodeRoles.strandCohortMember`). Read here
   * rather than carried through {@link deferredStrandPeerWrites}, which stores the strand peer id
   * alone, because the role cannot change while the node runs. A row already in the party keeps
   * the role it was written with, since the row is immutable; `ControlDatabase.insertStrandPeer`
   * logs the mismatch when a reconfigured machine publishes a different one
   * (`docs/strands/membership.md` → "Limits and accepted tradeoffs").
   */
  private async publishStrandPeer(strandId: string, strandPeerId: string): Promise<void> {
    if (this.strandPeerRowsHeld.has(strandId) || !this._running || !this.controlDatabase) {
      return;
    }
    if (await this.controlWriteCouldFork()) {
      this.deferredStrandPeerWrites.set(strandId, strandPeerId);
      log('StrandPeer row for strand %s deferred: no sibling reachable and the party has other members; the next growth drain writes it', strandId);
      return;
    }
    const signingKey = this.getSelfSigningKey();
    if (!signingKey) {
      log('StrandPeer row for strand %s not written: this node runs on an ephemeral identity and cannot sign it', strandId);
      return;
    }
    try {
      const role = this.roles.strandCohortMember ? null : 'client';
      const written = await this.controlDatabase.insertStrandPeer({ strandId, strandPeerId, role }, ed25519MessageSigner(signingKey.privateKeyB64));
      this.strandPeerRowsHeld.add(strandId);
      this.deferredStrandPeerWrites.delete(strandId);
      log('StrandPeer row for strand %s %s (this machine is %s there, %s)', strandId, written ? 'written' : 'already present', strandPeerId, role ?? 'serving');
    } catch (error) {
      this.deferredStrandPeerWrites.set(strandId, strandPeerId);
      log('StrandPeer row for strand %s refused (this machine\'s own CadrePeer row may not be here yet); retried on cohort growth and by the next membership pass: %o', strandId, error);
    }
  }

  /** The re-attempt of every `StrandPeer` row in {@link deferredStrandPeerWrites} (growth drain, party-machine watch); each contains its own failure. */
  private async publishDeferredStrandPeers(): Promise<void> {
    for (const [strandId, strandPeerId] of [...this.deferredStrandPeerWrites]) {
      await this.publishStrandPeer(strandId, strandPeerId);
    }
  }

  /**
   * The party's machines' peer ids in `strandId` ({@link PartyStrandPeers}): the strand's
   * `StrandPeer` rows joined to the party's live machines and its `CadrePeer` tombstones
   * (`partitionPartyStrandPeers`). The membership rows are read FRESH
   * ({@link ControlDatabase.queryMachineRowsFresh}), not from the membership views: a
   * sibling that binds a machine under the party's new key from a view that has not heard
   * of the machine's removal would bind the machine the rotation exists to shut out, and
   * the views' lag is exactly that window. Rejects when any read fails; never answers
   * "no machines" for a failed read.
   */
  private async readPartyStrandPeers(strandId: string): Promise<PartyStrandPeers> {
    const controlDatabase = this.requireControlDatabase('read the party\'s strand peers');
    const [rows, { peers, tombstones }] = await Promise.all([
      controlDatabase.queryStrandPeers(strandId),
      controlDatabase.queryMachineRowsFresh(),
    ]);
    return partitionPartyStrandPeers(rows, await this.describeMachineRows(controlDatabase, peers), tombstones);
  }

  /**
   * Create a seed from the current control network state.
   * The seed contains peer information and is signed by an owner.
   */
  async createSeed(): Promise<ControlNetworkSeed> {
    if (!this.seedBootstrapService) {
      throw new Error('Seed bootstrap service not initialized. Call initializeSeedBootstrap() first.');
    }
    return await this.seedBootstrapService.createSeed();
  }

  /**
   * Apply a seed to populate the peer cache and enable connections.
   *
   * Validates the seed signature, then evaluates a trust anchor for the signer
   * key (see `SeedTrustPolicy`). An operator-driven caller can pass a per-seed
   * `trustPolicy` override — e.g. a `pinnedKeyTrustPolicy` built from a pinned
   * owner key — so a cold-start node can accept its first seed without
   * reconfiguring the service. The override wins on a node started with
   * `config.claim` as well: the claim secret is the node's default inbound policy,
   * not a lock on its local operator, who already controls the process.
   */
  async applySeed(
    seed: ControlNetworkSeed,
    options?: { trustPolicy?: SeedTrustPolicy }
  ): Promise<ApplySeedResult> {
    if (!this.seedBootstrapService) {
      // Create a temporary service for applying seeds (doesn't need owner key).
      // partyId is the attacker-influenced seed.partyId — it only labels logs; the
      // trust decision rests solely on signerKey vs the anchor set (configured
      // default below, or the per-call options.trustPolicy override).
      //
      // This temp service is discarded after the call, so it must NOT own the shared
      // node's inbound seed handler: pass { registerHandler: false }. That keeps
      // repeated service-less applySeed idempotent (no handler leak, no
      // DuplicateProtocolHandlerError). The temp service still applies this seed; a
      // node that wants to RECEIVE inbound seeds needs a persistent service
      // (enableSeedListener / initializeSeedBootstrap) to own the handler.
      const tempService = new SeedBootstrapService({
        partyId: seed.partyId,
        trustPolicy: this.inboundSeedTrustPolicy(),
        ...this.seedServiceBudgets(),
        // The anchor is node-scoped, not service-scoped: a throwaway service
        // must consult (and persist an accepted signer into) the SAME store the
        // persistent one would, or a cold-start enrollment via this path would
        // anchor nothing and re-prompt for the pin on every later seed.
        ...(this.trustedOwnerStore ? { trustedOwners: this.trustedOwnerStore } : {}),
      });
      if (this.controlNode && this.controlDatabase) {
        await tempService.initialize(this.controlNode, this.controlDatabase, { registerHandler: false });
      }
      const tempResult = await tempService.applySeed(seed, options);
      this.noteAppliedSeed(tempResult, seed);
      // Not a row write (so nothing notifies): applying a seed can anchor a new
      // owner key, which flips rows ALREADY present into the authorized set.
      await this.refreshMembershipGate('applySeed');
      return tempResult;
    }
    const result = await this.seedBootstrapService.applySeed(seed, options);
    this.noteAppliedSeed(result, seed);
    await this.refreshMembershipGate('applySeed');
    return result;
  }

  /**
   * Post-process an {@link applySeed} outcome: retain the seed's preferred peers as
   * cold-start bootstrap targets, and surface a seed that was accepted but whose
   * every dial failed — the node is now seeded yet unconnected, and the
   * cold-start reconcile branch is what gets it out of that state.
   */
  private noteAppliedSeed(result: ApplySeedResult, seed: ControlNetworkSeed): void {
    if (!result.success) {
      return;
    }
    this.recordSeedBootstrapPeers(seed);
    if (result.preferredDialsAttempted > 0 && result.preferredDialsFailed === result.preferredDialsAttempted) {
      log('applySeed: seeded but no preferred peer reachable (%d/%d dial(s) failed) — cold-start reconcile will retry',
        result.preferredDialsFailed, result.preferredDialsAttempted);
    }
  }

  /**
   * Deliver a seed directly to a peer via the /sereus/seed/1.0.0 protocol.
   *
   * `target` is a multiaddr string, or a peer id with its addresses (the form a phone
   * uses for a node it scanned), which are dialed one at a time before the request
   * (`SeedBootstrapService.deliverSeed`). `options.claimProof` rides beside the seed when
   * the target is a brand-new node being claimed (`claim-proof.ts`).
   *
   * @throws {PeerUnreachableError} for a peer id with addresses, when no connection to it formed.
   */
  async deliverSeed(
    target: SeedDeliveryTarget,
    seed: ControlNetworkSeed,
    options?: { claimProof?: string },
  ): Promise<SeedAckMessage> {
    if (!this.seedBootstrapService) {
      throw new Error('Seed bootstrap service not initialized. Call initializeSeedBootstrap() first.');
    }
    return await this.seedBootstrapService.deliverSeed(target, seed, options);
  }

  /**
   * Encode a seed for out-of-band delivery (e.g., QR code, copy/paste).
   */
  encodeSeed(seed: ControlNetworkSeed): string {
    // Static method - doesn't need service initialization
    const json = JSON.stringify(seed);
    return uint8ArrayToString(new TextEncoder().encode(json), 'base64url');
  }

  /**
   * Decode a seed from base64url encoding.
   */
  decodeSeed(encoded: string): ControlNetworkSeed {
    // Static method - doesn't need service initialization
    const bytes = uint8ArrayFromString(encoded, 'base64url');
    const json = new TextDecoder().decode(bytes);
    return JSON.parse(json) as ControlNetworkSeed;
  }

  /**
   * This node's one relayed address for a seed, or null when it holds no reservation:
   * {@link firstRelayedAddr} of its announced addresses, so the plain relayed address
   * is named ahead of a WebRTC one that needs ICE after the same relay hop.
   */
  async getRelayAddress(): Promise<string | null> {
    if (!this.controlNode) {
      return null;
    }

    return firstRelayedAddr(this.controlNode.getMultiaddrs().map(addr => addr.toString()));
  }

  // ============================================================================
  // Seed Bootstrap Helper Methods
  // ============================================================================

  /**
   * Add a drone to the cadre (for phone/server adding provider-hosted node).
   * Creates authorization and seed for drone initialization.
   *
   * Also retains the drone's handed-over addresses as a durable dial target (see
   * {@link bootstrapPeerStore}). The drone cannot dial an owner that does not
   * listen (a phone), and its `CadrePeer` row stays unsigned — so unresolvable —
   * until it self-publishes over a connection; this node therefore has to open
   * that connection from the addresses it was handed, on this launch or a later
   * one.
   *
   * Nothing is dialed here: the drone has not received the seed yet. Its `CadrePeer`
   * insert is a membership change, so a reconcile pass dials the retained addresses
   * within about 50 ms of this call returning, whether or not the caller runs one, and
   * a failed dial is retried on the redial ladder (15 s, 30 s, 60 s, then every
   * backstop). A caller that wants to await the connection calls
   * {@link reconcileControlCohort} itself, twice in a row: a call made while a pass is
   * in flight joins it, and that pass may have listed siblings before this add.
   */
  async addDrone(options: AddDroneOptions): Promise<DroneInitResult> {
    const service = this.seedBootstrapService;
    if (!service) {
      throw new Error('Seed bootstrap service not initialized. Call initializeSeedBootstrap() first.');
    }
    // The drone's `CadrePeer` insert notifies the membership hub on the way to the
    // seed, so the per-stream gate already admits it here.
    const result = await this.addingMachine(options.dronePeerId, 'seed',
      async (write) => await service.addDrone(options, undefined, write));
    // Same queueing as authorizePeer: a phone adding its first always-on node has
    // no control connection, so the insert usually committed local-only.
    this.noteControlWrite(options.dronePeerId, 'authorize');
    this.retainDialTarget(options.dronePeerId, options.droneMultiaddrs, 'addDrone');
    return { ...result, actionId: this.machineAdded(options.dronePeerId) };
  }

  /**
   * Run `write`, which writes the `CadrePeer` row of a machine being added, as the action that follows
   * the machine from then on. The caller ends with {@link machineAdded}, once it has retained the
   * machine's addresses.
   */
  private async addingMachine<T>(peerId: string, by: 'seed' | 'claim', write: (options: ControlWriteOptions) => Promise<T>): Promise<T> {
    const id = this.machineAdditions?.begin(peerId, by);
    try {
      return await write({ actionIds: id === undefined ? [] : [id] });
    } catch (error) {
      this.machineAdditions?.withdraw(peerId);
      throw error;
    }
  }

  /** The machine's row is stored. Returns the id of the action that follows it. */
  private machineAdded(peerId: string): string {
    this.machineAdditions?.added(peerId);
    return actionId('machine-added', peerId);
  }

  /**
   * Claim a node that was started with a claim secret (`CadreNodeConfig.claim`), from
   * the peer id, addresses and secret its host showed (the QR code): mint a seed, prove
   * possession of the secret beside it (`claim-proof.ts`), deliver it, and on acceptance
   * vouch the node into this cadre and keep its addresses as a dial target. The owner
   * side of "Claiming a node" (`docs/cadre/membership.md`).
   *
   * Requires the seed service with an owner key ({@link useOwnerSigner}), as
   * {@link addDrone} does, and like it is one owner approval (the seed and the vouch). The
   * order is the REVERSE of `addDrone`'s: seed first, row second. A refused claim or a
   * failed delivery therefore leaves no `CadrePeer` row and
   * no retained dial target behind on this node — a phone that typed the wrong secret,
   * or scanned a node someone else already owns, has nothing to clean up.
   *
   * A failure is one of three kinds a caller can tell apart:
   *
   * - `ClaimRefusedError` — the node was reached and refused, with its refusal code when
   *   its policy gave one.
   * - `PeerUnreachableError` — no connection to the node formed from any of its addresses,
   *   so nothing was sent. Each address is dialed in turn on its own limit, so this can
   *   take up to the per-peer dial limit plus the seed request's (114.5 s at the default
   *   declared link) when none answers.
   * - anything else — the node was reached and the exchange failed, or a local step failed
   *   (a malformed secret or address among them). Repeating the claim with the same secret
   *   is safe (see below).
   *
   * Idempotent for the same owner: a second call after a dropped response is accepted
   * by the node (its anchored branch), the row insert is a no-op on an existing row
   * (`ControlDatabase.insertCadrePeer`), and the dial target is replaced, not duplicated.
   *
   * Once it has acknowledged, the node restarts into this party (cadre-cli's
   * `restartIntoClaimedParty`), closing the connection the claim used. The dial target puts
   * the address that connection was dialed on first, so every later dial tries the address
   * that just worked before the others (a QR code lists public addresses before LAN ones, and
   * a home router often drops a connection to its own public address from inside). A
   * reconcile pass is kicked (not awaited) now, and the vouch's `CadrePeer` insert starts
   * another about 50 ms later; for the first {@link CONTROL_COHORT_REDIAL_MS} after the
   * acknowledgement this node also retries the node every second while it restarts
   * ({@link redialClaimedNode}). The claimed node dials this one back too, as the seed's minter,
   * when this node has a listen or relay address; a phone with neither is reached by its own
   * dials alone.
   *
   * It then WAITS, for up to {@link CLAIM_CATCH_UP_BUDGET_MS}, for the restarted node to take
   * this machine's control database, and reports whether it did
   * ({@link catchUpClaimedNode} for why the claim waits at all; {@link ClaimNodeResult} for what
   * it reports). The wait is past the claim's commit point, so none of the three failures above
   * can come out of it: a catch-up that runs out of budget or fails is reported, never thrown. The
   * action it returns goes on following the node after that.
   *
   * @throws {ClaimRefusedError} when the node was reached and refused the claim.
   * @throws {PeerUnreachableError} when the node was never reached.
   */
  async claimNode(target: { peerId: string; multiaddrs: string[]; secret: string }): Promise<ClaimNodeResult> {
    const service = this.seedBootstrapService;
    if (!service) {
      throw new Error('Seed bootstrap service not initialized. Call initializeSeedBootstrap() first.');
    }
    const secret = parseClaimSecret(target.secret);
    const signer = service.ownerSigner;
    if (!signer) {
      throw new Error('Owner key required to create seeds');
    }
    let dialAddrs = target.multiaddrs;
    await signer.approve({ partyId: this.partyId, action: `Claim the node ${target.peerId} for the cadre` }, async (sign) => {
      const seed = await service.createSeed(sign);
      const proof = claimProof(secret, target.peerId, seed.signerKey, seedDigest(seed));
      const ack = await service.deliverSeed(
        { peerId: target.peerId, multiaddrs: target.multiaddrs }, seed, { claimProof: proof });
      if (!ack.accepted) {
        throw new ClaimRefusedError(target.peerId, ack.reason ?? 'no reason given', ack.code);
      }
      // Read before anything else is awaited: the node's restart closes the connection.
      dialAddrs = this.connectedAddrFirst(target.peerId, target.multiaddrs);
      log('claimNode: %s accepted the claim; vouching it into the cadre', target.peerId);
      // The wrapper queues the write for re-replication: a phone claiming its first
      // always-on node has no control connection yet, so the insert commits local-only.
      // NOTE: accepted tradeoff — the node's own signed record is not carried in the
      // acknowledgement and written with this vouch: it would be signed before the node
      // restarts, so its addresses may not be the restarted node's (a new relay reservation),
      // and the write-while-alone drain re-sends only rows whose `Sig` is null
      // (drainPendingPeerWrites, reconstructAuthoredMembership), so a vouch carrying it would
      // never reach this cadre's other members. The node publishes its record once it has
      // restarted. Revisit if the drain ever re-sends signed rows.
      await this.addingMachine(target.peerId, 'claim',
        async (write) => await this.vouchPeer(target.peerId, target.multiaddrs, sign, write));
    });
    this.retainDialTarget(target.peerId, dialAddrs, 'claimNode');
    const addedId = this.machineAdded(target.peerId);
    void this.reconcileControlCohort().catch((error) =>
      log('claimNode: reconcile kick after claiming %s failed: %o', target.peerId, error));
    void this.redialClaimedNode(target.peerId).catch((error) =>
      log('claimNode: redialing %s while it restarts failed: %o', target.peerId, error));
    return { ...await this.catchUpClaimedNode(target.peerId), actionId: addedId };
  }

  /**
   * Wait for a node this machine has just claimed to take this machine's control database, and
   * report whether it did ({@link ClaimNodeResult}).
   *
   * Why the claim waits for this. Every control table has a collection committed at genesis
   * (`docs/cadre/control-replication.md` → "Every control table has a collection from genesis"),
   * and a founding phone wrote all of them while it was the party's only machine, so it is their
   * only holder. A claimed node takes them only by catch-up, and until it has them a control
   * write of its own fails on its own read of the collection the moment the phone goes — as does
   * every redemption it would answer. So the claim does not report success until the node holds
   * them (`docs/cadre/membership.md` → "Reconnecting after the restart"). The push is the same
   * primitive a verified cadre-invite redemption already awaits ({@link admitRedeemingDevice}).
   *
   * Never throws and never fails the claim: by the time this runs the seed was accepted and the
   * `CadrePeer` row written, so the claim succeeded and its three documented failure kinds are
   * past. An incomplete catch-up is reported in the result, logged, and warned about once — an
   * operator reading the warning can act on it (keep the app running, or check the machine), and
   * on a phone no event surface reaches a user who could.
   */
  private async catchUpClaimedNode(peerId: string): Promise<ClaimCatchUp> {
    const result = await this.pushControlDatabaseToClaimedNode(peerId, Date.now() + CLAIM_CATCH_UP_BUDGET_MS);
    log("claimNode: %s %s this machine's control database (offered=%d accepted=%d%s)", peerId,
      result.holdsControlDatabase ? 'holds' : 'does NOT hold',
      result.offered, result.accepted, result.incomplete ? `, ${result.incomplete}` : '');
    if (!result.holdsControlDatabase) {
      console.warn(
        `The machine just added to this cadre (${peerId}) did not take this machine's copy of the ` +
        `cadre's own settings (${result.incomplete}). Until it does, it can commit nothing of its ` +
        'own to the cadre and can admit nobody to it, because the only other holder of some of ' +
        'those records is this machine. Keep this machine running and connected, or check that ' +
        'the added machine is up; adding it again is safe and repeats the attempt.');
    }
    return result;
  }

  /**
   * Push this machine's control store to the claimed node and wait for it, retrying while the
   * budget remains; {@link catchUpClaimedNode}'s body.
   *
   * Through {@link PeerJoinBackfill.forceCatchUpPeer} for the reason
   * {@link admitRedeemingDevice} states: the node's own `peer:identify` on reconnecting
   * scheduled a run a moment earlier, which was denied if it passed the backfill's member gate
   * before the vouch's `CadrePeer` insert refreshed the snapshot, and `catchUpPeer` would answer
   * that in-flight run with an empty result.
   *
   * Retried only for what a retry can fix: a denied run (that same snapshot race, which the
   * insert resolves within a pass) and blocks the node neither accepted nor refused (a chunk
   * whose transport failed). A refusal is not retried — the node refuses the same revision again.
   */
  private async pushControlDatabaseToClaimedNode(peerId: string, endsAt: number): Promise<ClaimCatchUp> {
    const backfill = this.controlBackfill;
    if (!backfill) {
      return { holdsControlDatabase: false, incomplete: 'no-catch-up', offered: 0, accepted: 0 };
    }
    if (!await this.awaitClaimedNodeIdentified(peerId, endsAt)) {
      return { holdsControlDatabase: false, incomplete: 'never-reconnected', offered: 0, accepted: 0 };
    }
    const remote = peerIdFromString(peerId);
    let offered = 0;
    let accepted = 0;
    for (;;) {
      const run = await backfill.forceCatchUpPeer(remote);
      offered += run.offered;
      accepted += run.accepted;
      const incomplete = catchUpShortfall(run);
      if (!incomplete || !this._running || !claimCatchUpWorthRetrying(run) || Date.now() >= endsAt) {
        return { holdsControlDatabase: !incomplete, ...(incomplete && { incomplete }), offered, accepted };
      }
      await unrefDelay(CLAIM_RESTART_REDIAL_STEP_MS);
    }
  }

  /**
   * Poll on {@link CLAIM_RESTART_REDIAL_STEP_MS} steps until the claimed node identifies as
   * serving this party's control database ({@link identifiedControlPeers}); false when the budget
   * ran out or this node stopped first, so a `stop()` mid-wait is not held for the whole budget.
   *
   * Watches only — the dialing that brings the restarted node back is
   * {@link redialClaimedNode}'s — and reads nothing of {@link claimRedialPeers}, so a second
   * claim of the same node while the first claim's wait runs still waits here rather than
   * returning as though the push had happened.
   */
  private async awaitClaimedNodeIdentified(peerId: string, endsAt: number): Promise<boolean> {
    while (!this.identifiedControlPeers.has(peerId)) {
      if (!this._running || Date.now() >= endsAt) {
        return false;
      }
      await unrefDelay(CLAIM_RESTART_REDIAL_STEP_MS);
    }
    return true;
  }

  /**
   * `addrs` with the address this node's open connection to `peerId` was dialed on moved to
   * the front, when it is one of them; `addrs` unchanged otherwise. Compared without a
   * trailing `/p2p/<peerId>`, which a QR code's address may or may not carry ({@link addrKey}).
   */
  private connectedAddrFirst(peerId: string, addrs: string[]): string[] {
    const controlNode = this.controlNode;
    if (!controlNode) {
      return addrs;
    }
    const remote = peerIdFromString(peerId);
    const connected = new Set(controlNode.getConnections(remote).map((c) => addrKey(c.remoteAddr.toString(), remote)));
    const index = addrs.findIndex((addr) => connected.has(addrKey(addr, remote)));
    return index <= 0 ? addrs : [addrs[index], ...addrs.slice(0, index), ...addrs.slice(index + 1)];
  }

  /**
   * Retry a node this node has just claimed ({@link claimNode}) once every
   * {@link CLAIM_RESTART_REDIAL_STEP_MS} for {@link CONTROL_COHORT_REDIAL_MS} after it accepted.
   * The node restarts into this party right after it acknowledges, and while it does, a
   * reconcile pass's dial either fails or opens a connection the restarting node closes at
   * once. The first failure puts the pass's next redial 15 s out ({@link armReconcileWake}),
   * and an owner that cannot be dialed has no other way back to the node.
   *
   * Each step dials once from the retained dial target, unless a connection to the node is
   * open: the one the claim used until the restart closes it, or one to the restarted node
   * that has not identified yet. A dial that connects does not end the loop, because the
   * restarting node may still close it. The loop ends once the node has identified as serving
   * this party's control database ({@link identifiedControlPeers}, which the placeholder node
   * it ran before the claim never joins), at the window's end, when this node stops, or when
   * the target is forgotten ({@link removePeer}). Steps run one after another, so a dial
   * finishes on its own budget first. The redial streak is left alone: the ladder carries on
   * after the window. One loop per peer: a repeated claim while one runs starts none.
   */
  private async redialClaimedNode(peerId: string): Promise<void> {
    if (this.claimRedialPeers.has(peerId)) {
      return;
    }
    this.claimRedialPeers.add(peerId);
    try {
      const endsAt = Date.now() + CONTROL_COHORT_REDIAL_MS;
      while (Date.now() < endsAt && await this.redialClaimedNodeStep(peerId)) {
        await unrefDelay(CLAIM_RESTART_REDIAL_STEP_MS);
      }
    } finally {
      this.claimRedialPeers.delete(peerId);
    }
  }

  /** One step of {@link redialClaimedNode}; false ends the loop. */
  private async redialClaimedNodeStep(peerId: string): Promise<boolean> {
    const controlNode = this.controlNode;
    const target = this.bootstrapPeerStore?.all().get(peerId);
    if (!this._running || !controlNode || !target || this.identifiedControlPeers.has(peerId)) {
      return false;
    }
    if (controlNode.getConnections(peerIdFromString(peerId)).length === 0) {
      await this.dialBootstrapPeer(peerId, target.addrs, 'claimNode(redial)');
    }
    return true;
  }

  /**
   * Add a phone to the cadre with relay support.
   * Use when both nodes are NAT'd (phone-to-phone).
   */
  async addPhoneWithRelay(phonePeerId: string): Promise<DroneInitResult> {
    const service = this.seedBootstrapService;
    if (!service) {
      throw new Error('Seed bootstrap service not initialized. Call initializeSeedBootstrap() first.');
    }
    // The service authorizes the phone (a `CadrePeer` insert, which notifies the
    // membership hub) on the way to the seed, so the per-stream gate admits it
    // before this resolves — not on the next reconcile, by which time the phone's
    // own control-DB schema load may have died denied.
    const result = await this.addingMachine(phonePeerId, 'seed',
      async (write) => await service.addPhoneWithRelay(phonePeerId, undefined, write));
    return { ...result, actionId: this.machineAdded(phonePeerId) };
  }

  // ============================================================================
  // Cadre Invitation API (redeemable at any member, `/sereus/cadre-invite/1.0.0`)
  // ============================================================================

  /**
   * Where a device could redeem a cadre invitation minted now from, once this machine is gone
   * ({@link CadreInvitationReach}): the same member selection {@link createCadreInvitation}
   * makes, judged without minting anything. `rentNode` reads it to choose between inviting a
   * provider's container and claiming it; `local-network` counts as not reachable there, since
   * the container is never on a member's LAN. Requires a started node.
   */
  async invitationReach(): Promise<CadreInvitationReach> {
    if (!this.controlNode) {
      throw new Error('CadreNode must be started before judging invitation reach');
    }
    return (await this.selectInvitationMembers()).reach;
  }

  /**
   * The `members` a cadre invitation minted now would name, and how far they reach: one
   * selection behind both {@link createCadreInvitation} and {@link invitationReach}, so the
   * two cannot disagree.
   */
  private async selectInvitationMembers(): Promise<{ members: string[]; reach: CadreInvitationReach }> {
    const self = this.invitationSelf(await this.resolveInviteAddresses());
    const members = selectCadreInvitationMembers(self, await this.resolveInvitationSiblings());
    return { members, reach: cadreInvitationReach(members, this.controlNode!.peerId.toString()) };
  }

  /**
   * Mint an owner-signed cadre invitation that a device can redeem at ANY member machine of
   * this party, the owner offline included ({@link redeemCadreInvitation}). Requires the
   * owner key ({@link useOwnerSigner}).
   *
   * The invitation is an ed25519 keypair: the public half is the `CadreInvite` row's key,
   * the private half rides in the returned bundle as the proof of possession. It admits a
   * machine and grants nothing else (ownership is {@link createOwnerGrant}'s), so it defaults
   * to a 24-hour lifetime ({@link CADRE_INVITATION_DEFAULT_TTL_MS}) and one use unless `uses`
   * says otherwise. The bundle carries the signed row (so a
   * member that has not received it by replication seats it from the bundle), this node's
   * anchored owner keys — every current owner this node has verified, the out-of-band ones
   * and those derived along verifiable chains ({@link syncOwnerAnchor}) — (the device pins
   * them and checks the member's reply against them; sourced from the node-local anchor
   * only, never the raw replicated `OwnerKey` table, because the device anchors whatever
   * arrives and a stranger's genesis-inserted key must not ride an invitation into a fresh
   * node's anchor; an empty anchor is refused because a reply could not be checked), and
   * at most six addresses in all, naming this machine ({@link resolveInviteAddresses}, which
   * honours pushed NAT addresses) and up to three other members, the most reliably reachable
   * first (`selectCadreInvitationMembers`), so the encoded text fits a QR code.
   *
   * The result's `reach` says where a device could redeem it from once this machine is gone
   * (`cadreInvitationReach`, judged on the other members' addresses only), so an app can warn
   * before handing over an invitation only it could answer.
   *
   * The row commits locally and replicates like any other control write; minted while
   * alone (a phone with no connection), it reaches the other members through the
   * peer-join block catch-up on the next connection. The device can redeem at any member it
   * reaches meanwhile: a member that does not hold the row yet admits the device's connection
   * provisionally ({@link admitInboundControlConnection}) and seats the row from the bundle.
   *
   * @throws when no owner key is wired, the anchor is empty, `uses` is not a positive
   *   integer, or neither this machine nor any other member has an address.
   */
  async createCadreInvitation(options: CreateCadreInvitationOptions = {}): Promise<CreateCadreInvitationResult> {
    const { service, ownerKeys, uses, members, reach } = await this.issuedBundleParts('createCadreInvitation', options.uses);
    const expiresInMs = options.expiresInMs ?? CADRE_INVITATION_DEFAULT_TTL_MS;
    const invitePrivateKey = generatePrivateKey('ed25519', 'base64url') as string;
    const row = await service.insertCadreInvite({
      key: ed25519PublicKeyFromPrivate(invitePrivateKey),
      peerId: options.peerId ?? null,
      expiresAtMs: Date.now() + expiresInMs,
      totalUses: uses,
    });
    const invitation: CadreInvitation = {
      v: 1,
      partyId: this.config.controlNetwork.partyId,
      invitePrivateKey,
      invite: row,
      ownerKeys,
      members,
    };
    log('Cadre invitation minted: %s (peer=%s uses=%d, %d member address(es), reach=%s)',
      row.key, row.peerId ?? 'any', uses, members.length, reach);
    return { invitation, encoded: encodeCadreInvitation(invitation), reach };
  }

  /**
   * What the two credentials an owner mints share ({@link createCadreInvitation},
   * {@link createOwnerGrant}), checked in this order: the owner-capable service; the anchor's
   * keys the holder pins (an empty anchor is refused rather than falling back to the table, since
   * a reply could not be checked against it); the use count; and the member addresses with their
   * reach, refused when neither this machine nor any other member has one.
   */
  private async issuedBundleParts(
    caller: string,
    uses: number | undefined
  ): Promise<{ service: SeedBootstrapService; ownerKeys: string[]; uses: number; members: string[]; reach: CadreInvitationReach }> {
    const service = this.seedBootstrapService;
    if (!service?.canAuthorize()) {
      throw new Error('Seed bootstrap service not initialized with an owner key. Call initializeSeedBootstrap() first.');
    }
    const ownerKeys = Array.from(this.trustedOwnerStore?.all() ?? []);
    if (ownerKeys.length === 0) {
      throw new Error(`${caller}: this node anchors no owner key, and a bundle without owner keys cannot be verified by the device that redeems it`);
    }
    const checkedUses = uses ?? 1;
    if (!Number.isInteger(checkedUses) || checkedUses < 1) {
      throw new Error(`${caller}: uses must be a positive integer (received ${String(uses)})`);
    }
    const { members, reach } = await this.selectInvitationMembers();
    if (members.length === 0) {
      throw new Error(`${caller}: neither this machine nor any other machine of the party has an address a device could dial`);
    }
    return { service, ownerKeys, uses: checkedUses, members, reach };
  }

  /**
   * Every cadre invitation this node holds — minted here or replicated in — with its
   * standing ({@link CadreInviteStatus}: live, withdrawn, redemptions recorded).
   */
  async listCadreInvitations(): Promise<CadreInviteStatus[]> {
    if (!this.controlDatabase) {
      throw new Error('CadreNode must be started before listing cadre invitations');
    }
    return await this.controlDatabase.listCadreInviteStatuses();
  }

  /**
   * Withdraw a cadre invitation: an owner-signed `Revocation` tombstone over its row, which
   * stays as the proof of membership for every device it admitted. No further redemption
   * succeeds anywhere the tombstone reaches, and a member holding it refuses the bundle's
   * copy of the row. A withdrawal committed while alone is re-issued on cohort growth like
   * any other tombstone.
   *
   * @returns `true` when this call filed the tombstone, `false` when the row is not held
   *   here or was already withdrawn.
   */
  async withdrawCadreInvitation(key: string): Promise<boolean> {
    if (!this.seedBootstrapService) {
      throw new Error('Seed bootstrap service not initialized. Call initializeSeedBootstrap() first.');
    }
    return await this.seedBootstrapService.withdrawCadreInvite(key);
  }

  /**
   * Join the cadre an invitation names by redeeming it at one of the member machines it
   * lists, the owner that minted it offline or not. Needs a started node with a stable
   * identity (`keyStore` or `privateKey`): the redemption is signed with the key behind
   * this node's peer id, and the member checks that the two match.
   *
   * Steps: refuse an invitation for another party; pin its `ownerKeys` into the node-local
   * anchor (`'invite'` provenance — the pin sticks even if the redemption then fails, as it
   * does for a seed invite, so a later attempt or seed from the same owner is anchored);
   * sign the request, which carries this node's own signed address record; dial the listed
   * members in order (`redeemAtMembers`); on acceptance verify the reply against the pinned
   * keys, merge its dial hints into the peer store, retain the answering member as a
   * cold-start dial target and start a cohort reconcile pass. This node then syncs the control
   * database over the connection it already holds, the same unified behaviour as after a seed.
   * The member writes the record on this node's `CadrePeer` row when its signature verifies, so
   * the row resolves to this node's addresses from its admission.
   *
   * A device that is already a member (a restart with the invitation still configured) is
   * answered as accepted by the member's idempotent redemption, with no second usage row.
   *
   * One pass over the listed members by default. With `options.waitForMember` the call keeps
   * making passes while every answer is retryable — for a device redeeming while no
   * always-on member is up — until a member accepts, one refuses finally, the invitation
   * expires (thrown as the `invite-spent` refusal) or `options.signal` aborts
   * (`redeemInPasses`). The request is signed once, before the first pass, and every pass
   * sends it: its `usageStampId` keys the usage row, so a member that admitted this node on a
   * pass whose reply was lost answers the next as already a member. `options.onProgress`
   * reports each pass and pause.
   *
   * The invitation admits this node as a machine and nothing else: ownership is an owner
   * grant ({@link redeemOwnerGrant}, {@link joinWithOwnerGrant}). A key of this node's that is
   * already an owner here is wired afterwards with {@link wireOwnKeyIfOwner}(signer).
   *
   * Limit: the reply check ({@link verifyRedeemReply}) does not authenticate the member. A
   * forged bundle, or a legitimate one whose addresses were swapped, dials a machine that
   * can echo the owner-signed row it was just sent; that is what pasting an attacker's
   * invitation means. What protects this node afterwards is its anchor: every row it then
   * syncs is judged against the pinned owner keys, so a machine that is not a member of the
   * cadre the invitation names can admit nobody this node will trust.
   *
   * @throws `CadreInviteRejectedError` on a final refusal, `CadreInviteReplyInvalidError` on
   *   an acceptance that fails the reply check, `CadreInviteUnreachableError` when every
   *   listed address was tried without an acceptance (one pass only), the signal's reason on
   *   an abort, and a plain `Error` for the preconditions above.
   */
  async redeemCadreInvitation(invitation: CadreInvitation, options: RedeemCadreInvitationOptions = {}): Promise<RedeemCadreInvitationResult> {
    const controlNode = this.controlNode;
    if (!controlNode || !this.controlDatabase || !this._running) {
      throw new Error('CadreNode must be started before redeeming a cadre invitation');
    }
    if (invitation.partyId !== this.config.controlNetwork.partyId) {
      throw new Error(`Cadre invitation is for party ${invitation.partyId}; this node serves ${this.config.controlNetwork.partyId}`);
    }
    const signer = this.getSelfSigningKey();
    if (!signer) {
      throw new Error('redeemCadreInvitation: this node runs on an ephemeral identity; configure `keyStore` or `privateKey` so its key can sign the redemption');
    }
    await this.trustOwnerKeys(invitation.ownerKeys, 'invite');
    const pinned = new Set(invitation.ownerKeys);
    const selfPeerId = controlNode.peerId.toString();
    // The addresses a publish would carry, sanitized before signing: the member stores the
    // signature only over the exact list it stores.
    const record = this.signSelfRecord(selfPeerId, signer, sanitizeAddrs(await this.collectSelfAddrs()), null);
    const request = signRedeemRequest(
      invitation,
      { peerKey: signer.publicKeyB64, peerPrivateKey: signer.privateKeyB64 },
      generateStampId(selfPeerId),
      record
    );
    // Before dialing, not on acceptance: the member's commit can reach this node before its
    // reply does, and a reconcile pass that reads the row first must find it current. A record
    // no member wrote matches no row, so a failed redemption leaves nothing to undo.
    this.lastSignedSelfRecord = record;
    const { reply, memberPeerId, memberAddr } = await redeemInPasses(controlNode, {
      invitation,
      request,
      isTrustedIssuer: (ownerKey) => pinned.has(ownerKey),
      linkRoundTripMs: this.config.network?.linkRoundTripMs,
      waitForMember: options.waitForMember ?? false,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    });
    log('Cadre invitation %s redeemed at %s', invitation.invite.key, memberAddr);

    await mergeSeedPeers(controlNode, reply.peers.filter((peer) => peer.peerId !== selfPeerId));
    if (memberPeerId !== null) {
      // Every address the bundle gave the answering member, so a restart has the same choices.
      const memberAddrs = this.parseMultiaddrs(invitation.members)
        .filter((addr) => trailingPeerId(addr) === memberPeerId)
        .map((addr) => addr.toString());
      this.retainDialTarget(memberPeerId, memberAddrs, 'redeemCadreInvitation');
    }
    // No gate refresh here: the rows about to replicate in are judged against the pins above
    // when they land, by the gate watch's refresh and the head refresh of this pass.
    void this.reconcileControlCohort().catch((error) =>
      log('redeemCadreInvitation: the post-redemption reconcile pass failed: %o', error));
    return { peerId: memberPeerId, redeemedAt: new Date().toISOString() };
  }

  /**
   * If `signer`'s key is a live `OwnerKey` here, wire it ({@link useOwnerSigner}) and return
   * true; otherwise change nothing and return false. For a machine that joined someone else's
   * cadre: after an owner grant seated its key, and on every later start.
   *
   * Without `signer` the candidate is the signer already wired, so the call answers whether
   * that key is still a live owner; with nothing wired it is false. The node's identity key is
   * never a candidate: a machine's network identity is never an owner key.
   *
   * Unlike `ensureOwnerKey` it never inserts an `OwnerKey` row, so a machine that joined a
   * cadre can never genesis-insert itself into it, and a non-owner never anchors its own key.
   * An owner whose key is already wired (an earlier call) is answered true with nothing redone.
   *
   * NOTE: a node running the listener-only seed service ({@link enableSeedListener}) cannot be
   * wired this way: libp2p takes one seed handler, and {@link useOwnerSigner} would register a
   * second. Nothing that joins by invitation enables the listener today; if one does, replace
   * the listener here rather than beside it.
   *
   * @throws when the node is not started, or when `signer` names a different key from the
   *   signer already wired (one signer per node).
   */
  async wireOwnKeyIfOwner(signer?: OwnerSigner): Promise<boolean> {
    if (!this.controlDatabase || !this._running) {
      throw new Error('CadreNode must be started before wiring its owner key');
    }
    const wired = this.getOwnerSigner();
    const candidate = signer ?? wired;
    if (!candidate || !(await this.controlDatabase.getOwnerKeys()).has(candidate.publicKey)) {
      log('wireOwnKeyIfOwner: the candidate owner key is not an owner here; not wiring it');
      return false;
    }
    if (wired === null) {
      await this.useOwnerSigner(candidate);
    } else if (wired.publicKey !== candidate.publicKey) {
      throw new Error(`wireOwnKeyIfOwner: this node already has the owner key ${wired.publicKey} wired; one owner signer per node`);
    }
    return true;
  }

  // ============================================================================
  // Owner Grant API (redeemable through any member, `/sereus/owner-grant/1.0.0`)
  // ============================================================================

  /**
   * Mint an owner-signed owner grant: whoever holds the returned bundle can seat an owner key of
   * their own through ANY member machine of this party ({@link redeemOwnerGrant}), or join the
   * party as a machine and an owner at once ({@link joinWithOwnerGrant}), the owner that minted
   * it offline or not. Requires the owner key ({@link useOwnerSigner}); one owner approval.
   *
   * The grant is an ed25519 keypair: the public half is the `OwnerGrant` row's key, the private
   * half rides in the bundle as the proof of possession. It admits no machine and names no peer
   * id. Whoever holds the bundle can become an owner, so it defaults to a 15-minute lifetime
   * ({@link OWNER_GRANT_DEFAULT_TTL_MS}) and one use; `expiresInMs: null` mints a BACKUP grant
   * with no expiry, which must be asked for explicitly and kept as carefully as an owner key.
   * The label is the issuer's choice and goes on every key the grant seats ({@link addOwner}'s
   * rule: trimmed, at most 64 characters, blank meaning none). The bundle carries the signed
   * row, this node's anchored owner keys and at most six member addresses, chosen as
   * {@link createCadreInvitation} chooses them and for the same reasons; `reach` says where a
   * holder could redeem it once this machine is gone. A backup's addresses are those at mint
   * time, so it can go stale if every member's address changes.
   *
   * @throws when no owner key is wired, the anchor is empty, `uses` is not a positive integer,
   *   the label is over 64 characters, or neither this machine nor any other member has an address.
   */
  async createOwnerGrant(options: CreateOwnerGrantOptions = {}): Promise<CreateOwnerGrantResult> {
    const { service, ownerKeys, uses, members, reach } = await this.issuedBundleParts('createOwnerGrant', options.uses);
    const expiresInMs = options.expiresInMs === undefined ? OWNER_GRANT_DEFAULT_TTL_MS : options.expiresInMs;
    const grantPrivateKey = generatePrivateKey('ed25519', 'base64url') as string;
    const row = await service.insertOwnerGrant({
      key: ed25519PublicKeyFromPrivate(grantPrivateKey),
      label: options.label,
      expiresAtMs: expiresInMs === null ? null : Date.now() + expiresInMs,
      totalUses: uses,
    });
    const grant: OwnerGrantBundle = {
      v: 1,
      partyId: this.config.controlNetwork.partyId,
      grantPrivateKey,
      grant: row,
      ownerKeys,
      members,
    };
    log('Owner grant minted: %s (label=%s expires=%s uses=%d, %d member address(es), reach=%s)',
      row.key, row.label ?? 'none', row.expiresAt ?? 'never', uses, members.length, reach);
    return { grant, encoded: encodeOwnerGrant(grant), reach };
  }

  /**
   * Every owner grant this node holds — minted here or replicated in — with its standing
   * ({@link OwnerGrantStatus}: live, withdrawn, redemptions recorded).
   */
  async listOwnerGrants(): Promise<OwnerGrantStatus[]> {
    if (!this.controlDatabase) {
      throw new Error('CadreNode must be started before listing owner grants');
    }
    return await this.controlDatabase.listOwnerGrantStatuses();
  }

  /**
   * Withdraw an owner grant: an owner-signed `Revocation` tombstone over its row, which stays as
   * the proof behind every key it seated; those keys stay owners (removing one is
   * {@link removeOwner}). No further redemption succeeds anywhere the tombstone reaches, and a
   * member holding it refuses the bundle's copy of the row. A withdrawal committed while alone is
   * re-issued on cohort growth like any other tombstone.
   *
   * @returns `true` when this call filed the tombstone, `false` when the row is not held here or
   *   was already withdrawn.
   */
  async withdrawOwnerGrant(key: string): Promise<boolean> {
    if (!this.seedBootstrapService) {
      throw new Error('Seed bootstrap service not initialized. Call initializeSeedBootstrap() first.');
    }
    return await this.seedBootstrapService.withdrawOwnerGrant(key);
  }

  /**
   * Become an owner of this node's party with an owner grant: seat `signer`'s key as an
   * `OwnerKey` row by consent, with no owner online. `signer` holds the key to seat; its one
   * `approve` names the party and says the key becomes an owner of it, and signs the `'consent'`
   * digest. The grant's `'redeem'` signature is made with the bundle's private key in memory.
   * A bundle for another party is refused before anything is pinned, dialed or written.
   *
   * Two paths, chosen by whether this node is a live member of the party ({@link isLiveMemberSelf})
   * or an enrolled owner of it ({@link isOwner}):
   *
   * - **Local**, on a member machine: the grant row is seated from the bundle when absent (its
   *   own transaction) and the redemption written in this node's own control database
   *   (`ControlDatabase.redeemOwnerGrant`), replicating like any other write. Refused `alone`
   *   under {@link addOwner}'s rule, before the approval: an `OwnerKey` row has no re-issue
   *   path, so one committed with no control connection while the party has other members would
   *   stay here; connect, then try again. A grant that is not live here (withdrawn, expired,
   *   spent, its issuer no longer an owner) is refused before the approval too, unless the key
   *   is already an owner. The bundle's `ownerKeys` are NOT pinned: this node judges the issuer
   *   by its own `OwnerKey` table, and its anchor must not be widened by pasted text.
   * - **Protocol**, otherwise (a device with no machine in the cadre; a node started in the
   *   party on an empty store): the bundle's `ownerKeys` are pinned into the node-local anchor
   *   (`'invite'` provenance, the pin a credential the owner handed out carries, as
   *   {@link redeemCadreInvitation} pins), then the members the bundle names are dialed over
   *   `/sereus/owner-grant/1.0.0` (`redeemOwnerGrantInPasses`), one signed request for every
   *   address and every pass as {@link redeemCadreInvitation} dials, so a retry after a lost
   *   reply is answered `alreadyOwner`. The member that accepts pushes its control store here
   *   and writes the row with this node counted in its write cohort, so a member alone with
   *   this node still commits. `options` are the invitation's (`waitForMember`, `signal`,
   *   `onProgress`).
   *
   * Neither path wires the signer: call {@link wireOwnKeyIfOwner}(signer) afterwards — at once
   * on the local path, and on the protocol path once the row has synced here. A key that is
   * already a live owner is answered `alreadyOwner` with no use spent, on both paths. To join
   * the party as a machine too, use {@link joinWithOwnerGrant}.
   *
   * @throws a plain `Error` for a node not started or a bundle naming another party;
   *   {@link OwnerKeyAddRefusedError} `alone` on the local path, `OwnerGrantIssuerUnknownError`
   *   when the issuer is not an owner here, `OwnerGrantRejectedError` `grant-spent` for a
   *   grant no longer live here, and `OwnerGrantRejectedError` `conflict` (retryable) when the
   *   cadre holds the grant row and this node has not synced it yet; on the protocol path
   *   `OwnerGrantRejectedError` on a final refusal, `OwnerGrantReplyInvalidError` on an
   *   acceptance that fails the reply check,
   *   `OwnerGrantUnreachableError` when every address was tried (one pass only), and the
   *   signal's reason on an abort.
   */
  async redeemOwnerGrant(bundle: OwnerGrantBundle, signer: OwnerSigner, options: RedeemOwnerGrantOptions = {}): Promise<RedeemOwnerGrantResult> {
    const { controlDatabase } = this.requireStartedForGrant(bundle, 'redeeming an owner grant');
    // An enrolled owner machine is a party machine whether or not its own row is published yet
    // (its first self-record lands a second after start, or once it reaches a sibling in a party
    // with other members), so it writes locally too.
    if (await this.isLiveMemberSelf() || await this.isOwner()) {
      return await this.redeemOwnerGrantLocally(controlDatabase, bundle, signer);
    }
    await this.trustOwnerKeys(bundle.ownerKeys, 'invite');
    const request = await signer.approve(ownerGrantApproval(bundle), (sign) => this.signOwnerGrantRequest(bundle, signer, sign));
    const { reply, memberPeerId } = await this.redeemOwnerGrantAtMembers(bundle, request, options);
    return { ownerKey: signer.publicKey, alreadyOwner: reply.alreadyOwner, memberPeerId };
  }

  /**
   * {@link redeemOwnerGrant}'s local path: the alone refusal, the seat (only when this node holds
   * no grant row), the liveness refusal, then one approval around the consent signature and the
   * write. Every refusal comes before the approval, so a prompting signer never asks for a
   * redemption this node would refuse. The held row is read once and carried into the liveness
   * check and the write, as the member handler carries it (`MemberRedemptionHandler`).
   */
  private async redeemOwnerGrantLocally(controlDatabase: ControlDatabase, bundle: OwnerGrantBundle, signer: OwnerSigner): Promise<RedeemOwnerGrantResult> {
    if (await this.controlWriteCouldFork()) {
      throw new OwnerKeyAddRefusedError(signer.publicKey, 'alone');
    }
    const held = await controlDatabase.queryOwnerGrant(bundle.grant.key);
    if (held === null) {
      await refusingUnsyncedGrant(() => controlDatabase.seatOwnerGrant(bundle.grant));
    }
    // The write answers a key that is already an owner without reading the grant, so only a
    // key that is not one needs the grant live (the same permissive pre-check the handler's
    // admission uses; the write enforces every condition).
    if (!(await controlDatabase.getOwnerKeys()).has(signer.publicKey) && !await controlDatabase.isOwnerGrantLive(bundle.grant, held)) {
      throw new OwnerGrantRejectedError('grant-spent', 'The grant is expired, withdrawn, exhausted, or its issuer is no longer an owner');
    }
    const { alreadyOwner } = await signer.approve(ownerGrantApproval(bundle), async (sign) => {
      const request = await this.signOwnerGrantRequest(bundle, signer, sign);
      return await refusingUnsyncedGrant(() => controlDatabase.redeemOwnerGrant({
        grantKey: bundle.grant.key,
        ...(held ? { held } : {}),
        seatedKey: signer.publicKey,
        usageStampId: request.usageStampId,
        grantSig: request.grantSig,
        ownerSig: request.ownerSig,
      }));
    });
    // NOTE: the refusal is checked before the approval, and a connection can drop while the user
    // approves; a redemption that still commits alone is logged, as an add's is.
    if (!alreadyOwner && this.committedAlone()) {
      log('redeemOwnerGrant(%s) committed while ALONE (the last control connection dropped during the approval): ' +
        'the new owner row is local-only and is not re-issued on cohort growth.', signer.publicKey);
    }
    log('Owner grant %s redeemed locally for %s (alreadyOwner=%s)', bundle.grant.key, signer.publicKey, alreadyOwner);
    return { ownerKey: signer.publicKey, alreadyOwner, memberPeerId: null };
  }

  /**
   * {@link redeemOwnerGrant}'s protocol path, given the signed request: dial the bundle's members
   * in passes, then refresh the membership gate, since the rows the member pushed and wrote are
   * judged against the pins and the anchor derives this node's key from them once its row is here.
   */
  private async redeemOwnerGrantAtMembers(bundle: OwnerGrantBundle, request: OwnerGrantRedeemRequest, options: RedeemOwnerGrantOptions): Promise<OwnerGrantRedemption> {
    const pinned = new Set(bundle.ownerKeys);
    const redemption = await redeemOwnerGrantInPasses(this.controlNode!, {
      bundle,
      request,
      isTrustedIssuer: (ownerKey) => pinned.has(ownerKey),
      linkRoundTripMs: this.config.network?.linkRoundTripMs,
      waitForMember: options.waitForMember ?? false,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    });
    log('Owner grant %s redeemed at %s for %s (alreadyOwner=%s)', bundle.grant.key, redemption.memberAddr, request.ownerKey, redemption.reply.alreadyOwner);
    await this.refreshMembershipGate('owner-grant-redeemed');
    return redemption;
  }

  /** The signed request for `bundle` seating `signer`'s key, under an open approval's `sign`; the nonce is minted here, by the holder. */
  private signOwnerGrantRequest(bundle: OwnerGrantBundle, signer: OwnerSigner, sign: OwnerSign): Promise<OwnerGrantRedeemRequest> {
    return signOwnerGrantRequest(bundle, signer.publicKey, sign, generateStampId(this.controlNode!.peerId.toString()));
  }

  /**
   * Join this node's party as a machine AND an owner with one owner grant, for a node started in
   * the grant's party that is not a member: a fresh install recovering with a backup grant, an
   * app joining as an owner. Needs a started node with a stable identity, as
   * {@link redeemCadreInvitation} does, and a bundle for this party.
   *
   * Steps, the two signatures made under ONE approval of `signer` before any dial, so a
   * prompting signer asks once and its prompt does not span the network:
   *
   * 1. {@link redeemOwnerGrant}'s protocol path: the member that accepts seats `signer`'s key.
   * 2. A **self-invitation**: a `CadreInvite` row targeted at this node's peer id, one use, a
   *    short expiry ({@link SELF_INVITATION_TTL_MS}), signed by `signer`
   *    (`ControlDatabase.signCadreInvite`; never inserted here, since this store holds no
   *    `OwnerKey` row for the issuer yet). Its bundle carries the grant's owner keys plus the
   *    new key (the device's reply check wants the row's issuer among the pins) and the grant's
   *    members with the member that accepted the grant first, since that member holds the new
   *    key as a live owner and seats the row from the bundle; one the row has not reached yet
   *    answers `issuer-unknown`, which is retryable.
   * 3. {@link redeemCadreInvitation} with it: the member admits this node.
   * 4. {@link wireOwnKeyIfOwner}(signer) once the `OwnerKey` row has synced here, asked every
   *    {@link OWNER_ROW_SYNC_RECHECK_MS} up to {@link OWNER_ROW_SYNC_TIMEOUT_MS}; the result's
   *    `ownerWired` says whether it did in time, and a later call wires it otherwise.
   *
   * @throws as {@link redeemOwnerGrant} (protocol path) and {@link redeemCadreInvitation} throw,
   *   and a plain `Error` for an ephemeral identity.
   */
  async joinWithOwnerGrant(bundle: OwnerGrantBundle, signer: OwnerSigner, options: RedeemOwnerGrantOptions = {}): Promise<JoinWithOwnerGrantResult> {
    const { controlNode, controlDatabase } = this.requireStartedForGrant(bundle, 'joining with an owner grant');
    if (!this.getSelfSigningKey()) {
      throw new Error('joinWithOwnerGrant: this node runs on an ephemeral identity; configure `keyStore` or `privateKey` so its key can sign the admission');
    }
    await this.trustOwnerKeys(bundle.ownerKeys, 'invite');
    const invitePrivateKey = generatePrivateKey('ed25519', 'base64url') as string;
    const { request, selfInvite } = await signer.approve(ownerGrantApproval(bundle, 'join'), async (sign) => ({
      request: await this.signOwnerGrantRequest(bundle, signer, sign),
      selfInvite: await controlDatabase.signCadreInvite({
        key: ed25519PublicKeyFromPrivate(invitePrivateKey),
        peerId: controlNode.peerId.toString(),
        expiresAtMs: Date.now() + SELF_INVITATION_TTL_MS,
        totalUses: 1,
      }, signer.publicKey, sign),
    }));
    const granted = await this.redeemOwnerGrantAtMembers(bundle, request, options);
    const selfInvitation: CadreInvitation = {
      v: 1,
      partyId: bundle.partyId,
      invitePrivateKey,
      invite: selfInvite,
      ownerKeys: [...bundle.ownerKeys, signer.publicKey],
      members: addressesOfFirst(bundle.members, granted.memberPeerId),
    };
    const joined = await this.redeemCadreInvitation(selfInvitation, options);
    const ownerWired = await this.wireOwnKeyOnceSynced(signer);
    log('Joined with owner grant %s: member via %s, owner key %s (wired=%s)', bundle.grant.key, joined.peerId ?? 'unnamed member', signer.publicKey, ownerWired);
    return { peerId: joined.peerId, redeemedAt: joined.redeemedAt, ownerKey: signer.publicKey, alreadyOwner: granted.reply.alreadyOwner, ownerWired };
  }

  /**
   * {@link wireOwnKeyIfOwner}(signer) once `signer`'s `OwnerKey` row has reached this node, asked
   * again every {@link OWNER_ROW_SYNC_RECHECK_MS} until it has, the node stops, or
   * {@link OWNER_ROW_SYNC_TIMEOUT_MS} passes: false then, and a later call wires it. Usually
   * immediate: the member pushed its whole store, the row included, before the admission write.
   */
  private async wireOwnKeyOnceSynced(signer: OwnerSigner): Promise<boolean> {
    const deadline = Date.now() + OWNER_ROW_SYNC_TIMEOUT_MS;
    while (!(await this.wireOwnKeyIfOwner(signer))) {
      if (!this._running || Date.now() >= deadline) {
        log('wireOwnKeyOnceSynced: the OwnerKey row for %s has not reached this node yet; not wired', signer.publicKey);
        return false;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, OWNER_ROW_SYNC_RECHECK_MS));
    }
    return true;
  }

  /**
   * The started node's handles for a grant call, the bundle's party checked first: a grant for
   * another party is refused before any pin, dial or write.
   */
  private requireStartedForGrant(bundle: OwnerGrantBundle, action: string): { controlNode: Libp2p; controlDatabase: ControlDatabase } {
    if (!this.controlNode || !this.controlDatabase || !this._running) {
      throw new Error(`CadreNode must be started before ${action}`);
    }
    if (bundle.partyId !== this.config.controlNetwork.partyId) {
      throw new Error(`Owner grant is for party ${bundle.partyId}; this node serves ${this.config.controlNetwork.partyId}`);
    }
    return { controlNode: this.controlNode, controlDatabase: this.controlDatabase };
  }

  /**
   * Is this node a live member of its party: its own `CadrePeer` row is held here and passes the
   * membership predicate ({@link hasAnchoredProof}, judged as {@link listAuthorizedMembers}
   * judges every other row; that listing leaves this node out)? What decides
   * {@link redeemOwnerGrant}'s path. A machine's own row is written by its enrollment (or its
   * first self-record, for an owner's machine), so a node on an empty store, or one holding only
   * a store a member pushed it, is not one.
   */
  private async isLiveMemberSelf(): Promise<boolean> {
    const controlDatabase = this.controlDatabase;
    const self = this.controlNode?.peerId.toString();
    if (!controlDatabase || self === undefined) {
      return false;
    }
    const own = (await controlDatabase.queryCadrePeers()).find((row) => row.peerId === self);
    return own !== undefined && this.hasAnchoredProof(own, await this.chainFor([own], this.invitationChainSource(controlDatabase, true)));
  }

  // ============================================================================
  // Strand Solicitation API (native cadre-core formation transport)
  // ============================================================================

  /**
   * Replace this node's strand solicitation service — the formation responder every node
   * installs at {@link start}, and the initiator side of {@link formStrand}. Optional: call it
   * only to customize the responder (an approver, a provisioner, formation deadlines). The
   * new service's handler replaces the previous one's on the control node, and invitations
   * the previous service minted stay outstanding.
   *
   * Without `options.formationUsageRecorder`, tokens are checked against this party's
   * replicated `FormationInvite`/`FormationUsage` rows ({@link ControlFormationUsageRecorder}).
   * A responder that accepts every token is reachable only by constructing
   * {@link StrandSolicitationService} directly.
   *
   * @param options - Configuration for the solicitation service
   */
  async initializeStrandSolicitation(options?: StrandSolicitationServiceOptions): Promise<void> {
    const controlNode = this.controlNode;
    const controlDatabase = this.controlDatabase;
    if (!controlNode || !controlDatabase) {
      throw new Error('CadreNode must be started before initializing strand solicitation');
    }

    const service = new StrandSolicitationService({
      ...options,
      formationUsageRecorder: options?.formationUsageRecorder ?? new ControlFormationUsageRecorder(controlDatabase),
      partyId: this.config.controlNetwork.partyId,
      // Read per formation: the responder is installed during start, before a relay
      // reservation gives a relay-only node any address, and addresses change after.
      cadrePeerAddrs: () => this.getMultiaddrs(),
      // Every formation deadline derives from this node's declared link, like every other
      // dial budget here; a caller's own declaration on the formation config still wins.
      formationConfig: {
        linkRoundTripMs: this.config.network?.linkRoundTripMs,
        ...options?.formationConfig
      },
      // Overrides any caller-supplied hook, exactly like partyId/cadrePeerAddrs: only
      // this node can say which strand-network addresses it is actually listening on,
      // and a wrong answer here seeds a joiner's mesh with addresses that reach nobody.
      resolveStrandAddrs: (strandId: string, audience: StrandAddrAudience) => this.getStrandMultiaddrs(strandId, audience),
      // Overridden on the same grounds, and reused across responder swaps so one node holds
      // one subscription on its control store's change feed ({@link armFormationHold}).
      holdForRecordArrival: (request) => this.holdRedemptionForRecords(request),
      // Overridden on the same grounds: only this node holds the running strand
      // instance's database and this party's `StrandPartyKey` identity, and a wrong
      // issuer here would admit joiners under someone else's authority.
      issueMembershipInvite: (host, signal) => this.issueStrandMembershipInvite(host, signal)
    });

    const previous = this.strandSolicitationService;
    if (previous) {
      service.adoptMintedInvitations(previous);
    }
    // Set before the swap is awaited, so a concurrent createOpenInvitation / formStrand
    // uses this service instead of building another.
    this.strandSolicitationService = service;
    const swap = this.solicitationSwaps.then(() => this.swapFormationResponder(service, controlNode));
    // The queue only orders swaps; a failed one rejects this call's own await below.
    this.solicitationSwaps = swap.catch(() => undefined);
    await swap;
    log('Strand solicitation service initialized');
  }

  /**
   * Answer formation from start. Log-and-continue: a node that cannot is still useful, and
   * {@link createOpenInvitation} / {@link formStrand} install the responder when it is missing.
   */
  private async installDefaultFormationResponder(): Promise<void> {
    try {
      await this.initializeStrandSolicitation();
    } catch (error) {
      log('Formation responder not installed at start; createOpenInvitation/formStrand will retry: %o', error);
    }
  }

  /**
   * Move the control node's formation handler from the registered service to `service`.
   * Queued by {@link initializeStrandSolicitation} so swaps run one at a time: libp2p allows
   * one handler per protocol id, and two overlapping swaps would each find the other's
   * handler in the way. A failed swap registers the previous service again, points
   * {@link strandSolicitationService} back at it unless a later call has replaced it, and
   * rethrows.
   *
   * NOTE: same stray-handler caveat as {@link installSeedBootstrapService} — a failed
   * peer-store merge leaves the formation handler registered, so the restore below (and a
   * retry) rejects as a duplicate.
   */
  private async swapFormationResponder(service: StrandSolicitationService, controlNode: Libp2p): Promise<void> {
    const previous = this.registeredSolicitation;
    try {
      await previous?.unregisterResponder(controlNode);
      await service.registerResponder(controlNode);
      this.registeredSolicitation = service;
    } catch (error) {
      if (this.strandSolicitationService === service) this.strandSolicitationService = previous;
      await previous?.registerResponder(controlNode).catch((restoreError: unknown) =>
        log('Re-registering the previous formation responder failed; none answers until the next initializeStrandSolicitation: %o', restoreError));
      throw error;
    }
  }

  /**
   * Get the strand solicitation service (for advanced use). Non-null on a started node unless
   * the install at {@link start} failed.
   */
  getStrandSolicitationService(): StrandSolicitationService | null {
    return this.strandSolicitationService;
  }

  /**
   * Create an open invitation for others to form strands with this party.
   *
   * The invitation's bootstrap list names this machine and a few of the party's other
   * machines, the most reliably reachable first (`selectOpenInvitationBootstrap`), so a joiner
   * can still form while this one is offline. An always-on machine runs every strand its party
   * takes part in, so it can answer the formation in this one's place.
   *
   * @param sAppId - The sApp to use for formed strands
   * @param expirationMs - How long the invitation is valid (ms from now)
   * @returns The open invitation to share out-of-band
   * @throws when neither this machine nor any other machine of the party has an address
   */
  async createOpenInvitation(
    sAppId: string,
    expirationMs: number = 24 * 60 * 60 * 1000 // 24 hours default
  ): Promise<OpenInvitation> {
    if (!this.strandSolicitationService) {
      // Only when the install at start failed.
      await this.initializeStrandSolicitation();
    }

    const bootstrap = selectOpenInvitationBootstrap(this.invitationSelf(this.getMultiaddrs()), await this.resolveInvitationSiblings());
    if (bootstrap.length === 0) {
      throw new Error('No multiaddrs available for invitation');
    }

    const invitation = await this.strandSolicitationService!.createOpenInvitation(
      sAppId,
      expirationMs,
      bootstrap
    );
    this.invitationActions?.names(invitation);
    return invitation;
  }

  /** This machine as an invitation's selection places it: `addrs` and its own class. */
  private invitationSelf(addrs: readonly string[]): InvitationSelf {
    return { addrs, alwaysOn: this.roles.alwaysOn };
  }

  /**
   * The party's other machines an invitation may name — an open strand invitation
   * ({@link createOpenInvitation}) or a cadre invitation ({@link createCadreInvitation}) —
   * with the evidence that ranks them. The source is each authorized member's signed
   * `CadrePeer` record ({@link resolvePeerRecord}), so a machine whose record is missing, stale
   * or untrusted is left out. Its always-on declaration comes from that record; reachability
   * (`invitationReachability`) and tenure come from this node's own connections and FRET table,
   * read once every record has resolved.
   *
   * Best-effort: a failed read leaves the invitation naming this machine alone, which is what
   * it named before siblings were added.
   */
  private async resolveInvitationSiblings(): Promise<InvitationSibling[]> {
    const controlNode = this.controlNode;
    if (!controlNode || !this.controlDatabase) {
      return [];
    }
    try {
      const resolved: Array<{ peerId: string; updatedAt: number; addrs: string[]; alwaysOn: boolean }> = [];
      for (const { peerId } of await this.listAuthorizedMembers()) {
        const record = await this.resolvePeerRecord(peerId, {});
        if (record && record.addrs.length > 0) {
          resolved.push({ peerId, updatedAt: record.updatedAt, addrs: record.addrs.map(String), alwaysOn: record.alwaysOn });
        }
      }
      const connections = controlNode.getConnections();
      return resolved.map((sibling) => ({
        ...sibling,
        reachability: invitationReachability(connections.filter((c) => c.remotePeer.toString() === sibling.peerId)),
        tenureMs: fretPeerTenureMs(controlNode, sibling.peerId),
      }));
    } catch (error) {
      log('resolveInvitationSiblings: resolving the other machines failed; the invitation names only this one: %o', error);
      return [];
    }
  }

  /**
   * Form a strand with a responder via an open invitation: one attempt, from this machine, with
   * nothing recorded party-wide. {@link requestJoin} is the path that keeps trying.
   *
   * @param invitation - The open invitation received out-of-band
   * @param disclosure - Identity/context information to share with the responder
   * @returns The member key and strand info if successful
   * @throws `FormationRejectedError` or `FormationUnreachableError` when the formation fails, and
   *   `FormationPostApprovalError` when it was approved and a step on this machine then failed
   */
  async formStrand(
    invitation: OpenInvitation,
    disclosure: StrandFormationDisclosure = {}
  ): Promise<FormStrandResult> {
    if (!this.controlNode) {
      throw new Error('CadreNode must be started before forming strands');
    }

    if (!this.strandSolicitationService) {
      await this.initializeStrandSolicitation();
    }

    const result = await this.strandSolicitationService!.formStrand(
      invitation,
      disclosure,
      this.controlNode
    );
    await this.recordFormationStrandAddrs(result.strandId, result.strandAddrs, 'formStrand');
    // A closed host strand's approval carries the joiner's own membership invitation —
    // persist this party's identity key and stage the invitation for bring-up to redeem.
    // Runs AFTER the addr recording so a persistence failure (which throws — see the
    // method) still leaves the cross-party seed in place for a manual recovery.
    if (result.membershipInvite) {
      await this.adoptFormationMembershipInvite(result.strandId, result.membershipInvite);
    }
    await this.rememberFormedStrand(result);
    return result;
  }

  /**
   * Ask to join through `invitation` and have the party keep trying until the join works, the
   * invitation is used up or expires, or the request is dismissed: across restarts, and from
   * any owner machine of the party (`docs/strands/formation.md` → "Joining while the inviter is
   * offline"). Records a party-wide `JoinRequest` row, runs one attempt on this machine at
   * once, and returns the status after it: `'joined'` when the inviter answered yes, `'waiting'`
   * when it was unreachable or not ready, `'failed'` when it refused for good.
   *
   * Asking again for an invitation whose request is still pending adopts that request as it
   * is; asking again after it finished starts a fresh one. Later changes arrive as
   * `pendingJoin:changed`. A joined strand is offered through `strand:discovered` like any
   * {@link formStrand} join. Do not also call {@link formStrand} with the same invitation:
   * nothing coordinates the two, and one of them gets `token-spent`.
   *
   * @throws on a machine that is not an enrolled owner (the row is owner-signed), and on an
   *   invitation already past its expiration
   */
  async requestJoin(invitation: OpenInvitation, disclosure: StrandFormationDisclosure = {}): Promise<PendingJoinStatus> {
    const { database, runner } = this.requirePendingJoins();
    const signer = await this.requireEnrolledOwnerSigner(
      'requestJoin needs an enrolled owner machine of this party, because the party-wide join request is ' +
      'owner-signed. formStrand(invitation, disclosure) joins once from this machine, with no retries.'
    );
    const now = Date.now();
    const expiresAt = invitation.expiration.getTime();
    if (!Number.isFinite(expiresAt)) {
      throw new Error('The invitation carries no valid expiration');
    }
    if (now >= expiresAt) {
      throw new Error(`The invitation expired at ${invitation.expiration.toISOString()}; ask the inviter for a fresh one`);
    }
    const requested = requestedPendingJoin(
      pendingJoinId(invitation.token), this.encodeInvitation(invitation), disclosure, expiresAt, now);
    // The attempt below runs outside the approval: a formation can take a network timeout, and
    // the outcome it records is the retry loop's own write.
    const row = await signer.approve({ partyId: this.partyId, action: `Ask to join a strand of the app ${invitation.sAppId}` },
      (sign) => this.recordJoinRequest(database, requested, signer.publicKey, sign));
    log('requestJoin: pending join %s recorded; attempting now', row.Id);
    return runner.attemptNow(row);
  }

  /**
   * Every join asked for with {@link requestJoin} and not dismissed, pending or finished, as this
   * machine sees it (see `PendingJoinStatus` for which states are machine-local).
   */
  async listPendingJoins(): Promise<PendingJoinStatus[]> {
    const { database, runner } = this.requirePendingJoins();
    return (await database.queryPendingJoins()).map((row) => runner.statusOf(row));
  }

  /**
   * Remove a join request party-wide. On a pending request this cancels it: every owner machine
   * stops at its next read, and an attempt already running does not record its outcome (a join
   * it made stays on that machine, as any {@link formStrand} join does). Owner machines only.
   * Resolves `false` when there was no such request.
   */
  async dismissPendingJoin(id: string): Promise<boolean> {
    const { database, runner } = this.requirePendingJoins();
    const signer = await this.requireEnrolledOwnerSigner(
      'dismissPendingJoin needs an enrolled owner machine of this party: the removal is owner-signed');
    const removed = await signer.approve({ partyId: this.partyId, action: `Dismiss the pending join ${id}` },
      (sign) => database.deletePendingJoin(id, signer.publicKey, sign));
    runner.forgetRow(id);
    return removed;
  }

  private requirePendingJoins(): { database: ControlDatabase; runner: PendingJoinRunner } {
    if (!this._running || !this.controlDatabase || !this.pendingJoinRunner) {
      throw new Error('CadreNode must be started before using pending joins');
    }
    return { database: this.controlDatabase, runner: this.pendingJoinRunner };
  }

  /** This machine's enrolled owner signer ({@link enrolledOwnerSigner}), or a throw carrying `refusal`. */
  private async requireEnrolledOwnerSigner(refusal: string): Promise<OwnerSigner> {
    const signer = await this.enrolledOwnerSigner();
    if (!signer) {
      throw new Error(refusal);
    }
    return signer;
  }

  /**
   * Write a join request, or adopt the party's existing request for the same invitation: a
   * pending one as it is, a finished one rewritten as `requested` (the user asked again).
   */
  private async recordJoinRequest(
    database: ControlDatabase,
    requested: JoinRequestFields,
    ownerKey: string,
    signMessage: OwnerSign
  ): Promise<PendingJoin> {
    let written: PendingJoin;
    try {
      written = await database.insertJoinRequest(requested, ownerKey, signMessage);
    } catch (error) {
      if (!isPendingJoinConflict(error)) {
        throw error;
      }
      const existing = await database.queryPendingJoin(requested.Id);
      if (!existing) {
        throw new Error(
          `A removed join request for this invitation (${requested.Id}) is still held on this machine until its ` +
          'clean-up runs, which needs a connection to the party. Ask again once connected.',
          { cause: error }
        );
      }
      if (existing.outcome === null) {
        return existing;
      }
      written = await database.rewritePendingJoin(existing.StampId, { ...requested, outcome: null }, ownerKey, signMessage);
    }
    this.pendingJoinRunner?.noteWritten(written, 'request');
    return written;
  }

  /** Build and start the pending-join retry loop over this node (see {@link pendingJoinRunner}). */
  private startPendingJoinRunner(): void {
    const database = (): ControlDatabase => {
      if (!this.controlDatabase) {
        throw new Error('CadreNode is stopped: no control database for pending joins');
      }
      return this.controlDatabase;
    };
    // Each write is its own approval: the retry loop runs unattended.
    const ownerWrite = async <T>(action: string, write: (ownerKey: string, sign: OwnerSign) => Promise<T>): Promise<T> => {
      const signer = await this.requireEnrolledOwnerSigner(
        'Cannot record a pending join outcome: this machine is not an enrolled owner of the party');
      return await signer.approve({ partyId: this.partyId, action }, (sign) => write(signer.publicKey, sign));
    };
    this.pendingJoinRunner = new PendingJoinRunner({
      selfId: this.controlNode!.peerId.toString(),
      linkRoundTripMs: this.config.network?.linkRoundTripMs,
      isOwner: () => this.isOwner(),
      readRows: () => database().queryPendingJoins(),
      // What `isOwner` and `queryPendingJoins` read: the owner keys, the joins and their
      // outcomes, and the tombstones both filter by. A dismissal writes its tombstone with the
      // request's delete, but the two can replicate separately.
      watchChanges: (onChange, options) => database().watchTables([
        'CadreControl.JoinRequest',
        'CadreControl.JoinSuccess',
        'CadreControl.JoinFailure',
        'CadreControl.OwnerKey',
        'CadreControl.Revocation',
      ], onChange, options),
      readRow: (id) => database().queryPendingJoin(id),
      attempt: (join) => this.formStrand(this.pendingJoinInvitation(join), parseStoredDisclosure(join)),
      record: (expected, outcome) => ownerWrite(`Record the outcome of the pending join ${expected.Id}`,
        (ownerKey, sign) => database().recordJoinOutcome(expected, outcome, ownerKey, sign)),
      rewrite: (expectedStampId, next) => ownerWrite(`Re-send the pending join ${next.Id} to the cadre`,
        (ownerKey, sign) => database().rewritePendingJoin(expectedStampId, next, ownerKey, sign)),
      remove: (id) => ownerWrite(`Clean up the finished pending join ${id}`,
        (ownerKey, sign) => database().deletePendingJoin(id, ownerKey, sign)),
      isAlone: () => this.committedAlone(),
      deferBackgroundWrites: () => this.controlWriteCouldFork(),
      sAppIdOf: (row) => this.pendingJoinSAppId(row),
      observeRows: (rows) => this.stageMembershipInvitesFromPendingJoins(rows),
      emit: (status) => this.emit('pendingJoin:changed', status),
    });
    this.pendingJoinRunner.start();
  }

  /** The invitation a `JoinRequest` row stores. A failure names the row, never the invitation, which is a bearer credential. */
  private pendingJoinInvitation(join: PendingJoin): OpenInvitation {
    try {
      return this.decodeInvitation(join.Invitation);
    } catch {
      throw new Error(`JoinRequest ${join.Id}: the stored invitation does not decode`);
    }
  }

  private pendingJoinSAppId(join: PendingJoin): string {
    try {
      return this.decodeInvitation(join.Invitation).sAppId;
    } catch {
      log('JoinRequest %s: the stored invitation does not decode; reporting no sApp', join.Id);
      return '';
    }
  }

  /**
   * Stage the membership invitation of each joined request this process has not staged yet, so a
   * closed strand joined on another owner machine is seated by whichever machine launches it
   * first; the party key it admits is the replicated `StrandPartyKey` row the finishing machine
   * seated. A strand that already has an invitation staged keeps it, for the reconciler to
   * settle first.
   */
  private stageMembershipInvitesFromPendingJoins(joins: readonly PendingJoin[]): void {
    for (const { rowId, strandId, invite } of membershipInvitesToStage(joins, this.stagedMembershipInviteKeys, Date.now())) {
      this.stagedMembershipInviteKeys.add(invite.inviteKey);
      if (this.pendingMembershipInvites.has(strandId)) {
        continue;
      }
      this.pendingMembershipInvites.set(strandId, invite);
      log('pending join %s: staged its membership invitation for strand %s', rowId, strandId);
      this.strandManager.notifyMembershipInviteStaged(strandId);
    }
  }

  /**
   * Remember the strand a formation just joined (see {@link joinedStrandStore}), so it
   * is re-offered after a restart even when the app is killed before its `addStrand`, and
   * published party-wide by the next connected owner reconcile pass. A re-join also
   * cancels a party-wide removal a self-revocation queued for the strand.
   * Last in {@link formStrand}, after the membership adoption, so a failure here leaves
   * the party key and staged invitation in place for the re-formation it asks for.
   *
   * Throws on failure, like {@link adoptFormationMembershipInvite}: the formation's
   * token is spent, and a join no store names would vanish at the next restart.
   */
  private async rememberFormedStrand(result: FormStrandResult): Promise<void> {
    // NOTE: accepted tradeoff — the party-wide `JoinedStrand` row is not written here, in
    // formStrand's own approval, but later by an owner machine's connected reconcile pass
    // (`JoinedStrandSession.syncWithParty`). That publish is gated on a control connection so a
    // machine cut off from its own party never commits it alone, and during formStrand the
    // count always includes the connection to the other party's responder, so the gate would
    // always pass here. Non-owner and signer-less machines need this local path regardless.
    // Revisit if the gate can tell a connection to this party's own machines from any other.
    try {
      await this.joinedStrands!.remember({
        Id: result.strandId,
        Type: result.memberPrivateKey ? 'c' : 'o',
        MemberPrivateKey: result.memberPrivateKey ?? null,
        joinedAt: Date.now()
      });
    } catch (error) {
      throw new FormationPostApprovalError(
        result.strandId,
        `Formation for strand ${result.strandId} was approved (its one-time token is spent), but ` +
        'remembering the join in this node\'s joined-strand store failed, so the strand would not ' +
        'come back after a restart. Fix the store (usually the configured keyStore), then redeem a ' +
        'fresh invitation.',
        { cause: error }
      );
    }
  }

  /**
   * Adopt an approved closed-strand formation's membership half on the JOINER:
   *
   * 1. Mint-or-reuse this party's own strand identity — {@link ensureStrandPartyKey}
   *    with no explicit key returns the stored `StrandPartyKey` row when one exists (a
   *    re-formation by an existing member party: lost addresses, an app reinstall with
   *    an intact control DB) and mints + persists a fresh one otherwise. The invitation
   *    will admit THIS key's public half as the `Strand.Member`.
   * 2. Stage the invitation in {@link pendingMembershipInvites} for the strand
   *    bring-up flow (`strand-node-binds-member-peer`) to redeem via `consumeInvite`,
   *    and tell the instance manager, which re-arms an already-finished membership
   *    reconciler so a RE-formation against a launched strand is attempted at once — the
   *    removed-party case, where the loop finished long before the removal. A strand not
   *    launched here yet has no loop to re-arm, and its bring-up finds the entry.
   *
   * Throws — failing the whole {@link formStrand} — when the identity cannot be
   * persisted: a joiner "joined" without a persistable identity could never become a
   * member, and failing loudly beats a silent half-member. The formation itself has
   * already succeeded by then and its one-time token is SPENT, so the error says so:
   * recovery is fixing the underlying cause (no owner signing key / control DB write
   * rejected) and redeeming a FRESH invitation.
   */
  private async adoptFormationMembershipInvite(strandId: string, invite: StrandMembershipInvite): Promise<void> {
    try {
      this.formedPartyKeys.set(strandId, await this.ensureStrandPartyKey(strandId));
    } catch (error) {
      throw new FormationPostApprovalError(
        strandId,
        `Formation for strand ${strandId} was approved (its one-time token is spent), but ` +
        'persisting this party\'s membership identity (StrandPartyKey) failed — the joiner ' +
        'cannot become a member without it. Fix the underlying cause, then redeem a fresh ' +
        'invitation (the delivered one dies with this error).',
        { cause: error }
      );
    }
    this.pendingMembershipInvites.set(strandId, invite);
    this.stagedMembershipInviteKeys.add(invite.inviteKey);
    log('formStrand: staged membership invitation for strand %s (party key persisted)', strandId);
    this.strandManager.notifyMembershipInviteStaged(strandId);
  }

  /**
   * The reconciler's half of the {@link pendingMembershipInvites} seam: drop `settled`
   * (spent, burned, or dead) only while it is still the staged entry. A re-formation
   * replaces the entry between a pass's read and its settle, and the fresh invitation it
   * staged is the one the re-armed loop is about to redeem — deleting it here would lose
   * it silently, the very outcome the re-arm exists to prevent.
   */
  private unstageMembershipInvite(strandId: string, settled: StrandMembershipInvite): void {
    if (this.pendingMembershipInvites.get(strandId)?.inviteKey !== settled.inviteKey) {
      log('strand %s: a fresh membership invitation replaced the one just settled — keeping it staged', strandId);
      return;
    }
    this.pendingMembershipInvites.delete(strandId);
  }

  /**
   * The pending single-use membership invitation a closed-strand formation carried back
   * for `strandId`, or `undefined` when none is staged — the seam the strand bring-up
   * membership reconciler (`strand-membership-reconciler.ts`) reads to redeem the
   * joiner's `Strand.Member` seat. `undefined` therefore also means "already redeemed,
   * burned, or found dead": the reconciler clears the entry as soon as it settles the
   * invitation, so a caller polling this sees it disappear on its own. In-memory only;
   * see {@link pendingMembershipInvites} for lifetime and re-formation semantics.
   */
  getPendingMembershipInvite(strandId: string): StrandMembershipInvite | undefined {
    return this.pendingMembershipInvites.get(strandId);
  }

  /**
   * Responder-side issuer behind the formation manager's `issueMembershipInvite` seam
   * (see `StrandFormationManagerOptions.issueMembershipInvite` for the contract this
   * implements): mint a single-use `Strand.Invite` against the LIVE host strand so a
   * validated joiner can seat its own `Strand.Member` row.
   *
   * `host` is the strand as the formation session resolved it from its `Strand` row, read
   * once there; this method reads no `Strand` row of its own. A row removed in between is
   * refused when the consent row is written (the `StrandExists` CHECK).
   *
   * A refusal that reflects a state of THIS party names which step of its readiness chain is
   * incomplete, as a `MembershipInviteUnavailableError` whose `failure` the manager sends as
   * the joiner's rejection code: the joining app can then say what it is waiting on rather
   * than retrying a single undifferentiated "unavailable". The two refusals that reflect no
   * such state name no step — see below.
   *
   * - Open host strand → `null` (no members, nothing to invite into).
   * - Closed host strand whose founder launch was refused as pre-split
   *   ({@link strandLaunchRefusals}) → rethrow the recorded `PreSplitStrandIdentityError`;
   *   the manager maps it to the NON-retryable `HOST_STRAND_MUST_BE_RECREATED_REASON`.
   * - Closed host strand with no `StrandPartyKey` row → `'host-party-key-missing'`: this
   *   party's identity is the invite's issuing manager, and without it nothing can sign the
   *   issuance. (The founder's publish/launch paths mint it, so this is a not-yet-converged
   *   sibling.) Rejected BEFORE the formation token is spent, as every throw here is.
   * - Closed host strand whose runtime is HIBERNATING or being quiesced → woken first
   *   ({@link wakeHostStrandForFormation}, bounded by `signal`), then issued as below. In
   *   every state the redemption counts as activity, so the host stays up for the
   *   joiner's first sync.
   * - Closed host strand with no running local instance/database (never launched, still
   *   starting, or a hibernating one whose wake failed or outran `signal`) →
   *   `'host-strand-not-running'`: a joiner admitted without an invitation would look joined
   *   and never become a member, and a responder not running the strand cannot serve its
   *   sync anyway.
   * - Closed host strand whose LIVE rows carry the pre-split fingerprint
   *   (`assertNotPreSplitStrand`) → throw `PreSplitStrandIdentityError`, same mapping as
   *   the recorded refusal. Covers the responders that never ran a refused founder launch:
   *   a sibling machine of the founding party, or a node restarted since the refusal.
   * - A refused `Strand.Invite` write → `'host-strand-invite-refused'`, the one cause only a
   *   catch around the write can tell apart.
   *
   * An abort of `signal` before issuance, and a missing control database, name no step: both
   * fall to the manager's unnamed `MEMBERSHIP_INVITE_UNAVAILABLE_REASON`. The first is the
   * joiner's own budget expiring rather than a state of this party, and the second is a
   * wiring fault no joiner can act on.
   *
   * The recorded refusal is checked first: it is an in-memory read and the only
   * permanent diagnosis. Identity is checked BEFORE the runtime: it is the cheaper read
   * and the more actionable diagnosis when both are missing (a missing runtime is
   * transient, a missing identity is not), and it keeps the branch reachable without
   * standing a strand runtime up. For the same reason every control-database check runs
   * before a wake: a strand that cannot issue anyway is not woken.
   *
   * `signal` is the formation's provisioning budget. Once it has aborted nothing is
   * issued — the joiner has already been told to retry, and an invitation written now
   * would only sit in the strand until it expires.
   *
   * The invitation expires `MEMBERSHIP_INVITE_TTL_MS` from now — see that constant for
   * the slow-joiner / lost-result tradeoff.
   *
   * NOTE: the issuing identity must be a `Strand.Manager` (the schema's `InviteValid`
   * gate), and only the FOUNDING party's key is seated as one. Today only the founder
   * party can host a bound formation at all — a joining party never gets the host
   * strand's control `Strand` row, so `resolveStrand` reports `missing` on it — so this
   * never bites. If a joined party is ever able to host formations into a strand it
   * joined (re-invite / multi-hop join), issuance here fails the manager gate and every
   * such redemption rejects with the retryable-sounding `'host-strand-invite-refused'`
   * forever; that flow needs manager delegation, not a retry.
   */
  private async issueStrandMembershipInvite(
    host: BoundHostStrand,
    signal?: AbortSignal
  ): Promise<StrandMembershipInvite | null> {
    const { strandId } = host;
    if (!this.controlDatabase) {
      throw new Error(`Cannot issue a membership invitation for strand ${strandId}: control database unavailable`);
    }
    if (host.strandType !== 'c') {
      return null;
    }
    const refusal = this.strandLaunchRefusals.get(strandId);
    if (refusal) {
      throw refusal;
    }
    const partyKey = await this.controlDatabase.queryStrandPartyKey(strandId);
    if (partyKey === null) {
      throw new MembershipInviteUnavailableError(
        'host-party-key-missing',
        `Cannot issue a membership invitation for closed strand ${strandId}: this party holds ` +
        'no StrandPartyKey row for it (identity not yet converged from the machine that published it)'
      );
    }
    await this.wakeHostStrandForFormation(strandId, signal);
    const runtime = this.hostStrandRuntime(strandId);
    if (runtime.kind !== 'live') {
      throw new MembershipInviteUnavailableError(
        'host-strand-not-running',
        `Cannot issue a membership invitation for closed strand ${strandId}: its runtime is ` +
        'not live on this responder (not launched, or still starting)'
      );
    }
    const db = runtime.database.getDatabase();
    if (host.memberPrivateKey) {
      await assertNotPreSplitStrand(db, strandId, strandMemberKeyPair(host.memberPrivateKey).publicKeyB64);
    }
    if (signal?.aborted) {
      throw new Error(
        `Cannot issue a membership invitation for closed strand ${strandId}: the formation ` +
        'provisioning budget expired before issuance'
      );
    }
    try {
      return await issueInvite(db, {
        managerKeyPair: strandMemberKeyPair(partyKey),
        expiration: Date.now() + MEMBERSHIP_INVITE_TTL_MS
      });
    } catch (error) {
      // The one cause that cannot be pre-checked: every branch above reads state, this one
      // needs the write to be attempted. Keeps the refusal as `cause` for the operator's log.
      // NOTE: this names the write even for a failure that is really the runtime going away
      // between the live-database check and the write (the redemption records activity, so a
      // hibernation mid-issuance is not expected). Both codes are retryable, so the joiner
      // acts the same either way; if the operator's log shows this code over closed-database
      // causes, classify them to 'host-strand-not-running' instead.
      throw new MembershipInviteUnavailableError(
        'host-strand-invite-refused',
        `Cannot issue a membership invitation for closed strand ${strandId}: the host strand ` +
        'refused the Strand.Invite write',
        { cause: error }
      );
    }
  }

  /**
   * Count a bound closed-strand redemption as activity on the host strand, and wake the
   * strand when it is HIBERNATING or being quiesced (its database is closing) so the
   * membership invitation can be issued. Only reached after the formation manager has
   * authorized the redemption (token, disclosure, outside approval, seat pre-check), so only
   * a caller already entitled to the strand's member key can cause a wake. No other state is
   * woken — never launched or still starting is not something this node recovers from on
   * demand; the caller's live-database check refuses those.
   *
   * The activity is recorded in every state, through the hibernation manager rather than
   * {@link recordStrandActivity}, whose push fan-out would wake this party's phones for
   * nothing. It keeps the host up for the joiner's first sync: a live strand's idle timer
   * restarts, a check-in window that happens to have the strand live sees activity and
   * leaves it up instead of re-quiescing it, and a hibernating strand has its idle →
   * hibernate timers re-armed once the wake leaves it `active`. The explicit
   * {@link wakeStrand} coalesces onto the wake `recordActivity` began, and still wakes when
   * `recordActivity` is a no-op (hibernation disabled but the strand force-hibernated, or
   * the manager stopped).
   *
   * Bounded by `signal` (the formation's provisioning budget): when it aborts first this
   * throws — a retryable rejection, token unspent — and leaves the wake running, so the
   * joiner's retry finds the strand live.
   */
  private async wakeHostStrandForFormation(strandId: string, signal?: AbortSignal): Promise<void> {
    const instance = this.strandManager.getInstance(strandId);
    if (!instance) {
      return;
    }
    this.hibernationManager.recordActivity(instance);
    if (!this.strandManager.isQuiescing(strandId) && (instance.status !== 'hibernating' || instance.database)) {
      return;
    }
    log('wakeHostStrandForFormation: waking host strand %s (%s) for an authorized formation', strandId, instance.status);
    const wake = this.wakeStrand(strandId);
    if (await resolvesBeforeAbort(wake, signal)) {
      return;
    }
    void wake.catch((error: unknown) =>
      log('wakeHostStrandForFormation: background wake of host strand %s failed: %o', strandId, error));
    // Not reported as a timeout: from the joiner's side the strand is simply not running yet,
    // and the wake left running means its retry is the one that finds it live.
    throw new MembershipInviteUnavailableError(
      'host-strand-not-running',
      `Cannot issue a membership invitation for closed strand ${strandId}: its hibernating ` +
      'runtime did not wake within the formation provisioning budget (still waking)'
    );
  }

  /**
   * How this machine's runtime for `strandId` stands. ONE classification, read by both
   * {@link issueStrandMembershipInvite} — which needs the published database or nothing — and
   * the readiness probe ({@link answerFormationReadiness}), which has to tell apart the three
   * ways there is no database. Shared so the probe's answer cannot drift from the issuance it
   * predicts.
   *
   * A launch this node refused leaves no instance or a stopped one, so it reads `'absent'`;
   * the issuer names that refusal separately, from `strandLaunchRefusals`, and earlier.
   *
   * NOTE: the probe therefore reports a recorded launch refusal as the `strand-runtime` gap,
   * which reads transient for a refusal that is permanent on this machine. The gap is true
   * either way and the refusal is rare (a pre-split strand identity); if an app is ever seen
   * waiting out a readiness screen on a refused launch, give the probe its own answer for it,
   * as `spent` is to an expired invitation.
   */
  private hostStrandRuntime(strandId: string): HostStrandRuntime {
    const instance = this.strandManager.getInstance(strandId);
    if (!instance) {
      return { kind: 'absent' };
    }
    if (instance.database) {
      return { kind: 'live', database: instance.database };
    }
    if (instance.status === 'hibernating' || this.strandManager.isQuiescing(strandId)) {
      return { kind: 'waking' };
    }
    return LAUNCHED_STRAND_STATUSES.has(instance.status) ? { kind: 'building' } : { kind: 'absent' };
  }

  /**
   * Whether this machine could answer a redemption of `token` right now
   * (`docs/strands/formation.md` → "Whether a named machine can answer yet"). The decision is
   * {@link decideFormationReadiness}; this supplies the six reads it walks, from this node's own
   * control database, control storage and strand manager rather than from an installed formation
   * responder, which an embedder may have replaced.
   *
   * Answered for this machine by {@link readInvitationReadiness} and for a sibling by the
   * {@link FormationReadinessService} handler, which turns a throw here into `'unavailable'`.
   */
  private async answerFormationReadiness(token: string): Promise<FormationReadyResponse> {
    return await decideFormationReadiness(this.formationReadinessReads(), token, Date.now());
  }

  /**
   * The six reads the readiness walk takes, from this node's own control database, control storage
   * and strand manager. Shared by the probe above and by the responder's record-arrival hold
   * ({@link armFormationHold}), which is the point: the hold's idea of "not yet" is then the
   * same one the probe reports, and both predict the same issuance.
   *
   * Every read resolves the database and the reader at CALL time, so one reads object survives
   * a stop()→start() cycle and throws, rather than reading a closed database, in between.
   */
  private formationReadinessReads(): FormationReadinessReads {
    const reader = (): ControlFormationUsageRecorder =>
      this.formationReadinessReader ?? this.newFormationReadinessReader();
    return {
      readToken: (value) => reader().readToken(value),
      holdsControlGenesis: async () => await (this.controlGenesis ?? this.newControlGenesisHoldings()).holdsAll(),
      resolveStrand: (read) => reader().resolveStrand(read),
      holdsApprovalKey: async () =>
        (await this.requireControlDatabase('read formation readiness').queryValidationKeys()).length > 0,
      holdsMembershipKey: async (strandId) =>
        await this.requireControlDatabase('read formation readiness').queryStrandPartyKey(strandId) !== null,
      hostStrandRuntime: (strandId) => this.hostStrandRuntime(strandId).kind,
    };
  }

  /**
   * The responder's hold hook, arming {@link armFormationHold} on the first redemption that
   * reaches it — so the hold is built over a control node that exists, rather than at the start
   * that installs the responder.
   *
   * Nothing is held once {@link cleanup} has dropped the solicitation service. libp2p's
   * `unhandle` stops new streams but lets an invocation already inside the handler run on, and
   * such a session can still be waiting out `awaitContactMs` when the node stops; without this
   * it would ARM a second hold after teardown already stopped the first, taking a subscription
   * on the control store that nothing is left to drop.
   */
  private holdRedemptionForRecords(request: FormationHoldRequest): Promise<void> {
    if (this.strandSolicitationService === null) {
      return Promise.resolve();
    }
    return (this.formationHold ?? this.armFormationHold()).hold(request);
  }

  /**
   * Build this node's record-arrival hold, once, over the reads above and the control store's
   * own change feed.
   *
   * The feed rather than a control table watch, because `CadreControl.FormationInvite` is
   * untouched on a machine that has never answered a redemption, so its first replicated row
   * raises no table event at all — the class `debt-table-watch-misses-a-tables-first-row` owns.
   * This is the second hand-wired instance of that workaround, beside
   * {@link armStrandWatchStorageTrigger}; the general fix belongs to that ticket, and
   * `formation-hold.ts` carries the rest of the reasoning.
   *
   * A node whose control node exposes no storage repo gets a hold that never holds, which it
   * says once itself.
   *
   * NOTE: the allowance comes from this node's own `network.linkRoundTripMs`, while the
   * listener's `holdMs` rung comes from the responder's `formationConfig.linkRoundTripMs`, which
   * {@link initializeStrandSolicitation} lets a caller override. The two agree unless a caller
   * overrides it; if one ever declares a faster link than the node does, the real hold outlasts
   * the rung budgeted for it and eats into the responder's provisioning room. Pass the hold's
   * declaration in from the responder's config rather than shortening the allowance.
   */
  private armFormationHold(): FormationHold {
    const storageRepo = (this.controlNode as Libp2pNodeWithRepo | null)?.storageRepo;
    const hold = new FormationHold({
      reads: this.formationReadinessReads(),
      ...(storageRepo && { subscribeStorageChanges: (onChange: () => void) => storageRepo.onAnyCollectionChange(onChange) }),
      linkRoundTripMs: this.config.network?.linkRoundTripMs
    });
    this.formationHold = hold;
    return hold;
  }

  /** Throws on a node with no storage of its own: it cannot tell, and its answer to a probe is then `unavailable`. */
  private newControlGenesisHoldings(): ControlGenesisHoldings {
    const storage = this.openBlockStorage(controlStorageScope(this.config.controlNetwork.partyId));
    if (!storage) {
      throw new Error('This node has no storage configured, so it cannot tell which blocks of the control database it holds');
    }
    this.controlGenesis = new ControlGenesisHoldings(storage, this.requireControlDatabase('read formation readiness').genesisCollectionIds());
    return this.controlGenesis;
  }

  /** The reader {@link answerFormationReadiness} uses, built on first probe. */
  private newFormationReadinessReader(): ControlFormationUsageRecorder {
    this.formationReadinessReader = new ControlFormationUsageRecorder(this.requireControlDatabase('read formation readiness'));
    return this.formationReadinessReader;
  }

  /**
   * Whether each machine an `invitation` names could answer a redemption of it right now
   * (`docs/cadre/action-progress.md` → "How it asks"). One probe per machine, nothing written
   * anywhere, and the invitation's action is left as it is.
   *
   * The machines are the ones the invitation's bootstrap list names, grouped by the peer id
   * each address ends in exactly as a joiner's dial groups them, and reported in the order the
   * list names them. This machine is answered locally, reported as `self`, and left out of the
   * report's `answerable` summary: the question an inviting app is asking is what happens once
   * it closes. A party whose list names no other machine therefore reports not answerable,
   * which is honest — the remedy is to stay online, or to add an always-on machine.
   *
   * Says nothing about whether the JOINER's network can reach a machine: a machine this party
   * can reach over its own control connections may still be undialable from elsewhere.
   */
  async readInvitationReadiness(invitation: OpenInvitation): Promise<FormationReadinessReport> {
    const controlNode = this.controlNode;
    if (!controlNode) {
      throw new Error('CadreNode must be started before reading an invitation\'s readiness');
    }
    const selfId = controlNode.peerId.toString();
    const linkRoundTripMs = this.config.network?.linkRoundTripMs;
    const machines = await Promise.all(
      [...groupAddrsByPeerId(invitation.bootstrap)].map(
        async ([peerId, addrs]): Promise<MachineFormationReadiness> => peerId === selfId
          ? { peerId, self: true, ...await this.localFormationReadiness(invitation.token) }
          : { peerId, self: false, ...await askFormationReadiness(controlNode, { peerId, addrs }, invitation.token, { linkRoundTripMs }) }
      )
    );
    return formationReadinessReport(machines);
  }

  /**
   * This machine's own readiness, shaped like a probe's answer. A throw is reported as
   * `'unavailable'` exactly as a sibling's would be, so one unreadable local state never
   * fails a report over the other machines.
   */
  private async localFormationReadiness(
    token: string
  ): Promise<{ outcome: FormationReadinessOutcome; gaps: readonly FormationReadinessGap[] }> {
    try {
      const answer = await this.answerFormationReadiness(token);
      return { outcome: answer.status, gaps: answer.gaps };
    } catch (error) {
      log('readInvitationReadiness: this machine could not decide its own readiness (tag=%s): %o', secretTag(token), error);
      return { outcome: 'unavailable', gaps: [] };
    }
  }

  /**
   * How far the action `id` has got (docs/cadre/action-progress.md), or undefined when this node has
   * no record of it: it never began here, or it ended and its record was dropped. Answers from memory, and
   * still answers after {@link stop}; undefined before the first {@link start}.
   */
  actionProgress(id: string): ActionProgress | undefined {
    return this.actionTracker?.get(id);
  }

  /** Every action this node has a record of that matches `filter`, in no particular order. */
  listActionProgress(filter?: ActionProgressFilter): ActionProgress[] {
    return this.actionTracker?.list(filter) ?? [];
  }

  /**
   * Wait until the action `id` is at or past `milestone`, for a flow that then lets the app close.
   *
   * Rejects with `ActionNotReachedError`, carrying the record as it stood, once `budgetMs` is out, as
   * soon as the action ends short of `milestone`, or when this node stops. An `id` this node has no
   * record of rejects at once with a plain `Error`. There is no default budget: how long a screen
   * may wait is the app's call.
   */
  async whenActionReaches(
    id: string,
    milestone: ActionMilestone,
    options: { budgetMs: number }
  ): Promise<ActionProgress> {
    return await this.requireActionTracker('wait on an action').whenReaches(id, milestone, options);
  }

  /**
   * Forget an action that has ended, ahead of its retention. One that has not ended becomes
   * `abandoned` with reason `dismissed`: the node stops following it, and undoes nothing it did.
   * `control-writes` and the `extension-writes` record of an installed extension have no end, so
   * dismissing one does nothing.
   */
  dismissAction(id: string): void {
    this.requireActionTracker('dismiss an action').dismiss(id);
  }

  private requireActionTracker(purpose: string): ActionProgressTracker {
    if (!this.actionTracker) {
      throw new Error(`CadreNode must be started to ${purpose}`);
    }
    return this.actionTracker;
  }

  /**
   * Keep the responder's strand-network addresses for a strand this node just formed
   * (see {@link formationStrandAddrs}), so the strand's discovery seed has something to
   * dial when the app launches it.
   *
   * The carried list is peer-agnostic (`sanitizeStrandAddrs` bounds and parses it,
   * nothing more), so it is attributed per peer here (`groupAddrsByPeerId`, the same
   * rule the address-book merge applies) and kept grouped by peer; an entry naming no
   * destination peer is dropped there. Scoped strictly to `strandId`: these addresses
   * reach ONE strand node of ONE other party and must never seed another strand's mesh
   * or the control peerStore.
   *
   * A list that names a peer REPLACES the strand's earlier one: the responder
   * disclosed its current addresses, so the older list is stale. An empty list, or one
   * naming no peer, records nothing, so it cannot wipe an earlier disclosure.
   *
   * A strand already running when this lands (a re-formation, which is the recovery
   * path for a dead address) gets the new addresses merged into its address book now.
   * Nothing else would deliver them: the seed is read only at launch and resume, and the
   * refresh pass skips a peer FRET already holds a record for — the stale one, here.
   */
  private async recordFormationStrandAddrs(strandId: string, strandAddrs: readonly string[], caller: string): Promise<void> {
    const attributed = [...groupAddrsByPeerId([...strandAddrs]).values()]
      .flatMap((peerAddrs) => peerAddrs.map((addr) => addr.toString()));
    if (attributed.length === 0) {
      log('%s: no usable strand addrs for %s (%d carried) — cross-party seed unchanged',
        caller, strandId, strandAddrs.length);
      return;
    }
    this.formationStrandAddrs.set(strandId, attributed);
    log('%s: kept %d of %d cross-party strand addr(s) for %s', caller, attributed.length, strandAddrs.length, strandId);
    const runningNode = this.strandManager.getInstance(strandId)?.libp2pNode;
    if (runningNode) {
      await this.mergeStrandPeerAddrs(runningNode, attributed, strandId);
    }
  }

  /**
   * Encode an open invitation for out-of-band delivery (QR, link, etc.).
   */
  encodeInvitation(invitation: OpenInvitation): string {
    const json = JSON.stringify({
      ...invitation,
      expiration: invitation.expiration.toISOString()
    });
    return uint8ArrayToString(new TextEncoder().encode(json), 'base64url');
  }

  /**
   * Decode an open invitation from base64url encoding.
   */
  decodeInvitation(encoded: string): OpenInvitation {
    const bytes = uint8ArrayFromString(encoded, 'base64url');
    const json = new TextDecoder().decode(bytes);
    const parsed = JSON.parse(json);
    return {
      ...parsed,
      expiration: new Date(parsed.expiration)
    };
  }
}

/** Whether two app configs are the same signed schema, so a second claim with it changes nothing. */
function sameSApp(a: SAppConfig, b: SAppConfig): boolean {
  return a.id === b.id && a.version === b.version && a.schemaVersion === b.schemaVersion
    && a.schema === b.schema && a.signature === b.signature;
}
