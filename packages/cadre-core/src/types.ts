import type { ConnectionGater, Libp2p, PeerId, PrivateKey } from '@libp2p/interface';
import type { CircuitRelayServerInit } from '@libp2p/circuit-relay-v2';
import type { ConnectionCountField, Libp2pConnectionLimits, Libp2pConnectionMonitorInit, Libp2pTransports, NodeStorage, NoiseCryptoInterface } from '@optimystic/db-p2p';
import type { CollectionChangeListener, IBlockDurabilityNotifier, ICohortReachability, IKeyNetwork, IPeerNetwork, IRepo } from '@optimystic/db-core';
import type { PeerJoinBackfillConfig } from './peer-join-backfill.js';
import type { StrandReactivityConfig } from './strand-reactivity.js';
import type { StrandRevocationEnforcementConfig } from './strand-revocation-enforcer.js';
import type { StrandPartyMachineRefusalEvent } from './strand-refusal-report.js';
import type { StrandAdmissionStalledEvent } from './strand-admission-protocol.js';
import type { StrandMembershipReconciliationConfig } from './strand-membership-reconciler.js';
import type { StrandFirstSyncConfig, StrandSyncPhase } from './strand-first-sync-gate.js';
import type { StrandSeat, StrandSeatUnobtainableReason } from './strand-seat-outcome.js';
import type { StrandDatabase } from './strand-database.js';
import type { StrandCommitDurability, StrandCommitHeld } from './strand-commit-durability.js';
import type { StrandActivityDetected } from './strand-activity-detector.js';
import type { StrandOfflineConfig, StrandOfflineStatus, StrandQueueState } from './strand-offline.js';
import type { StrandAppSchemaDeferred } from './strand-app-schema-report.js';
import type { SeedTrustPolicy } from './seed-trust-policy.js';
import type { KeyStore, KeyId } from './key-store.js';
import type { TrustedOwnerStore, TrustSource } from './trusted-owner-store.js';
import type { BootstrapPeerStore } from './bootstrap-peer-store.js';
import type { StrandNetworkStateStore } from './strand-network-state.js';
import type { StrandListenPortStore } from './strand-listen-port-store.js';
import type { ActionProgress } from './action-progress.js';
import type { ActionProgressStore } from './action-progress-store.js';
import type { ControlCommitDurability, ControlCommitHeld } from './control-commit-durability.js';
import type { StrandWsListener } from './strand-shared-ws-port.js';
import type { EnrolledMachineStore } from './enrolled-machine-store.js';
import type { JoinedStrandStore } from './joined-strand-store.js';
import type { PushNotifier } from './push-notifier.js';
import type { CadreInviteSignedFields, OwnerGrantSignedFields, RevocableTable, StrandPeerRole } from './control-authorization.js';
export type { StrandPeerRole } from './control-authorization.js';
import type { FoundingInvite } from './control-database.js';
import type { CadreInvitation } from './cadre-invite-protocol.js';
import type { OwnerGrantBundle } from './owner-grant-protocol.js';
import type { RedemptionAddressOutcome } from './member-redemption.js';
import type { ControlRetryAbandonment } from './control-retry.js';
import type { FormationRejectionCode } from './strand-formation-rejection.js';
import type { ListenTransportOptions } from './relay-addrs.js';
import type { PortReach } from './public-address.js';
import type { NodeClass, PublishedProfile } from './node-class.js';
import type { NodeRoles } from './node-roles.js';
import type { NodeExtensionEntry } from './node-extension.js';

/**
 * Extended Libp2p node with the attachments db-p2p's createLibp2pNode adds after node
 * creation (not surfaced on the base Libp2p type).
 */
export interface Libp2pNodeWithRepo extends Libp2p {
  /**
   * The repo this node coordinates writes to its own blocks through. Optional because a
   * **client** node (`servesBlocks: false`, built for a strand on a node whose
   * `strandCohortMember` role is off) stores no blocks and so carries none; the control node
   * always has one, and `createControlNode` throws if it does not.
   */
  coordinatedRepo?: IRepo;
  /**
   * The node's key-addressed peer network, attached by db-p2p's factory alongside
   * `coordinatedRepo` (`libp2p-node-base.ts`). Optional deliberately: the base
   * factory always assigns it, but it is not part of the upstream node type, so
   * declaring it required would be a claim this repo cannot enforce. The strand
   * backfill (`peer-join-backfill.ts`) logs once and stays inert when it is absent. Its
   * `findCluster` is what the offline queue's party-machine gate (`strand-party-machines.ts`)
   * reads a block's cohort from.
   */
  keyNetwork?: IPeerNetwork & Pick<IKeyNetwork, 'findCluster'>;
  /**
   * The node's reachability gate for its offline queue (Optimystic's
   * `OptimysticNodeAttachments.cohortReachability`). Optional for the same reason as
   * `keyNetwork`; a node offering offline mode composes its party-machine gate over it, and
   * builds none when it is absent.
   */
  cohortReachability?: ICohortReachability;
  /**
   * The node's block store, attached by the same factory (Optimystic's
   * `OptimysticNodeAttachments.storageRepo`), narrowed to the storage-wide change feed: it
   * fires for every block that lands in this node's store, a push or a commit. Optional for
   * the same reason as `keyNetwork`; the first-sync gate (`strand-first-sync-gate.ts`) wakes
   * on it, and logs once and probes on its backstop alone when it is absent. Its other feed says
   * when every machine assigned a block holds it, which settles what an action waits for.
   */
  storageRepo?: { onAnyCollectionChange(listener: CollectionChangeListener): () => void } & IBlockDurabilityNotifier;
  /**
   * Tells the node a peer holds a block at a revision or later (Optimystic's
   * `OptimysticNodeAttachments.reportBlockHeld`), so its under-replication drain and rebalance
   * monitor do not push that peer the same block again. Optional for the same reason as
   * `keyNetwork`; the join catch-up (`peer-join-backfill.ts`) reports each block a peer accepted.
   */
  reportBlockHeld?: (blockId: string, rev: number, peerId: string) => Promise<void>;
}

/**
 * Strand filter configuration - determines which strands this node participates in
 */
export type StrandFilter =
  | { mode: 'all' }                           // All strands (default for servers)
  | { mode: 'sAppId'; sAppId: string }        // Only strands for specific sApp
  | { mode: 'strandId'; strandId: string }    // Single specific strand
  | { mode: 'none' };                         // Control network only

/**
 * Latency hint for strand hibernation behavior
 */
export type LatencyHint = 'realtime' | 'interactive' | 'background' | 'archive';

/**
 * Hibernation timeout configuration per latency hint (in milliseconds)
 */
export interface HibernationTimeouts {
  /** Time before transitioning from active to idle */
  idleTimeout: number;
  /** Time before transitioning from idle to hibernating */
  hibernateTimeout: number;
  /**
   * Base interval for the FIRST check-in after hibernating. Successive
   * no-activity check-ins escalate this delay by {@link checkInBackoffFactor}
   * (see {@link HibernationManager}'s self-rescheduling check-in chain).
   */
  checkInInterval: number;
  /**
   * Multiplier applied to the check-in delay after each check-in that finds no
   * pending activity (must be >= 1; 1 disables escalation). Default 2 →
   * doubling: base, base×2, base×4, … until {@link checkInMaxInterval}.
   */
  checkInBackoffFactor: number;
  /**
   * Upper bound on the escalating check-in delay — the concrete realization of
   * the architecture's "minutes → hours → days" ceiling for this hint. Backoff
   * never schedules a delay longer than this.
   */
  checkInMaxInterval: number;
}

/**
 * Default hibernation timeouts per latency hint.
 *
 * `checkInInterval` is the BASE delay; `checkInMaxInterval` is the per-hint
 * ceiling the exponential backoff escalates toward (interactive minutes→~1h,
 * background minutes→~6h, archive ~1h→~3 days).
 */
export const HIBERNATION_TIMEOUTS: Record<LatencyHint, HibernationTimeouts> = {
  realtime: {
    idleTimeout: Infinity,        // Never idle
    hibernateTimeout: Infinity,   // Never hibernate
    checkInInterval: Infinity,    // N/A
    checkInBackoffFactor: 2,
    checkInMaxInterval: Infinity  // N/A
  },
  interactive: {
    idleTimeout: 5 * 60 * 1000,   // 5 minutes
    hibernateTimeout: 15 * 60 * 1000, // 15 minutes after idle
    checkInInterval: 30 * 1000,   // base: 30 seconds
    checkInBackoffFactor: 2,
    checkInMaxInterval: 60 * 60 * 1000 // cap: ~1 hour
  },
  background: {
    idleTimeout: 1 * 60 * 1000,   // 1 minute
    hibernateTimeout: 5 * 60 * 1000,  // 5 minutes after idle
    checkInInterval: 5 * 60 * 1000,   // base: 5 minutes
    checkInBackoffFactor: 2,
    checkInMaxInterval: 6 * 60 * 60 * 1000 // cap: ~6 hours
  },
  archive: {
    idleTimeout: 10 * 1000,       // 10 seconds
    hibernateTimeout: 30 * 1000,  // 30 seconds after idle
    checkInInterval: 60 * 60 * 1000,  // base: 1 hour
    checkInBackoffFactor: 2,
    checkInMaxInterval: 3 * 24 * 60 * 60 * 1000 // cap: ~3 days
  }
};

/**
 * Storage configuration for a node: how to open one scope's storage, and how much of this
 * machine the operator gave each network.
 */
export interface StorageConfig {
  /**
   * Open all of one scope's storage — the block store, the key-value store and the blob piece
   * store, as the one {@link NodeStorage} value Optimystic takes.
   *
   * **The argument is an opaque scope key.** Use it directly as a file name, directory
   * name or database name: every key stays within `[a-z0-9._-]`, so no escaping is
   * needed and none should be assumed, and two different keys are two different names
   * even on a filesystem that ignores case (Windows, macOS). Do not parse it;
   * `controlStorageScope` / `isControlStorageScope` (`storage-scope.ts`) are the supported
   * way to mint and recognize the control key. The control key holds the charset by
   * lowercase hex encoding; a strand's key — its strand id, which may have replicated in
   * from another node in the party — holds it because
   * `StrandInstanceManager.startStrand` runs `assertStrandScopeKey` on every launch and
   * refuses a strand that fails it.
   *
   * **Called once per scope per runtime lifetime.** The scopes are the control database
   * (once per `CadreNode.start()`) and each strand id (once per `startStrand`), a CLIENT
   * strand included — a client serves no blocks, but it keeps its own blob records, blob
   * pieces, owed-blob ledger and clock high-water mark. Hibernation — `quiesceStrand` then
   * `resumeStrand` — reuses the storage already opened for that strand and does NOT
   * re-enter this callback.
   *
   * **The control scope is party-specific.** It is `controlStorageScope(partyId)`, not a
   * fixed string, because the control database holds one party's own records — its
   * strands, owner keys, peers, invitations, revocations. Two parties on one device ask
   * for two different keys and MUST get two different stores, or a node started for one
   * party reads the other's rows as its own.
   *
   * It IS re-entered for a scope after that scope's runtime has stopped
   * (`stopStrand`, or a `stop()` then `start()` cycle on one `CadreNode`), so it must
   * be able to hand back storage over the same durable location a second time, as the
   * same object or a new one.
   *
   * **cadre-core closes nothing it is handed** — which is why this returns `NodeStorage`
   * and not Optimystic's `OpenNodeStorage`: cadre-core cannot close what it cannot see a
   * `close()` on. Keep the `OpenNodeStorage` your platform factory returned and close it
   * yourself once the node has stopped (the CLI at process exit, the edge node in
   * `EdgeNodeStorage.close()`). cadre-core releases only its own read-cache lease over
   * the block store. A hibernated strand therefore keeps its storage handle, and a resume
   * reuses it.
   *
   * There is no single-instance form. One `NodeStorage` shared by every scope would put one
   * party's control database in another's store, `levelDbNodeStorage` refuses a second open
   * over one handle outright, and an `OpenNodeStorage` carries a `close()` a shared instance
   * would have closed once per scope. An embedder that genuinely wants sharing gets it from
   * the platform factory instead — `fileNodeStorage` hands back one set of stores per
   * directory, counted by holder.
   *
   * For Node.js, `fileNodeStorage` from `@optimystic/db-p2p-storage-fs`:
   * ```typescript
   * import { fileNodeStorage } from '@optimystic/db-p2p-storage-fs';
   * storage: { open: async (scope) => fileNodeStorage(`./data/${scope}`) }
   * ```
   *
   * For React Native, `levelDbNodeStorage` from `@optimystic/db-p2p-storage-rn` over an
   * open LevelDB handle (see `openOptimysticRNDb` over `@optimystic/rn-leveldb`):
   * ```typescript
   * import { levelDbNodeStorage } from '@optimystic/db-p2p-storage-rn';
   * storage: { open: async (scope) => levelDbNodeStorage(await openDb(`sereus-${scope}`)) }
   * ```
   *
   * For in-memory storage (testing), `memoryNodeStorage` from `@optimystic/db-p2p` —
   * memoized per scope if a restart must read what the previous lifetime wrote.
   */
  open(scope: string): Promise<NodeStorage>;
  /**
   * How many bytes of this machine the operator gave each network this node serves, passed to
   * Optimystic unchanged as `storageAllotment.bytes` — to the control node and to every strand
   * node alike, not divided between them.
   *
   * So with N strands running, a machine can hold up to (N+1) times this figure before any one
   * node reports itself full: the number bounds ONE network's share of the machine, not the
   * machine. On a Node host the file backend reports free space too, which each node measures
   * against as well, so the disk still cannot be filled past its own size. It is not divided
   * because a node's allotment is fixed when the node is constructed while the strand count
   * changes as the node runs: any division would be stale for the nodes already built, or would
   * force a node rebuild on every strand launch. See `docs/cadre/node.md` → "The storage
   * allotment".
   *
   * What it changes today is each node's blob read-cache budget (the smallest of Optimystic's
   * 256 MiB cap, an eighth of this figure, and what the node's other use leaves) and the refusal
   * of writes above 0.95 of it. Optimystic's ring move-in, move-out and released-block sweep stay
   * inert on a Sereus node, because every Sereus node turns the rebalance reaction off wherever
   * its peer-join catch-up is armed.
   *
   * Absent means "as much as the backend reports free", which on a backend that reports none
   * (SQLite, LevelDB, memory) means the node cannot tell how full it is and says so in one
   * start-up warning. Anything but an integer above 0 throws at node construction: cadre-core
   * passes the number through and validates nothing of it, so that refusal has one home.
   */
  allotmentBytes?: number;
}

/**
 * The counts in `NodeOptions.connectionManager` that are counts rather than deadlines — cadre
 * owns the deadlines in that type and derives them from the declared link, so only these are a
 * host's to state ({@link NetworkConfig.connectionCounts}).
 */
export type ConnectionCounts = Pick<Libp2pConnectionLimits, ConnectionCountField>;

/**
 * Network configuration for libp2p
 */
