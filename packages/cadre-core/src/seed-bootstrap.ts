import debug from 'debug';
import { toString as uint8ArrayToString, fromString as uint8ArrayFromString } from 'uint8arrays';
import { digest, verify } from '@optimystic/quereus-plugin-crypto';
import type { Libp2p, Connection, PeerId, Stream } from '@libp2p/interface';
import { multiaddr, type Multiaddr } from '@multiformats/multiaddr';
import { peerIdFromString } from '@libp2p/peer-id';
import { type ControlStream, withDeadline, exchangeFrame, readStreamToEnd, replyAndClose } from './control-stream.js';
import {
  dialPeerAddrs,
  SelfRelayOnlyError,
  PeerUnreachableError,
  DEFAULT_PEER_DIAL_BUDGET,
  type PeerDialBudget,
  withTrailingPeerId,
} from './peer-dial.js';
import { relayedRequestBudgetMs } from './link-budget.js';
import type {
  ControlNetworkSeed,
  SeedPeer,
  SeedDialTarget,
  SeedMessage,
  SeedAckMessage,
  SeedRefusalCode,
  SeedDeliveryTarget,
  AuthorizePeerOptions,
  ApplySeedResult,
  AddDroneOptions,
  PreparedSeed,
  CadreInviteRow,
  OwnerGrantRow,
  PeerAddressRecord,
  DeviceTokenRecord,
  RevocationRow,
  MachineRemovalWrites
} from './types.js';
import type { CadrePeerRetouchMode, CadrePeerRetouchOutcome, ControlDatabase, ControlWriteOptions, StrandPartyKeySwap } from './control-database.js';
import { generateStampId, ownerKeyLabel } from './control-database.js';
import { canonicalJson } from './canonical-json.js';
import { deviceTokenAddDigest } from './peer-authorization.js';
import { ed25519PublicKeyB64FromPeerId } from './ed25519-key.js';
import { firstRelayedAddr } from './peer-record.js';
import type { PublishedProfile } from './node-class.js';
import {
  type SeedTrustPolicy,
  type SeedTrustDecision,
  anchoredTrustPolicy,
} from './seed-trust-policy.js';
import type { TrustedOwnerStore } from './trusted-owner-store.js';
import { withinOwnerApproval, type OwnerSign, type OwnerSigner } from './owner-signer.js';
import { namedOwnerKey } from './owner-keys.js';

const log = debug('sereus:cadre:seed-bootstrap');

/** Protocol ID for seed delivery */
export const SEED_PROTOCOL = '/sereus/seed/1.0.0';

/** Maximum seed message size (1MB) */
const MAX_SEED_SIZE = 1024 * 1024;

/**
 * Default time the receiver waits for an inbound seed frame before aborting (ms). It covers the
 * read only: the trust decision and the peer-store merge run after it.
 */
// eslint-disable-next-line no-restricted-syntax -- link-independent: a receiver cap on one seed frame on a stream the peer already opened; it bounds a peer that opens a stream and never sends, not the dial
const DEFAULT_SEED_READ_TIMEOUT_MS = 10_000;

/** Default cap on concurrent inbound seed streams a single peer can pin open. */
const DEFAULT_MAX_CONCURRENT_SEEDS = 100;

/**
 * Decode a 4-byte big-endian length-prefixed frame; returns the body bytes.
 *
 * Guards every parse site against malformed input: a buffer too short to hold
 * the prefix, a declared length exceeding `maxLength`, and a declared length
 * exceeding the bytes actually present. Returns a view (`subarray`, no copy) —
 * the body is handed straight to `TextDecoder`.
 */
export function decodeLengthPrefixedFrame(data: Uint8Array, maxLength = MAX_SEED_SIZE): Uint8Array {
  if (data.length < 4) {
    throw new Error(`Seed frame too short: ${data.length} bytes, need ≥4 for length prefix`);
  }
  // Pass the full (buffer, byteOffset, byteLength) triple so the read is correct
  // even for a non-zero-offset view, not just the fresh zero-offset arrays
  // current callers pass.
  const length = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0, false);
  const available = data.length - 4;
  if (length > maxLength) {
    throw new Error(`Seed frame declares length ${length} exceeding max ${maxLength}`);
  }
  if (length > available) {
    throw new Error(`Seed frame declares length ${length} but only ${available} body bytes present`);
  }
  return data.subarray(4, 4 + length);
}

/**
 * Read a libp2p stream to EOF and decode the single length-prefixed JSON frame it carries:
 * the read every one-request/one-response control protocol makes
 * (`strand-wake-protocol.ts`, `strand-addr-protocol.ts`, `strand-admission-protocol.ts`,
 * `formation-readiness-protocol.ts`, `member-redemption.ts`, and the seed exchange here).
 *
 * Bounded by `timeoutMs` (a peer that never half-closes its write end is aborted, not awaited
 * forever), capped at `maxBytes`, and decoded through {@link decodeLengthPrefixedFrame}'s
 * prefix and length guards. Here rather than beside `readStreamToEnd` in `control-stream.ts`,
 * which deliberately imports no decoder so the import graph stays acyclic (see its header);
 * every caller already imports this module for the guard.
 *
 * The body is `JSON.parse`'s output cast to `T`. It is untrusted wire input, so a caller whose
 * handler reads more than one field checks the shape itself.
 */
export async function readJsonFrame<T>(
  stream: ControlStream,
  opts: { maxBytes: number; timeoutMs: number; label: string }
): Promise<T> {
  const data = await readStreamToEnd(stream, opts);
  return JSON.parse(new TextDecoder().decode(decodeLengthPrefixedFrame(data, opts.maxBytes))) as T;
}

/**
 * Canonical byte representation of the authenticated seed fields.
 *
 * Routes both the creator (`createSeed`) and the verifier
 * (`validateSeedSignature`) through one builder so the signed bytes are
 * identical regardless of key insertion order. `canonicalJson` sorts keys and
 * drops `undefined`, so the signed payload is exactly `{ partyId, peers }` —
 * the fields the producer actually emits.
 */
export function canonicalSeedPayload(
  seed: Pick<ControlNetworkSeed, 'partyId' | 'peers'>
): string {
  return canonicalJson({ partyId: seed.partyId, peers: seed.peers });
}

/**
 * The digest a seed's signature covers: sha256 over {@link canonicalSeedPayload},
 * base64url. One function so the signer (`createSeed`), the verifier
 * (`validateSeedSignature`) and the claim proof (`claim-proof.ts`, which binds a
 * proof to one seed through this value) all name the same bytes.
 */
export function seedDigest(seed: Pick<ControlNetworkSeed, 'partyId' | 'peers'>): string {
  return digest([canonicalSeedPayload(seed)], 'sha256', 'base64url') as string;
}

/**
 * The peers `seed` nominates for dialing: its preferred peers (`SeedPeer.preferred`: the machine
 * that minted it and every always-on machine) that have an address and are not `selfPeerId`.
 *
 * Self is dropped because `createSeed` projects every non-revoked CadrePeer row, so a preferred
 * machine applying a seed minted after it joined finds itself in the list, and a dial of self
 * always throws. An undefined `selfPeerId` matches nothing.
 */
export function seedDialTargets(seed: ControlNetworkSeed, selfPeerId: string | undefined): SeedDialTarget[] {
  return seed.peers
    .filter((peer) => peer.preferred && peer.multiaddrs.length > 0 && peer.peerId !== selfPeerId)
    .map(({ peerId, multiaddrs }) => ({ peerId, multiaddrs }));
}

/** Add `relayAddr` to the entry for `selfPeerId` in `peers`, when that entry exists and lacks it. */
function addSelfRelayAddr(peers: SeedPeer[], selfPeerId: string, relayAddr: string): void {
  const self = peers.find((peer) => peer.peerId === selfPeerId);
  if (self && !self.multiaddrs.includes(relayAddr)) {
    self.multiaddrs.push(relayAddr);
  }
}

/**
 * An {@link ApplySeedResult} for a seed refused before the dial loop ran,
 * so the dial counters read zero rather than being absent.
 */
function seedRejected(error: string, code?: SeedRefusalCode): ApplySeedResult {
  return {
    success: false,
    peersAdded: 0,
    error,
    ...(code !== undefined ? { code } : {}),
    preferredDialsAttempted: 0,
    preferredDialsFailed: 0,
  };
}

/** What rides beside a seed into {@link SeedBootstrapService.verifyAndMergeSeed}. */
interface SeedApplyOptions {
  /** Per-call policy override, used instead of the service-configured default for this seed only. */
  trustPolicy?: SeedTrustPolicy;
  /** The claim proof the message carried, when the seed came over the wire. */
  claimProof?: string;
  /** The delivering peer, when the seed came over the wire. */
  remotePeerId?: string;
}

/** What dialing a seed's preferred peers produced — the dial half of an {@link ApplySeedResult}. */
type PreferredDialCounts = Pick<ApplySeedResult, 'preferredDialsAttempted' | 'preferredDialsFailed'>;

/**
 * Parse each address, dropping (and logging) any that is malformed, so one bad
 * entry cannot keep a peer's valid addresses from being dialed.
 */