export interface NetworkConfig {
  /**
   * Addresses this machine's libp2p nodes bind. Omitted, `@optimystic/db-p2p`'s own
   * default (`/ip4/0.0.0.0/tcp/0`) applies; `[]` means "cannot listen" and is honored
   * as written (React Native hosts rely on that).
   *
   * The machine runs one control node plus one node per strand, so a FIXED port here
   * can only belong to one of them. The control node binds it as configured; each
   * strand node binds the same entry with its port rewritten to `0`, keeping the
   * interface and transport (`/ws`, a specific-interface bind). A
   * `<relay>/p2p-circuit` entry is untouched — the port inside it is the relay's, not
   * a local bind. See `strand-network-config.ts`.
   *
   * **Only TCP, WebSocket (`/ws`, `/wss`) and circuit-relay addresses are bindable**
   * unless {@link transports} supplies the factories for something else. A `/ws` entry
   * switches the WebSocket transport on by itself; anything else — `/quic-v1`,
   * `/webrtc`, `/webtransport` — refuses node start naming the address and the libp2p
   * package it would need, rather than being dropped in silence by libp2p's transport
   * manager. See `relay-addrs.ts` → `resolveTransportOptions`.
   */
  listenAddrs?: string[];
  /**
   * Addresses to advertise to peers **instead of** `listenAddrs` — for a node behind
   * NAT or a reverse proxy that is reachable at a different address than it binds
   * (e.g. `mynode.example.com:4001` in front of a `0.0.0.0:4001` listener). Reaches
   * libp2p's `addresses.announce` via `@optimystic/db-p2p`'s `NodeOptions.announceAddrs`.
   *
   * **Applies to this machine's CONTROL node only.** Strand nodes drop it: any concrete
   * entry names a port, and that port is the control node's, so a strand node
   * advertising it would send peers to the wrong node (`strand-network-config.ts`).
   * Entries are still validated at node start whichever node ends up using them.
   *
   * **A non-empty value REPLACES the advertised set entirely.** Observed addresses,
   * and the `/p2p-circuit` address earned from a {@link relayAddrs} reservation, are
   * all dropped from what peers are told — so a node configured with both this and
   * `relayAddrs` stops being reachable through its relay. `CadreNode.start()` warns
   * when it sees that combination; it does not refuse it, since a node whose relay
   * slot is decorative may legitimately want only the announced address.
   *
   * Reach for {@link appendAnnounceAddrs} instead in the common case — one publicly
   * reachable address ADDED to everything else the node advertises. Or for
   * {@link relayAddrs} alone, when the node has no stable public address to name and
   * a relay reservation is what makes it dialable. (`inviteAddressResolver` is a
   * narrower tool again: it substitutes a reachable address into invite payloads
   * only, and changes nothing about what this node advertises on the wire.)
   *
   * An empty array means "unset" — it is dropped rather than forwarded, so it cannot
   * land as an explicit empty announce set. An empty *entry* is a different thing and
   * is rejected: a list of one blank string is non-empty, so it would replace every
   * advertised address with nothing. Malformed entries are rejected on the same terms,
   * both at node start — libp2p itself would not notice either until its first address
   * lookup (see `announce-addrs.ts`), so this repo checks each entry up front.
   */
  announceAddrs?: string[];
  /**
   * Addresses to advertise **in addition to** `listenAddrs` — the field most
   * deployments actually want, since it makes a node reachable at a public address
   * without discarding the observed and `/p2p-circuit` addresses it would otherwise
   * advertise. Reaches libp2p's `addresses.appendAnnounce` via
   * `@optimystic/db-p2p`'s `NodeOptions.appendAnnounceAddrs`.
   *
   * **Control node only**, on the same terms as {@link announceAddrs}.
   *
   * **Ignored while {@link announceAddrs} is non-empty** — that is libp2p's own
   * precedence, applied upstream; this repo does not merge the two locally. Set one
   * or the other, not both.
   *
   * Empty-array, blank-entry and malformed-entry handling all match {@link announceAddrs}.
   */
  appendAnnounceAddrs?: string[];
  /**
   * The hosts this machine is reachable at from outside, as host-only multiaddr prefixes
   * naming NO port — `/dns4/server.example.com`, `/ip4/198.18.7.4`. Read as "this machine
   * is reachable from outside at these hosts", with {@link publicPorts} saying on which
   * ports and under which outside numbers.
   *
   * **Every node on the machine**, unlike {@link announceAddrs} and
   * {@link appendAnnounceAddrs}: each node expands each entry against the ports it bound
   * that {@link publicPorts} says are reachable, so the control node publishes its
   * configured port and each strand node the one the operating system gave it. Naming no
   * port is what makes that possible, and it is the only announce-shaped setting a strand
   * node inherits (`strand-network-config.ts`).
   *
   * What it buys: libp2p withholds a node's public address until AutoNAT confirms it, which
   * takes four independent peers dialing it back and so never happens in a small strand. A
   * declared host is published at once instead. The machine's own public interface address
   * needs no setting — a node vouches for that itself (`public-address.ts`). Set this for a
   * DNS name, or for a machine reached at an address no interface of it holds (one-to-one
   * NAT, as on EC2).
   *
   * Entries ADD to what the node advertises; nothing is dropped. An entry is ignored while
   * a non-empty {@link announceAddrs} replaces the advertised set, which is libp2p's own
   * precedence. A machine behind ordinary NAT is made reachable by this only for the ports
   * {@link publicPorts} names: a router forward covers the fixed ports a control node
   * binds, not the port a strand node is given
   * (`docs/hosting/cadre-host-nat.md` → "What each network mode makes joinable").
   *
   * An empty array means "unset". An entry that does not parse, names nothing, or carries
   * anything but a host — a port above all — throws at node start, naming the field, on the
   * same terms as a malformed {@link announceAddrs} entry.
   */
  publicHosts?: string[];
  /**
   * Which of the ports this machine bound the hosts in {@link publicHosts} actually reach,
   * and under which number from outside: key = the port bound here, value = the port a peer
   * dials. The two differ whenever a router or a container publishes an inside port under
   * another number (`-p 30000:4001`, or a router entry that translates).
   *
   * A value may instead be an object, `{ port?, tls? }`, whose `tls` names the TLS fronts of
   * that port: reverse proxies that answer `wss://` and pass the WebSocket on to it, for a page
   * served over HTTPS, which may not open a plain `ws://` connection. A front is announced
   * whether or not {@link publicHosts} names anything ({@link PortReach}).
   *
   * **Absent and empty mean different things**, unlike {@link publicHosts} where empty means
   * unset. Absent means no restriction: every bound port is advertised at its own number,
   * which is what a standalone node, a browser and a React Native embedder all get. Present
   * but empty means the declared hosts reach NO port, so no declared-host address is
   * advertised at all — what a manager says before it has mapped anything. A present map
   * restricts, so one written to add a front must also list every other port to be announced.
   *
   * Usually set by a manager that knows the machine's real port mapping, not by hand: a strand
   * node's direct port is chosen by the operating system, so a map written in a config file
   * cannot name it. A running node's value is replaced through
   * `CadreNode.setPublicReach` rather than by restarting it.
   *
   * A key or port that is not a whole number in 1..65535 throws at node start, naming the field
   * and the entry, and so does an object that names neither a port nor a front, carries any
   * other key, or names a front that is not one DNS name and one TCP port.
   */
  publicPorts?: Record<number, number | PortReach>;
  /**
   * The ONE WebSocket port every strand node of this machine publishes on, routed by the
   * node's peer id in the HTTP path. Unset: each strand node binds a WebSocket port of its
   * own, which nothing outside the process can open in advance.
   *
   * One shared port is what lifts the ceiling on how many strands a machine behind a home
   * router can be reachable for: one router entry, forwarded once, whatever strands come and
   * go. The address a strand node then publishes is
   * `/ip4/<host>/tcp/<shared>/ws/http-path/<peer id>/p2p/<peer id>` — one HTTP server reads
   * the path of each upgrade request and hands the connection to that strand's node. See
   * `docs/network/strand-addressing.md` → "Where the port comes from".
   *
   * Needs exactly one plain WebSocket entry in {@link listenAddrs} (the shared port replaces
   * its port, so the interface is the operator's own), a transport list ({@link transports} or
   * {@link defaultTransports}), and {@link strandWsListener}. Fail-fast at node start naming
   * the field: a port outside 1..65535, a port {@link listenAddrs} already names, no WebSocket
   * entry or more than one, a `/wss`-only entry, or a missing listener or transport list.
   *
   * The per-strand TCP listener is unaffected: it is still bound, on a port the operating
   * system picks and the node remembers (`strand-listen-ports.ts`), and still never mapped on
   * a router — its audience is the party's own machines on the LAN.
   */
  strandWsPort?: number;
  /**
   * Node-only, injected: the shared listener itself, from
   * `@serfab/cadre-core/strand-shared-ws` (`createSharedStrandWsListener`). Required
   * whenever {@link strandWsPort} is set.
   *
   * It is a separate field because the listener names `node:http`, which cadre-core's main
   * module graph must not reach — the same split as {@link defaultTransports}. A React Native
   * or browser embedder has nothing to inject here, and so cannot set {@link strandWsPort}.
   */
  strandWsListener?: StrandWsListener;
  /**
   * Circuit-relay servers this node reserves a slot on, so peers can reach it
   * from behind NAT. Each entry is the relay's DIRECT dial multiaddr ending in
   * its peerId — `/dns4/relay.example.com/tcp/4001/p2p/12D3KooW…` — with no
   * `/p2p-circuit` suffix (one is appended for you; an entry that already has
   * one is passed through unchanged).
   *
   * On the CONTROL node this adds libp2p's bare `/p2p-circuit` SEARCH listener to
   * {@link listenAddrs} (`relay-addrs.ts`) and `CadreNode.start()` drives the
   * reservation itself once the control database is up — the ordering matters,
   * because a listener that dials its relay from inside `libp2p.start()` put a
   * sibling in this node's cohort before its own database existed, and a sibling
   * that had not yet replicated this node's membership row refused the bring-up.
   * STRAND nodes take the same search shape, one bare listener plus one reservation
   * supervisor PER relay, fail-soft (`strand-network-config.ts`,
   * `strand-instance-manager.ts`). A relay named here also becomes a
   * delegate-announce target, so this node's strand nodes may reserve on it too
   * (see `delegate-admission.ts`).
   *
   * Setting this gives the node a listener even when `listenAddrs` is `[]` —
   * that is the point of naming a relay, but note that React Native hosts
   * (`reference-app-rn`'s `cadre-phone.ts`) deliberately do NOT listen, and
   * must not acquire a listener by accident.
   *
   * FAIL-FAST both ways: a malformed entry throws at node start rather than being
   * silently dropped, and — while {@link requireRelay} stays at its default —
   * a first reservation attempt that lands no `/p2p-circuit` address throws
   * `RelayReservationFailedError` out of `start()`. The fail-soft posture over
   * the same machinery is `CadreNode.reserveRelays()`.
   */
  relayAddrs?: string[];
  /**
   * Must a relay named in {@link relayAddrs} have granted a reservation before
   * `start()` is allowed to succeed? Default `true`: an operator who names a
   * relay is telling this machine it has no other reachability, so a relay
   * that will not have us on the first attempt should stop the boot loudly
   * rather than leave a node nobody can reach.
   *
   * Set `false` for a node that must still boot with no network — a phone or a
   * browser tab. The first attempt is still driven at the same point in
   * `start()`; a lost reservation just logs instead of throwing, and the
   * retry supervisor keeps trying in the background exactly as it does after a
   * `CadreNode.reserveRelays()` call. A caller on this posture cannot infer
   * dialability from `start()` resolving — read
   * {@link CadreNode.getRelayReservationState} to find out.
   *
   * It buys a node that BOOTS, not a node that boots fast: `start()` still waits
   * out that first attempt, which costs the drive's whole timeout
   * (`DEFAULT_RELAY_RESERVE_TIMEOUT_MS`, four link round trips at
   * {@link linkRoundTripMs} plus two admission decisions — 18 s at its default) against a relay
   * that is unreachable
   * rather than merely refusing (`relay-reservation.ts` polls to the deadline, in
   * case libp2p's own discovery lands a reservation independently).
   *
   * Softens only the RESERVATION half of {@link relayAddrs}'s fail-fast
   * contract. A malformed `relayAddrs` entry still throws at config
   * resolution regardless of this setting — a typo is an operator error
   * whatever the posture — and a hand-written `<relay>/p2p-circuit` entry in
   * {@link listenAddrs} is still rejected on the control node, since that
   * rejection is about the listener shape, not about whether reachability is
   * required.
   *
   * Has no effect on STRAND nodes, which are already fail-soft over
   * `relayAddrs` regardless of this field (`strand-network-config.ts`,
   * `strand-instance-manager.ts`).
   */
  requireRelay?: boolean;
  /**
   * STUN servers for this node's WebRTC transport, as a comma-separated list of `stun:`
   * URLs, overriding the ones derived from {@link relayAddrs}. Read on the path that derives
   * a transport list here — a Node host's `/webrtc` listen entry (`relay-addrs.ts` →
   * `resolveTransportOptions`), which is `cadre-cli`'s `network.webrtc`. The phone and browser
   * apps build their own transports, so they call `resolveStunServers` (`relay-stun.ts`)
   * themselves with the same spelling, from `EXPO_PUBLIC_STUN_URLS` / `VITE_STUN_URLS`.
   *
   * Omitted, each relay in {@link relayAddrs} supplies one `stun:<relay host>:3478`, since
   * a Sereus relay answers STUN on that fixed port. Set this for a relay that answers STUN
   * somewhere else, or to point ICE at a STUN server that is not a relay. An empty or
   * whitespace-only value falls back to the relays, so a launcher passing an unset variable
   * through changes nothing.
   *
   * Ignored by a node with no WebRTC transport, which is every node that neither supplies
   * {@link transports} carrying one nor asks for a `/webrtc` listen entry.
   */
  stunUrls?: string;
  /**
   * Enable circuit relay server - allows this node to relay connections for other peers.
   * When undefined, defaults to the resolved `roles.alwaysOn`: an always-on machine has the
   * connectivity and uptime to be a relay, anything else does not.
   */
  enableRelay?: boolean;
  /**
   * Settings for this machine's circuit-relay SERVER, handed to `@libp2p/circuit-relay-v2`'s
   * `circuitRelayServer(...)` (through db-p2p's `NodeOptions.relayServerInit`) on the control
   * node and on every strand node. Only meaningful while {@link enableRelay} is on.
   *
   * Omitted, a party-run relay FORWARDS WITHOUT LIMIT: `reservations.applyDefaultLimit` is
   * `false`, where libp2p's own default caps every relayed connection at 128 KiB or two
   * minutes and resets it — which cut off any database sync or chat history forwarded
   * through a party's own always-on machine. The store also holds
   * `PARTY_RELAY_MAX_RESERVATIONS` (128) reservations instead of libp2p's 15, and each lives
   * `PARTY_RELAY_RESERVATION_TTL_MS` (2 h) unrefreshed. See `relay-server.ts`.
   *
   * A value is MERGED over those defaults, not substituted for them: `reservations` key by
   * key, every other top-level key as given. Setting only `reservations.maxReservations`
   * keeps the limit off; `reservations: { applyDefaultLimit: true }` is how to turn libp2p's
   * cap back on.
   *
   * The accepted tradeoff of the unlimited default: once a slot is granted, nothing caps what
   * is forwarded through it, and a holder that keeps refreshing keeps it indefinitely — the
   * 2 h lifetime only reclaims a slot whose holder went away. On the control node a peer it
   * cannot place as a party member is bounded by COUNT ({@link unauthorizedRelayReservationCap}).
   * A strand node's relay server has no such budget (its peers are cross-party by design), so
   * any peer that reaches it is bounded only by `maxReservations`.
   */
  relayServerInit?: CircuitRelayServerInit;
  /**
   * Cap on concurrent circuit-relay reservations this node's relay server grants to
   * peers it cannot (yet) recognize as authorized members — the boot-ordering window
   * where a genuine member reserves its relay slot before its membership row has
   * replicated here (see `membership-connection-gater.ts` → "The relay-reservation
   * seam"). Authorized members and announced delegate peers are never counted against
   * it. Default `MAX_UNAUTHORIZED_RELAY_RESERVATIONS` (8); 0 refuses every
   * unauthorized reservation. Only meaningful while {@link enableRelay} is on.
   */
  unauthorizedRelayReservationCap?: number;
  /**
   * Custom libp2p transports. Wins over {@link defaultTransports} wherever it is set, since an
   * embedder supplying factories owns transport policy. With both omitted, the default transports
   * from `@optimystic/db-p2p` are used (TCP + circuit relay for Node.js) and cadre adapts none of
   * them — see {@link defaultTransports} for what that costs.
   *
   * React Native apps must supply WebSocket-based transports because TCP
   * is not available in the RN runtime. `defaultWebTransports()` is this exact pair, exported so
   * an app does not rebuild it:
   * ```typescript
   * import { defaultWebTransports } from '@serfab/cadre-core';
   *
   * network: {
   *   transports: defaultWebTransports(),
   *   listenAddrs: []  // RN nodes typically cannot listen
   * }
   * ```
   */
  transports?: Libp2pTransports;
  /**
   * Builds `@optimystic/db-p2p`'s default transport list, for a node that wants cadre to own its
   * transports without supplying the factories itself. Called with the switches the node's listen
   * entries imply (`wsPort` when one names WebSocket) and taken for EVERY node that sets it, not
   * only the ones that cannot work without it. Ignored when {@link transports} is set.
   *
   * A Node host passes `nodeDefaultTransports` from the Node-only
   * `@serfab/cadre-core/node-default-transports` subpath, as `cadre-cli` does. It is injected
   * rather than built in, because that list names `@libp2p/tcp`, which must stay out of the
   * graph React Native and browser bundles reach.
   *
   * What setting it buys, beyond db-p2p's identical list (`node-transports.ts`): the node can dial
   * a WebSocket address carrying an HTTP path, the shape a machine serving several strands on one
   * port publishes (`http-path-transport.ts`); a node with configured relays is built with
   * libp2p's relay discovery switched off, so only cadre's supervisors fill its slots
   * (`relay-reservation.ts`); and a `/webrtc` listen entry is accepted, since this is the only
   * thing that can supply that transport on a Node host. Left unset AND with {@link transports}
   * unset, the node gets db-p2p's own list and none of the three.
   */
  defaultTransports?: (listen: ListenTransportOptions) => Libp2pTransports;
  /**
   * Crypto primitives for the Noise handshake and the encrypted connection that
   * follows, threaded to both the control node and every strand's cohort node — every
   * node pays the handshake, so one setting covers them all. When omitted, libp2p-noise
   * picks its own default.
   *
   * React Native is the reason this exists: Metro resolves `@chainsafe/libp2p-noise`'s
   * browser build, whose default is pure-JS crypto, and on Hermes (no JIT) that
   * dominates connection setup on a slow phone. An app with native crypto supplies it
   * here. It must implement every member of the interface; the usual shape spreads
   * `noisePureJsCrypto` and overrides the hashing and ChaCha20-Poly1305 functions:
   * ```typescript
   * import { noisePureJsCrypto } from '@optimystic/db-p2p';
   *
   * network: {
   *   noiseCrypto: { ...noisePureJsCrypto, hashSHA256: nativeSha256, chaCha20Poly1305Encrypt: …, chaCha20Poly1305Decrypt: … }
   * }
   * ```
   *
   * Only local primitives change — the wire protocol does not, so a node with native
   * crypto interoperates with one without. See `@optimystic/db-p2p`'s
   * `NodeOptions.noiseCrypto`.
   */
  noiseCrypto?: NoiseCryptoInterface;
  /**
   * libp2p's connection monitor — the liveness ping it runs on every connection — for
   * the control node and every strand node, as {@link noiseCrypto} is. When omitted,
   * cadre-core applies {@link DEFAULT_CONNECTION_MONITOR} rather than leaving libp2p's
   * own defaults in place; an explicit value REPLACES that default wholesale, so `{}`
   * is how an app asks for libp2p's stock behaviour back.
   *
   * Typed from `@optimystic/db-p2p`'s re-export of libp2p's `ConnectionMonitorInit`, so
   * an app does not need a direct `libp2p` dependency, and handed to db-p2p's
   * `NodeOptions.connectionMonitor` unchanged.
   *
   * An app that widens the ping deadline itself must raise `pingInterval` above it in
   * the same object, or libp2p aborts the connection on the second overlapping ping —
   * see {@link DEFAULT_CONNECTION_MONITOR} for why.
   */
  connectionMonitor?: Libp2pConnectionMonitorInit;
  /**
   * The three counts that decide which inbound connections a node accepts at all, for the
   * control node and every strand node — as {@link connectionMonitor} is, and for the same
   * reason: the counts describe the MACHINE, and a machine's control node and its strand nodes
   * are reached by the same set of other machines.
   *
   * Every count is independent and every one is ABSENT unless stated. An unset `maxConnections`
   * takes Optimystic's own default of 16, chosen for a leaf machine that talks to its cohort and
   * a relay and nothing else (libp2p's own default is 300 on Node, 100 in a browser build). Past
   * that count libp2p refuses an inbound connection before any cadre code runs, and closes open
   * connections to get back under it, so a deployment where machines talk to more than 16 others
   * has to raise this. The other two bound how fast inbound connections may ARRIVE rather than
   * how many may stand: `inboundConnectionThreshold` is inbound connections per second from one
   * remote host (libp2p's default is 5), which is what governs several nodes on one machine
   * reconnecting together after a relay restart, and `maxIncomingPendingConnections` is how many
   * inbound connections may be mid-upgrade at once.
   *
   * A node that runs the relay server holds at least as many connections as it grants reservation
   * slots, whatever is stated here: holding a slot needs an open connection to the relay, so a
   * relay granting more slots than it accepts connections refuses the very machines it has room
   * for. `resolveNodeConnectionLimits` in `connection-limits.ts` raises the count to the slot
   * count when the slots are the larger number, and warns when that overrides a stated count; a
   * store SMALLER than the default lowers nothing.
   *
   * Typed from `@optimystic/db-p2p`'s `Libp2pConnectionLimits` so an app does not need a direct
   * `libp2p` dependency, narrowed to the count fields: cadre owns the three DEADLINES in that
   * type, which are derived from {@link linkRoundTripMs} (`link-budget.ts`) rather than stated.
   * NOT re-validated here — db-p2p refuses a count that is not a whole number at or above 1
   * where the libp2p node is built (inside `CadreNode.start()` for the control network, inside
   * `CadreNode.addStrand` for a strand), with a message naming the field.
   */
  connectionCounts?: ConnectionCounts;
  /**
   * How long ONE cohort peer gets to answer ONE read-path request, in milliseconds, for the
   * control node and every strand node — as {@link connectionMonitor} is, and for the same
   * reason: the setting describes the LINK, and a phone's control node and its strand nodes
   * ride the same one. Omitted, the deadline is DERIVED from {@link linkRoundTripMs}: one
   * request and its answer over an open circuit costs two link round trips, so 7 000 ms at the
   * default declaration (`cohortReadDeadlineMs` in `link-budget.ts`; the plugin's
   * {@link COHORT_READ_DEADLINE_MS} is the same number). Optimystic's own default is 1000 ms.
   *
   * Set this only to break the derivation on purpose: an explicit value wins over whatever
   * {@link linkRoundTripMs} would derive, so a deployment that is all LAN can make a departed
   * peer stop holding up a read sooner without declaring a faster link (which would also
   * shorten the dial budgets). A deployment on a slower link should raise
   * {@link linkRoundTripMs} instead, which moves this and every dial budget together. The
   * cost of a larger value is that a peer which is truly gone holds a read of a block missing
   * locally for that long before the read is declined and retried, and a joining machine's
   * first sync runs several such consults — so a change here should be weighed against
   * {@link CadreNodeConfig.strandFirstSync}'s budget. The derivation, its history and what it
   * costs are on {@link COHORT_READ_DEADLINE_MS}.
   *
   * Handed to db-p2p's `clusterPolicy.cohortQueryTimeoutMs` unchanged and NOT re-validated
   * here. Optimystic refuses a value that is not a finite number above zero, or is above its
   * `MAX_COHORT_QUERY_TIMEOUT_MS` (about 4.97 days — the ceiling exists because a unit mix-up
   * is the one way to exceed it), by throwing where the libp2p node is built: inside
   * `CadreNode.start()` for the control network, and inside `CadreNode.addStrand` for a strand.
   * Fractional values are accepted — this is a duration, not a count of peers.
   */
  cohortQueryTimeoutMs?: number;
  /**
   * The round trip this node assumes between itself and another machine, in milliseconds, for
   * the control node and every strand node — as {@link cohortQueryTimeoutMs} is, and for the
   * same reason: the setting describes the LINK, and a phone's control node and its strand
   * nodes ride the same one. Omitted takes {@link DECLARED_LINK_ROUND_TRIP_MS} (3500 ms).
   *
   * This is NOT a timeout. It is the one stated assumption that cadre's own dial and
   * reservation deadlines are DERIVED from, each by the number of round trips that operation
   * was measured to cost: a peer-join catch-up's dial to one peer, its push response, one relay
   * reservation drive, the control-cohort dial budgets, and the per-peer cohort read deadline
   * ({@link cohortQueryTimeoutMs}, unless set explicitly). It is also handed to Optimystic
   * (`NodeOptions.linkRoundTripMs`), default included, which derives its own deadlines from it:
   * its request dials and responses, its block pushes, and libp2p's `addressDialTimeout`,
   * `dialTimeout` and `inboundUpgradeTimeout` on every node, cadre adding its admission decisions
   * to the three that open a connection. Reaching another machine through a
   * relay costs a fixed number of exchanges, so a deadline written as milliseconds has a link
   * speed above which it can never open a connection — which is the defect this declaration
   * exists to make impossible to reintroduce one budget at a time. The counts, the measurement behind them,
   * and what still fails at the supported link are in `link-budget.ts`.
   *
   * The default covers the slowest link sereus supports, a 3-second round trip through a relay.
   * Raise it for a link slower still; the cost is the ordinary cost of longer deadlines, a peer
   * that is genuinely gone holding each operation that much longer before it is abandoned and
   * retried. Lower it only if EVERY machine of the party is that close: this node is also the
   * listener for connections other machines open to it, and its `inboundUpgradeTimeout` comes
   * from this value, so a node declaring a faster link than its peers discards their
   * half-built connections — silently, from the dialer's side.
   *
   * Refused where the libp2p node is built — inside `CadreNode.start()` for the control
   * network, inside `CadreNode.addStrand` for a strand — if it is not a finite number above
   * zero, because every consumer multiplies it into a deadline where a zero means "give up at
   * once" and a `NaN` means "never". A value above about 10.8 hours is refused in the same place,
   * by Optimystic: the request dial cadre states from it (eleven round trips plus two admission
   * decisions, `optimysticDialLimits` in `link-budget.ts`) then exceeds its
   * `MAX_RPC_DIAL_TIMEOUT_MS` (about 4.97 days), and its error names `rpcDeadlines.dialTimeoutMs`.
   * That is below Optimystic's own `MAX_LINK_ROUND_TRIP_MS` (about 13.3 hours) and far above any
   * real link, so cadre adds no check of its own.
   */
  linkRoundTripMs?: number;
  /**
   * Optional async resolver returning the multiaddrs to embed in invites
   * (and other owner-address contexts). When unset, `libp2pNode.getMultiaddrs()`
   * is used. Hosts behind NAT supply this to substitute their DDNS hostname
   * and externally-mapped port — see `@serfab/cadre-host`'s NatService.
   *
   * Returned addresses need NOT carry a `/p2p/<peerId>` suffix: `CadreNode`
   * appends its own before publishing or dialing any of them, so a resolver
   * cannot leave a sibling with the mixed suffixed/unsuffixed list that
   * `libp2p.dial` rejects. Returning them already suffixed is equally fine.
   */
  inviteAddressResolver?: () => Promise<string[]>;
  /**
   * Optional libp2p connection gater, threaded to both the control node and every
   * strand's cohort node. libp2p's browser default denies dialing insecure
   * WebSockets and private/loopback addresses; callers that must dial local or
   * unsecured peers (the web reference dialing a `127.0.0.1/.../ws` responder,
   * Playwright e2e, RN simulators) supply a permissive gater here — e.g.
   * `{ denyDialMultiaddr: () => false }`. See `@optimystic/db-p2p`'s
   * `libp2p-node-base` for the underlying option.
   *
   * On the CONTROL node this gater is composed with the built-in membership
   * admission gate (`membership-connection-gater.ts`): every hook supplied here
   * is honored unchanged, and on inbound encrypted connections a deny from
   * either this gater or the membership policy denies.
   *
   * Strand cohort nodes: an OPEN strand's node receives this gater as-is (its
   * peers are legitimately cross-party). A CLOSED strand's node composes
   * revoked-peer denial onto it (`strand-revocation-enforcer.ts`) — every hook
   * supplied here is still honored unchanged, and on the composed hooks
   * (inbound encrypted connection, outbound peer dial, relay reservation) a
   * deny from either this gater or the revocation check denies.
   */
  connectionGater?: ConnectionGater;
  /**
   * Tuning for the proactive control-cohort dial routine
   * ({@link CadreNode.reconcileControlCohort}), which keeps a party's control
   * nodes connected so the `CadreControl` collections form a replicating cohort.
   * Every field is optional; omit for the defaults
   * ({@link DEFAULT_CONTROL_COHORT_TARGET_DEGREE} /
   * {@link DEFAULT_CONTROL_COHORT_RECONCILE_MS} /
   * {@link DEFAULT_CONTROL_COHORT_DIAL_TIMEOUT_MS} /
   * {@link DEFAULT_CONTROL_COHORT_PER_ADDRESS_DIAL_TIMEOUT_MS} / `STRAND_PEER_ADDR_REFRESH_MS`).
   */
  controlCohort?: {
    /**
     * Cap on the number of NON-owner siblings dialed per reconcile pass
     * (backbone/owner members are always dialed and do not count). Defaults
     * to {@link DEFAULT_CONTROL_COHORT_TARGET_DEGREE}.
     */
    targetDegree?: number;
    /**
     * The reconcile pass's backstop in ms: a pass runs this long after the last one
     * settled when nothing has started one sooner (a membership table change, a sibling
     * connecting or disconnecting, an address change, a redial or strand-address wake).
     * It also caps the redial ladder. Defaults to
     * {@link DEFAULT_CONTROL_COHORT_RECONCILE_MS} (2 minutes). The membership rows view's
     * maximum age (`MEMBERSHIP_VIEW_MAX_AGE_MS`, 15 s) does not follow this field: a backstop
     * longer than it reads storage on every backstop pass, a shorter one every 15 s at most.
     */
    reconcileMs?: number;
    /**
     * Limit on dialing ONE peer — all of its candidate addresses together — in
     * ms. Bounds a reconcile pass at (dialed siblings) × this. The same limit
     * applies to the owner dials of `applySeed`. Defaults to
     * {@link DEFAULT_CONTROL_COHORT_DIAL_TIMEOUT_MS}.
     */
    dialTimeoutMs?: number;
    /**
     * Limit on ONE candidate address's dial attempt, in ms, inside
     * {@link dialTimeoutMs}. Each address is dialed on its own under this limit,
     * so an address that never answers cannot use up the time the peer's other
     * addresses needed. Defaults to
     * {@link DEFAULT_CONTROL_COHORT_PER_ADDRESS_DIAL_TIMEOUT_MS}. A value given
     * here replaces that whole derived budget, including its allowances for the
     * relay's and the called machine's admission decisions (`relayedDialBudgetMs`).
     */
    perAddressDialTimeoutMs?: number;
    /**
     * How long a running strand waits, after a sibling answers its strand-addr
     * RPC with addresses, before asking that sibling again for its strand-network
     * addresses — a step of the reconcile pass, scheduled per (sibling, strand). A
     * sibling that gave no address is retried sooner, on a wait that starts at
     * `STRAND_PEER_ADDR_FIRST_RETRY_MS` and doubles up to this interval after an
     * empty answer, or up to `STRAND_PEER_ADDR_RETRY_MS` (or this interval, when it
     * is set shorter) after a failure. Defaults to `STRAND_PEER_ADDR_REFRESH_MS`
     * (10 min); must stay well under the peerStore's one-hour address expiry.
     */
    strandAddrRefreshMs?: number;
  };
}