function parseDialAddrs(addrs: readonly string[]): Multiaddr[] {
  const parsed: Multiaddr[] = [];
  for (const addr of addrs) {
    try {
      parsed.push(multiaddr(addr));
    } catch (error) {
      log('Skipping malformed dial address %s: %o', addr, error);
    }
  }
  return parsed;
}

/**
 * Merge a peer list's addresses into `node`'s peer store, so the node can dial them: the
 * seed's peers after its signature and trust checks, the dial hints a member returns on
 * a cadre invitation redemption (`cadre-invite-protocol.ts`), or the node a seed is being
 * delivered to ({@link SeedBootstrapService.deliverSeed}). Best-effort per peer — one
 * unparsable entry costs that peer, not the rest — and a peer with no address is skipped,
 * since there is nothing to dial. Returns how many peers were merged.
 */
export async function mergeSeedPeers(node: Libp2p, peers: readonly SeedPeer[]): Promise<number> {
  let peersAdded = 0;
  for (const peer of peers) {
    if (peer.multiaddrs.length === 0) {
      continue;
    }
    try {
      const peerId = peerIdFromString(peer.peerId);
      const addrs = peer.multiaddrs.map(ma => multiaddr(ma));
      await node.peerStore.merge(peerId, { multiaddrs: addrs });
      peersAdded++;
      log('Added peer to store: %s with %d addrs', peer.peerId, addrs.length);
    } catch (error) {
      log('Failed to add peer %s: %o', peer.peerId, error);
    }
  }
  return peersAdded;
}

/** Opens a seed delivery's stream under the delivery deadline's signal. */
type SeedStreamOpener = (signal: AbortSignal) => Promise<Stream>;

/**
 * A delivery target's addresses, each bound to its peer id (`withTrailingPeerId`) so the dial
 * authenticates the node it aims at rather than trusting whoever answers. An address that does
 * not parse, or that names another peer, throws: that is the caller's mistake, not the node
 * being unreachable.
 */
function deliveryDialAddrs(peerId: string, addrs: readonly string[]): Multiaddr[] {
  return addrs.map((text) => {
    const bound = withTrailingPeerId(multiaddr(text), peerId);
    if (!bound) {
      throw new Error(`Seed delivery to ${peerId}: address ${text} names another peer`);
    }
    return bound;
  });
}

/**
 * Configuration for the SeedBootstrapService
 */
export interface SeedBootstrapConfig {
  /** Party ID for this cadre */
  partyId: string;
  /**
   * The owner signer every seed and owner-signed write of this service goes through
   * (`owner-signer.ts`). Unset for a listener-only service, which receives and applies seeds
   * but refuses every owner write.
   */
  ownerSigner?: OwnerSigner;
  /**
   * Trust anchor for incoming seeds. Decides whether a signature-verified
   * `signerKey` should be trusted, against the receiver's anchored owner
   * keys (NOT the seed body). Defaults to `anchoredTrustPolicy()`, which
   * rejects any signer not already in {@link trustedOwners}. An enrollment
   * caller can pass a per-seed override to `applySeed` instead.
   *
   * A `CadreNode` forwards its node-wide `CadreNodeConfig.seedTrustPolicy` here
   * — that is the only seam the inbound libp2p seed-protocol handler can use,
   * since a network-delivered seed has no per-call override.
   */
  trustPolicy?: SeedTrustPolicy;
  /**
   * The node-local, NON-replicated trusted-owner anchor. Supplies
   * `SeedTrustContext.knownOwnerKeys` for every {@link applySeed}, and receives
   * a key accepted via a pin/TOFU (see `SeedTrustDecision.anchorAs`).
   *
   * Deliberately NOT `ControlDatabase.getOwnerKeys()`: the replicated
   * `OwnerKey` table is pollutable — any connecting node can genesis-insert its
   * own key and let it replicate — so a seed signed by a stranger's self-issued
   * owner key would pass a table-anchored check. A `CadreNode` passes its
   * `getTrustedOwnerStore()` here. Unset (e.g. a directly-constructed service in
   * a test) means an EMPTY anchor: only a pinned/TOFU policy can accept a seed.
   */
  trustedOwners?: TrustedOwnerStore;
  /**
   * Time the inbound seed handler waits for the seed frame before aborting the
   * read (ms). Defaults to {@link DEFAULT_SEED_READ_TIMEOUT_MS}. Bounds a
   * buggy/compromised own-cadre node that opens a stream and never half-closes.
   */
  seedReadTimeoutMs?: number;
  /**
   * Cap on concurrent inbound seed streams (defaults to
   * {@link DEFAULT_MAX_CONCURRENT_SEEDS}). Over the cap, a non-accepting ack is
   * returned without applying any seed.
   */
  maxConcurrentSeeds?: number;
  /**
   * The host's declared link round trip (`NetworkConfig.linkRoundTripMs`), from which
   * {@link seedDeliverTimeoutMs}'s default is derived. Unset means the declared default.
   */
  linkRoundTripMs?: number;
  /**
   * Time {@link SeedBootstrapService.deliverSeed} waits for the request — opening the
   * stream, write, ack read — before aborting (ms). For a multiaddr string, or a peer id
   * with no addresses, opening the stream includes the dial; for a peer id with addresses
   * the connection is formed first, outside this limit and within {@link dialBudget}.
   * Bounds the SENDER against a seed target that accepts the stream and then never replies;
   * the target is a not-yet-trusted node during onboarding, so this is the more exposed
   * direction than the receiver knobs above.
   *
   * Defaults to `relayedRequestBudgetMs(linkRoundTripMs)` (`link-budget.ts`; 28.5 s at the
   * default declaration): one dial that may need a relay, then one request and its answer —
   * sized for the forms that dial inside it. Delivery does not set `runOnLimitedConnection`,
   * so it does not use a limited relayed connection today; the relayed-dial count is the upper
   * bound on the dial it can use, the same choice `CadreNode.controlDialBudget` makes for every
   * address. It holds only link work because the receiver acks before it dials the seed's peers.
   *
   * NOTE: no transfer allowance — a seed is a peer list of a few KB, and `MAX_SEED_SIZE` (1 MiB)
   * is a defensive cap. If seeds ever grow toward that cap, add an allowance derived from the
   * payload's own size the way `pushTransferAllowanceMs` does.
   */
  seedDeliverTimeoutMs?: number;
  /**
   * Time limits for each peer this service dials from a list of addresses —
   * {@link SeedBootstrapService.applySeed}'s dials of the seed's preferred peers and
   * {@link SeedBootstrapService.deliverSeed}'s dial of a peer id with addresses — per
   * address and per peer (see `peer-dial.ts`). Defaults to {@link DEFAULT_PEER_DIAL_BUDGET}; a `CadreNode`
   * passes its `network.controlCohort` limits.
   */
  dialBudget?: PeerDialBudget;
}

/**
 * Event callbacks for seed-related events
 */
export interface SeedEventCallbacks {
  /** Called when a seed is received via the protocol */
  onSeedReceived?: (partyId: string, peerId: string) => void;
  /**
   * Called when a seed delivered over the protocol has been verified, merged and
   * acknowledged; the dials of its preferred peers follow, so this waits on no connection.
   *
   * `seed` is the applied seed itself: the inbound protocol handler applies it
   * INSIDE the service, so this callback is the only seam through which a
   * `CadreNode` sees a wire-delivered seed's contents — which it needs to
   * retain the preferred peers as cold-start bootstrap dial targets.
   */
  onSeedApplied?: (partyId: string, peersAdded: number, seed: ControlNetworkSeed) => void;
  /** Called when seed application fails */
  onSeedError?: (partyId: string, error: string) => void;
}

/**
 * SeedBootstrapService handles control network seed generation and delivery.
 *
 * Seeds solve the cold-start problem: new nodes need control data to validate
 * connections, but can't get data without connecting first. Seeds pre-populate
 * the new node's cache with peer information.
 */
export class SeedBootstrapService {
  private readonly config: SeedBootstrapConfig;
  private libp2pNode: Libp2p | null = null;
  private controlDatabase: ControlDatabase | null = null;
  private readonly trustPolicy: SeedTrustPolicy;
  private readonly seedReadTimeoutMs: number;
  private readonly maxConcurrentSeeds: number;
  private readonly seedDeliverTimeoutMs: number;
  private readonly dialBudget: PeerDialBudget;
  /** In-flight inbound seed streams, used to enforce {@link maxConcurrentSeeds}. */
  private activeStreams = 0;
  private eventCallbacks: SeedEventCallbacks = {};

  constructor(config: SeedBootstrapConfig) {
    this.config = config;
    this.trustPolicy = config.trustPolicy ?? anchoredTrustPolicy();
    this.seedReadTimeoutMs = config.seedReadTimeoutMs ?? DEFAULT_SEED_READ_TIMEOUT_MS;
    this.maxConcurrentSeeds = config.maxConcurrentSeeds ?? DEFAULT_MAX_CONCURRENT_SEEDS;
    this.seedDeliverTimeoutMs = config.seedDeliverTimeoutMs ?? relayedRequestBudgetMs(config.linkRoundTripMs);
    this.dialBudget = config.dialBudget ?? DEFAULT_PEER_DIAL_BUDGET;
    log('SeedBootstrapService created for party: %s', config.partyId);
  }