/**
 * The connection-monitor settings every cadre node runs with when
 * {@link NetworkConfig.connectionMonitor} is unset: a 30 second ping deadline in place
 * of libp2p's 5 second one, and a 35 second gap between pings so a ping is never
 * outstanding when the next one starts.
 *
 * WHY this is a default and not opt-in. libp2p's monitor pings every connection and,
 * with its own `abortConnectionOnPingFailure: true`, aborts the connection on the FIRST
 * timeout. A peer whose event loop is saturated by pure-JS Noise crypto — a slow phone
 * under React Native, see {@link NetworkConfig.noiseCrypto} — misses that deadline while
 * perfectly healthy; the other end aborts, the peer redials, and the new handshake
 * saturates it further. Measured on gotchoices/sereus#13 at a Galaxy S7's crypto cost, a
 * two-party bring-up failed 3 of 3 runs on stock settings, with 30 `aborting connection
 * due to ping failure` entries in the relay's log for one run, and passed 4 of 4 in about
 * 90 seconds once the deadline was widened on every node. The monitor runs on BOTH ends
 * of a connection and either end's abort closes it for both, so a setting the phone alone
 * applies does not cover the peer dropping it. That is what rules out scoping this to
 * React Native.
 *
 * WHY `pingInterval` MOVES WITH THE DEADLINE, and is not left at libp2p's 10 seconds.
 * The monitor opens a ping stream per connection per interval whether or not the previous
 * ping has answered, and `/ipfs/ping/1.0.0` is registered by `@libp2p/ping` with
 * `maxOutboundStreams: 1`. A second concurrent ping stream on one connection therefore
 * fails in `Connection.newStream` with `TooManyOutboundProtocolStreamsError`, which
 * reaches the monitor's own catch and aborts the connection exactly as a timeout does. A
 * widened deadline alone is thus capped by the ping interval: measured against two local
 * libp2p 3.1.3 nodes whose ping handler answered 600ms late, an interval of 300ms with a
 * 900ms deadline aborted the connection, while a 900ms interval with the same deadline
 * kept it (the same pair aborted at a 200ms stall only when the deadline was 300ms). An
 * interval strictly above the deadline is what makes the 30 seconds real.
 *
 * WHY THE OTHER END'S PING HANDLER CAPS IT TOO. The node being pinged echoes through
 * `@libp2p/ping`'s inbound handler, which aborts the ping stream when its own timer fires; the
 * pinging node's monitor sees the reset and aborts the connection exactly as it would on its
 * own timeout. So this deadline is only real up to the handler timeout of the node being
 * pinged, which has to stay above it. The deployed relay sets its handler to 60 s for that
 * reason (`ops/docker/libp2p-infra/src/main.ts`). Every cadre node's handler is Optimystic's,
 * which derives it from this object: twice `pingTimeout.maxTimeout`, so 60 s
 * (`NodeOptions.pingHandlerTimeoutMs`, unset here, since Optimystic 1.16.0). An app that
 * replaces this object without a `pingTimeout` gets `@libp2p/ping`'s 10 s handler back.
 *
 * WHAT THE LINK NEEDS OF IT. One ping opens a fresh stream and echoes over it: a protocol
 * negotiation plus the echo, two link round trips by `link-budget.ts`'s counts (a `newStream`
 * over a relayed circuit measured 3016 ms at 1500 ms one-way). At the slowest link sereus
 * supports, a 3-second relayed round trip, that is about 6 s — well inside the 30 s deadline,
 * which exists for the phone's CPU rather than the link.
 *
 * WHAT IT COSTS. A dead peer is reclaimed 30 to 65 seconds after it stops answering — the
 * deadline, plus up to one interval of waiting for the ping that will fail — where
 * libp2p's defaults took about 5 to 15 seconds. `db-p2p` caps a node at 16 connections,
 * so the worst case is those slots held about a minute longer than before; at that scale
 * it is not a starvation risk.
 *
 * WHY THE DEADLINE IS PINNED rather than given room to adapt. `pingTimeout` is an
 * adaptive-timeout init, and equal `minTimeout`/`maxTimeout` clamp it to one value on
 * every libp2p version. libp2p 3.3 reports each ping's duration back to the monitor's
 * `AdaptiveTimeout`, so a ceiling above `pingInterval` would let the deadline grow past the
 * interval and put the overlapping-ping abort above straight back. Pinning both ends keeps
 * the interval's margin true. It also sidesteps the monitor keeping one `AdaptiveTimeout`
 * for all of a node's connections, so one slow peer cannot lengthen the deadline for every
 * connection on that node.
 */
export const DEFAULT_CONNECTION_MONITOR = Object.freeze({
  // Strictly greater than the deadline below, so the previous ping is always resolved or
  // aborted before the next one opens a stream. `types.spec.ts` holds the two apart.
  pingInterval: 35_000,
  // Frozen at both levels, as `CONTROL_CLUSTER_POLICY` is: one object reaches every
  // libp2p node this process builds, so a mutation anywhere would move the deadline
  // for all of them.
  pingTimeout: Object.freeze({ minTimeout: 30_000, maxTimeout: 30_000 })
} satisfies Libp2pConnectionMonitorInit);

/**
 * Hibernation configuration
 */
export interface HibernationConfig {
  enabled: boolean;
  defaultLatencyHint?: LatencyHint;
  /** Custom timeouts per latency hint (overrides defaults) */
  customTimeouts?: Partial<Record<LatencyHint, Partial<HibernationTimeouts>>>;
  /**
   * How long a hibernating strand stays resumed during a check-in to let its
   * strand network connect to reachable cohort peers (and the app drive
   * pull-on-read activity) before re-hibernating if still idle. Defaults to
   * {@link DEFAULT_CHECKIN_WINDOW_MS}.
   */
  checkInWindowMs?: number;
}

/**
 * Default duration of the resume-and-probe window during a strand check-in.
 * See {@link HibernationConfig.checkInWindowMs}.
 */
export const DEFAULT_CHECKIN_WINDOW_MS = 15 * 1000;

/**
 * Control network configuration
 */
export interface ControlNetworkConfig {
  partyId: string;
  bootstrapNodes: string[];
  /**
   * Optional path to the control schema file (defaults to the bundled schema), for tests that vary
   * the schema. The file must declare every table of this build's control schema: the node watches
   * and writes them, and `start` fails on a watched table the catalog does not hold.
   */
  schemaPath?: string;
}

/**
 * Replication-breadth constants, both networks' cluster policies, and the strand
 * resolver, re-exported so cadre embedders, the SQL plugin and the integration
 * harness share one definition. Defined in `@serfab/quereus-plugin-sereus`
 * because that package also creates libp2p nodes and cannot depend on this one.
 * The control network's breadth is fixed ({@link CONTROL_REPLICATION_BREADTH},
 * not configurable) and so is its consensus policy ({@link CONTROL_CLUSTER_POLICY}
 * — notably the super-majority threshold, which it leaves at Optimystic's default
 * by omission); the strand breadth defaults to
 * {@link CadreNodeConfig.strandClusterSize} while its policy is the fixed
 * {@link STRAND_CLUSTER_POLICY}.
 *
 * The two `*ClusterPolicy` BUILDERS are the same objects with the block-repair
 * corroboration yardstick declared from the machines enrolled in this party
 * ({@link resolveRepairYardstick}) and, if the host set one or declared its link, a
 * per-peer read deadline in place of {@link COHORT_READ_DEADLINE_MS}
 * (`declaredCohortReadDeadlineMs` in `link-budget.ts` settles which). Both arrive in one
 * named declarations object, because both are plain numbers meaning unrelated things;
 * declaring neither returns the frozen base constant unchanged. A network picks the
 * derived numbers up when its libp2p node is built, which for a strand is every wake
 * from hibernation.
 */
export {
  MIN_CLUSTER_SIZE,
  COHORT_READ_DEADLINE_MS,
  CONTROL_REPLICATION_BREADTH,
  CONTROL_CLUSTER_POLICY,
  DEFAULT_STRAND_CLUSTER_SIZE,
  STRAND_CLUSTER_POLICY,
  resolveStrandClusterSize,
  resolveRepairYardstick,
  controlClusterPolicy,
  strandClusterPolicy
} from '@serfab/quereus-plugin-sereus';

/**
 * The declared link round trip every cadre-owned dial and reservation deadline is derived from,
 * re-exported beside {@link NetworkConfig.linkRoundTripMs} so a host reading the setting finds
 * the default it replaces. The counts, the measurement and the derivation live in
 * `link-budget.ts`.
 */
export { DECLARED_LINK_ROUND_TRIP_MS } from './link-budget.js';

/**
 * Main configuration for a CadreNode
 */
export interface CadreNodeConfig {
  /**
   * If provided, use this keypair for the node identity (direct injection).
   * Mutually exclusive with {@link keyStore} — supplying both is a configuration
   * error (fail closed) thrown by `start()` before any network bring-up.
   */
  privateKey?: PrivateKey;

  /**
   * Pluggable secure store for node key material. When set, the node loads its
   * identity from `keyStore` under {@link identityKeyId}, generating + persisting
   * a fresh Ed25519 key on first run (protobuf bytes are the canonical stored
   * form). Mutually exclusive with {@link privateKey}. Absent ⇒ use `privateKey`
   * when set, else libp2p generates an ephemeral key.
   *
   * The node signs owner writes through whatever owner signer the embedder wires
   * (`CadreNode.useOwnerSigner`). An owner key has its own slot
   * (`owner-key-store.ts`), which may be in this same store; this identity is never
   * an owner key.
   */
  keyStore?: KeyStore;

  /** Slot id for the node identity in {@link keyStore}. Default: `'cadre/identity'`. */
  identityKeyId?: KeyId;

  /** Control network connection settings */
  controlNetwork: ControlNetworkConfig;

  /** What kind of machine this node runs on ({@link NodeClass}): a device, or an always-on server. */
  nodeClass: NodeClass;

  /**
   * Per-role overrides of what {@link nodeClass} means — each of the five decisions the class
   * would otherwise settle on its own, settable one at a time. A role left out takes the
   * class's preset; a misnamed role, or a value outside a role's own set, throws at
   * construction rather than falling back to the preset. See {@link NodeRoles} for what each role does and
   * `node-roles.ts` → `NODE_ROLE_PRESETS` for the two presets.
   *
   * `strandCohortMember: false` runs every strand as a client that stores none of its blocks
   * (`docs/cadre/node.md` → "Node classes"); together with an explicit {@link hostUnclaimedStrands}
   * `true` it is refused at construction, since a replica that stores nothing is a contradiction.
   *
   * The two classes differ on `blobHold`: a phone keeps only the large files it put or read,
   * while an always-on machine keeps the ones its cohorts make it responsible for
   * (`docs/cadre/node-storage.md` → "Holding the network's blobs").
   */
  roles?: Partial<NodeRoles>;

  /** Which strands to participate in */
  strandFilter?: StrandFilter;

  /**
   * Run every strand {@link strandFilter} admits, including ones no app on this machine
   * has claimed with `addStrand`, as a **storage replica**: the strand's own libp2p node,
   * storage and `Strand` membership schema, storing and serving its blocks, without the
   * app's schema (no sApp config needed, none of the app's code or schema runs). This is
   * how an always-on machine keeps a copy of every shared workspace its party runs, so a
   * lost phone loses nothing that had reached it.
   *
   * The strand is still announced as `strand:discovered` (once) and stays in
   * `getDiscoveredStrands()` until an app claims it. A replica is always a joiner.
   *
   * Default: the resolved `roles.alwaysOn` on a node that holds strand blocks — an always-on
   * machine hosts replicas, anything else keeps the announce-only behaviour — and `false` on a
   * node whose `strandCohortMember` role is off, which can store nothing for a replica to
   * serve. An explicit value here still wins, so a phone can be told to host replicas and an
   * always-on machine told not to; an explicit `true` with `strandCohortMember: false` is
   * refused at construction (`node-roles.ts` → `resolveHostUnclaimedStrands`).
   */
  hostUnclaimedStrands?: boolean;

  /**
   * How this node opens each scope's storage, and the operator's per-network byte allotment.
   *
   * Every node takes storage, a client strand node included: a client serves no blocks, but it
   * keeps its own blob records, blob pieces, owed-blob ledger and clock high-water mark. Absent
   * altogether, each node Optimystic builds keeps all three in memory and says in a start-up
   * warning what is then lost at a restart — cadre-core passes no `storage` at all in that case
   * rather than an explicit in-memory value, so that warning is not suppressed.
   */
  storage?: StorageConfig;

  /** Network configuration */
  network?: NetworkConfig;

  /**
   * Number of nodes Optimystic is told a **strand** network's replication cluster
   * should have, for every strand this node starts. The control network is not
   * configurable — it always replicates to {@link CONTROL_REPLICATION_BREADTH}
   * nodes, which is above any party's node count, because every member reads the
   * whole control database and a member that misses a write may never learn the
   * fact (see that constant for the full reasoning).
   *
   * Every node on the same strand should use the same value: the number bounds the
   * cohort a member independently derives, and Optimystic's cluster-membership gate
   * can reject a coordinator's smaller declared set as a downsize against a larger
   * derived view.
   *
   * Frozen when the strand's libp2p node is created; a change takes effect on
   * restart, not when cadre membership grows. Defaults to
   * {@link DEFAULT_STRAND_CLUSTER_SIZE} (4 — the smallest breadth whose 0.75
   * super-majority still commits with one holder offline); anything below
   * {@link MIN_CLUSTER_SIZE} is rejected before a node is created. The cost of a
   * small value is replication breadth and reliance on read repair, not commit
   * correctness — but at 2 that read repair cannot converge, because a lone
   * corroborator's stale answer is accepted as the cluster's truth.
   */
  strandClusterSize?: number;

  /**
   * Tuning for the strand peer-join block catch-up (see `peer-join-backfill.ts`):
   * when a strand's libp2p node connects (or reconnects) to a peer, every
   * block in the strand's own raw store that the peer is not
   * known to hold is pushed to it, each block once per peer, so a machine that
   * joined the strand after blocks were committed still ends up physically
   * holding them. Applies to every strand this node starts.
   * Omit for the defaults (`DEFAULT_PEER_JOIN_BACKFILL`); `{ enabled: false }`
   * restores the no-backfill behaviour. The control network runs its own,
   * separately tuned catch-up — see {@link controlBackfill}.
   */
  strandBackfill?: PeerJoinBackfillConfig;

  /**
   * Optimystic change notifications on this node's strand nodes (`strand-reactivity.ts`):
   * a strand node built with them announces the commits whose collection log tail it applied,
   * and an sApp table tagged `"optimystic.network_watch" = true` wakes its `Database.watch`
   * subscribers on another machine's commit instead of only on local ones. Default off; with
   * it off every strand node is built exactly as before. `strandIds` narrows it to chosen
   * strands, independently of `strandFilter` (which decides whether a strand runs at all).
   *
   * Frozen when the strand's libp2p node is built: a change takes effect at the next build —
   * a restart, or the strand's next wake from hibernation. Every machine serving the strand
   * should enable it, because a node without it neither announces nor serves as part of the
   * group a notification is rooted at. Enabling registers Optimystic's change-notification
   * protocol handlers on the strand node, which the closed-strand per-stream gate does not
   * cover, and each watched table registers again on every node build. Both
   * are spelled out in `docs/strands/app-schema.md` → "Change notifications". The control
   * node never gets it.
   */
  strandReactivity?: StrandReactivityConfig;

  /**
   * Tuning for the CONTROL network's peer-join block catch-up (same module,
   * `peer-join-backfill.ts`, wired in `CadreNode.start`): when the control
   * libp2p node connects (or reconnects) to an AUTHORIZED party member, every
   * block in the control database's own raw store that the
   * member is not known to hold is pushed to it. This is what makes a control
   * block committed while the writer was alone (collection headers written at
   * genesis above all) physically reach members that joined later — without it,
   * such a member that restarts offline reads the affected tables as empty.
   * Pushes are gated on the node's authorized-member snapshot (the rule
   * `CadreNode.isAuthorizedMember` reads), checked at push time, because the control
   * network's inbound gate deliberately admits non-members in several states
   * (seed delivery, enrollment, bootstrap/relay peers). Omit for the defaults
   * (`DEFAULT_PEER_JOIN_BACKFILL`); `{ enabled: false }` disables it.
   */
  controlBackfill?: PeerJoinBackfillConfig;

  /**
   * Tuning for CLOSED-strand admission (`strand-revocation-enforcer.ts`),
   * applied to every closed strand this node starts. Each strand node
   * materializes two peer-id sets from its own membership rows and governs both
   * halves of admission with them:
   *
   * - the peer ids bound to LIVE members are the only ones served on the
   *   strand's database and blob protocols, chosen to hold its blocks, or pushed
   *   its blocks — so a peer that is in the strand's records (or has just proved
   *   a claim over `/sereus/strand-admit/1.0.0`) is the only peer that can read
   *   a row or commit a transaction;
   * - the peer ids bound to REMOVED members (orphaned `Strand.MemberPeer` rows)
   *   are additionally refused at the connection, dial and relay-reservation
   *   layers, and the sessions they already hold are closed, so removing a party
   *   cuts the network to its machines rather than only deleting its row.
   *
   * Open strands never arm any of it. Each strand re-reads its membership and
   * invitation rows when they change, and at the latest every
   * `DEFAULT_REVOCATION_BACKSTOP_MS`. Omit for the defaults; `{ enabled: false }`
   * disarms both halves, and `{ admitBoundPeersOnly: false }` keeps the removal
   * cut while serving an unclaimed peer again.
   */
  strandRevocationEnforcement?: StrandRevocationEnforcementConfig;

  /**
   * Tuning for the CLOSED-strand membership reconciler
   * (`strand-membership-reconciler.ts`), applied to every closed strand this
   * node launches with a party identity key: at bring-up each machine redeems a
   * pending formation invitation (seating the party's `Strand.Member` row) and
   * writes its own machine→party `Strand.MemberPeer` binding, retrying in the
   * background without blocking bring-up. `pollIntervalMs` is the IDLE cadence
   * (how often a machine nobody has admitted re-checks) and the cap of the
   * unfinished-join retry ladder, NOT the retry cadence itself — an unfinished
   * join retries from 1 s, doubling. Omit for the defaults
   * (`DEFAULT_MEMBERSHIP_RECONCILE_INTERVAL_MS`); `{ enabled: false }` disarms the loop — for test fixtures that hand-drive
   * the membership writers and assert exact row sets.
   */
  strandMembershipReconciliation?: StrandMembershipReconciliationConfig;

  /**
   * Tuning for the JOINING machine's first-sync write gate
   * (`strand-first-sync-gate.ts`), applied to every strand this node launches as a
   * non-founder: the strand's database is withheld from the app (`StrandInstance.database`
   * unset, status `'syncing'`) until the strand's `Strand.Header` has been received from
   * another member and every `Strand` and `App` table has been read once, because a
   * machine that writes to a table it has never fetched creates a private copy of it that
   * never merges.
   * `timeoutMs` bounds how long {@link CadreNode.addStrand} waits before rejecting with
   * `StrandAwaitingFirstSyncError` (retryable — the launch stays up and keeps probing).
   * While gated the machine probes whenever data lands in the strand's store, and
   * `backstopMs` after its last probe when none has. Omit for the defaults (`DEFAULT_STRAND_FIRST_SYNC_TIMEOUT_MS`,
   * sized for a machine re-attaching through a relay on a slow link, the slowest attach
   * measured; that constant's doc comment carries the number, the measurement behind it and
   * what the budget costs, and is the only copy of them; `DEFAULT_STRAND_FIRST_SYNC_BACKSTOP_MS`,
   * 2 s). There is deliberately no way to disable the gate: a machine whose store already
   * holds the Header is never gated, so nothing that works today is blocked by it.
   */
  strandFirstSync?: StrandFirstSyncConfig;

  /**
   * Offline mode on this node's strands (docs/strands/writes.md → "Offline mode"): with it, an app can
   * switch a strand so that a commit resolves once the transaction is queued on this machine
   * (`CadreNode.setStrandOfflineMode`), and the queue is saved in `journal` so it survives a
   * restart. Absent: no strand gets a queue, and `setStrandOfflineMode` throws
   * `StrandOfflineUnavailableError`. The control database never gets one. The always-on programs
   * configure none: a node that is always connected gains nothing from a local acknowledgement.
   */
  strandOffline?: StrandOfflineConfig;

  /** Hibernation configuration */
  hibernation?: HibernationConfig;

  /**
   * The strand watcher's backstop in ms (default 300000): the longest it goes without
   * re-reading `Strand` and `JoinedStrand` when no change to them is heard. It otherwise runs
   * on a change. Also caps the first step of its retry ladders, which is 5 s otherwise.
   */
  strandWatchInterval?: number;

  /**
   * Require a valid author signature on every sApp schema before a strand is
   * formed or joined. Defaults to true (fail closed): an unsigned schema is
   * rejected before any libp2p node or schema DDL is brought up. Set false ONLY
   * for dev/test where unsigned demo schemas are used.
   */
  requireSignedSchemas?: boolean;

  /**
   * Node-wide default trust anchor for INBOUND control-network seeds. Forwarded
   * into every SeedBootstrapService this node constructs (owner, receive-only
   * listener, and the temp service used by applySeed when no service exists), and
   * used as the service-level default the libp2p seed-protocol handler relies on
   * (that path has no per-call override seam). Defaults to anchoredTrustPolicy()
   * inside SeedBootstrapService when unset — a node whose node-local trusted-owner
   * anchor was never seeded then rejects every seed. A per-call
   * `applySeed(seed, { trustPolicy })` override still wins over this default for
   * callers that hold out-of-band material (e.g. an operator-pinned owner key).
   */
  seedTrustPolicy?: SeedTrustPolicy;