  /**
   * Set event callbacks for seed-related events.
   * Used by CadreNode to emit events.
   */
  setEventCallbacks(callbacks: SeedEventCallbacks): void {
    this.eventCallbacks = callbacks;
  }

  /**
   * Whether this service holds an owner signer, i.e. can produce the owner signatures that
   * gate `CadrePeer` / `DeviceToken` inserts, deletes, and re-authorizations. A
   * seed-listener-only service (`enableSeedListener`, no signer) returns false: it can
   * receive/apply seeds but cannot author or re-issue owner writes. Used by the
   * write-while-alone re-replication drain to skip owner work on a non-owner node.
   */
  canAuthorize(): boolean {
    return this.config.ownerSigner !== undefined;
  }

  /** The owner signer this service was built with, or null for a listener-only service. */
  get ownerSigner(): OwnerSigner | null {
    return this.config.ownerSigner ?? null;
  }

  /**
   * Initialize the service with libp2p node and control database.
   *
   * `registerHandler` (default true) gates registration of the shared inbound
   * `/sereus/seed/1.0.0` handler on `libp2pNode`. Persistent services
   * (`CadreNode.useOwnerSigner`, `enableSeedListener`) own that handler and leave
   * it on. The throwaway temp service CadreNode builds in `applySeed` passes
   * `false`: it only needs the stored `libp2pNode` / `controlDatabase` for
   * dialing and known-key lookup, and must NOT bind a discarded closure to the
   * shared node (a handler leak, and a second
   * `handle()` of the same protocol throws `DuplicateProtocolHandlerError`).
   *
   * Rejects when libp2p refuses the registration; the node and database are
   * kept only once the handler is in place, so a failed service holds nothing
   * for {@link shutdown} to unhandle.
   */
  async initialize(
    libp2pNode: Libp2p,
    controlDatabase: ControlDatabase,
    options?: { registerHandler?: boolean }
  ): Promise<void> {
    // Register the seed protocol handler unless the caller opted out (temp services).
    if (options?.registerHandler ?? true) {
      await this.registerProtocolHandler(libp2pNode);
    }

    this.libp2pNode = libp2pNode;
    this.controlDatabase = controlDatabase;
    log('SeedBootstrapService initialized');
  }

  /**
   * Authorize a new peer to join the cadre.
   * Signs a membership voucher with the owner key and inserts into CadrePeer table.
   *
   * The owner vouches the `PublicKey <-> PeerId` binding: rather than trust a
   * caller-supplied key, the binding is enforced by construction — `PublicKey` is
   * DERIVED from the (Ed25519) `peerId`. A non-Ed25519 peer id yields a null
   * `PublicKey`, and such a row can never be self-updated (it has no key to
   * verify against), which is correct. The row is inserted with a fresh
   * `UpdatedAt` but no self-signature (`Sig` null) — the owner cannot produce
   * the peer's self-signature, so the peer must self-publish (see
   * {@link CadreNode.registerSelf}) before the row resolves.
   *
   * @param sign - The signature function of an owner approval the caller already holds, so a
   *   multi-step action asks once; omitted, this write asks for its own approval.
   */
  async authorizePeer(options: AuthorizePeerOptions, sign?: OwnerSign, write?: ControlWriteOptions): Promise<void> {
    const { peerId, multiaddrs } = options;
    log('Authorizing peer: %s', peerId);
    // CadrePeer.Multiaddr stores a comma-joined list; use '' when no addrs provided.
    const multiaddrStr = multiaddrs?.length ? multiaddrs.join(',') : '';
    await this.insertCadrePeerRow({
      peerId,
      publicKey: ed25519PublicKeyB64FromPeerId(peerId),
      multiaddr: multiaddrStr,
      updatedAt: Date.now(),
      sig: null,
      profile: null,
    }, `Add the machine ${peerId} to the cadre`, sign, write);
    log('Peer %s authorized successfully', peerId);
  }

  /**
   * Owner-signed INSERT of this node's OWN self-signed address record.
   *
   * Used by {@link CadreNode.registerSelf} when the node is not yet a member and
   * is its own owner (it holds the owner key): the row is owner-signed
   * (satisfying `AuthorizedInsert`) AND carries a valid self-`Sig`, so it resolves
   * immediately without a follow-up self-update.
   *
   * @returns `true` when this call seated the row, `false` when a concurrent writer
   *   (e.g. an {@link authorizePeer} of this node's own id) had already seated it —
   *   in which case the row in the database is NOT this record and carries whatever
   *   `Sig` that writer had, so the caller must self-update to publish its signature.
   */
  async insertSelfPeerRecord(record: PeerAddressRecord, sign?: OwnerSign): Promise<boolean> {
    return await this.insertCadrePeerRow({
      peerId: record.peerId,
      publicKey: record.publicKey,
      multiaddr: record.addrs.join(','),
      updatedAt: record.updatedAt,
      sig: record.sig,
      profile: record.profile,
    }, 'Publish this machine\'s own address record', sign);
  }

  /**
   * Shared owner-signed `CadrePeer` INSERT — the row fields and the owner-signer
   * precondition; the stamp mint, voucher signature, write lock, existence check and
   * membership notify are all {@link ControlDatabase.insertCadrePeer}'s (see there for
   * the anti-replay and insert-race rationale). No `CadrePeer` write may bypass that
   * method: the write is what admits the peer's traffic.
   *
   * The DB check precedes the owner-signer check here, matching the order this method has
   * always surfaced them.
   *
   * @returns `true` when this call performed the INSERT, `false` when the row was
   *   already seated by a concurrent writer. The loser needs to know: an authorize seats
   *   a row with a null `Sig`, so a self-publish that lost the race must fall through to
   *   a self-update or its record never lands.
   */
  private async insertCadrePeerRow(row: {
    peerId: string;
    publicKey: string | null;
    multiaddr: string;
    updatedAt: number;
    sig: string | null;
    profile: PublishedProfile | null;
  }, action: string, sign: OwnerSign | undefined, write?: ControlWriteOptions): Promise<boolean> {
    const controlDatabase = this.requireControlDatabase();
    const ownerKey = this.requireOwnerSigner().publicKey;
    return await this.withOwnerSign(action, sign, (approved) =>
      controlDatabase.insertCadrePeer(row, ownerKey, approved, write));
  }

  /**
   * Owner-signed INSERT of a peer's OWN self-signed `DeviceToken` row.
   *
   * Counterpart to {@link insertSelfPeerRecord} for the device-token registry: the
   * row is owner-signed (satisfying `DeviceToken.AuthorizedInsert` via the
   * 'add'-tagged digest, {@link deviceTokenAddDigest}) AND carries the peer's
   * own self-`Sig` over the token payload. The owner signature covers the WHOLE row
   * (every column, ending in a freshly minted single-use `StampId`) — but covering the
   * token contents is not the same as vouching them: the peer's `Sig` (verified at
   * resolve time against the bound `CadrePeer.PublicKey`) is what makes the row
   * resolvable. Used by {@link CadreNode.registerDeviceToken} for the first publish
   * when the node is its own owner.
   *
   * The stamp is per-INSERT, so a re-register after a clear mints a fresh one and a
   * fresh signature — unaffected by the cleared row's retired stamp
   * (`DeviceToken.NotRevoked`).
   */
  async insertSelfDeviceToken(record: DeviceTokenRecord, sign?: OwnerSign): Promise<void> {
    const ownerKey = this.requireOwnerSigner().publicKey;
    const controlDatabase = this.requireControlDatabase();
    const stampId = generateStampId(record.peerId);
    const digestBytes = uint8ArrayFromString(deviceTokenAddDigest(this.config.partyId, { ...record, stampId }), 'base64url');
    const signature = await this.withOwnerSign('Publish this machine\'s push token', sign, (approved) => approved(digestBytes));
    await controlDatabase.execWrite(`
      insert into CadreControl.DeviceToken (PeerId, Platform, Token, UpdatedAt, Sig, StampId)
        with context OwnerKey = ?, Signature = ?
        values (?, ?, ?, ?, ?, ?)
    `, [ownerKey, signature, record.peerId, record.platform, record.token, record.updatedAt, record.sig, stampId], 'device-token-insert');
    log('Device token inserted (owner-signed): %s', record.peerId);
  }