  /**
   * Start this node waiting to be CLAIMED: it belongs to nobody until someone delivers
   * a seed carrying a proof of this one-time secret (`claim-proof.ts`,
   * `claimSecretTrustPolicy`), and that signer becomes its anchored owner. The node
   * turns its seed listener on itself and, while unclaimed, lets a stranger do nothing
   * but deliver a seed: connections are admitted, control-database streams and relay
   * reservations are refused (`CadreNode.isAwaitingClaim`).
   *
   * A node has exactly one cold-start trust source, so `claim` beside a non-empty
   * `trustedOwners.pinnedKeys` or a `seedTrustPolicy` fails `start()` closed, and
   * `useOwnerSigner` (an owner key) refuses on such a node: a hosted node never
   * holds an owner key. A claimed node restarted with this still set ignores it (its
   * anchor is non-empty), so the operator need not remove it.
   *
   * The claim also decides which party the node serves: `controlNetwork.partyId` on an
   * unclaimed node is a placeholder, and the real party is the claim seed's. The node
   * itself keeps serving the placeholder for the rest of the process — everything it
   * holds is keyed on the party it started with — so `record` is where the embedder
   * learns the claimed party, and it is the embedder's job to restart into it.
   */
  claim?: {
    /** The one-time claim secret, base64url of 32 bytes. Never written to replicated state or logs. */
    secret: string;
    /**
     * Record the claim durably: called with the seed's party and the claimant's key after
     * the proof verifies and BEFORE the claimant is anchored, and awaited. A rejection
     * refuses the claim `claim-not-persisted` with nothing anchored, so the claimant
     * retries. Record first, anchor second: a crash between the two leaves a record and
     * an empty anchor, and an embedder that starts from its record (cadre-cli does)
     * then comes up claimed by that owner, who is accepted idempotently when it retries.
     * The other order would leave an anchored node with no record of its party.
     */
    record: (claim: NodeClaimRecord) => Promise<void>;
  };

  /**
   * Node-local trusted-owner anchor (see `trusted-owner-store.ts`): the
   * NON-replicated, per-party record of owner keys established out of band —
   * the anchor membership/seed trust can rest on, since the replicated
   * `OwnerKey` table can be polluted by a stranger's self-genesis. Absent ⇒ an
   * in-memory store is created at start() (ephemeral: anchored trust does not
   * survive the process).
   */
  trustedOwners?: {
    /**
     * Injected store instance — e.g. a `FileTrustedOwnerStore` from the
     * Node-only subpath `@serfab/cadre-core/trusted-owner-store-file`,
     * persisted in the node's state directory (same injection/isolation pattern
     * as {@link keyStore}). Its `partyId` must match `controlNetwork.partyId`;
     * start() fails closed on a mismatch.
     */
    store?: TrustedOwnerStore;
    /**
     * Owner keys (base64url ed25519) established out of band and seeded into
     * the store during start(): operator pins (e.g. cadre-cli
     * `--pin-owner-key` / `CADRE_OWNER_KEYS`). A cadre invitation's `ownerKeys`
     * are pinned at redemption instead (`CadreNode.redeemCadreInvitation`).
     * Seeding is idempotent across restarts.
     */
    pinnedKeys?: string[];
    /**
     * Provenance recorded for {@link pinnedKeys}. Default: 'operator'.
     * ('genesis' is reserved for the node's own founding key, seeded
     * internally by `useOwnerSigner`; 'chain' is written only by the
     * anchor sync, `CadreNode.syncOwnerAnchor`.)
     */
    pinnedSource?: Exclude<TrustSource, 'genesis' | 'chain'>;
  };

  /**
   * Node-local cold-start bootstrap-peer store (see `bootstrap-peer-store.ts`):
   * the owner addresses an applied seed nominated, kept so
   * `reconcileControlCohort`'s cold-start branch can keep retrying a node that
   * was seeded but never managed to connect. Sibling of {@link trustedOwners} —
   * same NON-replicated, per-party, injected-backend shape — but nothing here is
   * trust-bearing: these are dial hints only, and every address is re-bound to
   * its peer id before the dial. Absent ⇒ an in-memory store is created at
   * start() (ephemeral: the retry set does not survive the process, and such a
   * node is stranded permanently if it restarts before connecting).
   *
   * The Node CLI, the browser, and React Native all inject a durable backend
   * today; only NativeScript stays ephemeral, tracked by the
   * `ns-durable-node-local-stores` ticket (which covers the same gap for
   * {@link trustedOwners}). A new platform needs no new store class: supply a
   * `DurableSlot` for the platform's storage and inject
   * `PersistentBootstrapPeerStore.open(slot, partyId)` /
   * `PersistentTrustedOwnerStore.open(slot, partyId)`.
   */
  bootstrapPeers?: {
    /**
     * Injected store instance — e.g. a `FileBootstrapPeerStore` from the
     * Node-only subpath `@serfab/cadre-core/bootstrap-peer-store-file`, persisted
     * in the node's state directory (same injection/isolation pattern as
     * {@link keyStore} / {@link trustedOwners}). Its `partyId` must match
     * `controlNetwork.partyId`; start() fails closed on a mismatch.
     */
    store?: BootstrapPeerStore;
  };

  /**
   * Node-local record of how many machines this party had enrolled the last time
   * this node looked (see `enrolled-machine-store.ts`): the block-repair
   * corroboration yardstick the CONTROL node declares when its libp2p node is
   * built. Sibling of {@link trustedOwners} / {@link bootstrapPeers} — same
   * NON-replicated, per-party, injected-backend shape — and, like
   * {@link bootstrapPeers}, nothing here is trust-bearing: it is a repair hint,
   * recomputed from `CadrePeer` rows the moment the control database is up.
   *
   * It exists only because the control node is created BEFORE that database, so
   * the live count is unreadable at the one moment it is needed; remembering it
   * across the restart is what breaks that deadlock. Absent ⇒ an in-memory store
   * is created at start(), which cold-starts on every launch and therefore
   * declares nothing — byte-for-byte the behaviour before this record existed.
   * No embedder is forced to change.
   *
   * A party that grows applies the larger number on each node's NEXT launch,
   * deliberately: Optimystic freezes the policy at node construction and offers
   * no runtime setter, and a node still holding the old value runs at exactly
   * today's behaviour, so there is no forced rebuild.
   *
   * A new platform needs no new store class: supply a `DurableSlot` for the
   * platform's storage and inject `PersistentEnrolledMachineStore.open(slot, partyId)`.
   */
  enrolledMachines?: {
    /**
     * Injected store instance — e.g. a `FileEnrolledMachineStore` from the
     * Node-only subpath `@serfab/cadre-core/enrolled-machine-store-file`,
     * persisted in the node's state directory. Its `partyId` must match
     * `controlNetwork.partyId`; start() fails closed on a mismatch.
     */
    store?: EnrolledMachineStore;
  };

  /**
   * Node-local record of the strands this node joined from ANOTHER party and has not yet
   * published to the party-wide `JoinedStrand` table (see `joined-strand-store.ts`): id,
   * type and the closed strand's read secret, recorded by `formStrand` and by a joining
   * (not `founder: true`) `addStrand` whose row this party's control database does not
   * name, offered on every start as `strand:discovered` until an owner machine's
   * reconcile pass publishes it — so an embedding app keeps no list of its own.
   *
   * Absent ⇒ a `KeyStoreJoinedStrandStore` over {@link keyStore} when one is
   * configured (the record carries a secret, and the KeyStore is where every platform
   * already keeps secrets), else an in-memory store that warns once and forgets every
   * join on restart. An embedder that passes {@link privateKey} rather than a
   * `keyStore` injects a durable store here, e.g.
   * `new KeyStoreJoinedStrandStore(new FileKeyStore(dir), partyId)`.
   */
  joinedStrands?: {
    /** Its `partyId` must match `controlNetwork.partyId`; start() fails closed on a mismatch. */
    store?: JoinedStrandStore;
  };

  /**
   * Node-local strand network state (see `strand-network-state.ts`): per strand, the
   * state Optimystic's db-p2p saves for the strand's libp2p node — its FRET routing
   * table, each entry carrying the peer's signed address record. A strand node reads
   * it back when it is built and re-imports the table, so a restarted machine already
   * holds addresses for the strand peers it was talking to (gotchoices/sereus#18).
   * Sibling of {@link bootstrapPeers} — same NON-replicated, per-party,
   * injected-backend shape — and, like it, nothing here is trust-bearing: FRET
   * verifies every record at import.
   *
   * Absent ⇒ an in-memory store is created at start() (ephemeral: a restarted process
   * starts every strand with an empty routing table). Every reference embedder
   * injects a durable backend over the same slot kind as its bootstrap-peer store. A
   * new platform needs no new store class: supply a `DurableSlot` and inject
   * `PersistentStrandNetworkStateStore.open(slot, partyId)`.
   */
  strandNetworkState?: {
    /**
     * Injected store instance — e.g. a `FileStrandNetworkStateStore` from the
     * Node-only subpath `@serfab/cadre-core/strand-network-state-file`, persisted in
     * the node's state directory. Its `partyId` must match
     * `controlNetwork.partyId`; start() fails closed on a mismatch.
     */
    store?: StrandNetworkStateStore;
  };

  /**
   * Node-local strand listen ports (see `strand-listen-port-store.ts`): per strand, the
   * direct ports its libp2p node last bound. A strand node asks for the remembered port
   * when it is next built, so every address another party already holds for it — the
   * record FRET forwarded, the list a formation carried — keeps naming the place it is
   * at. Without it a restart (or a hibernation wake) moves the strand node to a new port
   * and the other party's redial reaches nothing. Sibling of {@link strandNetworkState} —
   * same NON-replicated, per-party, injected-backend shape — and, like it, not
   * trust-bearing: a wrong port costs a failed bind and a fresh one.
   *
   * Absent ⇒ an in-memory store is created at start() (ephemeral: a restarted process
   * takes a fresh port, which is what every node did before this existed). A new platform
   * needs no new store class: supply a `DurableSlot` and inject
   * `PersistentStrandListenPortStore.open(slot, partyId)`.
   */
  strandListenPorts?: {
    /**
     * Injected store instance — e.g. a `FileStrandListenPortStore` from the Node-only
     * subpath `@serfab/cadre-core/strand-listen-port-store-file`, persisted in the node's
     * state directory. Its `partyId` must match `controlNetwork.partyId`; start() fails
     * closed on a mismatch.
     */
    store?: StrandListenPortStore;
  };

  /**
   * Node-local record of how far each thing an app asked this node to do has got: what
   * `CadreNode.actionProgress` reads (docs/cadre/action-progress.md). Sibling of
   * {@link strandNetworkState}: same NON-replicated, per-party, injected-backend shape, and not
   * trust-bearing.
   *
   * Absent ⇒ an in-memory store is created at start(), and a restarted process has forgotten what it
   * was still waiting for: `control-writes` and each `extension-writes` read `held` again, whatever
   * had not got out. A new platform needs no new store class: supply a `DurableSlot` and inject
   * `PersistentActionProgressStore.open(slot, partyId)`.
   */
  actionProgress?: {
    /**
     * Injected store instance — e.g. a `FileActionProgressStore` from the Node-only subpath
     * `@serfab/cadre-core/action-progress-store-file`. Its `partyId` must match
     * `controlNetwork.partyId`; start() fails closed on a mismatch.
     */
    store?: ActionProgressStore;
  };

  /**
   * Platform push-delivery for suspended mobile peers. When present, the node's
   * server fan-out can deliver strand-wake data messages over the platform push
   * channel (FCM/APNs). Absent ⇒ no platform push (control-network push-wake only).
   *
   * The `notifier` is **injected**, not constructed here: a Node host builds it
   * from `@serfab/cadre-core/push-node` (`createPushNotifier(credentials)`) and
   * passes the instance, so the FCM/APNs modules (`node:crypto`/`node:http2`)
   * stay out of the cross-platform core graph. Ownership transfers to the node on
   * injection — `CadreNode.stop` closes the notifier (via `PushFanoutService`),
   * releasing its APNs HTTP/2 session; a host must NOT also close an injected
   * notifier itself. `cooldownMs`/`debounceMs` carry the fan-out anti-spam policy.
   */
  push?: {
    /** The Node-constructed push router (see `@serfab/cadre-core/push-node`). */
    notifier: PushNotifier;
    /**
     * Per-`(peer, strand)` minimum gap between push-wakes the fan-out emits.
     * Default {@link DEFAULT_PUSH_COOLDOWN_MS} (5 min).
     */
    cooldownMs?: number;
    /**
     * Per-strand burst-coalescing window: a second trigger within it is dropped.
     * Default {@link DEFAULT_PUSH_DEBOUNCE_MS} (10 s).
     */
    debounceMs?: number;
  };

  /**
   * Extension packages this machine's operator loaded: third-party modules the node runs against
   * the host interface in `node-extension.ts`, each only while the party's own
   * `CadreControl.Extension` row makes its extension live
   * (docs/cadre/extensions.md → "Packages an operator loads on a machine").
   *
   * **Already-imported objects**, with no module specifiers to resolve and no file paths: the
   * program that reads the configuration file does the `import()` (`cadre start`) and hands the
   * result here, which keeps module loading out of the cross-platform core and leaves the
   * interface usable by a program that bundles a package statically. The specifier an operator
   * wrote reaches this package only as `NodeExtensionStatus.module`, to report back.
   *
   * Absent or empty means no packages, and a node with none does nothing new at all: no host, no
   * timer and `CadreNode.extensionStatus()` answering an empty array.
   */
  extensions?: {
    readonly modules: readonly NodeExtensionEntry[];
  };
}

/**
 * Status of a strand instance.
 *
 * `'syncing'` is a JOINING machine whose runtime is up (strand libp2p node, background
 * loops) but whose database is held back from the app until the strand's `Strand.Header`
 * has been received from another member — see `strand-first-sync-gate.ts`. In that state
 * `StrandInstance.database` is unset; the instance goes `'active'` (and `CadreNode` emits
 * `strand:writable`) the moment the Header is readable. A founder, or a machine that has
 * synced this strand before (restart, hibernation resume), never passes through it.
 */
export type StrandStatus =
  | 'starting'
  | 'syncing'
  | 'active'
  | 'idle'
  | 'hibernating'
  | 'stopping'
  | 'stopped'
  | 'error';

/**
 * App information from strand header
 */
export interface SAppInfo {
  id: string;
  version: string;
  schemaVersion: number;
  schema: string;
  signature?: string;
}

/**
 * Strand instance state
 */
export interface StrandInstance {
  strandId: string;
  status: StrandStatus;
  sAppInfo?: SAppInfo;

  /** The libp2p node for this strand (only when live: syncing/active/idle) */
  libp2pNode?: Libp2p;

  /**
   * The Quereus database for this strand — set only while the strand is live AND
   * this machine may write to it. A joining machine that has not yet received the
   * strand's `Strand.Header` from another member runs with `libp2pNode` set and this
   * unset (status `'syncing'`); it is published when the Header arrives
   * (`strand:writable`). Unset while hibernating.
   *
   * Three different waits leave it unset, with three different remedies, and
   * {@link CadreNodeEvents['strand:syncing']} says which one a strand is in.
   */
  database?: StrandDatabase;

  /**
   * This party's seat in a CLOSED strand, as the membership loop last decided it
   * (`strand-membership-reconciler.ts`): `'seated'` when a `Strand.Member` row for the party is
   * visible locally, `'unobtainable'` when no pass of that loop can seat one without somebody
   * else acting, with `reason` naming which remedy applies. An unobtainable seat leaves the
   * strand launched and READABLE while the remaining members refuse every write, which is what
   * `CadreNode` reports as `strand:seat-unobtainable` rather than `strand:writable`.
   *
   * Unset until a seat is decided, and on every strand where none ever is: an open strand, a
   * founder, a machine the loop is not armed for. That is the common case, and an unset seat
   * means writable exactly as before. Kept across a hibernation, as the last answer this machine
   * established; the rebuilt loop decides afresh on its first pass after a resume
   * (docs/strands/membership.md → "How the runtime completes a join").
   */
  seat?: StrandSeat;

  /** Membership info for closed strands */
  memberKey?: string;
  memberPrivateKey?: string;

  /** Activity tracking */
  connectedPeers: number;
  /**
   * When the strand last saw activity: the app's (`recordStrandActivity`), a requested wake
   * (`wakeStrand`), a peer delivering a gated joiner's `Strand.Header`, or data another machine
   * wrote landing on a strand this one stores (`strand:activity-detected`). Always a fresh
   * `Date`. Bringing the runtime up is NOT activity — a check-in window decides whether to
   * re-hibernate by whether this changed since before its resume.
   */
  lastActivity: Date;
  nextCheckIn?: Date;

  /** Latency hint from app or override */
  latencyHint: LatencyHint;

  /** Error message if status is 'error' */
  error?: string;
}

/**
 * Outcome of an on-demand {@link CadreNode.serviceWake} — the mobile push-wake
 * cycle (resume → bounded window → re-hibernate-if-idle) run imperatively for a
 * single strand.
 */
export interface ServiceWakeResult {
  /** The strand the wake was requested for. */
  strandId: string;
  /**
   * Whether the wake was actually serviced. `false` when the node is not
   * running, or the strand is unknown to this node (not a member-participated
   * strand) — never a thrown error, so a background task can branch on it.
   */
  serviced: boolean;
  /**
   * Whether activity landed during the wake window. `true` leaves the strand
   * active; `false` re-hibernates it (or the strand was already live, in which
   * case it reflects current liveness). Always `false` when `serviced` is `false`.
   */
  hadActivity: boolean;
}

/**
 * Strand row from control network - basic membership info
 */
export interface StrandRow {
  Id: string;
  MemberPrivateKey: string | null;
  Type: 'o' | 'c';
  /**
   * ed25519 (base64url) owner key that signed the owner-signed `Strand` insert
   * (`== context.OwnerKey`, pinned by the schema's `AuthorizedInsert`). `null` on a
   * consent-seated strand (the unsigned `FormationUsage` branch records no
   * signer). Provenance, not content — `strandRowMismatches` excludes it from the
   * identical-content comparison.
   */
  FounderOwnerKey: string | null;
  /**
   * Peer id of the machine that runs the founder bootstrap, named by the owner
   * signature on the insert (`CadreNode.publishStrand` writes its own). A launch
   * with no explicit `founder` flag founds iff this is its own peer id (see
   * `CadreNode.launchStrand`), so two machines holding one owner key never both
   * found. `null` on a consent-seated strand. Provenance, as {@link FounderOwnerKey}.
   */
  FounderPeerId: string | null;
}

/**
 * A `CadreControl.JoinRequest` row: a join this party asked for through another party's
 * invitation, readable by every machine of the party. The row never changes; its outcome is
 * a `JoinSuccess` or `JoinFailure` row keyed by `StampId` (see {@link PendingJoin}).
 */
export interface JoinRequestRow {
  /** base64url sha256 of the invitation token (`pendingJoinId`). */
  Id: string;
  /** `CadreNode.encodeInvitation` of the invitation. A bearer credential. */
  Invitation: string;
  /** `canonicalJson` of the disclosure the requester gave. */
  Disclosure: string;
  /** Epoch ms. */
  RequestedAt: number;
  /** Epoch ms; no attempt starts at or after it. */
  ExpiresAt: number;
  /** Single-use nonce of this request incarnation; its outcome rows name it. */
  StampId: string;
}

/**
 * The outcome of a {@link JoinRequestRow}: a `CadreControl.JoinSuccess` row (`'joined'`) or
 * a `CadreControl.JoinFailure` row (`'failed'`), without the request stamp that keys it.
 */
export type JoinOutcome =
  | {
      kind: 'joined';
      /** Epoch ms the outcome was recorded. */
      RecordedAt: number;
      /** The strand the formation returned. */
      StrandId: string;
      /** Closed strand: JSON of the {@link StrandMembershipInvite} the formation delivered. */
      MembershipInvite: string | null;
    }
  | {
      kind: 'failed';
      /** Epoch ms the outcome was recorded. */
      RecordedAt: number;
      /** A `FormationRejectionCode`, `'expired'` or `'local'`. Not constrained by the schema. */
      Code: string;
      /** Human-readable text. */
      Reason: string;
    };

/** A join request with its outcome, as `ControlDatabase.queryPendingJoins` reads the three tables. */
export interface PendingJoin extends JoinRequestRow {
  /** Null while pending. */
  outcome: JoinOutcome | null;
}

/**
 * A join this party asked for through `CadreNode.requestJoin`, as one machine sees it.
 *
 * `pending`, `joined` and `failed` come from the party-wide join request and its outcome row and read the same
 * on every machine. `trying` (an attempt is running on this machine) and `waiting` (this
 * machine's last attempt failed in a way worth retrying) are this machine's own view of a
 * pending row, so two machines can report different states for it.
 */
export interface PendingJoinStatus {
  /** `JoinRequest.Id`: the sha256 of the invitation token. */
  id: string;
  sAppId: string;
  /** Epoch ms. */
  requestedAt: number;
  /** Epoch ms; no attempt starts at or after it. */
  expiresAt: number;
  state: 'pending' | 'trying' | 'waiting' | 'joined' | 'failed';
  /** `'waiting'`: when this machine tries again, epoch ms. */
  nextAttemptAt?: number;
  /**
   * `'waiting'`: why this machine's last attempt failed. `'unreachable'` means no answer came
   * back; `'local'` means the attempt failed on this machine before an answer.
   */
  lastError?: { code: FormationRejectionCode | 'unrecognized' | 'unreachable' | 'local'; reason: string };
  /** `'joined'`: the strand the join produced. */
  strandId?: string;
  /** `'failed'`: a `FormationRejectionCode`, `'expired'`, or `'local'` (approved, then a step on the joining machine failed). */
  failure?: { code: string; reason: string };
}

/**
 * sApp configuration provided by the hosting application when creating a strand.
 * This is what the app developer provides - NOT loaded from the network.
 */
export interface SAppConfig {
  /** Public key of the sApp author */
  id: string;
  /** Version of the sApp: its release string, which may change without a schema change */
  version: string;
  /**
   * Version of `schema`: a positive integer the app raises with every change to it. A strand
   * refuses an app whose number is below the highest it has seen (docs/strands/app-schema.md → "Every
   * member on the same schema version"). The author's signature covers it, so a host cannot
   * choose it.
   */
  schemaVersion: number;
  /** The declarative schema DDL */
  schema: string;
  /**
   * Author's signature over `schema`, `version` and `schemaVersion` for verification. Required under the
   * default `requireSignedSchemas` node policy — a config without it is rejected
   * before strand bring-up. Optional in the type because authoring/serialization
   * must represent an as-yet-unsigned config; omitting it is honored only when
   * the node explicitly relaxes the policy (`requireSignedSchemas: false`, dev/test).
   */
  signature?: string;
  /** Latency hint for hibernation behavior (optional, defaults to config) */
  latencyHint?: LatencyHint;
}

/**
 * Full strand configuration when adding a strand via the API
 */
export interface StrandConfig {
  /** Strand row from control network */
  strandRow: StrandRow;
  /** sApp configuration provided by the hosting application */
  sAppConfig: SAppConfig;
  /**
   * Whether THIS node is the strand's founder — the party that provisioned and
   * published the strand (the responder in formation, the creator in host/solo
   * paths; the same party that calls {@link CadreNode.publishStrand}). The founder
   * runs the one-time membership bootstrap at bring-up (writes `Strand.Header`, and
   * for a closed strand the founding `Member`+`Manager`). A joiner leaves this
   * unset and writes nothing — it receives those rows via Optimystic sync.
   *
   * When unset, founder-ness is DERIVED from the row: this node founds iff
   * {@link StrandRow.FounderPeerId} is its own peer id. An explicit
   * `true`/`false` wins over the derivation — the formation/responder flows pass
   * it deliberately, since a consent-seated row carries a null column.
   */
  founder?: boolean;
  /**
   * THIS party's own strand membership private key (base64 protobuf, as
   * `generateStrandMemberKey` mints) for a CLOSED strand — the identity whose public
   * key seats the founding `Member`/`Manager`. The explicit sibling of
   * {@link founder}: normally the launch reads it from the party's control-layer
   * `StrandPartyKey` row (minting one on the founding machine when absent), and an
   * explicit value here WINS over that read — for callers whose row carries no
   * founder provenance to heal against (an explicit `founder: true` over a hand-built
   * row, as the test harness does). Deliberately NOT
   * {@link StrandRow.MemberPrivateKey}, the strand-wide read secret every joining
   * party receives — that key derives nobody's identity.
   */
  partyMemberPrivateKey?: string;
  /**
   * Whether {@link CadreNode.addStrand} waits for a JOINING machine's first sync before it
   * resolves. Default `true`: the returned instance is writable (`database` set, status
   * `'active'`), or the call rejects with `StrandAwaitingFirstSyncError` after
   * `CadreNodeConfig.strandFirstSync.timeoutMs` — retryable, the launch stays up. `false`
   * returns as soon as the runtime is launched, possibly `'syncing'` with no `database`;
   * the caller then wires its own peers (a hand-dialed test fixture) and awaits
   * {@link CadreNode.whenStrandWritable} or the `strand:writable` event. A founder, or a
   * machine that already holds the strand's `Strand.Header`, is never gated either way.
   */
  awaitFirstSync?: boolean;
}

/**
 * What {@link CadreNode.foundStrand} needs to publish a strand's control row AND start it
 * locally as its founder — the resumable one-call form of `publishStrand` + `addStrand`.
 *
 * No `strandRow`: the row is the OUTPUT of founding, either freshly published or read back
 * from an interrupted earlier attempt. `StrandConfig` (the join/attach shape) takes one
 * because there the row already exists and came from the control network.
 */
export interface FoundStrandConfig {
  /** Unique strand identifier. Trimmed; blank is rejected. */
  strandId: string;
  /** `'o'` for open (default) or `'c'` for closed. */
  type?: 'o' | 'c';
  /**
   * Membership key gating a closed strand. Required in practice for `type: 'c'` (the
   * founder bootstrap rejects a null key), and IGNORED when the strand is already
   * published — the stored key wins, so read the resolved key back off the returned
   * instance rather than trusting a freshly minted one.
   */
  memberPrivateKey?: string;
  /** sApp configuration the hosting application provides, as for {@link StrandConfig}. */
  sAppConfig: SAppConfig;
  /**
   * A formation invitation to publish bound to this strand, for the app `sAppConfig.id`, in the
   * same control transaction and owner approval as the strand row. Mint it first with
   * `createOpenInvitation` (its `expiration` is `expiresAtMs`). When the strand is already
   * published the invitation is published on its own, under its own approval, as
   * `publishFormationInvite` would; one already stored under `token` for this strand is kept.
   */
  formationInvite?: Omit<FoundingInvite, 'sAppId'>;
  /**
   * Forwarded to the attach ({@link StrandConfig.awaitFirstSync}). Matters only when the
   * call ATTACHES rather than founds — the stored row was published by a sibling machine
   * that won the founding race — in which case this machine is a joiner whose database
   * is withheld until that sibling's `Strand.Header` reaches it; default `true` waits
   * for that inside the call. A founding launch is never gated.
   */
  awaitFirstSync?: boolean;
}

/**
 * What {@link CadreNode.foundStrand} hands back: the running instance PLUS the `Strand` row
 * the strand actually runs under.
 *
 * The row is returned separately rather than left for the caller to read off the instance
 * because on a resumed founding it is NOT the caller's input — a closed strand adopts the
 * stored `MemberPrivateKey`, discarding a freshly minted one. A caller that must carry the
 * membership key onward (to mint an invitation, say) reads it from HERE.
 */
export interface FoundStrandResult {
  /** The active local instance, as {@link CadreNode.addStrand} would have returned. */
  instance: StrandInstance;
  /** The live control-plane row: freshly published, or the one already there. */
  strandRow: StrandRow;
  /**
   * Whether THIS machine actually founded (ran / will have run the one-time
   * founder bootstrap). `false` when the resolved row was published by a
   * DIFFERENT machine's owner key — e.g. a sibling won a concurrent founding
   * race — in which case the call attached as a joiner instead, which is the
   * correct outcome (two machines bootstrapping one strand on separate replicas
   * is the double-`Header` hazard).
   */
  founded: boolean;
  /**
   * The founding as an action, for {@link CadreNode.actionProgress} and
   * {@link CadreNode.whenActionReaches}: `held` once another machine of this party holds the whole
   * strand (docs/cadre/action-progress.md → "Founding a strand"). The same id on every repeat of the
   * call. Absent when {@link founded} is false: the machine that founded the strand has the record.
   */
  actionId?: string;
}

/**
 * Options for {@link CadreNode.foundStrand}. Passing them selects the form that returns once
 * the row is published ({@link FoundStrandBackgroundResult}), for a caller that needs only the
 * row: minting an invitation reads just its id and membership key.
 *
 * An invitation redeemed before the start finishes is refused, retryably: a closed host
 * strand answers `host-strand-not-running` and leaves the token unspent. For an open host
 * strand the approval is sent, but carries no strand addresses, because the strand node does
 * not exist yet.
 */
export interface FoundStrandOptions {
  /** Return once the row is published; the start continues in {@link FoundStrandBackgroundResult.ready}. */
  background: true;
}

/** What {@link CadreNode.foundStrand} returns with `{ background: true }`: the row is published; the local start continues. */
export interface FoundStrandBackgroundResult {
  /** The live control-plane row: freshly published, or the one already there. Same as {@link FoundStrandResult.strandRow}. */
  strandRow: StrandRow;
  /** Same as {@link FoundStrandResult.founded}. */
  founded: boolean;
  /** Same as {@link FoundStrandResult.actionId}. */
  actionId?: string;
  /**
   * Settles when the local start does. Resolves with the instance `addStrand` returns.
   * Rejects with the start's own error. After a launch failure the strand stays published
   * and the strand watcher keeps retrying it. After a first-sync timeout (only an adopted,
   * not-founded row waits for one) the instance stays up and still syncing, so wait with
   * {@link CadreNode.whenStrandWritable}.
   */
  ready: Promise<StrandInstance>;
}

/**
 * Result of creating a new cadre peer
 */
export interface CreatePeerResult {
  peerId: PeerId;
  privateKey: Uint8Array;
}

// ============================================================================
// Member Registration API Types (from api.md)
// ============================================================================

/**
 * Registration data for joining a strand as a member.
 * Sent from invited member to any cadre member to accept invitation.
 */
export interface MemberRegistration {
  /** The strand being joined */
  strandId: string;
  /** The member's public key for this strand */
  key: string;
  /** Peer IDs of the member's cadre nodes that will participate */
  peerIds: string[];
}

/**
 * Result of member registration
 */
export interface MemberRegistrationResult {
  success: boolean;
  reason?: string;
}

// ============================================================================
// Strand Solicitation API Types (from api.md)
// ============================================================================

/**
 * Open invitation for strand formation.
 * Shared out-of-band to allow strangers to form strands.
 */
export interface OpenInvitation {
  /** Unique token identifying this invitation */
  token: string;
  /** The sApp that will be used for the strand */
  sAppId: string;
  /** When this invitation expires */
  expiration: Date;
  /**
   * Addresses of the inviting party's machines, each ending in `/p2p/<peerId>`: the minting
   * machine and up to three of its siblings with up to four addresses each, the most reliably
   * reachable first (`CadreNode.createOpenInvitation`). A joiner tries the machines in order, one formation
   * session each, so an entry may be dead by the time it is used; one that names no machine
   * is ignored.
   */
  bootstrap: string[];
}

/**
 * A single-use strand membership invitation carried on a closed-strand formation
 * result: the `Strand.Invite` keypair the responder (the host strand's founder party)
 * issued for this redemption. The joiner spends it — `consumeInvite` on its own strand
 * replica — to seat a `Strand.Member` row under its OWN party key, so joining no longer
 * hands out the founder's identity. Structurally identical to
 * `strand-membership-writer`'s `IssuedInvite`; declared here so the wire/type layer does
 * not import the writer.
 */
export interface StrandMembershipInvite {
  /** The invite ed25519 PUBLIC key (base64url) — the `Strand.Invite.Key` row. */
  inviteKey: string;
  /**
   * The invite ed25519 PRIVATE seed (base64url). A single-use bearer credential:
   * whoever holds it can `consumeInvite` exactly once. Same sensitivity class and
   * handling as `memberPrivateKey` — delivered only inside the validated,
   * post-approval formation result. The inviting side never writes it to its control
   * DB. The joining side may copy it into its own `JoinSuccess` row
   * (`MembershipInvite`), owner-signed and party-private like
   * `JoinedStrand.MemberPrivateKey`, so a join finished on one machine of the party
   * can be seated by whichever machine launches the strand first.
   */
  invitePrivateKey: string;
}

/**
 * Result of forming a strand via open invitation
 */
export interface FormStrandResult {
  /** The member key assigned to the initiator for this strand */
  memberKey: string;
  /** Private key for the invitation (for signing future messages) */
  invitePrivateKey: string;
  /** The strand that was created */
  strandId: string;
  /**
   * The strand's membership key (closed-strand read-gating secret), delivered through
   * the formation protocol after consent (provision-then-record). Present only for a
   * closed strand the responder returned with its key; undefined otherwise. Distinct
   * from {@link invitePrivateKey} (the initiator's own generated signing key).
   */
  memberPrivateKey?: string;
  /**
   * The joiner's own single-use membership invitation into the (closed, bound) host
   * strand — see {@link StrandMembershipInvite}. Present only when the responder's
   * host strand is closed and its runtime issued one; absent for open strands and the
   * responder-provisions (unbound) path. `CadreNode.formStrand` itself persists the
   * joiner's party key and caches this invitation for the strand bring-up to redeem,
   * so an embedding app normally never touches it.
   */
  membershipInvite?: StrandMembershipInvite;
  /**
   * The responder's live STRAND-network multiaddrs for the formed strand — the only
   * cross-party discovery seed there is, since the strand-addr RPC that resolves a
   * sibling's strand addresses answers own-party callers only.
   *
   * Always an array, frequently EMPTY: the responder discloses none when it holds no
   * live strand node for the strand it just provisioned (the responder-provisions path
   * mints a strand that has not launched yet). `CadreNode.formStrand` records these
   * itself, so an embedding app only needs them to seed a strand it launches OUTSIDE
   * that node.
   *
   * One-shot and in-memory: they are the responder's addresses at the moment of
   * formation and are never re-resolved — see `docs/network/strand-addressing.md`.
   */
  strandAddrs: string[];
}

/**
 * Disclosure object provided during strand formation.
 * Contains identity and context information from the initiator.
 */
export interface StrandFormationDisclosure {
  /** Initiator's party identifier */
  partyId?: string;
  /** Additional identity bundle (app-specific) */
  identityBundle?: unknown;
  /** Human-readable purpose/reason for forming the strand */
  purpose?: string;
  /** Additional app-specific metadata */
  metadata?: Record<string, unknown>;
}

/**
 * Arachnode ring participation stub - will be implemented when arachnode is built
 */
export interface ArachnodeConfig {
  /** Enable Arachnode subsystem (Ring Zulu + storage rings). `'server'` nodes only. */
  enableRingZulu: boolean;
  /** Storage ring participation (`'server'` nodes only) */
  storageRing?: {
    /** Which ring to participate in based on capacity */
    ring: number;
    /** Partition within the ring */
    partition?: number;
  };
}

/**
 * Events emitted by CadreNode
 */