  /**
   * Owner-signed DELETE of a peer's `DeviceToken` row (logout / token
   * invalidation). The `DeviceToken.AuthorizedDelete` constraint validates an owner
   * signature over the 'remove'-tagged digest bound to the STORED row's
   * (PeerId, StampId) — deliberately distinct from the insert digest, so a captured
   * insert approval can never be replayed to clear a token. Like {@link removePeer}
   * for `CadrePeer`, clearing a token requires the owner key.
   *
   * The delete and the `Revocation` tombstone retiring the row's `StampId` commit in
   * ONE transaction — `DeviceToken.RevocationRecorded` refuses a bare delete, and
   * without the tombstone the stamp would free up and the never-expiring insert
   * approval (which the cleared device holds a copy of) would re-seat the token. The
   * tombstone carries its OWN owner signature: retiring a stamp permanently forecloses
   * that row, so it is an owner action in its own right.
   *
   * Both digests, the stamp read, and the transaction come from
   * {@link ControlDatabase.deleteDeviceToken} — one shared implementation across
   * `CadrePeer` / `DeviceToken` / `Strand` / `ValidationKey`. What stays here is the
   * owner-signer precondition; a no-op on an already-absent row is the shared body's
   * behavior, and unlike {@link removePeer} nothing here rides on it.
   */
  async deleteDeviceToken(peerId: string, sign?: OwnerSign): Promise<void> {
    // Fail fast on a signerless service BEFORE the DB read, so a non-owner gets the
    // owner-signer error rather than a silent no-op on an absent row.
    const ownerKey = this.requireOwnerSigner().publicKey;
    const controlDatabase = this.requireControlDatabase();
    await this.withOwnerSign(`Clear the push token of ${peerId}`, sign, (approved) =>
      controlDatabase.deleteDeviceToken(peerId, ownerKey, approved));
  }

  /**
   * Return the configured owner signer, or throw if none is set. The single precondition
   * gate for every owner-signed write. {@link removePeer} / {@link reauthorizePeer} read the
   * row from the DB BEFORE they sign, so they call this up front — otherwise a signerless
   * service would either surface the wrong "Control database not initialized" error or,
   * worse, silently no-op when the target row is absent (their early absent return) instead
   * of rejecting.
   */
  private requireOwnerSigner(): OwnerSigner {
    if (!this.config.ownerSigner) {
      throw new Error('Owner signer required to authorize peers');
    }
    return this.config.ownerSigner;
  }

  /** The control database {@link initialize} attached, or a throw. */
  private requireControlDatabase(): ControlDatabase {
    if (!this.controlDatabase) {
      throw new Error('Control database not initialized');
    }
    return this.controlDatabase;
  }

  /**
   * Run `body` with an owner signature function: the caller's `sign` when it passes one (a
   * `CadreNode` action already inside its approval), otherwise one approval of this service's
   * signer for `action`, the plain-words description a prompting signer shows.
   */
  private async withOwnerSign<T>(action: string, sign: OwnerSign | undefined, body: (sign: OwnerSign) => Promise<T>): Promise<T> {
    return await withinOwnerApproval(this.requireOwnerSigner(), { partyId: this.config.partyId, action }, sign, body);
  }

  /**
   * Remove a peer from the cadre by owner signature.
   *
   * The `CadrePeer.AuthorizedDelete` (`check on delete`) constraint validates a
   * signature over the DISTINCT 'remove'-tagged digest
   * `digest('CadreControl.CadrePeer', 'remove', party_id(), old.PeerId, old.StampId)` by an owner
   * key — deliberately NOT the insert voucher digest, so the row's stored `VouchSig` can
   * never be replayed to delete.
   *
   * The delete and the `Revocation` tombstone retiring the row's `StampId` commit in ONE
   * transaction — `CadrePeer.RevocationRecorded` refuses a bare delete, and without the
   * tombstone the stamp would free up and the original admission approval (which never
   * expires, and which the removed peer holds a copy of) would re-seat the row.
   *
   * The tombstone is separately owner-signed (satisfying `Revocation.Authorized`):
   * retiring a stamp evicts that peer party-wide and permanently forecloses re-admitting
   * the row, so it is an owner action in its own right, not a side effect the delete's
   * signature covers.
   *
   * Both digests, the stamp read, the transaction, and the post-commit membership notify
   * come from {@link ControlDatabase.deleteCadrePeer} — one shared implementation across
   * `CadrePeer` / `DeviceToken` / `Strand` / `ValidationKey`. What stays here is the
   * owner-signer precondition and the absent-row gate the notify depends on (below).
   */
  async removePeer(peerId: string, sign?: OwnerSign): Promise<void> {
    // Fail fast on a signerless service BEFORE any DB read: a non-owner cannot sign the
    // remove digest, and this precedence (owner signer, then control DB) is what the
    // unit contract asserts.
    const ownerKey = this.requireOwnerSigner().publicKey;
    const controlDatabase = this.requireControlDatabase();
    // This absent-row gate must stay OUTSIDE the delete, even though the delete repeats it
    // internally: deleteCadrePeer's membership notify fires whenever its body resolves,
    // with no idea whether the body wrote anything, so delegating an absent peer would
    // fire a spurious membership notification.
    // NOTE: deleteCadrePeer re-reads the StampId, so a peer removed by another writer
    // between the two reads no-ops silently yet still notifies. Narrow concurrent-removal
    // window only — the common "already absent" case is caught here.
    const stampId = await controlDatabase.queryCadrePeerStampId(peerId);
    if (stampId === null) {
      log('removePeer: no CadrePeer row for %s (already absent)', peerId);
      return;
    }

    log('Removing peer: %s', peerId);

    await this.withOwnerSign(`Remove the machine ${peerId} from the cadre`, sign, (approved) =>
      controlDatabase.deleteCadrePeer(peerId, ownerKey, approved));

    log('Peer %s removed successfully (stamp retired)', peerId);
  }

  /**
   * Seat `ownerPublicKey` as a further owner, signed by this service's owner signer. The
   * liveness check, the stamp, the signature and the membership notify are
   * {@link ControlDatabase.insertOwnerKeyVouched}'s; what stays here is the owner-signer
   * precondition, checked before any read (see {@link removePeer}).
   *
   * @param label - the user's name for the key, bound into the signature
   *   ({@link ControlDatabase.insertOwnerKey} has the rule).
   * @returns `true` when the row was seated, `false` when the key is already a live owner.
   */
  async addOwner(ownerPublicKey: string, label?: string, sign?: OwnerSign): Promise<boolean> {
    const ownerKey = this.requireOwnerSigner().publicKey;
    const controlDatabase = this.requireControlDatabase();
    // Checked before the approval opens, so a label the row would refuse never prompts the user.
    const storedLabel = ownerKeyLabel(label);
    return await this.withOwnerSign(`Add owner key ${namedOwnerKey(ownerPublicKey, storedLabel)}`, sign, (approved) =>
      controlDatabase.insertOwnerKeyVouched(ownerPublicKey, ownerKey, approved, storedLabel));
  }

  /**
   * Remove `ownerPublicKey` from the owners, signed by this service's owner signer: the delete
   * and its `Revocation` tombstone in one transaction. The by-name refusals (self-removal,
   * the last owner), the digests and the membership notify are
   * {@link ControlDatabase.deleteOwnerKey}'s; what stays here is the owner-signer precondition,
   * checked before any read (see {@link removePeer}).
   *
   * @returns `true` when the row was removed, `false` when the key is not a live owner here.
   */
  async removeOwner(ownerPublicKey: string, sign?: OwnerSign): Promise<boolean> {
    const ownerKey = this.requireOwnerSigner().publicKey;
    const controlDatabase = this.requireControlDatabase();
    return await this.withOwnerSign(`Remove owner key ${ownerPublicKey}`, sign, (approved) =>
      controlDatabase.deleteOwnerKey(ownerPublicKey, ownerKey, approved));
  }

  /**
   * Re-vouch another owner's row under this service's owner signer, so it stands on a remaining
   * owner's signature before the owner that added it is removed
   * ({@link ControlDatabase.revouchOwnerKey}; for `CadreNode.removeOwner` only). What stays
   * here is the owner-signer precondition, checked before any read (see {@link removePeer}).
   *
   * @returns `true` when the row was re-vouched, `false` when the key is not a live owner here.
   */
  async revouchOwner(ownerPublicKey: string, sign?: OwnerSign): Promise<boolean> {
    const ownerKey = this.requireOwnerSigner().publicKey;
    const controlDatabase = this.requireControlDatabase();
    return await this.withOwnerSign(`Re-vouch owner key ${ownerPublicKey}`, sign, (approved) =>
      controlDatabase.revouchOwnerKey(ownerPublicKey, ownerKey, approved));
  }

  /**
   * Remove a machine completely, signed by this service's owner signer: its `CadrePeer` row, its
   * `DeviceToken` row, and the withdrawal of every invitation in `target.inviteKeys`, all in one
   * transaction ({@link ControlDatabase.removeMachine}). What stays here is the owner-signer
   * precondition, checked before any read (see {@link removePeer}).
   */
  async removeMachine(target: Parameters<ControlDatabase['removeMachine']>[0], sign?: OwnerSign): Promise<MachineRemovalWrites> {
    const ownerKey = this.requireOwnerSigner().publicKey;
    const controlDatabase = this.requireControlDatabase();
    return await this.withOwnerSign(`Remove the machine ${target.peerId} from the cadre`, sign, (approved) =>
      controlDatabase.removeMachine(target, ownerKey, approved));
  }