export interface CadreNodeEvents {
  'strand:started': { strandId: string };
  'strand:stopped': { strandId: string };
  /**
   * Emitted when a strand fails to launch, or a deferred app schema apply fails. A launch the
   * watcher retries emits this on every failed attempt. A launch that fails with an
   * `AppSchemaRefusedError` (found through wrapping errors by `appSchemaRefusalOf`), meaning the
   * app's schema can never apply to the tables the strand holds, is not retried until the app
   * claims the strand again with {@link CadreNode.addStrand}, so it emits this once. Its subclass
   * `AppSchemaOutdatedError` means the strand records a higher `schemaVersion` than the app's: the
   * app must update.
   */
  'strand:error': { strandId: string; error: Error };
  'strand:idle': { strandId: string };
  'strand:hibernating': { strandId: string };
  'strand:waking': { strandId: string };
  /**
   * Emitted when a strand that came up `'syncing'` — a joining machine whose database was
   * withheld until it received the strand's `Strand.Header` from another member — becomes
   * writable: `StrandInstance.database` is now set and the status is `'active'`. A strand
   * whose `strand:started` already reported `'active'` (a founder, or a machine that had
   * synced before) never emits this. The event form of what {@link CadreNode.addStrand}
   * awaits; an app that attaches without waiting (`awaitFirstSync: false`, or a strand the
   * watcher auto-launched) hangs its "waiting for the other member" screen on the pair.
   *
   * It means the app MAY WRITE, so on a closed strand it is emitted only for a party this
   * machine holds a seat for, or one where no seat is decided. A joiner whose seat the
   * membership loop cannot obtain emits {@link CadreNodeEvents['strand:seat-unobtainable']} in
   * its place, and this event later if the seat does land — so an app waiting for a closed
   * strand to open listens for both.
   */
  'strand:writable': { strandId: string };
  /**
   * Emitted in place of `strand:writable` when the membership loop has decided this party has
   * no seat in a CLOSED strand: the strand stays launched and READABLE, and the remaining
   * members refuse every write, because this machine holds no `Strand.Member` row for its
   * party. `reason` names which of the dead ends the loop reached, each with its own remedy
   * (`StrandSeatUnobtainableError`'s message spells it out, and
   * {@link CadreNode.whenStrandWritable} rejects with that error).
   *
   * Emitted on a CHANGE of the recorded seat, not per report: the loop re-decides every poll
   * interval while it runs, and the same answer is not news. So one event per distinct answer,
   * and `strand:writable` once if a later pass seats the party — which happens for the reasons
   * somebody else can clear (nobody has admitted this party yet, a key replacement waiting on
   * the strand's host, or one this machine cannot read). Nothing is stopped or torn down.
   */
  'strand:seat-unobtainable': { strandId: string; reason: StrandSeatUnobtainableReason };
  /**
   * Emitted on ENTRY to each of the three waits a strand whose database the app does not hold
   * can be in, so a `'syncing'` strand says what it is waiting on rather than leaving an app to
   * show one spinner for three different situations with three different remedies. `phase` is
   * `'awaiting-member'` (no machine that can answer for the strand's blocks has been reachable,
   * so the database could not be built at all), `'first-sync'` (the database exists and is
   * withheld until this machine has read the strand's tables once) or `'seat'` (synced, and
   * withheld until the membership loop decides this party's seat in a closed strand) — see
   * {@link StrandSyncPhase} for the remedy each one needs.
   *
   * One event per entry, not per attempt: a deferred build retrying every 5 s for an hour emits
   * `'awaiting-member'` once. The stream ends at `strand:writable` or
   * `strand:seat-unobtainable`, and begins again if a hibernation wake's rebuild is withheld.
   *
   * It can arrive BEFORE `strand:started` for that strand, because a launch enters its first
   * wait during bring-up, while `addStrand` is still in flight. A strand already writable when
   * `strand:started` reports it emits none of these at all: a machine whose store already holds
   * the strand's tables, or a founder or a machine holding no strand blocks whose launch reached
   * a machine that could answer for the blocks it needed — one that reached none waits in
   * `'awaiting-member'` like any joiner.
   *
   * NOTE: this event is the only way an app learns the phase — `CadreNode` exposes no query for
   * the current one, so a handler attached after a launch has already entered its wait learns it
   * from the next ENTRY, or from `StrandAwaitingFirstSyncError`. An app that subscribes before
   * `start()`, as one claiming `strand:discovered` strands already must, misses nothing. If one
   * ever needs to read the phase on attach, surface `StrandInstanceManager.syncPhase` through the
   * node rather than adding a second copy of it to {@link StrandInstance}.
   */
  'strand:syncing': { strandId: string; phase: StrandSyncPhase };
  /**
   * Emitted after every commit on a strand's database that wrote something, with whether
   * another member already holds it (`heldElsewhere`) and whether `strand:commit-held` will
   * say when it does (`followed`). Synchronous, inside the commit, before the app's statement
   * returns: keep handlers short. Covers every commit on the strand database, cadre-core's own
   * membership writes included, so filter by the ids you hold — the `StampId()` a
   * `returning StampId() as Tx` statement gave you. The same record is readable afterwards with
   * `StrandDatabase.commitDurability(tx)`. See docs/strands/writes.md, "A commit's durability".
   */
  'strand:commit-durability': StrandCommitDurability;
  /**
   * Emitted once when a commit reported `followed` below full replication becomes held by every
   * member of its cohort — the moment a write made while the others were away reaches them.
   * Synchronous, like `strand:commit-durability`, and can come right after it inside the same
   * commit. Never emitted for a commit made before your listener attached, or one forgotten
   * because its database closed, hibernated or the node restarted.
   */
  'strand:commit-held': StrandCommitHeld;
  /**
   * Emitted when data this machine did not write lands on a strand it stores — one coalesced
   * report per window of arrivals, with how many storage changes the window folded in. This is
   * the signal an always-on node acts on without being told: the node records activity on the
   * strand and triggers the push fan-out from it, so the party's sleeping phones are woken with
   * no code from the app's developer. See docs/strands/hibernation.md → "Server fan-out".
   *
   * Not emitted for this machine's OWN membership writes, and not emitted at all on a machine
   * that stores none of the strand's blocks (a client) or while the strand is hibernating. An
   * arrival cannot be attributed to the party that wrote it, so a write by another machine of
   * THIS party reports exactly as another party's does.
   */
  'strand:activity-detected': StrandActivityDetected;
  /**
   * Emitted for every status of a transaction queued in a strand's offline queue (`queued`,
   * `submitting`, `committed`, …), by the `StampId()` its statement returned. Survives hibernation
   * and every rebuild, unlike a listener on `StrandDatabase.offline`. A restored transaction's
   * `queued` status after a restart is not emitted: it was delivered before anything subscribed, so
   * read `offline.entries()` on the `strand:queue-state` that publication emits. A drained commit
   * also emits `strand:commit-durability` as an online one does. See docs/strands/writes.md, "Offline mode".
   */
  'strand:offline-status': StrandOfflineStatus;
  /**
   * Emitted whenever a strand's offline queue or mode changes, and once each time the strand's
   * database is published with the queue's state at that moment.
   */
  'strand:queue-state': StrandQueueState;
  /**
   * Emitted when a strand's database is published while its `App` schema apply is held back, by
   * queued offline transactions or by a strand cohort it could not reach (`waitingFor`), and
   * `StrandDatabase.appSchemaState()` reads `'waiting-for-queue'` or `'waiting-for-cohort'`. What the
   * database runs meanwhile is in docs/strands/app-schema.md → "An app schema upgrade waits for the queue or the
   * cohort". A retry that fails for another reason is emitted as `strand:error`; a cancelled one emits
   * nothing.
   */
  'strand:app-schema-deferred': StrandAppSchemaDeferred;
  /** Emitted when an `App` schema apply that `strand:app-schema-deferred` reported lands. */
  'strand:app-schema-applied': { strandId: string };
  /**
   * Emitted when this node discovers it is no longer a member of a CLOSED
   * strand — its party was removed by a manager, or it left. Detected by the
   * strand's revoked-peer gate (`strand-revocation-enforcer.ts`) seeing this
   * node's own peer id in the revoked set, so it is BEST-EFFORT: it fires only
   * if the removal replicated here before the rest of the strand cut us off,
   * and a node that was already offline may never see it at all.
   *
   * Nothing is stopped or torn down for you. Treat it as "this strand will no
   * longer sync": remaining members refuse this node's streams, dials, and
   * connections, so reads keep working against whatever is stored locally while
   * writes stop propagating. Stopping the strand (`stopStrand`) or deleting its
   * data is the app's decision. Emitted once per removal — re-armed if a manager
   * re-admits this party, so a second removal is reported again — and a
   * hibernation wake rebuilds the gate, which may re-emit for a strand still
   * revoked.
   *
   * For a strand joined from another party, the node also forgets its remembered
   * join (see {@link CadreNodeConfig.joinedStrands}): it keeps running this session
   * and is not re-offered after the next start.
   */
  'strand:revoked': { strandId: string };
  /**
   * Emitted when this node is refusing a machine that its OWN party's control database
   * names as a machine of this closed strand — a sibling whose binding has not reached
   * this machine, or one whose only binding is under a key the party has replaced. Every
   * refusal looks like an outage to the rest of the system (a refused stream is a peer
   * that did not answer, so a commit fails for want of approvals), and this is the one
   * refusal an app should tell its user is a membership problem instead.
   *
   * `verdict` says which: `'unclaimed'` means this node holds no record that the machine
   * belongs and is waiting for one to replicate or for the machine to present a proof;
   * `'revoked'` means it holds a record that the machine's member key has left.
   *
   * Nothing is stopped, retried or torn down. The machines normally heal this themselves
   * — a sibling that holds the party's membership key writes the missing binding — so
   * treat it as "this strand is still settling" rather than a failure, and re-check
   * before telling a user anything final. Emitted once per machine per verdict, and again
   * at most every five minutes while the refusal stands.
   *
   * Only a node that tracks its party's machines for the strand can attribute a refusal
   * this way, which today means a node offering offline mode
   * (`CadreNodeConfig.strandOffline`). Elsewhere the refusal is in the log and not here
   * (`docs/strands/admission.md` → "Limits and accepted tradeoffs").
   */
  'strand:refusing-party-machine': StrandPartyMachineRefusalEvent;
  /**
   * Emitted when another machine of a closed strand keeps refusing to admit THIS node.
   * It is the opposite direction to `strand:refusing-party-machine`, which is this node
   * refusing somebody else.
   *
   * A machine with no membership binding the peer it dialled can see is served only
   * while it presents an admission proof, offered again on a doubling delay from one
   * second to a minute. This fires when one peer's retries have run all the way out —
   * up to seven offers in about a minute, none of them granted — so what a join stuck
   * behind it looks like, a slow link, can be told from what it is.
   *
   * `outcome` is that peer's last answer: `'refused'` (it holds no record this node
   * belongs — the ordinary case while an invitation is still replicating to it),
   * `'unavailable'` (it cannot judge yet, or its stream cap is spent) or
   * `'unreachable'` (the offer never got an answer). `attempts` counts the offers it
   * did not grant, which is fewer than seven when some rungs of the climb found no key
   * here to offer — the window between a joiner's invitation being spent and the party's
   * own membership key replicating.
   *
   * Nothing is stopped, retried or torn down: the offers go on, and a peer that keeps
   * refusing is reported again each time its retries run out afresh — a reconnect, a
   * grant, or the node's own fifteen-minute sweep all start the count again. Most of
   * these heal themselves, so treat it as "this strand is still settling" rather than a
   * failure. One case does not: a party REMOVED from the strand is refused by every
   * machine for good, which the node also reports as
   * `strand:rejoin-blocked` when it holds an invitation it cannot redeem.
   *
   * Only closed strands with admission enforcement armed present proofs at all, so a
   * node that disabled it (`CadreNodeConfig.strandRevocationEnforcement`) never fires
   * this. The strand's own relays are never offered a proof and so never reported.
   */
  'strand:admission-stalled': StrandAdmissionStalledEvent;
  /**
   * Emitted when this node holds a staged membership invitation for a CLOSED strand
   * that its own writes cannot redeem — the shape a REMOVED party hits when a manager
   * hands it a fresh invitation. Redeeming means writing this party's `Strand.Member`
   * row into the strand, and the machines that would carry that write are the ones the
   * remaining members refuse, so the attempt is made and fails. Two triggers, reported
   * at most once per re-arm of the membership loop (a further invitation staged while the
   * loop is still running does not reset the report):
   *
   * - CONFIRMED: the revoked-peer gate already flags this node as removed (the
   *   `strand:revoked` case) and an invitation is staged.
   * - PROBABLE: `UNFINISHED_PASSES_BEFORE_ESCALATION` consecutive attempts left the
   *   invitation staged. This one is a SUSPICION, not a verdict — the invitation's row
   *   may simply not have replicated here yet on a slow strand — and the accompanying
   *   warning names both causes.
   *
   * Nothing is stopped or torn down. A fresh invitation cannot re-admit a removed
   * party by itself: the remedy is a remaining manager admitting this party's member
   * key directly (`addMemberByManager`), after which the membership loop, which keeps
   * retrying, finishes the join on its own.
   */
  'strand:rejoin-blocked': { strandId: string };
  /**
   * Emitted on the machine that replaced the party's membership key in a closed strand, once
   * the control record names the new key: a machine removed from the cadre is left holding a
   * key that is no longer a member there, and every machine's revoked-peer gate denies it on
   * the rows alone (docs/cadre/membership.md → "Removing a machine"). Every other machine of the
   * party learns the new key from the replicated `StrandPartyKey` row and re-keys its running
   * strand without an event.
   */
  'strand:party-key-rotated': { strandId: string };
  /**
   * Emitted when a party key replacement cannot be finished here: the party's current key holds
   * no `Strand.Manager` row in the strand, so it cannot seat the new key, and the strand's host
   * has to re-invite the party, or its manager admit the new key by hand (docs/strands/keys.md →
   * "Replacing the party's key"). Once per pending key; the `PendingStrandPartyKey` row stays,
   * the membership reconciler redeems the host's invitation under the new key when it arrives,
   * and `MachineRemovalResult.strands` reports the same strand as `needs-another-party`.
   */
  'strand:party-key-rotation-blocked': { strandId: string; reason: 'needs-another-party' };
  /**
   * Emitted when the control network advertises a strand this node has no
   * registered `sAppConfig` for — i.e. a strand created by another member, or
   * one this node ran in a previous session (sApp configs are in-memory only and
   * do not survive `stop()`). The hosting app decides whether to join it
   * (register a config + `addStrand`, e.g. via a chat `joinChatStrand` helper).
   * Carries the full {@link StrandRow} so the app can join without re-querying
   * the control DB.
   *
   * Also emitted for a strand this node joined from ANOTHER party, which no control
   * row names: the node remembers every such join (see
   * {@link CadreNodeConfig.joinedStrands}) and offers it here on each start, as a row
   * with null founder columns carrying the closed strand's `MemberPrivateKey`. That
   * row is the product of the formation's consent, so claiming it needs no second one.
   *
   * **Fired once per strand per session, and it can fire before your listener is
   * attached.** The strand watcher's first run is inside `CadreNode.start()`
   * (100 ms after the watcher starts), so every strand already stored for this
   * party is normally offered while the embedding app is still inside its own
   * `start()` await. The watcher then records the strand as seen and no later run
   * re-offers it, so a listener attached a moment late misses those strands for the
   * life of the process.
   *
   * One exception, and it does NOT produce a second event: when an `addStrand` that
   * claims a discovered strand FAILS, the watcher is told to forget the strand so a
   * later poll retries it. That claim left the sApp config registered, so the retry
   * takes the auto-launch branch — what the app sees is `strand:error` per failed
   * retry and `strand:started` when one succeeds.
   *
   * So an app that auto-joins discovered strands must **subscribe first, then
   * drain `CadreNode.getDiscoveredStrands()`** — the map of strands no local
   * config claims. In that order a strand discovered between the two steps is
   * handled twice rather than not at all, which is why the join handler needs to
   * be idempotent (guard on an in-flight set, not only on
   * `getStrands().has(id)` — the strand manager tracks an instance only once
   * `addStrand` has resolved).
   *
   * On a node that hosts storage replicas ({@link CadreNodeConfig.hostUnclaimedStrands},
   * the default on an always-on node) the event still fires once, and the node launches
   * the strand as a replica right after it — so there `getStrands().has(id)` soon turns
   * true for a strand no app has claimed; an unclaimed instance has no `sAppInfo`. A
   * launch that fails is retried by the watcher without a second `strand:discovered`.
   */
  'strand:discovered': { strandId: string; strand: StrandRow };
  'control:connected': void;
  'control:disconnected': void;
  /**
   * Emitted after each change to an action's progress, once the changed record is saved: what this
   * reports survives the app closing. The changes of one action arrive in order, each with the
   * record as that change left it; `CadreNode.actionProgress` reads the latest, which may already be
   * a later one. A record dropped by its retention or by `dismissAction` emits nothing.
   */
  'action:progress': ActionProgress;
  /**
   * Emitted when the control-write retry funnel GAVE UP on a local control write — the
   * classifier declined the failure as non-transient, or every attempt (or the elapsed
   * budget) ran out. One event per abandoned write, carrying the operation label, how far
   * it got, why it stopped and the error.
   *
   * Exists because an abandoned BACKGROUND write is otherwise invisible: the node's own
   * self-address republish, the post-connect drain and the replication drain all fire
   * their writes unawaited with a `debug`-only catch, and that namespace is off unless
   * something enabled it — so the write is lost and nobody is told. A FOREGROUND write's
   * caller sees the rethrown error as well as this event.
   *
   * What an app does with it is its own call; the node itself only escalates ONE case to
   * the operator (a self-address republish that has been failing longer than a peer
   * record stays fresh, at which point other machines are already discarding this node's
   * address). Treat the rest as telemetry — a control write that was lost, not a strand
   * or connection state change.
   */
  'control:write-abandoned': ControlRetryAbandonment;
  /**
   * Emitted after every commit on the control database that wrote something, with whether another
   * machine of the cadre already holds it (`heldElsewhere`) and whether `control:commit-held` will
   * say when it does (`followed`). Not for an extension's commits, which its own queue reports.
   * Synchronous, inside the commit: keep handlers short. Most of these commits are the node's own,
   * and a control write returns no transaction id, so an app that wants to know whether its settings
   * are safe reads the `control-writes` action instead (docs/cadre/action-progress.md → "Settings writes").
   */
  'control:commit-durability': ControlCommitDurability;
  /**
   * Emitted once when a control commit reported `followed` below full replication becomes held by
   * every member of its cohort. Synchronous, and can come right after `control:commit-durability`
   * inside the same commit. Never emitted for a commit made before this node last started.
   */
  'control:commit-held': ControlCommitHeld;
  /**
   * Emitted when this machine's view of a join asked for with `CadreNode.requestJoin` changes:
   * its own attempt started or ended, or a pass read an outcome another owner machine wrote.
   * Owner machines only, since only they run the retry loop. A dismissed join emits nothing
   * further; `listPendingJoins` no longer names it.
   */
  'pendingJoin:changed': PendingJoinStatus;
  /** Emitted when a seed is received via the seed protocol */
  'seed:received': { partyId: string; peerId: string };
  /**
   * Emitted when a seed delivered over the seed protocol has been verified, merged and
   * acknowledged to its sender. The dials of its preferred peers follow this event, so it
   * waits on no connection. `dialTargets` are those peers (`seedDialTargets`): an embedder
   * that restarts into another party's stores carries them there, since this node retained
   * them in its own.
   */
  'seed:applied': { partyId: string; peersAdded: number; dialTargets: SeedDialTarget[] };
  /** Emitted when seed application fails */
  'seed:error': { partyId: string; error: string };
  /**
   * Emitted once on a node started with `CadreNodeConfig.claim`, when a seed carrying a
   * valid claim proof has been recorded (`claim.record`) and has durably anchored its
   * signer as this node's owner. Carries the claim's party beside the owner key: the
   * party this node should serve from now on, which its own config did not know. Fires
   * BEFORE the seed is acknowledged to the claimant and its peers merged, so it precedes
   * that seed's `seed:applied`; an embedder that restarts into the claimed party on this
   * event should wait for that `seed:applied` (or `seed:error`) so the acknowledgement is
   * not lost with the node. `CadreNode.isAwaitingClaim` is the
   * matching predicate for a reader that subscribed too late to see the event.
   */
  'claim:accepted': NodeClaimRecord;
  /**
   * Emitted once per node object when this node learns that an owner removed it from the
   * cadre: a `CadrePeer` tombstone names its peer id, it has no live `CadrePeer` row, and a
   * membership refresh of this process had seen its live row before. `CadreNode.removedFromCadre`
   * is the matching query for a reader that subscribed too late.
   *
   * BEST-EFFORT: it fires only if the tombstone reached this node before the other machines
   * cut it off, so a machine that was offline at removal time usually never sees it. Nothing
   * is stopped or deleted for you; the node only stops its owner re-issue drains, which can no
   * longer succeed. Stopping the node and deleting the cadre's data are the embedder's.
   */
  'cadre:removed': CadreRemoval;
  /**
   * Emitted when an extension this node had open has stopped being writable through it, because
   * the party withdrew its consent: the `CadreControl.Extension` row was tombstoned here
   * (`CadreNode.uninstallExtension`) or on another machine, and the tombstone reached this one.
   * The handle's `database` is closed; a later `openExtension` for the id is refused with
   * `ExtensionNotInstalledError` until an owner installs it again.
   *
   * Emitted only for an extension this node actually had open, and once per closing. The
   * extension's stored rows are not erased — nothing can drop an Optimystic collection — so a
   * re-install of the same id resumes them (docs/cadre/extensions.md → "Limits and accepted
   * tradeoffs").
   *
   * It is the only extension event. Unlike a strand's, an extension's `Database` is never closed
   * and rebuilt underneath the app, so the handle outlives everything else an app would subscribe
   * for, and the app reads `handle.offline` directly rather than through node events.
   */
  'extension:uninstalled': { id: string };
  /**
   * Emitted when the party's live `CadreControl.Extension` row for an extension APPEARED where
   * this node had none — an owner installed it from their app, and the row reached this machine —
   * and this node loads a package for that extension, which it has just opened.
   *
   * Only on a node configured with extension packages (`CadreNodeConfig.extensions`), and only for
   * an id one of those packages claims: it is the edge a node-loaded package needs, since no app
   * calls `openExtension` on its behalf. An app installing an extension itself already knows —
   * `installExtension` returns its handle — and a row that was already live when this node started
   * is not an install.
   */
  'extension:installed': { id: string };
}

// ============================================================================
// Peer Address Record / Resolution Types
// ============================================================================

/**
 * A peer's self-published, freshness-stamped, self-signed address record.
 *
 * This is the logical shape of a `CadreControl.CadrePeer` row. A node publishes
 * its own record (signing with the ed25519 key behind its PeerId); any node can
 * resolve another member's current relayed and direct multiaddrs from only its
 * PeerId by reading the record, re-verifying the self-signature against
 * `publicKey`, checking freshness, and applying a trust gate.
 *
 * The signature covers `peerId`, the comma-joined `addrs`, `updatedAt` and `profile` —
 * see `peerRecordSignedPayload`. `publicKey` is NOT inside the signed payload: it is
 * the key the signature is verified *with*, and its libp2p-identity binding to
 * `peerId` is checked separately at resolve time, so re-signing it would be
 * redundant.
 */
export interface PeerAddressRecord {
  /** libp2p peer ID (base58btc) — the row key. */
  peerId: string;
  /** ed25519 public key (base64url) whose libp2p identity IS `peerId`. */
  publicKey: string;
  /** Current dialable multiaddrs, relayed first and WebRTC last (`orderRelayedFirst` in `peer-record.ts`). */
  addrs: string[];
  /** epoch ms — freshness; strictly increasing per peer. */
  updatedAt: number;
  /**
   * Whether the publisher is always on, in the stored form the column holds
   * ({@link PublishedProfile}: `'storage'` yes, `'transaction'` no). Null on a row the machine
   * has not yet self-published (an owner or an invitation seated it).
   */
  profile: PublishedProfile | null;
  /** ed25519 self-signature over the signed payload, base64url. */
  sig: string;
}

/**
 * One `CadreControl.CadrePeer` row as read by `ControlDatabase.queryCadrePeers`:
 * the addressing columns plus the persisted membership proof.
 *
 * A row carries exactly one proof. An owner-vouched row has `vouchSig`, the owner's
 * signature over the row's (`peerId`, `stampId`), which
 * {@link CadreNode.listAuthorizedMembers} re-checks against the node-local
 * trusted-owner anchor. An invitation-admitted row has `vouchSig` null and
 * `vouchUsage` naming the `CadreInviteUsage` row that admitted it; the reader
 * verifies the chain row → usage → invitation instead (`verifyInvitationAdmission`),
 * with `vouchOwner` the invitation's issuer. All columns are null on a row written
 * before they existed, and such a row is never authorizable. Named (rather than
 * restated inline at each read site) so a future column addition cannot reach the
 * query without the predicate seeing it.
 */
export interface CadrePeerRow {
  /** libp2p peer ID (base58btc) — the row key. */
  peerId: string;
  /** ed25519 public key (base64url) stored for the peer, or null (not ed25519, or a row written before the column). */
  publicKey: string | null;
  /** Comma-joined dialable multiaddrs as stored, or null when unpublished. */
  multiaddr: string | null;
  /** The machine's freshness stamp (epoch ms); 0 when it has never self-published. */
  updatedAt: number;
  /** Whether the machine declared itself always on, stored form; null until it self-publishes. */
  profile: PublishedProfile | null;
  /** The machine's self-signature over its address record (`peerRecordSignedPayload`); null until it self-publishes. */
  sig: string | null;
  /** Single-use anti-replay nonce the voucher signature, or the usage row, is bound to. */
  stampId: string | null;
  /** ed25519 public key (base64url) of the owner that vouched this row, or that issued the invitation that admitted it. */
  vouchOwner: string | null;
  /** That owner's signature over `digest('CadreControl.CadrePeer', 'vouch', partyId, peerId, stampId)`, base64url; null on an invitation-admitted row. */
  vouchSig: string | null;
  /** The `CadreInviteUsage.UsageStampId` that admitted this row; null on an owner-vouched row. */
  vouchUsage: string | null;
}

/** The proof-bearing subset of a {@link CadrePeerRow} — what the authorized-membership predicate reads. */
export type CadrePeerVoucherFields = Pick<CadrePeerRow, 'peerId' | 'stampId' | 'vouchOwner' | 'vouchSig' | 'vouchUsage'>;

/**
 * One live `CadreControl.OwnerKey` row as `ControlDatabase.queryOwnerKeyRows` reads it: the
 * key, its label and the persisted proof of how it was seated. The three proof shapes are the
 * schema's (`OwnerKey.Authorized`): the founding row (all three null), an owner-signed add
 * (`vouchOwner` and `vouchSig`, the signer's signature over `ownerKeyAddDigest(key, label, stampId)`), or an
 * owner grant redeemed by consent (`vouchOwner` the issuer, `vouchSig` null, `vouchUsage` the
 * `OwnerGrantUsage` row). Rows whose stamp is
 * retired in `Revocation`, and the stampless row the schema permits but no writer produces,
 * never reach a reader, so `stampId` is non-null here. The anchor sync (`deriveOwnerAnchor`)
 * judges the proof against the keys it already trusts, never against the table itself.
 */
export interface OwnerKeyRow {
  /** ed25519 public key (base64url) — the row key. */
  key: string;
  /** The user's name for the key, bound into an owner-signed add or into the grant that seated it; null when none was given. */
  label: string | null;
  /** Single-use anti-replay nonce the voucher signature, or the usage row, is bound to. */
  stampId: string;
  /** The owner that signed the add, or that issued the grant that seated it; null on the founding row. */
  vouchOwner: string | null;
  /** That owner's signature over the row's `'add'` digest, base64url; null on the founding row and on a consent-seated row. */
  vouchSig: string | null;
  /** The `OwnerGrantUsage.UsageStampId` that seated this row; null otherwise. */
  vouchUsage: string | null;
}

/**
 * One `CadreControl.CadreInvite` row: an owner-signed invitation to join the cadre,
 * as `ControlDatabase.insertCadreInvite` returns it and `queryCadreInvite` reads it.
 * Every column is here because the row travels: the holder carries it inside the
 * invitation bundle and a member re-seats it verbatim (`seatCadreInvite`), so
 * `expiresAt` is the engine-canonical `datetime` string the row stores, not epoch
 * ms — the `'add'` signature covers that exact text. The signed subset is
 * `CadreInviteSignedFields` (`control-authorization.ts`).
 */
export interface CadreInviteRow extends CadreInviteSignedFields {
  /** The owner that signed the row (`IssuerKey`, base64url ed25519); a reader checks it against its anchor. */
  issuerKey: string;
  /** That owner's `'add'` signature over the row (`IssuerSig`, base64url). */
  issuerSig: string;
}

/**
 * One `CadreControl.CadreInviteUsage` row: a redemption of a {@link CadreInviteRow},
 * as `ControlDatabase.queryCadreInviteUsages` reads it. The two signatures are
 * stored so any reader can re-verify the admission chain (`verifyInvitationAdmission`).
 */
export interface CadreInviteUsageRow {
  /** The redemption's single-use nonce (the row key), signed into both signatures. */
  usageStampId: string;
  /** The `CadreInvite.Key` redeemed. */
  inviteKey: string;
  /** The admitted device's libp2p peer id — the identity multihash of `peerKey`. */
  peerId: string;
  /** The admitted device's ed25519 public key (base64url). */
  peerKey: string;
  /** The `CadrePeer.StampId` this redemption seated. */
  peerStampId: string;
  /** The invitation private key's signature over the `'redeem'` digest, base64url. */
  inviteSig: string;
  /** The device's signature over the `'consent'` digest, base64url. */
  peerSig: string;
}

/**
 * The usage and invitation rows an invitation-admitted `CadrePeer` row is verified through
 * (`verifyInvitationAdmission`, `CadreNode.listAuthorizedMembers`), keyed by `UsageStampId`
 * and `CadreInvite.Key`. Loaded once per membership refresh (`CadreNode.loadInvitationChain`).
 */
export interface InvitationChain {
  usages: Map<string, CadreInviteUsageRow>;
  invites: Map<string, CadreInviteRow>;
}

/**
 * One `CadreControl.OwnerGrant` row: an owner-signed grant of ownership to whoever holds its
 * private half, as `ControlDatabase.insertOwnerGrant` returns it and `queryOwnerGrant` reads
 * it. Every column is here because the row travels, as a {@link CadreInviteRow} does: the
 * holder carries it inside the grant bundle and a member re-seats it verbatim
 * (`seatOwnerGrant`), so `expiresAt` is the engine-canonical `datetime` string the row
 * stores. The signed subset is `OwnerGrantSignedFields` (`control-authorization.ts`); the
 * grant names no machine and no peer id.
 */
export interface OwnerGrantRow extends OwnerGrantSignedFields {
  /** The owner that signed the row (`IssuerKey`, base64url ed25519); a reader checks it against its anchor. */
  issuerKey: string;
  /** That owner's `'add'` signature over the row (`IssuerSig`, base64url). */
  issuerSig: string;
}

/**
 * One `CadreControl.OwnerGrantUsage` row: a redemption of an {@link OwnerGrantRow}, as
 * `ControlDatabase.queryOwnerGrantUsages` reads it. Both signatures are stored so any reader
 * can re-verify the chain grant → usage → `OwnerKey` row (`verifyOwnerGrantAdmission`).
 */
export interface OwnerGrantUsageRow {
  /** The redemption's single-use nonce (the row key), signed into both signatures. */
  usageStampId: string;
  /** The `OwnerGrant.Key` redeemed. */
  grantKey: string;
  /** The owner key seated (base64url ed25519): the holder's, fresh or already held. */
  seatedKey: string;
  /** The `OwnerKey.StampId` this redemption seated. */
  seatedStampId: string;
  /** The grant private key's signature over the `'redeem'` digest, base64url. */
  grantSig: string;
  /** The seated key's signature over the `'consent'` digest, base64url. */
  ownerSig: string;
}

/**
 * The usage and grant rows a grant-seated `OwnerKey` row is verified through, keyed by
 * `UsageStampId` and `OwnerGrant.Key` (`verifyOwnerGrantAdmission`, from `deriveOwnerAnchor`).
 * The grant twin of {@link InvitationChain}, loaded beside it by `CadreNode.syncOwnerAnchor`
 * when some owner row is consent-seated; a row's `vouchUsage` is looked up in this chain
 * first and in the invitation chain otherwise.
 */
export interface OwnerGrantChain {
  usages: Map<string, OwnerGrantUsageRow>;
  grants: Map<string, OwnerGrantRow>;
}

/**
 * One machine of the cadre as `CadreNode.listMachines` reports it: a live `CadrePeer` row. An
 * owner key is not a machine; `CadreNode.listOwnerKeys` lists those.
 *
 * `alwaysOn` and `lastPublishedAt` are the machine's own claim only when the row's
 * self-signature verifies; both are null otherwise, so an owner re-vouch that bumped
 * `UpdatedAt` without re-signing, or a row the machine never published, reports nothing
 * rather than someone else's stamp.
 */
export interface CadreMachine {
  peerId: string;
  /** The machine's ed25519 identity key (base64url) behind `peerId`; null when the id is not ed25519. Never an owner key (`listOwnerKeys` lists those). */
  publicKey: string | null;
  /** This node itself. */
  isSelf: boolean;
  /** Passes this node's authorized-membership predicate now (`CadreNode.listAuthorizedMembers`; always false for self, which that set excludes). */
  trusted: boolean;
  /** Whether the machine says it is always on; null until it publishes, or when its signature does not verify. */
  alwaysOn: boolean | null;
  /** `UpdatedAt` of its self-signed record, re-stamped while it runs; null on the same terms as `alwaysOn`. */
  lastPublishedAt: number | null;
  /** `CadrePeer.VouchOwner`: the owner key that vouched it, or the issuer of the invitation that admitted it. */
  vouchedBy: string | null;
}

/** One live owner key as `CadreNode.listOwnerKeys` lists it, for an app's owner-key screen. */
export interface CadreOwnerKey {
  /** ed25519 public key (base64url). */
  key: string;
  /** The user's name for the key ("phone", "paper backup"); null when none was given. */
  label: string | null;
  /** `OwnerKey.VouchOwner`: the owner that signed its add, or that issued the owner grant that seated it; null on the founding key. */
  vouchedBy: string | null;
  /** This node's owner signer holds it. */
  heldHere: boolean;
  /** In this node's trusted-owner anchor, so this node accepts what it signs. */
  trusted: boolean;
}

/** Why `CadreNode.addOwner` refuses by name (`OwnerKeyAddRefusedError.code`). */
export type OwnerKeyAddRefusal =
  /** No sibling reachable (`CadreNode.hasReachableControlSibling`) while the party has other members: the row would stay on this node, and nothing re-issues an `OwnerKey` add. */
  | 'alone';

/** Why `CadreNode.removeMachine` refuses by name (`MachineRemovalRefusedError.code`). */
export type MachineRemovalRefusal =
  /** This node holds no enrolled owner key, so it cannot sign the removal. */
  | 'not-an-owner'
  /** The machine is this node: leaving a cadre is the embedder's flow (stop the node, delete its data), not a removal. */
  | 'self';

/**
 * What `CadreNode.removeMachine` would do for one machine, read without writing
 * (`CadreNode.planMachineRemoval`), for an app's confirmation step. A machine vouches nothing
 * (a `VouchOwner` is an owner key), so removing one strands no other row.
 */
export interface MachineRemovalPlan {
  /** The machine as listed, or null when no live row names it here (already removed). */
  machine: CadreMachine | null;
  refusal: MachineRemovalRefusal | null;
  /** Live `CadreInvite` keys the machine could redeem to come back: targeted at it, or already redeemed by it with uses left. */
  invitations: string[];
  /**
   * One entry per closed strand the party holds a membership key for, saying where the
   * party's key in that strand is replaced ({@link StrandKeyRotationPlan}). A closed strand
   * with no `StrandPartyKey` row is absent: the party holds no identity there for the removed
   * machine to keep. Empty when `machine` is null.
   */
  strands: StrandKeyRotationPlan[];
}

/**
 * Where one closed strand's party key is replaced when a machine is removed
 * (docs/cadre/membership.md → "Removing a machine").
 */
export interface StrandKeyRotationPlan {
  strandId: string;
  /**
   * - `here`: the strand runs on this node (live, or hibernating and resumable) and the party's
   *   current key holds a `Strand.Manager` row, so the removal itself replaces the key. A
   *   hibernating strand is reported `here` before its manager seat can be read; the removal
   *   wakes it, and the outcome says what it found.
   * - `another-party`: the strand runs here, but the party holds no manager seat, so the strand's
   *   host has to re-invite the party, or its manager admit the new key by hand (docs/strands/keys.md →
   *   "Replacing the party's key"); the replacement then finishes on an owner machine of this party.
   * - `later`: the strand does not run on this node (not launched here, excluded by its strand
   *   filter, or still syncing), so the replacement waits for an owner machine that runs it.
   */
  rotation: 'here' | 'later' | 'another-party';
}

/**
 * What `ControlDatabase.removeMachine` wrote. All false and empty when no live row named the
 * machine here. {@link MachineRemovalResult} adds what the node did about the party's strand
 * keys afterwards.
 */
export interface MachineRemovalWrites {
  removedPeer: boolean;
  removedDeviceToken: boolean;
  /** `CadreInvite` keys whose withdrawal tombstone this call filed. */
  withdrawnInvitations: string[];
}

/** What `CadreNode.removeMachine` did: the control writes, and the party's key in each closed strand. */
export interface MachineRemovalResult extends MachineRemovalWrites {
  /** One entry per closed strand the plan listed, in the plan's order ({@link StrandKeyRotationOutcome}). */
  strands: StrandKeyRotationOutcome[];
}

/**
 * What became of the party's key in one closed strand after a machine removal
 * (`strand-party-key-rotation.ts`).
 */
export interface StrandKeyRotationOutcome {
  strandId: string;
  /**
   * - `rotated`: the party is on its new key in the strand and the control record names it;
   *   the removed machine's binding there is an orphan every machine's gate denies.
   * - `pending`: the intent is recorded (a `PendingStrandPartyKey` row) and the strand's side
   *   is not finished: the strand does not run here, a step failed and will be retried, or the
   *   control swap waits for a reachable sibling. Any owner machine running the strand finishes it.
   * - `needs-another-party`: the party holds no manager seat in the strand, so it cannot seat
   *   its new key itself; the row stays pending until the strand's host re-invites the party, or
   *   its manager admits the new key by hand (docs/strands/keys.md → "Replacing the party's key").
   */
  outcome: 'rotated' | 'pending' | 'needs-another-party';
}

/** One closed strand whose membership key replacement has not finished (docs/cadre/membership.md → "Removing a machine"). */
export interface PendingPartyKeyRotation {
  strandId: string;
  /** The key the party is moving to, public half (base64url): what another party's manager admits by hand. */
  publicKey: string;
  /** Earlier pending keys this one replaced, public halves. A seat one of them holds in a strand the party does not manage is for that strand's manager to revoke. */
  superseded: string[];
  /**
   * Who can move the replacement forward from here, judged from this machine's view of the strand.
   * - `another-party`: the strand runs here, the party holds no manager seat and `publicKey` is not a member, so another party's manager has to admit it: a fresh invitation to the strand redeemed on an owner device of this party the new key is sealed to (`sealedTo`), or the key admitted by hand.
   * - `sealed`: the strand has no managers at all and `publicKey` is not a member; nobody can admit it, and the removed machine stays a member until the strand is re-formed.
   * - `owner-machine`: an owner device of this party the new key is sealed to (`sealedTo`) that runs the strand finishes it (the strand does not run here, the party holds a manager seat, or `publicKey` is already a member), which this machine may or may not be. Also the answer when a read here fails.
   */
  waitingOn: 'another-party' | 'sealed' | 'owner-machine';
  /**
   * The machines of this cadre the new key is sealed to: control peer ids, each a live machine
   * (`listMachines`) or this node, in no particular order. Only these can redeem the host's
   * invitation under the new key or finish the replacement, and only those of them that hold an
   * owner key. A machine admitted after the removal is never one. Empty when every machine it
   * was sealed to has left the cadre, or the row's envelope does not decode; removing a machine
   * then writes a replacement sealed to the machines present.
   */
  sealedTo: string[];
}

/** Why `CadreNode.removeOwner` refuses by name (`OwnerKeyRemovalRefusedError.code`). */
export type OwnerKeyRemovalRefusal =
  /** This node holds no enrolled owner key, so it cannot sign the removal. */
  | 'not-an-owner'
  /** No live `OwnerKey` row names the key here (never an owner, or already removed). */
  | 'unknown'
  /** The key is the only live owner key (`MinOneOwner`); no owner can remove it. */
  | 'last-owner'
  /** The key is this node's own owner key: an owner cannot sign its own row's removal (`A.Key <> old.Key`), so ask another owner key. */
  | 'self'
  /** The removal would re-vouch a row, this node's own included, while this node reaches no sibling and the party has other members: a re-added `OwnerKey` row has no re-issue path, and a re-vouched `CadrePeer` row can fork its collection. Decided at call time, so never planned. */
  | 'alone';

/** The rows sharing the owner keys' voucher column that a removed owner key strands unless re-vouched first. */
export interface OwnerKeyDependents {
  /** Live `OwnerKey` rows whose `VouchOwner` is the key, this node's own excluded. */
  owners: string[];
  /** Live `CadrePeer` rows (peer ids) whose `VouchOwner` is the key, this node's own excluded. */
  peers: string[];
}

/**
 * What `CadreNode.removeOwner` would do for one owner key, read without writing
 * (`CadreNode.planOwnerKeyRemoval`), for an app's confirmation step.
 */
export interface OwnerKeyRemovalPlan {
  /** The key as `CadreNode.listOwnerKeys` lists it, or null when no live row names it here. */
  ownerKey: CadreOwnerKey | null;
  refusal: Exclude<OwnerKeyRemovalRefusal, 'alone'> | null;
  /** Rows the key vouched, which stop passing the membership predicate on every machine once it is removed unless re-vouched first. */
  dependents: OwnerKeyDependents;
  /** This node's own `CadrePeer` row was vouched by the key, so `removeOwner` re-vouches it under this node's key first, unasked: left on the removed key, every other machine would drop this node. */
  revouchesOwnRow: boolean;
  /** This node's own `OwnerKey` row was vouched by the key. It cannot re-vouch that row (the re-add's delete would be its own removal); it keeps its place in every anchor that already derived it, and another owner can re-vouch it afterwards. */
  ownDependency: boolean;
  /** Live owner grants the key issued, which stop being redeemable once it is removed (`OwnerGrantUsage.Authorized` wants a live issuer): an app says "the backup made with this key stops working". Withdrawn, expired and spent grants are not listed. */
  grants: OwnerGrantRow[];
}

/** Options for `CadreNode.removeOwner`. */
export interface RemoveOwnerOptions {
  /** Dependents to re-vouch under this node's key before the removal; each must appear in the plan's `dependents`. */
  revouch?: {
    owners?: readonly string[];
    peers?: readonly string[];
  };
}

/** What `CadreNode.removeOwner` wrote. */
export interface OwnerKeyRemovalResult {
  /** The `OwnerKey` row and its tombstone were written; false only when another owner's removal reached this node between the plan and the write. */
  removed: boolean;
  /** Rows re-vouched under this node's key before the removal: the dependents asked for, and this node's own row when the plan's `revouchesOwnRow`. */
  revouched: OwnerKeyDependents;
}

/**
 * This node's own removal from its cadre, as it learned it: the `CadrePeer` tombstone naming
 * its peer id, read after it had seen its own live row (`CadreNode.removedFromCadre`, the
 * `cadre:removed` event; "Removing a machine" in docs/cadre/membership.md).
 */
export interface CadreRemoval {
  /** The cadre this node was removed from (`CadreNode.partyId`). */
  partyId: string;
  /** The `StampId` the tombstone retired. */
  stampId: string;
  /** The owner key that filed the tombstone, when its signature verifies and the key is in this node's trusted-owner anchor; null otherwise. */
  signerKey: string | null;
  /** When this node learned of the removal (epoch ms). */
  at: number;
}

/**
 * One {@link CadreInviteRow} with its standing, as `ControlDatabase.listCadreInviteStatuses`
 * (and `CadreNode.listCadreInvitations`) reports it. `live` is the redemption's own test:
 * not withdrawn, unexpired, uses left, issuer still an owner here.
 */
export interface CadreInviteStatus {
  invite: CadreInviteRow;
  live: boolean;
  withdrawn: boolean;
  /** Redemptions this node holds for it (`CadreInviteUsage` rows). */
  usesRecorded: number;
}

/**
 * What `ControlDatabase.redeemCadreInvite` did. `alreadyMember` is the idempotent
 * retry after a dropped reply: the device's row was already present, so nothing was
 * written and no seat was spent. The stamp is the live row's either way.
 */
export interface CadreInviteRedemptionResult {
  alreadyMember: boolean;
  peerStampId: string;
}

/**
 * One {@link OwnerGrantRow} with its standing, as `ControlDatabase.listOwnerGrantStatuses`
 * reports it. `live` is the redemption's own test: not withdrawn, unexpired, uses left,
 * issuer still an owner here.
 */
export interface OwnerGrantStatus {
  grant: OwnerGrantRow;
  live: boolean;
  withdrawn: boolean;
  /** Redemptions this node holds for it (`OwnerGrantUsage` rows). */
  usesRecorded: number;
}

/**
 * What `ControlDatabase.redeemOwnerGrant` did. `alreadyOwner` is the idempotent retry after
 * a dropped reply, and the case of a holder seating a key that is already an owner: the
 * key's live `OwnerKey` row was already present, so nothing was written and no use was
 * spent. `seatedStampId` is the live row's either way.
 */
export interface OwnerGrantRedemptionResult {
  alreadyOwner: boolean;
  seatedStampId: string;
}

/**
 * One `CadreControl.StrandPeer` row: a machine's own signed statement of the peer id it uses
 * in one strand, and of whether it serves the strand. {@link ControlDatabase.queryStrandPeers}
 * returns only rows whose `sig` verifies; whether `peerId` is a live or removed machine is its
 * caller's question.
 */
export interface StrandPeerRow {
  strandId: string;
  /** The machine's control peer id (`CadrePeer.PeerId`). */
  peerId: string;
  /** That machine's peer id in the strand's own network (`strandTransportKey`). */
  strandPeerId: string;
  /** `'client'` when the machine stores none of the strand, null when it serves it. Fixed when the row is written. */
  role: StrandPeerRole | null;
  /** The machine's signature over the `'add'` digest (`strandPeerAddDigest`), in the form `role` selects. */
  sig: string;
}

/**
 * The key a party moves to in one closed strand as its `CadreControl.PendingStrandPartyKey` row
 * carries it: the public half in the clear, the private half sealed to the identity keys of the
 * machines that remain (`sealed-party-key.ts`), because the row reaches the removed machine too.
 */
export interface SealedPendingPartyKey {
  /** The key being moved to, public half (base64url): the `Strand.Member.Key` it is seated as. */
  publicKey: string;
  /** Its private half, encoded as `StrandPartyKey.PrivateKey`, sealed per recipient (`sealPartyKey`); `openPartyKey` reads it. */
  sealedKey: string;
}

/**
 * The key this party's membership in one closed strand is moving to, as
 * {@link ControlDatabase.queryPendingStrandPartyKey} reads a `CadreControl.PendingStrandPartyKey` row.
 */
export interface PendingStrandPartyKeyRow extends SealedPendingPartyKey {
  /** Public keys (base64url) of earlier pending keys this row replaced; a seat any of them holds must be revoked. */
  superseded: string[];
  /** The row's single-use nonce, bound into its remove digest. */
  stampId: string;
}

/**
 * One extension this party has installed, as {@link ControlDatabase.queryExtensions} reads a
 * `CadreControl.Extension` row. The party's own record of its consent; the extension's tables
 * themselves live in collections of the control network under the same id.
 */
export interface InstalledExtension {
  /** The extension id (`assertExtensionId`): its schema name, collection-id segment and journal label. */
  id: string;
  /**
   * The extension's own schema version at install, as provenance only (see the schema comment on
   * the column). At least 1 for every row `ControlDatabase.insertExtension` wrote, so a `0` here
   * says the stored column was null — which no writer on this class can produce.
   */
  installedVersion: number;
}

/**
 * What {@link ControlDatabase.queryExtensions} saw. `read` is here because an empty list has two
 * very different causes on a party founded before control schema version 6: nothing is installed,
 * or the table's collection exists nowhere yet and no other machine was reachable to prove it
 * absent. A caller that would act on "nothing is installed" has to tell those apart.
 */
export interface InstalledExtensions {
  /** The live rows, in id order. Empty, and meaningless, when `read` is `'failed'`. */
  extensions: readonly InstalledExtension[];
  /** `'answered'` when the read reached an answer; `'failed'` when no machine could answer it. */
  read: 'answered' | 'failed';
}

/**
 * One `CadreControl.Revocation` tombstone as read by
 * `ControlDatabase.queryRevocations`: the identity triple plus the `ReissuedAt`
 * counter an owner bumps (`ControlDatabase.reissueRevocations`) to re-write — and
 * therefore re-broadcast — a tombstone that committed while the node was alone.
 * Never the ledger marker an older party may hold: that row names no guarded table, and
 * `queryRevocations` skips it, which is what keeps `tableName` a {@link RevocableTable}.
 */
export interface RevocationRow {
  /** Which guarded table's stamp was retired. */
  tableName: RevocableTable;
  /** Primary key of the removed row (peer id / key / strand id). */
  rowKey: string;
  /** The retired single-use nonce — the tombstone's identity. */
  stampId: string;
  /** Monotonic re-issue counter; carries no semantics (see the schema comment). */
  reissuedAt: number;
  /** The owner key that filed the tombstone (`Revocation.SignerKey`). */
  signerKey: string;
  /** That owner's signature over the tombstone's `'remove'` digest (`Revocation.SignerSig`). */
  signerSig: string;
}

/**
 * Outcome of {@link CadreNode.registerSelf}, surfaced so callers (e.g. the CLI
 * `--owner` branch) can log what happened:
 * - `inserted` — the first owner-signed INSERT of this node's `CadrePeer` row.
 * - `refreshed` — a self-signed UPDATE of an existing row (heartbeat / addr change).
 *   Also reported when a first publish found its row seated by a concurrent
 *   `authorizePeer` of this node's own id and fell through to the UPDATE — the write
 *   really was an UPDATE, even though the caller's intent was a first publish.
 * - `skipped` — nothing written (no self-signing key, not yet a member with no
 *   owner service to self-insert, or the row was removed mid-publish).
 */
export type SelfRegistrationOutcome = 'inserted' | 'refreshed' | 'skipped';

/**
 * Options for {@link CadreNode.resolvePeerAddrs}.
 */
export interface ResolveOpts {
  /**
   * Freshness ceiling in ms. A record older than this is filtered out (a
   * resolver must never hand back a dead relay reservation). Defaults to
   * {@link DEFAULT_PEER_RECORD_MAX_AGE_MS}.
   */
  maxAgeMs?: number;
  /**
   * Return only the addresses that reach the peer through a relay hop — the plain relayed
   * shape and the WebRTC one alike ({@link isSignalingAddr}). The survivors keep the
   * relayed-first, WebRTC-last order every resolve applies.
   */
  signalingOnly?: boolean;
  /**
   * Pluggable trust gate, evaluated after signature + freshness pass. Defaults
   * to {@link currentMemberTrustPolicy} (any existing — therefore
   * owner-vouched — CadrePeer member is trusted). Inject a stricter policy
   * (e.g. from `seed-signerkey-trust-policy`) to reject otherwise-valid records
   * before dialing.
   */
  trustPolicy?: PeerResolveTrustPolicy;
}

/**
 * Context handed to a {@link PeerResolveTrustPolicy} when gating a resolution.
 */
export interface PeerResolveContext {
  /** The peer being resolved. */
  peerId: string;
  /** The record's ed25519 public key (already bound to `peerId` and verified). */
  publicKey: string;
  /** The party whose control network produced the record. */
  partyId: string;
  /** The full verified, fresh record. */
  record: PeerAddressRecord;
}

/**
 * Decides whether a signature-verified, fresh peer-address record should be
 * trusted enough to dial. The seam through which a richer trust model
 * (trust circle, pinned keys) composes with `resolvePeerAddrs`.
 */
export interface PeerResolveTrustPolicy {
  evaluate(ctx: PeerResolveContext): Promise<boolean> | boolean;
}

// ============================================================================
// Device Token Registry Types
// ============================================================================

/** Platform push channel a {@link DeviceTokenRecord} targets. */
export type PushPlatform = 'fcm' | 'apns';

/**
 * A mobile cadre peer's self-published, freshness-stamped, self-signed platform
 * push token.
 *
 * This is the logical shape of a `CadreControl.DeviceToken` row. A phone publishes
 * its own record (signing with the ed25519 key behind its PeerId); a server peer
 * resolves it from the phone's PeerId to deliver a push-wake over FCM/APNs when a
 * control-network dial cannot reach the OS-suspended process. The signature covers
 * `peerId`, `platform`, `token`, and `updatedAt` — see `deviceTokenSignedPayload`.
 *
 * Unlike {@link PeerAddressRecord}, the record carries NO public key: it is verified
 * against the `CadrePeer.PublicKey` bound to the same `peerId`, so a `DeviceToken`
 * with no backing `CadrePeer` row can never be resolved.
 */
export interface DeviceTokenRecord {
  /** libp2p peer ID (base58btc) — the row key and the CadrePeer this token belongs to. */
  peerId: string;
  /** Push channel: `'fcm'` (Android/Firebase) or `'apns'` (Apple). */
  platform: PushPlatform;
  /** Opaque platform device/registration token. */
  token: string;
  /** epoch ms — freshness; strictly increasing per self-update (replay guard). */
  updatedAt: number;
  /** ed25519 self-signature over the signed payload, base64url. */
  sig: string;
}

/**
 * A stored `CadreControl.DeviceToken` row: the self-signed
 * {@link DeviceTokenRecord} plus the row's single-use `StampId` nonce.
 *
 * The stamp is deliberately OUTSIDE `DeviceTokenRecord`: the peer's own `Sig`
 * covers only (peerId, platform, token, updatedAt), while the stamp is bound by
 * the OWNER's insert/delete approvals. Readers need it to drop a row whose stamp
 * has been retired into `CadreControl.Revocation` (a token resurrected by an
 * approval replay on a node that had not yet converged on the tombstone).
 */
export interface DeviceTokenRow extends DeviceTokenRecord {
  /** Single-use authorization nonce; rotates on every (re)insert. */
  stampId: string;
}

/**
 * Options for {@link CadreNode.resolveDeviceToken}.
 */
export interface ResolveDeviceTokenOpts {
  /**
   * Optional freshness ceiling in ms. Defaults to NO ceiling (a record is fresh
   * as long as its `updatedAt` is positive): unlike a relay reservation, a device
   * push token stays valid until it rotates, so a long-suspended phone must remain
   * resolvable for push-wake. Set this to bound staleness explicitly.
   */
  maxAgeMs?: number;
}

// ============================================================================
// Push Credentials (platform push delivery — see push-notifier.ts)
// ============================================================================

/**
 * Platform push-delivery credentials injected into a participating node's config
 * (`CadreNodeConfig.push`). Provisioned per spawned node by `cadre-host` and read
 * by `createPushNotifier` to construct the FCM and/or APNs senders. A platform
 * whose block is absent is simply not deliverable (the router returns a
 * best-effort "no credentials" failure rather than throwing).
 *
 * Secret hygiene: every `privateKey` field is a secret — never logged (treated
 * like the node's startup/seed tokens).
 */