  /**
   * Move this party's membership key in each named strand from its old key to its new one in
   * the control record, one transaction and one approval across all of them
   * ({@link ControlDatabase.swapStrandPartyKeys}): the last step of a party key rotation
   * (`strand-party-key-rotation.ts`). What stays here is the owner-signer precondition.
   */
  async swapStrandPartyKeys(entries: readonly StrandPartyKeySwap[], sign?: OwnerSign): Promise<string[]> {
    const ownerKey = this.requireOwnerSigner().publicKey;
    const controlDatabase = this.requireControlDatabase();
    const where = entries.length === 1 ? `the strand ${entries[0]!.strandId}` : `${entries.length} strands`;
    return await this.withOwnerSign(`Replace this cadre's membership key in ${where}`, sign, (approved) =>
      controlDatabase.swapStrandPartyKeys(entries, ownerKey, approved));
  }

  /**
   * Owner "re-touch" of an existing `CadrePeer` membership row, in one of two modes
   * ({@link CadrePeerRetouchMode}): `'rebroadcast'` bumps `UpdatedAt` and re-vouches the row so
   * it is re-emitted as a fresh, broadcasting transaction — the write-while-alone re-replication
   * primitive (`control-write-ensure-replicated`): a membership row that committed local-only
   * (its block's cluster ≤1 at insert) is pushed to the cohort once it grows — and writes only
   * while the machine has not self-published; `'revouch'` rebinds the voucher to this node's
   * owner key, leaving `UpdatedAt` alone, whether or not the machine has self-published
   * (`CadreNode.removeOwner`).
   *
   * The row read, the mode's decision, the stamp bump, the voucher signature, the write lock,
   * the lost-update retry and the membership notify are
   * {@link ControlDatabase.reauthorizeCadrePeer}'s — including the caveat that it rebinds
   * `VouchOwner` to this node's owner key. What stays here is the owner-signer precondition.
   *
   * @param peerId - the membership row to re-touch.
   * @param mode - re-broadcast or re-vouch.
   * @returns what was found and done ({@link CadrePeerRetouchOutcome}); an absent row, or a
   *   self-published one in `'rebroadcast'` mode, writes nothing and does not throw.
   * @throws if no owner signer is configured (a non-owner cannot
   *   re-sign another peer's row) or the control database is not initialized.
   */
  async reauthorizePeer(peerId: string, mode: CadrePeerRetouchMode, sign?: OwnerSign): Promise<CadrePeerRetouchOutcome> {
    // Fail fast on a signerless service before any DB read (see removePeer): a non-owner
    // cannot re-sign the voucher, and must not silently no-op on an absent row.
    const ownerKey = this.requireOwnerSigner().publicKey;
    const controlDatabase = this.requireControlDatabase();
    const action = mode === 'revouch' ? `Re-vouch the machine ${peerId}` : `Re-issue the membership of ${peerId}`;
    const outcome = await this.withOwnerSign(action, sign, (approved) =>
      controlDatabase.reauthorizeCadrePeer(peerId, mode, ownerKey, approved));
    switch (outcome) {
      case 'absent':
        log('reauthorizePeer(%s): no CadrePeer row for %s (nothing to re-touch)', mode, peerId);
        break;
      case 'self-published':
        log('reauthorizePeer(%s): %s has self-published; its row is its own to refresh', mode, peerId);
        break;
      case 'retouched':
        log('Peer %s re-authorized (%s)', peerId, mode);
        break;
    }
    return outcome;
  }

  /**
   * Owner re-issue of a batch of `Revocation` tombstones: bump each row's
   * `ReissuedAt` so the storage layer re-broadcasts a tombstone that committed
   * while the node was alone. The delete-while-alone counterpart of
   * {@link reauthorizePeer} — a removed row cannot be re-touched (it is gone),
   * but its tombstone can, and every membership read treats a retired stamp as
   * absent.
   *
   * The signatures, the single transaction, and the strictly-monotonic
   * `reissuedAt` contract are {@link ControlDatabase.reissueRevocations}'s. What
   * stays here is the owner-signer precondition.
   *
   * @returns how many tombstones were re-issued (`rows.length` on success).
   * @throws if no owner signer is configured or the control database is not
   *   initialized.
   */
  async reissueRevocations(rows: readonly RevocationRow[], reissuedAt: number, sign?: OwnerSign): Promise<number> {
    // Fail fast on a signerless service before any DB work (see removePeer): a
    // non-owner cannot sign the reissue digests.
    const ownerKey = this.requireOwnerSigner().publicKey;
    const controlDatabase = this.requireControlDatabase();
    return await this.withOwnerSign(`Re-send ${rows.length} removal record(s) to the cadre`, sign, (approved) =>
      controlDatabase.reissueRevocations(rows, reissuedAt, ownerKey, approved));
  }

  /**
   * Owner-signed INSERT of a `CadreInvite` row — an invitation any member machine can redeem
   * on this owner's behalf ({@link ControlDatabase.insertCadreInvite}). The keypair mint, the
   * expiry and use-count defaults, and the bundle the holder receives are
   * `CadreNode.createCadreInvitation`'s; what stays here is the owner-signer precondition and
   * the approval, as {@link insertSelfDeviceToken} keeps them for device tokens.
   *
   * @returns the row as stored, which the invitation bundle carries verbatim.
   * @throws if no owner signer is configured or the control database is not initialized.
   */
  async insertCadreInvite(invite: Parameters<ControlDatabase['insertCadreInvite']>[0], sign?: OwnerSign): Promise<CadreInviteRow> {
    // Fail fast on a signerless service before any DB work (see removePeer).
    const ownerKey = this.requireOwnerSigner().publicKey;
    const controlDatabase = this.requireControlDatabase();
    return await this.withOwnerSign('Create a machine invitation to the cadre', sign, (approved) =>
      controlDatabase.insertCadreInvite(invite, ownerKey, approved));
  }

  /**
   * Owner-signed WITHDRAWAL of a `CadreInvite`: the `Revocation` tombstone over its stamp, with
   * the row kept ({@link ControlDatabase.withdrawCadreInvite}). What stays here is the
   * owner-signer precondition.
   *
   * @returns `true` when this call filed the tombstone, `false` when the row is absent here or
   *   already withdrawn.
   * @throws if no owner signer is configured or the control database is not initialized.
   */
  async withdrawCadreInvite(key: string, sign?: OwnerSign): Promise<boolean> {
    const ownerKey = this.requireOwnerSigner().publicKey;
    const controlDatabase = this.requireControlDatabase();
    return await this.withOwnerSign(`Withdraw the cadre invitation ${key}`, sign, (approved) =>
      controlDatabase.withdrawCadreInvite(key, ownerKey, approved));
  }

  /**
   * Owner-signed INSERT of an `OwnerGrant` row — a grant of ownership any member machine can
   * redeem on this owner's behalf ({@link ControlDatabase.insertOwnerGrant}). The keypair mint,
   * the lifetime default and the bundle the holder receives are `CadreNode.createOwnerGrant`'s;
   * what stays here is the owner-signer precondition and the approval, as for
   * {@link insertCadreInvite}. The label is checked before the approval opens, so one the row
   * would refuse never prompts the user.
   *
   * @returns the row as stored, which the grant bundle carries verbatim.
   * @throws if no owner signer is configured, the control database is not initialized, or the label is too long.
   */
  async insertOwnerGrant(grant: Parameters<ControlDatabase['insertOwnerGrant']>[0], sign?: OwnerSign): Promise<OwnerGrantRow> {
    const ownerKey = this.requireOwnerSigner().publicKey;
    const controlDatabase = this.requireControlDatabase();
    const label = ownerKeyLabel(grant.label);
    const named = label === null ? 'an owner grant' : `the owner grant "${label}"`;
    return await this.withOwnerSign(`Create ${named}: whoever holds it can become an owner of the cadre`, sign, (approved) =>
      controlDatabase.insertOwnerGrant({ ...grant, label }, ownerKey, approved));
  }

  /**
   * Owner-signed WITHDRAWAL of an `OwnerGrant`: the `Revocation` tombstone over its stamp, with
   * the row kept ({@link ControlDatabase.withdrawOwnerGrant}). What stays here is the
   * owner-signer precondition.
   *
   * @returns `true` when this call filed the tombstone, `false` when the row is absent here or
   *   already withdrawn.
   * @throws if no owner signer is configured or the control database is not initialized.
   */
  async withdrawOwnerGrant(key: string, sign?: OwnerSign): Promise<boolean> {
    const ownerKey = this.requireOwnerSigner().publicKey;
    const controlDatabase = this.requireControlDatabase();
    return await this.withOwnerSign(`Withdraw the owner grant ${key}`, sign, (approved) =>
      controlDatabase.withdrawOwnerGrant(key, ownerKey, approved));
  }

  /**
   * Create a seed from the current control network state.
   * The seed contains peer information and is signed by an owner; its `signerKey` is the
   * owner signer's key.
   */
  async createSeed(sign?: OwnerSign): Promise<ControlNetworkSeed> {
    return await this.mintSeed(sign, null);
  }

  /**
   * {@link createSeed}, with `selfRelayAddr` added to this node's own peer entry before the
   * seed is signed: the signature covers every address ({@link seedDigest}), so nothing may
   * be added after it.
   */
  private async mintSeed(sign: OwnerSign | undefined, selfRelayAddr: string | null): Promise<ControlNetworkSeed> {
    const signer = this.config.ownerSigner;
    if (!signer) {
      throw new Error('Owner key required to create seeds');
    }

    if (!this.controlDatabase || !this.libp2pNode) {
      throw new Error('Service not initialized');
    }

    log('Creating seed for party: %s', this.config.partyId);

    // Query all peers from the control database
    const selfPeerId = this.libp2pNode.peerId.toString();
    const peers = await this.queryPeers(selfPeerId);
    if (selfRelayAddr !== null) {
      addSelfRelayAddr(peers, selfPeerId, selfRelayAddr);
    }

    // Create the seed data (without signature)
    const seedData = {
      partyId: this.config.partyId,
      peers,
    };

    // Sign the seed over its canonical byte representation
    const digestBytes = uint8ArrayFromString(seedDigest(seedData), 'base64url');
    const signature = await this.withOwnerSign('Mint a seed for a machine joining the cadre', sign, (approved) => approved(digestBytes));

    const seed: ControlNetworkSeed = {
      ...seedData,
      signature,
      signerKey: signer.publicKey,
    };

    log('Created seed with %d peers', peers.length);
    return seed;
  }

  /**
   * Apply a seed to populate the peer cache and enable connections.
   *
   * Validates the seed signature, then evaluates a trust anchor for the
   * `signerKey` that does NOT come from the seed body: the receiver's
   * node-local {@link SeedBootstrapConfig.trustedOwners} anchor, optionally
   * augmented by pinned keys or TOFU via the configured/overriding
   * `SeedTrustPolicy`. A forged self-signed seed does not pass, and neither does
   * one signed by a key a stranger genesis-inserted into the replicated `OwnerKey` table.
   *
   * A key accepted via a pin/TOFU is persisted into the anchor (the policy says
   * so via `SeedTrustDecision.anchorAs`), so the next seed from that owner is
   * anchored without re-supplying the pin.
   *
   * @param seed - The seed to apply (already transport-decoded).
   * @param options.trustPolicy - Per-call policy override (e.g. a
   *   `pinnedKeyTrustPolicy` built from an operator pin) used instead of the
   *   service-configured default for this seed only.
   */
  async applySeed(
    seed: ControlNetworkSeed,
    options?: { trustPolicy?: SeedTrustPolicy }
  ): Promise<ApplySeedResult> {
    const merged = await this.verifyAndMergeSeed(seed, options);
    if (!merged.success) {
      return merged;
    }
    return { ...merged, ...await this.dialPreferredPeers(seed) };
  }

  /**
   * The first half of {@link applySeed}: check the signature and the signer's trust, then merge
   * the seed's peer addresses into the peer store. Every rejection happens here, so this result is
   * what the inbound handler acks with; the dials that follow cannot change it.
   */
  private async verifyAndMergeSeed(
    seed: ControlNetworkSeed,
    options?: SeedApplyOptions
  ): Promise<ApplySeedResult> {
    if (!this.libp2pNode) {
      return seedRejected('Service not initialized');
    }

    // NOTE: `seed.partyId` is never checked against `config.partyId`. Trust is keyed on
    // `signerKey` vs the anchor, and the anchor a stray-party seed could write into
    // belongs to THIS party, which only a caller-supplied pin for that signer can reach.
    // The one reader of the seed's party is the claim policy, which records it as the
    // party the node now serves (`CadreNodeConfig.claim.record`): a mismatch is still not
    // rejected there because an unclaimed node's own party is a placeholder, and the
    // claim seed is the first thing to name the real one. If any other path ever
    // branches on the seed's partyId (or the anchor becomes multi-party), reject a
    // mismatch here instead.
    log('Applying seed for party: %s', seed.partyId);

    // One digest serves the signature check and the trust context: a claim proof is
    // bound to the seed through the same value the signature covers.
    const digestB64 = seedDigest(seed);
    if (!this.validateSeedSignature(seed, digestB64)) {
      return seedRejected('Invalid seed signature');
    }

    // Evaluate the trust anchor for the signer key. The known-owner set comes
    // from the receiver's NODE-LOCAL anchor — never from the seed itself, and
    // never from the replicated OwnerKey table (a stranger can genesis-insert
    // its own key there and let it replicate into every peer's copy). A node
    // whose anchor was never seeded, with no policy override, sees an empty set
    // and rejects.
    const knownOwnerKeys = this.config.trustedOwners?.all() ?? new Set<string>();
    const policy = options?.trustPolicy ?? this.trustPolicy;
    const decision = await policy.evaluate({
      partyId: seed.partyId,
      signerKey: seed.signerKey,
      knownOwnerKeys,
      // Optional-chained like `dialPreferredPeers`: partial libp2p handles (unit-test doubles)
      // omit `peerId`. A real node always has one, and a proof bound to a real peer id can
      // only fail against '' — the safe direction.
      localPeerId: this.libp2pNode.peerId?.toString() ?? '',
      seedDigest: digestB64,
      claimProof: options?.claimProof,
      remotePeerId: options?.remotePeerId,
    });
    if (!decision.trusted) {
      return seedRejected(decision.reason ?? 'Signer key not trusted by trust policy', decision.code);
    }
    await this.anchorAcceptedSigner(seed.signerKey, decision);

    const peersAdded = await mergeSeedPeers(this.libp2pNode, seed.peers);
    log('Merged seed: %d peers added', peersAdded);
    return { success: true, peersAdded, preferredDialsAttempted: 0, preferredDialsFailed: 0 };
  }

  /**
   * The second half of {@link applySeed}: dial the seed's preferred peers (`SeedPeer.preferred`:
   * the machine that minted it and every always-on machine) to establish connections.
   *
   * Best-effort and COUNTED: a peer that is momentarily down leaves this node seeded but
   * unconnected, which the caller can only see if the outcome is reported (see
   * `ApplySeedResult.preferredDialsFailed`). Recovery is not this loop's job —
   * `CadreNode.dialColdStartBootstrap` retries these same addresses on every control-cohort
   * reconcile pass until the control database has siblings.
   *
   * The inbound handler runs this AFTER it has acked, closed the stream and reported the seed
   * applied ({@link handleSeedStream}), because an unreachable peer can take `dialBudget.totalMs`.
   * The node may stop while these dials are in flight (cadre-cli restarts a claimed node on
   * `seed:applied`): the node's stop aborts the dial in flight and every later one is refused
   * at once (`dialAddr`), and each is counted as failed here.
   */
  private async dialPreferredPeers(seed: ControlNetworkSeed): Promise<PreferredDialCounts> {
    const node = this.libp2pNode;
    if (!node) {
      log('Seed service shut down before its dials; none attempted');
      return { preferredDialsAttempted: 0, preferredDialsFailed: 0 };
    }
    // Self is not dialed: dialing self always throws, which would report a healthy node as
    // "seeded but stranded". Optional-chained: partial libp2p handles (unit-test doubles)
    // omit `peerId`.
    // Every one of a peer's addresses is a candidate, each on its own time limit
    // (`dialPeerAddrs`), so a peer whose first address never answers neither
    // stalls seed application nor goes undialed at its other addresses. The seed's
    // addresses carry no peer id; the dial binds each to the peer's.
    const targets = seedDialTargets(seed, node.peerId?.toString());
    let preferredDialsFailed = 0;
    for (const peer of targets) {
      try {
        const addrs = parseDialAddrs(peer.multiaddrs);

        log('Dialing preferred seed peer: %s (%d addr(s))', peer.peerId, addrs.length);
        await dialPeerAddrs(node, peer.peerId, addrs, this.dialBudget, `Seed dial of ${peer.peerId}`);
      } catch (error) {
        // Counted even when the peer reaches us only through our own relay: this node is still
        // not connected to it, and `preferredDialsFailed` is how the caller learns that.
        preferredDialsFailed++;
        if (error instanceof SelfRelayOnlyError) {
          log('Seed peer %s is reachable only by relaying through this node; waiting for it to reconnect', peer.peerId);
        } else {
          log('Failed to dial peer %s: %o', peer.peerId, error);
        }
        // Continue - not all peers need to be reachable
      }
    }

    log('Dialed preferred seed peers: %d/%d dial(s) failed', preferredDialsFailed, targets.length);
    return { preferredDialsAttempted: targets.length, preferredDialsFailed };
  }