export interface PushCredentials {
  /** FCM (Android / Firebase) service-account credentials. */
  fcm?: FcmCredentials;
  /** APNs (Apple) auth-key credentials. */
  apns?: ApnsCredentials;
  /**
   * Per-`(peer, strand)` minimum gap between push-wakes the server fan-out emits —
   * the anti-spam cooldown a chatty strand needs. Default
   * {@link DEFAULT_PUSH_COOLDOWN_MS} (5 min). In-memory, acceptably lossy across
   * restarts (`serviceWake` is idempotent, so a duplicate wake is harmless).
   */
  cooldownMs?: number;
  /**
   * Per-strand burst-coalescing window for the fan-out: a second activity trigger
   * within this window is dropped (one wake is enough). Default
   * {@link DEFAULT_PUSH_DEBOUNCE_MS} (10 s).
   */
  debounceMs?: number;
}

/** Google service-account fields needed for FCM HTTP v1 OAuth2. */
export interface FcmCredentials {
  /** GCP project id → `POST https://fcm.googleapis.com/v1/projects/{projectId}/messages:send`. */
  projectId: string;
  /** Service-account email (JWT `iss`/`sub`). */
  clientEmail: string;
  /** Service-account RSA private key, PEM. Secret — never logged. */
  privateKey: string;
}

/** Apple APNs auth-key (.p8) fields. */
export interface ApnsCredentials {
  /** APNs key id (JWT header `kid`). */
  keyId: string;
  /** Apple team id (JWT `iss`). */
  teamId: string;
  /** App bundle id → `apns-topic` header. */
  bundleId: string;
  /** `.p8` ES256 private key, PEM. Secret — never logged. */
  privateKey: string;
  /** `true` → `api.push.apple.com`; false/undefined → `api.sandbox.push.apple.com`. */
  production?: boolean;
}

// ============================================================================
// Seed Bootstrap API Types (from docs/cadre/membership.md)
// ============================================================================

/**
 * A peer entry in a control network seed, or in a cadre invitation redemption reply.
 * Contains connection information for a cadre peer.
 */
export interface SeedPeer {
  /** Peer ID (libp2p identity) */
  peerId: string;
  /** Multiaddrs for connecting to this peer */
  multiaddrs: string[];
  /**
   * Dial this peer first: the machine that minted the seed (or answered the redemption) and
   * every machine that published itself as always on. A dial hint only — it grants
   * nothing, and says nothing about owner keys (`projectSeedPeers`).
   */
  preferred: boolean;
}

/** A peer a seed nominates for dialing, and the addresses to dial it at (`seedDialTargets`). */
export type SeedDialTarget = Pick<SeedPeer, 'peerId' | 'multiaddrs'>;

/**
 * Control network seed for bootstrapping new nodes.
 * Pre-populates a new node's cache to solve the cold-start problem:
 * new nodes need control data to validate connections, but can't get
 * data without connecting first.
 */
export interface ControlNetworkSeed {
  /** Party ID this seed belongs to */
  partyId: string;
  /** Known peers in the cadre */
  peers: SeedPeer[];
  /** Signature over the seed by an owner key */
  signature: string;
  /** The owner key that signed this seed */
  signerKey: string;
}

/**
 * Message sent from instigator to new node during seed delivery.
 * Delivered via /sereus/seed/1.0.0 libp2p protocol.
 */
export interface SeedMessage {
  /** Party ID for the cadre */
  partyId: string;
  /** Known peers in the cadre */
  peers: SeedPeer[];
  /** Signature by an owner key */
  signature: string;
  /** The owner key that signed this message */
  signerKey: string;
  /**
   * Proof that the sender holds the receiving node's one-time claim secret
   * (`claim-proof.ts`), sent only when claiming a brand-new node. Rides beside
   * the seed rather than inside `ControlNetworkSeed`: it is not part of what the
   * owner signs, and a claimed node never needs it again.
   *
   * The protocol id stays `/sereus/seed/1.0.0` and no version field is added:
   * there is no backwards compatibility yet, a receiver without this feature
   * ignores the field and refuses by its anchored policy, and a sender without it
   * gets a definite refusal (`claim-proof-invalid`) from an unclaimed node.
   */
  claimProof?: string;
}

/**
 * Why a seed was refused, for callers that must branch on the cause without
 * parsing the human-readable `reason`. The phone claiming a node needs to tell
 * "someone else already claimed it" from "wrong secret".
 *
 *  - `already-claimed`: the node's anchor already holds an owner key other than
 *    the signer's; the claim secret is no longer consulted.
 *  - `claim-proof-invalid`: the node is unclaimed and the seed carried no claim
 *    proof, or a proof that does not verify.
 *  - `claim-rate-limited`: too many failed proofs recently; the proof was not
 *    verified. Retry after the window.
 *  - `claim-not-persisted`: the proof verified but the node could not durably
 *    record the claim; nothing was anchored, so the same claim may be retried.
 */
export type SeedRefusalCode =
  | 'already-claimed'
  | 'claim-proof-invalid'
  | 'claim-rate-limited'
  | 'claim-not-persisted';

/**
 * What a claim settles for the node that accepted it: the party it serves from now on
 * and the owner it belongs to. Both come from the claim seed — the party is the seed's
 * `partyId`, the owner the key that signed it — because an unclaimed node's own
 * configured party is a placeholder; nobody could know the real one before the claim.
 * Handed to `CadreNodeConfig.claim.record` before the owner is anchored, and carried by
 * `claim:accepted`.
 */
export interface NodeClaimRecord {
  /** The party the claim seed named: the cadre this node now serves. */
  partyId: string;
  /** The claimant's ed25519 owner key (base64url): the key the claim anchors. */
  ownerKey: string;
}

/**
 * Acknowledgment message from new node to instigator.
 */
export interface SeedAckMessage {
  /** Whether the seed was accepted */
  accepted: boolean;
  /** Reason for rejection (if not accepted) */
  reason?: string;
  /** Machine-readable refusal cause, when the refusing policy supplies one. */
  code?: SeedRefusalCode;
}

// ============================================================================
// Strand Wake (control-network push-wake protocol) — see strand-wake-protocol.ts
// ============================================================================

/**
 * Request sent over the control network's `WAKE_PROTOCOL` from a same-cadre peer
 * to a hibernating peer, asking it to bring a strand online and pull pending
 * activity. The receiver gates this on cadre membership before honoring it.
 */
export interface WakeRequest {
  /** The strand the sender knows has pending activity. */
  strandId: string;
  /** Optional cause hint, e.g. `"activity"` (a server saw new traffic) or `"manual"`. */
  reason?: string;
}

/**
 * Acknowledgment of a {@link WakeRequest}, returned on the same stream.
 */
export interface WakeAck {
  /** Whether the receiver honored the wake (member + participated strand). */
  accepted: boolean;
  /**
   * The strand's status when the receiver accepted the wake (present when `accepted`). The
   * receiver replies before the wake runs, so `hibernating` or `idle` here means "a wake was
   * started", not "the strand is now up".
   */
  status?: StrandStatus;
  /** Reason for rejection (non-member, unknown strand, malformed frame). */
  reason?: string;
}

// ============================================================================
// Strand Address (control-network strand-address RPC) — see strand-addr-protocol.ts
// ============================================================================

/**
 * Control-network request from one of a party's own cadre nodes to a sibling,
 * asking "what are your live multiaddrs for this strand's separate network?".
 * Used to seed a strand mesh from co-cadre nodes that already run that strand.
 * The receiver gates this on cadre membership before answering.
 */
export interface StrandAddrRequest {
  /** The strand whose strand-network address the requester wants to seed from. */
  strandId: string;
  /**
   * The derived transport peerId the requester's own strand-`strandId` node
   * runs as (see `strand-transport-key.ts`). Present → the responder records a
   * delegate admission grant for it, so its own connection gate (and thus its
   * circuit-relay server, when it runs one) admits that peerId; absent →
   * today's behavior exactly. See `delegate-admission.ts` for the trust model.
   */
  delegatePeerId?: string;
}

/**
 * How a strand-addr responder handled a {@link StrandAddrRequest}. Carried so the
 * asker can tell "I have nothing" from "I could not answer" — the two need
 * different retry timing, and an empty address list alone cannot say which.
 *
 * - `ok` — looked up; `multiaddrs` is the truth, possibly empty (strand not running here).
 * - `unavailable` — the responder could not answer: over its concurrency cap, the
 *   request was unreadable, or its own lookup threw.
 *
 * A requester the responder does not count as an authorized member (possibly because
 * its `CadrePeer` row has not replicated there yet) gets no response at all: the
 * responder's protocol guard resets the stream, and any `delegatePeerId` it carried
 * is not recorded.
 */
export type StrandAddrStatus = 'ok' | 'unavailable';

/**
 * Response to a {@link StrandAddrRequest}, carrying the responder's strand-node
 * multiaddrs, returned on the same stream.
 */
export interface StrandAddrResponse {
  /** How the responder handled the request; a reply without one is malformed. */
  status: StrandAddrStatus;
  /** Echoes the requested strand id; always empty on an `unavailable` reply. */
  strandId: string;
  /**
   * Dialable strand-network multiaddr strings, relayed first and WebRTC last
   * (`orderRelayedFirst` in `peer-record.ts`); empty unless `status` is `ok` and
   * the responder runs that strand.
   */
  multiaddrs: string[];
}

/**
 * Control-network request from one of a party's own machines to another, asking "could you
 * answer a redemption of this formation invitation right now?" (`formation-readiness-protocol.ts`).
 * The receiver gates this on cadre membership before answering.
 */
export interface FormationReadyRequest {
  /**
   * The invitation's token. Safe to carry only because of who may ask: it is the
   * `CadreControl.FormationInvite` primary key, stored in the clear and replicated to every
   * machine of the party, so a machine authorized to answer already holds every token it
   * could be asked about.
   */
  token: string;
}

/**
 * One of the seven things a machine can be missing before it could answer a redemption. They
 * are the steps of the inviting side's readiness, in the order a redemption reaches them, and
 * each corresponds to the rejection code a real redemption would get
 * (`docs/strands/formation.md` → "Whether a named machine can answer yet").
 *
 * - `invitation-record` — the invitation's own `FormationInvite` row has not replicated here.
 * - `control-database` — this machine's storage lacks a block the control database was started
 *   with, so it could not record the guest's consent, although it can read everything through others.
 * - `strand-record` — a bound invitation's `Strand` row has not replicated here.
 * - `approval-key` — the invitation demands an outside approval and no `ValidationKey` row has
 *   replicated here, so this machine would refuse every approval it is offered.
 * - `membership-key` — this party's `StrandPartyKey` row for a closed host strand is not
 *   here, so this machine cannot sign the joiner's membership invitation.
 * - `strand-runtime` — the host strand is not running here and is not hibernating either
 *   (never launched, stopped, or failed to launch).
 * - `strand-database` — the host strand is running here but its database is still being
 *   built, so nothing can be written into the strand yet.
 */
export type FormationReadinessGap =
  | 'invitation-record'
  | 'control-database'
  | 'strand-record'
  | 'approval-key'
  | 'membership-key'
  | 'strand-runtime'
  | 'strand-database';

/**
 * How a readiness responder answered a {@link FormationReadyRequest}.
 *
 * - `answerable` — a redemption could be answered here now; `gaps` is empty. A hibernating
 *   host strand reads as answerable: a real redemption wakes it.
 * - `gaps` — reached, and not answerable; `gaps` says what is missing.
 * - `spent` — the invitation's row is here and the invitation is dead (expired, or no uses
 *   left). Its own answer rather than a gap, so an app does not show "waiting for
 *   replication" forever for an invitation that will never be redeemable.
 * - `unavailable` — the responder could not decide: over its concurrency cap, the request was
 *   unreadable, or its own reads threw.
 */
export type FormationReadyStatus = 'answerable' | 'gaps' | 'spent' | 'unavailable';

/**
 * Response to a {@link FormationReadyRequest}, returned on the same stream. Carries nothing
 * but the decision and the gaps behind it — no member, no key material, no address.
 */
export interface FormationReadyResponse {
  /** How the responder decided; a reply without one is malformed. */
  status: FormationReadyStatus;
  /** What the responder is missing; empty unless `status` is `gaps`. */
  gaps: FormationReadinessGap[];
}

/**
 * Options for authorizing a new peer in the cadre.
 */
export interface AuthorizePeerOptions {
  /** Peer ID to authorize */
  peerId: string;
  /** Optional multiaddrs for the peer */
  multiaddrs?: string[];
}

/**
 * Where `deliverSeed` sends a seed: one multiaddr string, dialed as given, or a
 * peer id with its known addresses. The object form merges the addresses into
 * the peer store and dials by peer id, so an existing connection is reused and
 * libp2p tries every address under the one delivery deadline. It is what a phone
 * uses to claim a node from the addresses it scanned.
 */
export type SeedDeliveryTarget = string | { peerId: string; multiaddrs: string[] };

/**
 * Result of applying a seed to a node.
 */
export interface ApplySeedResult {
  /** Whether the seed was successfully applied */
  success: boolean;
  /** Number of peers added to the peer store */
  peersAdded: number;
  /** Error message if not successful */
  error?: string;
  /** Machine-readable refusal cause, when the refusing trust policy supplied one. */
  code?: SeedRefusalCode;
  /**
   * Preferred seed peers (`SeedPeer.preferred`) this apply attempted to dial. Zero when the
   * seed carried no preferred peer with an address, or when the seed was rejected before
   * the dial loop ran.
   */
  preferredDialsAttempted: number;
  /**
   * How many of those dials threw. `preferredDialsAttempted > 0 && preferredDialsFailed
   * === preferredDialsAttempted` means "seeded but stranded": the seed itself was
   * accepted (`success: true`) but no preferred peer could be reached, so this node has
   * no connection to bootstrap its control database from. The node retries those
   * addresses on every control-cohort reconcile pass (see
   * `CadreNode.dialColdStartBootstrap`), so this is a signal, not a fatal error.
   *
   * Zero failures is NOT proof of a live connection: the receiving node's
   * connection gate decides AFTER the dialer's upgrade completes, and closes a
   * provisionally admitted connection at its deadline (see
   * `createMembershipConnectionGater`), so a dial can resolve and then be torn
   * down. Treat a non-zero value as certain failure and zero as "no failure
   * observed".
   */
  preferredDialsFailed: number;
}

// ============================================================================
// Seed Helper Types
// ============================================================================

/**
 * Node network topology type for seed helper scenarios.
 */
export type NodeTopology = 'public' | 'nat';

/**
 * What an owner asks `CadreNode.createCadreInvitation` for. The invitation is a keypair the
 * node mints; whoever holds the returned bundle can redeem it at any member machine. It admits
 * a machine and grants nothing else; ownership is an owner grant (`CreateOwnerGrantOptions`).
 */
export interface CreateCadreInvitationOptions {
  /** The one device that may redeem it; omit for whoever redeems first. */
  peerId?: string;
  /** Lifetime from now, in ms; default 24 hours. A negative value mints an already-expired invitation (tests). */
  expiresInMs?: number;
  /** How many redemptions it allows; default 1. */
  uses?: number;
}

/**
 * Where a phone could redeem a cadre invitation from, judged on the addresses of machines
 * other than the one that minted it — the answer to "can the new app join once this one is
 * closed?". A minting machine that is itself always on can therefore read `issuer-only`.
 */
export type CadreInvitationReach =
  /**
   * Another machine has a relayed (`/p2p-circuit`), public-name or public-IP WebSocket address.
   * A WebRTC address counts: its relay carries the signalling from any network. Whether ICE then
   * finds a path is a separate matter this does not judge — see `cadreInvitationReach`.
   */
  | 'anywhere'
  /** Other machines are named, but only at private or loopback addresses: works on their network only. */
  | 'local-network'
  /** The bundle names no other machine at an address a phone can dial. */
  | 'issuer-only';

/** What `CadreNode.createCadreInvitation` returns: the bundle, and the same encoded for sharing. */
export interface CreateCadreInvitationResult {
  invitation: CadreInvitation;
  /** `encodeCadreInvitation(invitation)`: `sereus-invite:1.` and base64url JSON, for a QR code, a paste or a link. */
  encoded: string;
  /** Whether a device could redeem it once the minting machine is gone; see {@link CadreInvitationReach}. */
  reach: CadreInvitationReach;
}

/** How `CadreNode.redeemCadreInvitation` runs. */
export interface RedeemCadreInvitationOptions {
  /**
   * Keep making passes over the bundle's addresses while every answer is retryable, until a
   * member accepts, one refuses finally, the invitation expires, or `signal` aborts.
   * Default false: one pass.
   */
  waitForMember?: boolean;
  /** Ends the pause and the pass in flight; the call then throws the signal's reason. */
  signal?: AbortSignal;
  /** Called at each pass and each pause; an exception it throws is logged and ignored. */
  onProgress?: (progress: CadreJoinProgress) => void;
}

/** A redemption's progress, as `RedeemCadreInvitationOptions.onProgress` reports it. */
export type CadreJoinProgress =
  | { state: 'redeeming'; pass: number }
  | {
      state: 'waiting';
      pass: number;
      /** Epoch ms of the next pass. */
      retryAtMs: number;
      /**
       * `'no-member-answered'`: every address failed to dial or answer. `'member-not-ready'`: at
       * least one member answered with a retryable refusal (issuer-unknown, busy, conflict, internal).
       */
      reason: 'no-member-answered' | 'member-not-ready';
      outcomes: readonly RedemptionAddressOutcome[];
    };

/** What `CadreNode.redeemCadreInvitation` returns once a member accepted. */
export interface RedeemCadreInvitationResult {
  /** The member machine that admitted this device, when its address named one. */
  peerId: string | null;
  /** When the member accepted, ISO 8601. */
  redeemedAt: string;
}

/**
 * What an owner asks `CadreNode.createOwnerGrant` for. The grant is a keypair the node mints;
 * whoever holds the returned bundle can become an owner of this cadre through any member
 * machine, so it is a bearer credential for admin rights.
 */
export interface CreateOwnerGrantOptions {
  /** The label every key the grant seats will carry; trimmed, at most 64 characters, blank meaning none. */
  label?: string;
  /**
   * Lifetime from now, in ms; default 15 minutes. `null` means NO expiry and must be passed
   * explicitly: a backup grant, kept as carefully as an owner key. A negative value mints an
   * already-expired grant (tests).
   */
  expiresInMs?: number | null;
  /** How many redemptions it allows; default 1. */
  uses?: number;
}

/** What `CadreNode.createOwnerGrant` returns: the bundle, the same encoded for sharing, and how far it reaches. */
export interface CreateOwnerGrantResult {
  grant: OwnerGrantBundle;
  /** `encodeOwnerGrant(grant)`: `sereus-owner-grant:1.` and base64url JSON, for a QR code, a paste or a file. */
  encoded: string;
  /** Whether a holder could redeem it once the minting machine is gone; see {@link CadreInvitationReach}. */
  reach: CadreInvitationReach;
}

/** How `CadreNode.redeemOwnerGrant` and `joinWithOwnerGrant` dial the grant's members: the invitation's options, with the same meanings. */
export type RedeemOwnerGrantOptions = RedeemCadreInvitationOptions;

/** What `CadreNode.redeemOwnerGrant` returns once the key is seated. */
export interface RedeemOwnerGrantResult {
  /** The key seated as an owner: the signer's public key. */
  ownerKey: string;
  /** The key was already a live owner, so nothing was written and no use of the grant was spent. */
  alreadyOwner: boolean;
  /** The member machine that wrote the row, when the redemption went over the protocol and its address named one; null on the local path. */
  memberPeerId: string | null;
}

/** What `CadreNode.joinWithOwnerGrant` returns once this node is a member and its key an owner. */
export interface JoinWithOwnerGrantResult {
  /** The member machine that admitted this node, when its address named one. */
  peerId: string | null;
  /** When the member admitted this node, ISO 8601. */
  redeemedAt: string;
  /** The key seated as an owner: the signer's public key. */
  ownerKey: string;
  /** The key was already a live owner of the party, so the grant spent no use. */
  alreadyOwner: boolean;
  /**
   * The signer was wired as this node's owner signer, because its `OwnerKey` row reached this
   * node within the bound. False when the row had not synced in time: the node is a member and
   * the key an owner all the same, and `CadreNode.wireOwnKeyIfOwner(signer)` wires it later.
   */
  ownerWired: boolean;
}

/**
 * What `CadreNode.claimNode` established about the node it claimed. The claim itself succeeded
 * whenever this is returned — a claim that failed throws — so these fields report only the
 * catch-up that follows it (`docs/cadre/membership.md` → "Reconnecting after the restart").
 */
export interface ClaimNodeResult {
  /** True once the claimed node reported holding every control block this machine offered it. */
  holdsControlDatabase: boolean;
  /**
   * Why not, when `holdsControlDatabase` is false:
   * `never-reconnected`, when the node did not identify as serving this party inside the budget,
   * or what its catch-up lacked when the budget ran out.
   */
  incomplete?: 'never-reconnected' | CatchUpShortfall;
  /**
   * Control blocks offered to the node, and the number it reported persisting, summed over the
   * catch-up's attempts. Both are 0 for a node that already held everything this machine has.
   */
  offered: number;
  accepted: number;
  /**
   * The action that follows the node until it holds the control database, past the end of this wait
   * (docs/cadre/action-progress.md → "Adding a machine").
   */
  actionId: string;
}

/**
 * Why a machine of the cadre has not taken this machine's whole control database:
 * - `push-denied` — this node's own member gate refused the push.
 * - `blocks-refused` — the machine reported blocks it would not persist.
 * - `push-incomplete` — no push has reached the end yet; or blocks were offered that the machine
 *   neither accepted nor refused, or blocks this machine could not ship (over the per-block size
 *   limit, or past the catch-up's own block ceiling), or this machine stopped before the push settled.
 * - `no-catch-up` — this machine runs no control catch-up (`controlBackfill: { enabled: false }`, or
 *   no storage configured).
 */
export type CatchUpShortfall = 'push-denied' | 'blocks-refused' | 'push-incomplete' | 'no-catch-up';

/**
 * Options for adding a drone via provider API.
 */
export interface AddDroneOptions {
  /** Peer ID of the new drone (returned from provider) */
  dronePeerId: string;
  /** Multiaddrs of the drone (returned from provider) */
  droneMultiaddrs: string[];
}

/** A seed for a machine being added, in both forms. */
export interface PreparedSeed {
  /** The seed to send to the provider API */
  seed: ControlNetworkSeed;
  /** Base64url encoded seed for transport */
  encodedSeed: string;
}

/**
 * Result of preparing a seed for drone initialization.
 */
export interface DroneInitResult extends PreparedSeed {
  /**
   * The action that follows the machine until it holds the control database, however much later it
   * applies the seed (docs/cadre/action-progress.md → "Adding a machine").
   */
  actionId: string;
}