  /**
   * Persist a signer that a pin/TOFU accepted into the node-local anchor, so a
   * later seed from the same owner is anchored without re-supplying the pin
   * or re-prompting. Only the policy decides this happens (`anchorAs` is unset
   * when the key was already anchored, so a plain re-apply writes nothing) and
   * `trust()` is idempotent, keeping the original provenance for a known key.
   *
   * Failure to PERSIST does not fail the seed: `trust()` reflects the key in the
   * in-memory anchor synchronously, so this seed and the rest of the session are
   * unaffected — only durability across a restart is lost, and that is logged.
   * That holds for pins and TOFU, which are re-supplied at the next start; a claim
   * is the opposite case, so `claimSecretTrustPolicy` anchors its signer itself,
   * awaits durability, and never sets `anchorAs` (the type excludes `'claim'`).
   *
   * NOTE: anchoring a key can flip `CadrePeer` rows ALREADY present from
   * unauthorized to authorized, which the write-driven membership-gate refresh
   * (`ControlDatabase.mutateCadrePeer`) cannot see — no row was written. The anchor
   * is mutated from two places: here, on seed application, where both seed paths
   * refresh the gate explicitly afterwards (`CadreNode.applySeed`, `onSeedApplied`);
   * and by the anchor sync (`CadreNode.syncOwnerAnchor`), which runs INSIDE the
   * membership refresh, ahead of the membership read, so its changes are judged by
   * the same pass. If some future path anchors an owner outside both, it owes the
   * same `CadreNode.refreshMembershipGate()` — or the anchor needs its own hub.
   */
  private async anchorAcceptedSigner(signerKey: string, decision: SeedTrustDecision): Promise<void> {
    if (!decision.anchorAs || !this.config.trustedOwners) {
      return;
    }
    try {
      await this.config.trustedOwners.trust(signerKey, decision.anchorAs);
      log('Anchored seed signer %s as %s', signerKey, decision.anchorAs);
    } catch (error) {
      log('Failed to persist accepted seed signer into the trusted-owner anchor: %o', error);
    }
  }

  /**
   * Encode a seed for out-of-band delivery (e.g., QR code, copy/paste).
   */
  encodeSeed(seed: ControlNetworkSeed): string {
    const json = JSON.stringify(seed);
    return uint8ArrayToString(new TextEncoder().encode(json), 'base64url');
  }

  /**
   * Decode a seed from base64url encoding.
   */
  decodeSeed(encoded: string): ControlNetworkSeed {
    const bytes = uint8ArrayFromString(encoded, 'base64url');
    const json = new TextDecoder().decode(bytes);
    return JSON.parse(json) as ControlNetworkSeed;
  }

  /**
   * Deliver a seed directly to a peer via the /sereus/seed/1.0.0 protocol.
   *
   * `target` is a multiaddr string, dialed as given, or a peer id with its addresses
   * ({@link SeedDeliveryTarget}). For the second, the connection is formed first and on
   * its own limits ({@link connectForDelivery}): an open one is reused, otherwise each
   * address is dialed in turn, so one that never answers cannot use up the time a later
   * one needed. Its addresses are also merged into the peer store, so identify and later
   * dials see them. A peer id with no addresses is dialed by id, which reuses an open
   * connection or tries the peer store's addresses. `options.claimProof` rides beside
   * the seed in the message when the target is a brand-new node being claimed
   * (`claim-proof.ts`).
   *
   * Sender hardening: the request — opening the stream (with its dial, for the forms
   * that dial by `dialProtocol`), write, ack read — is bounded by {@link seedDeliverTimeoutMs},
   * and the ack is capped at {@link MAX_SEED_SIZE}. The target is a NOT-YET-TRUSTED node the
   * instigator chose to dial during onboarding, so an unbounded read here is strictly more
   * exposed than the membership-gated receiver paths: without the bound a target that accepts
   * the stream and never replies parks this call forever, and one that streams arbitrary bytes
   * as a fake ack exhausts memory. A peer id with addresses can therefore take up to
   * `dialBudget.totalMs` plus {@link seedDeliverTimeoutMs} (114.5 s at the default declared
   * link) when none of its addresses answers.
   *
   * @throws {PeerUnreachableError} for a peer id with addresses, when no connection to it
   *   formed; nothing was sent. Anything else thrown after the connection formed means the
   *   node was reached and the exchange failed.
   */
  async deliverSeed(
    target: SeedDeliveryTarget,
    seed: ControlNetworkSeed,
    options?: { claimProof?: string },
  ): Promise<SeedAckMessage> {
    if (!this.libp2pNode) {
      throw new Error('Service not initialized');
    }
    const label = typeof target === 'string' ? target : target.peerId;
    log('Delivering seed to: %s', label);

    const openStream = await this.seedStreamOpener(this.libp2pNode, target);
    return await withDeadline(
      this.seedDeliverTimeoutMs,
      `Seed delivery to ${label}`,
      (signal) => this.sendSeed(openStream, seed, options?.claimProof, signal),
    );
  }

  /**
   * The part of {@link deliverSeed} that runs before its deadline: how the delivery's stream
   * will be opened, with any connection it needs already formed.
   */
  private async seedStreamOpener(node: Libp2p, target: SeedDeliveryTarget): Promise<SeedStreamOpener> {
    if (typeof target === 'string') {
      const addr = multiaddr(target);
      // NOTE: this one-address form goes through libp2p's dial queue, which joins it to any dial
      // of the same peer in flight and then waits on that job's address, not this one. Nothing is
      // skipped (there is one address), only delayed; if a seed delivered to a bare multiaddr is
      // ever seen timing out while something else dials that peer, open it with `dialAddr`.
      return (signal) => node.dialProtocol(addr, SEED_PROTOCOL, { signal });
    }
    const peerId = peerIdFromString(target.peerId);
    const addrs = deliveryDialAddrs(target.peerId, target.multiaddrs);
    await mergeSeedPeers(node, [{ peerId: target.peerId, multiaddrs: target.multiaddrs, preferred: false }]);
    if (addrs.length === 0) {
      return (signal) => node.dialProtocol(peerId, SEED_PROTOCOL, { signal });
    }
    const connection = await this.connectForDelivery(node, peerId, addrs);
    return (signal) => connection.newStream(SEED_PROTOCOL, { signal });
  }

  /**
   * A connection to `peerId` for {@link deliverSeed}, from {@link dialPeerAddrs}: one already
   * open without relay limits, or one dialed from `addrs` — each address on
   * `dialBudget.perAddressMs`, the whole peer within `dialBudget.totalMs`, direct addresses
   * first, then relayed, then WebRTC, and the given order within each group.
   *
   * @throws {PeerUnreachableError} when no connection formed, with the dial's error as `cause`.
   */
  private async connectForDelivery(node: Libp2p, peerId: PeerId, addrs: readonly Multiaddr[]): Promise<Connection> {
    // NOTE: a relayed address can return a limited connection, on which `sendSeed`'s stream
    // open then fails as a plain error rather than `PeerUnreachableError`, though nothing was
    // sent. Claim codes carry no relay addresses today; if a delivery target ever may, count a
    // limited connection as unreachable here.
    try {
      return await dialPeerAddrs(node, peerId.toString(), addrs, this.dialBudget, `Seed delivery dial of ${peerId}`);
    } catch (error) {
      throw new PeerUnreachableError(peerId.toString(), error);
    }
  }

  /**
   * Open one stream to the target, send the seed frame, half-close, and read the ack.
   *
   * `signal` is the deadline from {@link deliverSeed}: it goes to `openStream` so a
   * timeout while dialing or opening the stream aborts it, and into {@link exchangeFrame}
   * so a timeout after the stream is open resets it — releasing the otherwise unbounded
   * ack-read.
   *
   * Deliberately NOT `runOnLimitedConnection`: a wake sets it because a wake is a
   * tiny frame over a relay, whereas a seed is up to 1MB, so a relayed address that
   * forms only a limited connection fails here when the stream is opened. Changing
   * that is a separate decision.
   */
  private async sendSeed(
    openStream: SeedStreamOpener,
    seed: ControlNetworkSeed,
    claimProof: string | undefined,
    signal: AbortSignal,
  ): Promise<SeedAckMessage> {
    const rawStream = await openStream(signal);

    const message: SeedMessage = {
      partyId: seed.partyId,
      peers: seed.peers,
      signature: seed.signature,
      signerKey: seed.signerKey,
      ...(claimProof !== undefined ? { claimProof } : {}),
    };

    const ack = await exchangeFrame(
      rawStream as unknown as ControlStream,
      signal,
      message,
      (stream) => this.readSeedAck(stream),
      'Seed delivery aborted by timeout',
    );

    log('Seed delivery response: accepted=%s', ack.accepted);
    return ack;
  }

  /**
   * Read the ack frame a delivery target writes back, bounded by
   * {@link seedDeliverTimeoutMs} and capped at {@link MAX_SEED_SIZE} — an
   * untrusted target must not be able to stream unlimited bytes as a fake ack.
   * Decoding runs inside {@link exchangeFrame}'s `try`, so a malformed or
   * non-JSON ack resets the stream rather than leaking it.
   */
  private async readSeedAck(stream: ControlStream): Promise<SeedAckMessage> {
    return await readJsonFrame<SeedAckMessage>(stream, {
      maxBytes: MAX_SEED_SIZE,
      timeoutMs: this.seedDeliverTimeoutMs,
      label: 'Seed ack',
    });
  }

  /**
   * This node's one relayed address for a seed, or null when it holds no reservation:
   * {@link firstRelayedAddr} of its announced addresses, so the plain relayed address
   * is named ahead of a WebRTC one that needs ICE after the same relay hop.
   */
  async getRelayAddress(): Promise<string | null> {
    if (!this.libp2pNode) {
      return null;
    }

    return firstRelayedAddr(this.libp2pNode.getMultiaddrs().map(addr => addr.toString()));
  }

  /**
   * Validate a seed's signature.
   *
   * @param digestB64 - The seed's {@link seedDigest}, when the caller already computed it
   *   (`verifyAndMergeSeed` shares one digest between this check and the trust context).
   */
  validateSeedSignature(seed: ControlNetworkSeed, digestB64 = seedDigest(seed)): boolean {
    try {
      // The digest is over the shared canonical payload, so verification is
      // independent of key order; the payload is the fixed `{ partyId, peers }`
      // the producer emits.
      return verify(
        digestB64,
        seed.signature,
        seed.signerKey,
        'ed25519',
        'base64url',
        'base64url',
        'base64url'
      );
    } catch (error) {
      log('Seed signature validation failed: %o', error);
      return false;
    }
  }

  /**
   * The peers a seed `minterPeerId` mints carries: the control database's own projection
   * ({@link ControlDatabase.querySeedPeers}, shared with the cadre invitation redemption
   * reply), which reads through the revocation filter and marks the minter and every
   * always-on machine preferred — a dial hint, not a trust decision.
   */
  private async queryPeers(minterPeerId: string): Promise<SeedPeer[]> {
    if (!this.controlDatabase) {
      return [];
    }
    return await this.controlDatabase.querySeedPeers(minterPeerId);
  }

  /**
   * Register the seed protocol handler. The inbound closure just delegates to
   * {@link handleSeedStream} — extracted as a method so it has a unit-test seam
   * (mirroring wake's `handleStream`) the inline closure never had.
   */
  private async registerProtocolHandler(libp2pNode: Libp2p): Promise<void> {
    await libp2pNode.handle(SEED_PROTOCOL, async (rawStream: unknown, rawConnection: unknown) => {
      const remotePeerId = (rawConnection as Connection).remotePeer.toString();
      await this.handleSeedStream(rawStream as ControlStream, remotePeerId);
    });

    log('Registered seed protocol handler: %s', SEED_PROTOCOL);
  }

  /**
   * Read one inbound seed frame, verify and merge it, write the ack and close the
   * stream, report the seed applied, then dial the seed's preferred peers.
   *
   * The ack, the close and `onSeedApplied` come BEFORE those dials: an unreachable peer
   * can hold a dial for `dialBudget.totalMs` (86 s at the default declared link), which is
   * not link time and does not belong inside the sender's delivery deadline, nor ahead of
   * a claimed node's restart (which stops this node, so its dials would be wasted). The
   * close is what releases the sender, which reads the ack to end-of-stream, and it is
   * awaited before `onSeedApplied`, so the ack is flushed before anything the callback
   * starts. The stream stays counted in {@link activeStreams} through the dials, so
   * {@link maxConcurrentSeeds} still bounds concurrent dial phases.
   *
   * Hardened against a buggy/compromised own-cadre node: a concurrency cap (over
   * {@link maxConcurrentSeeds}, reply without applying), a read timeout (a peer
   * that never half-closes is aborted inside `readStreamToEnd`), and the existing
   * malformed/oversized-frame guard — all reported as a non-accepting
   * {@link SeedAckMessage} rather than a dropped/hung stream.
   *
   * NOTE: a receiver configured with an interactive trust-on-first-use policy asks a
   * human before acking, and that wait sits inside the sender's delivery deadline. If
   * TOFU is ever used on this wire path, ack "pending" or move the confirmation out of
   * the exchange.
   */
  private async handleSeedStream(stream: ControlStream, remotePeerId: string): Promise<void> {
    log('Incoming seed delivery from: %s', remotePeerId);

    if (this.activeStreams >= this.maxConcurrentSeeds) {
      log('Rejecting seed from %s: %d concurrent streams at cap %d', remotePeerId, this.activeStreams, this.maxConcurrentSeeds);
      await replyAndClose(stream, { accepted: false, reason: 'Too many concurrent seed deliveries' } satisfies SeedAckMessage, 'Seed');
      return;
    }

    this.activeStreams++;
    let acked = false;
    try {
      const { seed, claimProof } = await this.readSeedFrame(stream);
      this.eventCallbacks.onSeedReceived?.(seed.partyId, remotePeerId);

      const merged = await this.verifyAndMergeSeed(seed, { claimProof, remotePeerId });
      acked = true;
      await replyAndClose(
        stream,
        { accepted: merged.success, reason: merged.error, code: merged.code } satisfies SeedAckMessage,
        'Seed',
      );

      if (merged.success) {
        this.eventCallbacks.onSeedApplied?.(seed.partyId, merged.peersAdded, seed);
        await this.dialPreferredPeers(seed);
      } else {
        this.eventCallbacks.onSeedError?.(seed.partyId, merged.error ?? 'Unknown error');
      }
    } catch (error) {
      log('Error handling seed delivery: %o', error);
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      this.eventCallbacks.onSeedError?.(this.config.partyId, errorMessage);
      // Once acked the stream is closed, so a later failure has no reply to make.
      if (!acked) {
        await replyAndClose(stream, { accepted: false, reason: errorMessage } satisfies SeedAckMessage, 'Seed');
      }
    } finally {
      this.activeStreams--;
    }
  }

  /**
   * Read the inbound seed frame to EOF (bounded and size-capped) and decode it. The
   * claim proof comes back beside the seed: it is not part of what the owner signed, so
   * `ControlNetworkSeed` does not carry it.
   */
  private async readSeedFrame(stream: ControlStream): Promise<{ seed: ControlNetworkSeed; claimProof?: string }> {
    const message = await readJsonFrame<SeedMessage>(stream, {
      maxBytes: MAX_SEED_SIZE,
      timeoutMs: this.seedReadTimeoutMs,
      label: 'Seed',
    });
    return {
      seed: {
        partyId: message.partyId,
        peers: message.peers,
        signature: message.signature,
        signerKey: message.signerKey,
      },
      claimProof: message.claimProof,
    };
  }

  /**
   * Shutdown the service.
   */
  async shutdown(): Promise<void> {
    if (this.libp2pNode) {
      await this.libp2pNode.unhandle(SEED_PROTOCOL);
    }
    this.libp2pNode = null;
    this.controlDatabase = null;
    log('SeedBootstrapService shutdown');
  }

  // ============================================================================
  // Helper Functions for Common Scenarios
  // ============================================================================

  /**
   * Add a drone to the cadre (phone/server adds provider-hosted node).
   *
   * Use this when you've spawned a drone via provider API and received its
   * peer ID and multiaddrs. This method:
   * 1. Authorizes the drone peer
   * 2. Creates a seed including all current peers
   * 3. Returns the seed for sending to provider API
   *
   * Nothing here dials the drone or remembers its addresses beyond the unsigned
   * `CadrePeer` row, which no resolver accepts. `CadreNode.addDrone` is the entry
   * point that also retains them as a durable dial target, so the adder's
   * reconcile pass can open the connection — the drone cannot dial an owner that
   * does not listen. Call `CadreNode.reconcileControlCohort()` after delivering
   * the seed to dial at once.
   *
   * The vouch and the seed are one owner approval.
   *
   * @param options - Drone peer info from provider API
   * @returns Seed and encoded seed for drone initialization
   */
  async addDrone(options: AddDroneOptions, sign?: OwnerSign, write?: ControlWriteOptions): Promise<PreparedSeed> {
    const { dronePeerId, droneMultiaddrs } = options;

    log('Adding drone: %s', dronePeerId);

    const seed = await this.withOwnerSign(`Add the machine ${dronePeerId} to the cadre`, sign, async (approved) => {
      // 1. Authorize the new drone peer
      await this.authorizePeer({ peerId: dronePeerId, multiaddrs: droneMultiaddrs }, approved, write);
      // 2. Create seed with current state
      return await this.createSeed(approved);
    });

    // 3. Encode for transport
    const encodedSeed = this.encodeSeed(seed);

    log('Drone %s added, seed created with %d peers', dronePeerId, seed.peers.length);

    return { seed, encodedSeed };
  }

  /**
   * Add a phone to the cadre with relay support.
   *
   * Use this when both nodes are NAT'd (phone-to-phone). This method:
   * 1. Authorizes the new phone peer
   * 2. Creates a seed with relay addresses for dialing
   *
   * The vouch and the seed are one owner approval.
   *
   * @param phonePeerId - Peer ID of the new phone
   * @returns Seed with relay addresses for out-of-band delivery
   */
  async addPhoneWithRelay(phonePeerId: string, sign?: OwnerSign, write?: ControlWriteOptions): Promise<PreparedSeed> {
    log('Adding phone with relay: %s', phonePeerId);

    const relayAddr = await this.getRelayAddress();
    const seed = await this.withOwnerSign(`Add the phone ${phonePeerId} to the cadre`, sign, async (approved) => {
      // 1. Authorize the new phone peer (no multiaddrs - NAT'd)
      await this.authorizePeer({ peerId: phonePeerId }, approved, write);
      // 2. Create seed - with our relay address in our own entry, when we have one
      return await this.mintSeed(approved, relayAddr);
    });

    const encodedSeed = this.encodeSeed(seed);

    log('Phone %s added with relay, seed created', phonePeerId);

    return { seed, encodedSeed };
  }
}
