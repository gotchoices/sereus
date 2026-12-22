import debug from 'debug';
import type { IdentifyResult, Libp2p, PeerId } from '@libp2p/interface';
import { jsonEncodedBytes, MAX_BLOCK_BYTES, type ActionId, type ActionRev, type BlockId, type CollectionChangeListener, type IBlock, type IPeerNetwork } from '@optimystic/db-core';
import { BlockTransferClient, buildBlockTransferProtocol, type BlockCommitProof, type IRawStorage } from '@optimystic/db-p2p';
import { peerJoinPushBudget } from './link-budget.js';
import type { CatchUpShortfall, Libp2pNodeWithRepo } from './types.js';

// Peer-join whole-store block catch-up, shared by the STRAND networks and the CONTROL
// network. On a new peer's `peer:identify` result — libp2p's identify protocol runs once per
// connection and reports the protocols the remote supports — naming this network's own
// block-transfer protocol, it schedules a push of every committed, materialized block in the
// local raw store that the peer does not already hold (see "What is pushed" below), so a
// machine that joined after blocks were committed still ends up physically holding them.
// Optimystic has no cohort-join catch-up of its own; a block committed while its writer was
// alone has exactly one holder forever without this (named collection-header blocks are
// written once, at collection creation, and their revision never moves again — so no later
// commit ever carries them anywhere).
//
// TWO TRIGGERS, because a connection is not the only thing that can leave a peer behind:
//
// - A CONNECTION — the `peer:identify` above, or `scheduleConnectedPeers()`. Offers the WHOLE
//   local store. This is what a peer that is not yet caught up needs.
// - A COMMIT THIS NODE MADE — {@link PeerJoinBackfillDeps.subscribeStorageChanges}. Offers
//   exactly the blocks that commit touched, and is the only run that goes ahead for a peer
//   already marked caught up. Without it an always-on storage replica that did not sign a
//   commit sat a revision behind it for as long as the connection lasted: it never
//   disconnected, so it never got another identify, and nothing else covers that case (the
//   rebalance reaction is off wherever this module is armed, the under-replication ledger
//   records a shortfall only against the commit's own resolved cluster, and read repair is a
//   read-side path a replica running no app never takes). The per-block skip rules under
//   "WHAT IS PUSHED" were already right for it — a block the peer accepted at rev 4 is offered
//   again once the local revision reaches 5 — so only the scheduling was missing.
//
// The rule that keeps the second trigger from echoing: a node re-offers what IT COMMITTED, and a
// block that arrived by push belongs to its pusher to propagate. The store's change feed fires
// for every block that LANDS, a commit or a push, so without the rule a whole-store catch-up of
// N blocks into a peer would make that peer offer all N straight back. The discriminator is the
// event's `tailId` — the committing collection's chain tail, which Optimystic's `StorageRepo`
// stamps on a commit's event and on nothing else (neither a replica persisted from someone
// else's push nor a read-driven promotion carries one).
//
// A peer this instance has never started a run for is run at once; later schedules for it wait
// out `debounceMs`. The joining machine's first-sync gate waits for this push rather than
// fetching the same blocks one read at a time, so on first contact a settle window only delays
// the joiner. Identify churn during that first run is replayed once the run ends.
//
// A peer whose identify does not name the protocol — a bare circuit relay, a bootstrap node,
// or (on the control network) a stranger the inbound gate admits without membership — is
// never scheduled at all: it cannot receive anything, since the protocol id is namespaced per
// network and the dial would simply fail. Before this filter existed, such a peer WAS
// scheduled, failed every dial, and after `PEER_JOIN_BACKFILL_WARN_AFTER_FAILURES` produced a
// `console.warn` naming it — gotchoices/sereus#18 is two relay-only parties restarting and
// printing exactly that warning about their own relay, forever, on every reconnect. See
// {@link speaksBlockTransfer}.
//
// NOTE: this offers the WHOLE local store to every newly connected peer, which is right
// while a network is one party's handful of machines (see docs/cadre/control-replication.md →
// Replication cluster size — the control network replicates to the whole party by intent,
// and "On a strand, four machines are not four parties"). If these meshes ever get
// large, filter the pushed set by FRET cohort responsibility for each block id instead of
// pushing everything.
//
// NOTE: this lives in cadre-core only because `../optimystic` is read-only from this repo.
// If Optimystic ever grows a cohort-join catch-up of its own, delete this module rather
// than running two.
//
// NOTE: strand nodes now hand db-p2p a durable key-value store, so Optimystic's
// under-replication ledger (the copies a node owes peers) survives a restart. This module's push
// on connect is still what delivers a write a machine made ALONE after it restarts
// (`joiner-first-commit-over-slow-relay`, restart arm): nothing was owed, because no peer was
// there to owe it to — the peer did not sign that commit, so the block is still offered to it on
// connect. That is the case the ledger cannot cover, and it is why this module exists
// independently of it.
//
// Membership — the one place the two networks differ, expressed as the optional
// `authorizePeer` dep:
//
// - A CLOSED strand passes the strand's admission judge (`StrandRevocationEnforcer.isAdmitted`).
//   This used to pass none, on the argument that anything speaking the strand's block-transfer
//   protocol already receives cohort replicas of new commits, so pushing older blocks exposes
//   nothing new. That argument held under a deny list and fails under an allowlist: once an
//   unclaimed peer's database streams are refused and it is kept out of every cohort, this push
//   is the one remaining path that would hand it the strand's data.
//
//   A JOINER is therefore denied at `peer:identify` every time, not occasionally: its admission
//   proof travels in-band and so cannot arrive before the connection that carries it. The
//   re-drive is `StrandAdmissionService`'s `onGranted`, which `StrandInstanceManager` wires to
//   `scheduleConnectedPeers()` — without it the denial stood for the whole join, the joiner
//   pulled all 19 of its tables one read at a time instead, and the push ran minutes after it
//   was already writable (`complete/catch-up-push-never-runs-during-a-closed-strand-join`).
// - An OPEN strand passes none. Its peers are legitimately cross-party, nothing is ever revoked
//   there, and no membership record exists to gate on.
// - The CONTROL network MUST pass one, because that argument does not carry over: its
//   inbound connection gate deliberately admits non-members in several states (an
//   un-enrolled node taking its seed, an open enrollment window, an outstanding
//   invitation, configured bootstrap/relay peers — see docs/cadre/control-security.md,
//   "The connection gate"). Pushing the whole control store to such a
//   peer would hand a stranger the party's entire membership, addresses and strand list.
//   `CadreNode` passes a lookup in its in-memory authorized-member snapshot; the gate is
//   consulted at PUSH time, not at schedule time, and fails closed on a thrown check. A denied
//   run is not memoized, so the peer is retried on its next `peer:identify` (a reconnect
//   re-runs identify) — or sooner, via `scheduleConnectedPeers()` on a membership change (the
//   production join order is connect-then-authorize, so the denial at dial time is the
//   expected first pass).
//
// Both per-push deadlines are DERIVED from the declared link round trip
// (`link-budget.ts`), not fixed milliseconds. That is not tuning — it is what makes this
// module work at all over a relay. Opening a relayed connection costs a fixed number of
// exchanges, so the 3000 ms this catch-up used to allow its dial could never finish one
// above 375 ms of one-way link delay: the catch-up existed so that a machine which joined
// after blocks were committed physically ends up holding them, and through a relay on any
// link slow enough to matter it had never once managed to. The reproduction is
// `packages/integration-tests/src/scenarios/relayed-dial-cost-by-latency.integration.ts`.
//
// It does NOT work at every speed. Above the declared link, libp2p's own dial and
// inbound-upgrade limits — which Optimystic derives from the same declaration — abandon the
// connection before any deadline here is consulted, and the listener's one makes that failure
// look like an absent peer rather than a timeout. That is also what happens when the machine
// being caught up declared a FASTER link than this one, since its limit is the listener's. See
// `link-budget.ts` ("Optimystic's deadlines, from the same declaration", "What still fails at
// the supported link").
//
// RETRY, and why it backs off. A run whose PUSH FAILED — the transport threw, which is what
// a dial or response deadline expiring looks like here — re-arms on a doubling backoff
// (`retryBackoffMs` to `maxRetryBackoffMs`), and a `peer:identify` arriving while that wait
// is outstanding is DROPPED rather than collapsing it back to the debounce. Both halves are
// load-bearing:
//
// - Without the re-arm, a transient push failure over a stable connection left the peer
//   partially copied until its next reconnect (read repair still covered reads meanwhile).
// - Without dropping churn inside the wait, a peer that cannot be reached at all is
//   re-dialled on every `peer:identify` forever. That is not hypothetical: the 2026-09-26
//   relayed reproduction shows one peer re-opening a connection about every 14.5 s for a
//   200-second run, each event starting a catch-up whose dial could not possibly finish.
//   The connection kept re-appearing because Optimystic's own block-transfer push path
//   budgets its dial at `transferTimeoutMs ?? 30000` — the one dial budget in the stack
//   above the measured relayed setup cost — so it succeeded where this one could not.
//
// A retry re-sends only the blocks the peer has not yet accepted (see "What is pushed"), so a
// run that died part-way through the store resumes where it stopped.
//
// Only a failed push re-arms. Two other outcomes also leave a run short of catching the peer
// up, and no amount of retrying changes them: the membership gate DENIED the peer, or this
// network's raw storage implements no `listBlockIds`, so the catch-up is inert. Re-arming on
// those would retry every `maxRetryBackoffMs` for as long as the node runs, and report the
// failure below as a link budget problem when nothing about the link is wrong. Neither marks
// the peer caught up, so its next `peer:identify` retries. Denial in particular is re-driven on
// purpose by `scheduleConnectedPeers()` the moment the verdict can have changed — a membership
// commit on the control network, a placed admission grant on a closed strand — because on both
// the join order is connect-then-authorize.
//
// A re-arm is also skipped when the peer is no longer CONNECTED. This module's trigger is
// `peer:identify`, so a peer that went away already has one: re-arming instead would leave
// a machine dialing a peer it cannot see once a minute for the rest of its uptime.
//
// After `PEER_JOIN_BACKFILL_WARN_AFTER_FAILURES` consecutive failures one `console.warn`
// names the peer and the budget, because otherwise a machine on a too-slow link says
// nothing at all: the connection simply never appears and only a DEBUG log mentions a dial
// timeout.
//
// WHAT IS PUSHED: each block REVISION once per peer. A connection-driven run considers the whole
// local store; a commit-driven one considers only the blocks it owes that peer. Both apply the
// same per-block skips, so a peer that already holds a revision is never sent it twice and a
// revision that advanced is sent once more. Per peer, this module remembers for the runtime the
// revision of each block the peer accepted and the revision it refused ({@link PeerMemo}). A
// refusal is the receiver's `missing` list: a payload it cannot parse, a block it failed to
// persist, or a revision whose retained commit proof this node does not hold (a receiver running the default
// `requirePushCertificate: true` refuses a push carrying no proof, and an unretained proof is
// the ordinary case — see {@link Chunk.proofs}). A refusal is a per-block verdict: logged once
// when it happens, and the block is offered to that peer again only once its local revision
// moves past the refused one. A run skips a block, counting it in `alreadyHeld`, when:
//
// - the peer accepted that revision or a later one from this node;
// - the peer refused that revision;
// - the commit proof retained for that revision carries the peer's own commit-round approval.
//   A block's proof lists the cohort members that signed the commit round for exactly that
//   revision, so a founder's solo commit is never pushed back to it by a joiner now holding it,
//   and a revision two machines committed together is not pushed between them.
//
// The proof rule stands in for "do not push a block back to the peer it came from": Optimystic
// reports a push's sender only to its own rebalance monitor and exposes it to no embedder.
//
// NOTE: accepted tradeoff — a signer that crashed between signing and applying, or later lost its
// store, is not re-sent that revision by this path; read repair covers its reads, as for any block
// a cohort member lacks. Revisit if Optimystic tells embedders who holds what (it takes reports,
// `reportBlockHeld`, but gives none) or a measurement shows pushes this rule misses.
//
// NOTE: the reply does not say why a block is missing, so a receiver's transient persist failure
// is remembered as a refusal too and not retried this runtime; read repair covers that block's
// reads. If receivers log `persist:fail` in practice, ask Optimystic for a per-block reason in
// the push reply and remember only the verdicts a retry cannot change.
//
// A peer is marked caught up (`done`) once a run finishes with no push that threw, the gate
// admitted it and the store is listable. A refusal does not hold that back, since it is
// remembered per block. It stays caught up until its last connection closes
// (`peer:disconnect`): `peer:identify` churn for a connected, caught-up peer is dropped before
// any work unless blocks are owed to it, and a reconnect re-runs past the debounce, pushing
// only what the memo and the proofs do not cover. Two things run past `done`, with the same
// per-block skips: a commit-driven run, which offers only the blocks it owes that peer, and
// {@link PeerJoinBackfill.forceCatchUpPeer}, which offers the whole store. Neither clears
// `done` — `forgetCaughtUp` keeps sole ownership of it.
//
// NOTE: the protocol check happens once — either when a connection's `peer:identify` fires,
// or, for a peer already connected when this instance starts, when `scheduleConnectedPeers()`
// reads its protocols back from the peer store — and is never repeated once a peer is
// scheduled. A peer that stops speaking the protocol after being scheduled (should that ever
// happen) is not de-scheduled; `runCatchUp`'s own unreachable-peer bail is what would catch
// that case instead. `peer:identify` also fires on every identify-push from a connected peer
// (address or protocol changes), which only re-enters the debounce — cheap, and dropped
// outright for peers inside a backoff wait and for caught-up peers with nothing owed. A
// caught-up peer WITH blocks owed is scheduled by it, and never has its armed timer re-set, so
// churn cannot postpone a delta delivery (see {@link PeerJoinBackfill.schedulePeer}).
//
// NOTE: a same-network peer whose identify never completes on a connection (the identify
// stream times out over a slow relayed link, say) is not caught up until a later identify
// succeeds — a reconnect, an identify-push, or on the control network a membership-change
// re-drive. Accepted: every db-p2p node runs identify, and read repair still covers reads
// meanwhile; if relayed links ever routinely outlast identify's timeout, raise that timeout
// in the node builder rather than scheduling unidentified peers here.
//
// NOTE: a peer that disconnects INSIDE a backoff wait still costs the one attempt that wait
// was already armed for — the connectivity check is made when the re-arm is decided, not when
// the timer fires, and the `peer:disconnect` handler leaves backoff state alone (see
// `forgetCaughtUp`). One dial, not a recurring one; if a node ever holds many transient peers,
// clear the pending timer in that handler.

const log = debug('sereus:cadre:peer-join-backfill');

/**
 * Whether an identified peer's protocol list names this network's own block-transfer
 * protocol — the one gate that decides whether {@link PeerJoinBackfill} schedules a peer at
 * all. A peer that lacks it (a bare circuit relay, a bootstrap node, a stranger the control
 * network's inbound gate admitted without membership) cannot receive a push no matter how
 * long it is dialed, since the protocol id is namespaced per network.
 */
function speaksBlockTransfer(protocols: readonly string[], protocolPrefix: string): boolean {
  return protocols.includes(buildBlockTransferProtocol(protocolPrefix));
}

/**
 * Consecutive failed catch-up runs against ONE peer before the module says so on
 * `console.warn` rather than only in its DEBUG log. At the default backoff that is reached
 * about 35 seconds in (5 s + 10 s + 20 s), which is late enough to have ruled out a blip and
 * early enough to be the first thing an operator sees about a machine that is not catching up.
 */
export const PEER_JOIN_BACKFILL_WARN_AFTER_FAILURES = 3;

/** Tuning for the per-peer catch-up. Every field optional; defaults in {@link DEFAULT_PEER_JOIN_BACKFILL}. */
export interface PeerJoinBackfillConfig {
  /** Default true. False disables the catch-up entirely (the pre-existing behaviour). */
  enabled?: boolean;
  /**
   * Settle time before re-running a peer this instance has already run for (a denied or failed
   * peer's next schedule), ms. Default 1000. A peer never run for is run at once.
   */
  debounceMs?: number;
  /** Ceiling on blocks copied in one catch-up. Default 10_000. Reaching it is LOGGED, never silent. */
  maxBlocks?: number;
  /**
   * Soft byte budget per push message, as the sum of its blocks' `jsonEncodedBytes` (the form they
   * travel in). Default 1 MiB. A single block over it still ships alone; one over `MAX_BLOCK_BYTES`
   * never ships (see {@link PeerJoinBackfillResult.oversized}).
   */
  maxChunkBytes?: number;
  /**
   * Max blocks per push message. Default 16, so a store of any realistic size crosses as
   * SEVERAL pushes.
   *
   * Not a throughput choice. `peerUnreachable()` abandons a whole run when the FIRST chunk fails
   * having delivered nothing, so one chunk per store makes a single timeout discard the entire
   * store — which is what the 64 this shipped as did on a relayed link
   * (`complete/catch-up-push-never-runs-during-a-closed-strand-join`). Several chunks let the
   * delivered prefix stand and the retry resume past it.
   *
   * Not lower than 16, either, and that is measured: a push costs 7-10 s of stream work on a
   * slow link almost regardless of how many blocks it carries
   * ({@link PUSH_TRANSFER_FLOOR_MS}), so halving the chunk nearly doubles the wall-clock the
   * whole store takes to land — and on a joining machine that store is what its first-sync
   * probe is waiting for.
   *
   * NOTE: the push count is therefore linear in store size, and the loop below pushes chunks
   * strictly one after another, so a store of a few thousand blocks would take minutes to catch
   * one peer up. Fine at the tens of blocks a strand holds today (69 in the measurement above).
   * If a store grows that large, push several chunks concurrently rather than raising this —
   * one chunk per store is the shape `peerUnreachable()` cannot survive.
   *
   * NOTE: the same count bounds the other direction. A peer that dies AFTER one chunk landed is
   * not abandoned (`peerUnreachable()` is false once anything was delivered), so its run can
   * spend up to one dial-plus-response deadline per REMAINING chunk before the retry backoff
   * takes over — four of those on the store measured above, where the 64-block default had one
   * left. Bounded to that one peer's run, and invisible to a join; no longer invisible to a
   * CLAIM, which awaits {@link PeerJoinBackfill.forceCatchUpPeer} on a budget of its own and is
   * reported as taking minutes when a claimed node dies part-way through the push
   * (`bug-claim-wait-runs-past-its-budget`). The fix either way is to end a run after a few
   * consecutive chunk failures, or to give a forced run a deadline, rather than raising this.
   */
  maxChunkBlocks?: number;
  /**
   * Per-push dial deadline, ms. Default {@link peerJoinPushBudget}'s `dialTimeoutMs` — five link
   * round trips at the declared link plus two admission decisions (a party-run relay's and the
   * called machine's), 21 500 ms as shipped. NOT a fixed number: a relayed dial
   * costs a fixed number of exchanges, so a host on a slower link moves this (and every other
   * cadre dial budget) by declaring `NetworkConfig.linkRoundTripMs`. Naming it here still wins
   * over the derived value — `link-budget.ts` has the counts and the measurement.
   */
  dialTimeoutMs?: number;
  /**
   * Per-push response deadline as a function of THAT push's encoded bytes, ms. Default
   * {@link peerJoinPushBudget}'s `responseTimeoutMs` — two link round trips at the declared
   * link plus {@link pushTransferAllowanceMs} for the chunk's own bytes. Derived differently
   * from {@link dialTimeoutMs} because it bounds a data transfer over a connection that is
   * already open, not a dial.
   *
   * A function and not a number because the transfer half is bandwidth: one fixed deadline for
   * every chunk is either too tight for a full one or far too slack for a small one, and the
   * tight end discards the whole store (see {@link maxChunkBlocks}). A host that wants one
   * fixed deadline whatever the chunk writes `() => ms`.
   */
  responseTimeoutMs?: (chunkBytes: number) => number;
  /**
   * First wait before re-running a catch-up whose last run did not complete cleanly, ms.
   * Default 5000. Doubles per consecutive failure up to {@link maxRetryBackoffMs}.
   */
  retryBackoffMs?: number;
  /** Ceiling on that doubling wait, ms. Default 60_000. */
  maxRetryBackoffMs?: number;
}

/** The resolved defaults every {@link PeerJoinBackfill} starts from. */
export const DEFAULT_PEER_JOIN_BACKFILL: Required<PeerJoinBackfillConfig> = {
  enabled: true,
  debounceMs: 1000,
  maxBlocks: 10_000,
  maxChunkBytes: 1024 * 1024,
  maxChunkBlocks: 16,
  // Derived at the DEFAULT declared link, for a `PeerJoinBackfill` built without a host's
  // declaration (this module's own tests, an embedder driving it directly). The two production
  // construction sites pass `peerJoinPushBudget(network?.linkRoundTripMs)` so a host that
  // declares a slower link moves both — see `link-budget.ts`.
  ...peerJoinPushBudget(),
  retryBackoffMs: 5000,
  maxRetryBackoffMs: 60_000
};

/**
 * The one capability the catch-up needs from a transfer client. Structural (rather than
 * the concrete `BlockTransferClient`) so unit tests can capture pushes without dialing
 * libp2p — see {@link PeerJoinBackfillDeps.createPushClient}.
 */
export type PeerJoinBackfillPushClient = Pick<BlockTransferClient, 'pushBlocks'>;

export interface PeerJoinBackfillDeps {
  /** Log tag naming which network this catch-up serves (a strand id, or `control-<partyId>`). */
  label: string;
  /** The libp2p node of the network being caught up — source of connection events and peer ids. */
  libp2p: Libp2p;
  /** `node.keyNetwork`, the IPeerNetwork BlockTransferClient dials through. */
  peerNetwork: IPeerNetwork;
  /** This network's own raw block store — the same instance handed to the libp2p node. */
  storage: IRawStorage;
  /** Must equal the prefix the receiver registered its handler under: `/optimystic/<networkName>`. */
  protocolPrefix: string;
  /**
   * Membership gate, consulted at PUSH time (fails closed on a throw). Absent = push to
   * every connected peer, which is correct only for an OPEN strand; the control network
   * and a closed strand each pass one. See the module comment for what each passes and why.
   */
  authorizePeer?: (peerId: string) => Promise<boolean>;
  /**
   * The node's `reportBlockHeld` ({@link Libp2pNodeWithRepo.reportBlockHeld}), told of each block a
   * peer accepted so Optimystic's under-replication drain does not push the peer the same block
   * again, one request per block. Absent = nothing reported, and the drain re-sends.
   */
  reportBlockHeld?: Libp2pNodeWithRepo['reportBlockHeld'];
  /**
   * Subscribe `listener` to every commit landing in this network's store and return the
   * unsubscribe — the second trigger, alongside `peer:identify`: a revision that advances while a
   * peer stays connected and caught up is re-offered to it. Both construction sites pass the
   * node's `storageRepo.onAnyCollectionChange`. Absent (a node without one, a test double), the
   * catch-up is connection-triggered only.
   */
  subscribeStorageChanges?: (listener: CollectionChangeListener) => () => void;
  /**
   * Told how each run that went through the whole store ended, scheduled or forced, also one that
   * delivered nothing; {@link catchUpShortfall} reads the result. Not told of a commit-driven run,
   * which says nothing about the rest of the store.
   */
  onWholeRun?: (peerId: string, result: PeerJoinBackfillResult) => void;
  /**
   * Test seam: build the per-peer push client. Defaults to a real
   * `BlockTransferClient` over {@link peerNetwork} + {@link protocolPrefix}.
   */
  createPushClient?: (peerId: PeerId) => PeerJoinBackfillPushClient;
}

/**
 * Which blocks one run offers. `whole` enumerates the local store — the connection-triggered
 * run, and what a peer not yet caught up needs. `delta` offers exactly the blocks this node
 * committed since the peer's last clean run, and is the only run that goes ahead for a peer
 * already marked {@link PeerJoinBackfill.done}. Decided when a run FIRES, not when it is
 * scheduled, so one scheduling path serves both triggers.
 */
type RunKind = 'whole' | 'delta';

/** What one peer's catch-up actually did. Returned for tests and logged at the end of each run. */
export interface PeerJoinBackfillResult {
  /** Blocks offered: had a committed `latest` AND materialized content locally, and the peer was not known to hold it. */
  offered: number;
  /**
   * Skipped: the peer already accepted or refused this revision from this node, or signed its
   * commit (see "What is pushed" in the module comment). Not offered, so not counted toward
   * `maxBlocks`.
   */
  alreadyHeld: number;
  /** Of `alreadyHeld`, the blocks the peer refused at this revision in an earlier run, so it does not have them from this node. */
  refusedEarlier: number;
  /** Blocks the remote reported it persisted. */
  accepted: number;
  /**
   * Block ids the remote reported in `missing` (unparseable, not persisted, or pushed without a
   * commit proof it accepts). Remembered per revision; not offered to that peer again until the
   * local revision moves.
   */
  rejected: string[];
  /** Skipped: metadata has no `latest` (pending-only — not yet a durability claim here). */
  uncommitted: number;
  /** Skipped: `latest` exists but no materialized block is stored for that actionId. */
  unmaterialized: number;
  /** Not attempted because `maxBlocks` was reached. */
  capped: number;
  /** Skipped: a block whose `jsonEncodedBytes` exceeds db-core's per-block limit, `MAX_BLOCK_BYTES`. */
  oversized: string[];
  /** True when the `authorizePeer` gate refused (or threw) — nothing was pushed, peer not memoized. */
  denied: boolean;
  /** True when the run did not get through the store: a push threw, the store could not be listed or read, or this backfill stopped. The counts are then partial. */
  failed: boolean;
}

function emptyResult(): PeerJoinBackfillResult {
  return { offered: 0, alreadyHeld: 0, refusedEarlier: 0, accepted: 0, rejected: [], uncommitted: 0, unmaterialized: 0, capped: 0, oversized: [], denied: false, failed: false };
}

/** Why the peer does not hold this node's whole store after `run`, or undefined when it does. */
export function catchUpShortfall(run: PeerJoinBackfillResult): CatchUpShortfall | undefined {
  if (run.rejected.length > 0 || run.refusedEarlier > 0) {
    return 'blocks-refused';
  }
  if (run.denied) {
    return 'push-denied';
  }
  const whole = !run.failed && run.accepted === run.offered && run.capped === 0 && run.oversized.length === 0;
  return whole ? undefined : 'push-incomplete';
}

/**
 * What one peer's replies said it holds from this node, per block. Lives for the runtime and,
 * unlike {@link PeerJoinBackfill.done}, survives the peer's disconnect; nothing is persisted.
 *
 * NOTE: a peer that empties its store and comes back under the same peer id (a strand transport id
 * is derived from the machine identity and the strand id, so a machine that deleted its strand
 * storage and rejoins does) is not re-sent what this memo, or a proof it signed, says it holds,
 * for the rest of this runtime; its reads are served by fetch. Nothing in Sereus identifies a
 * store apart from its peer id. If a machine can rejoin a strand with an emptied store while other
 * members' runtimes stay up, and must hold blocks physically before its first read, clear the
 * peer's memo on a full disconnect; that re-pushes the whole store on every reconnect (next NOTE).
 *
 * NOTE: size is at most (blocks in the store, capped by `maxBlocks`) × (peers ever identified this
 * runtime) small entries. If a strand's peer count grows into the hundreds (open strands), bound it
 * some other way than dropping a peer's memo on `peer:disconnect`: the memo is what keeps a
 * reconnect's re-run cheap, and without it every reconnect re-pushes the whole store.
 */
interface PeerMemo {
  /** blockId → highest revision this peer accepted from this node. */
  accepted: Map<string, number>;
  /** blockId → revision this peer refused (its `missing` list). Not re-pushed until the local revision moves past it. */
  rejected: Map<string, number>;
}

/** What the peer's replies already said of revision `rev` of `blockId`, if anything. */
function memoVerdict(memo: PeerMemo, blockId: string, rev: number): 'accepted' | 'refused' | undefined {
  if ((memo.accepted.get(blockId) ?? -Infinity) >= rev) return 'accepted';
  return (memo.rejected.get(blockId) ?? -Infinity) >= rev ? 'refused' : undefined;
}

/** Whether `peerId` approved the commit round that `proof` certifies. */
function signedBy(proof: BlockCommitProof | undefined, peerId: string): boolean {
  return proof?.commits[peerId]?.type === 'approve';
}

/** Record one push reply in the memo: each block as accepted or refused at the revision pushed. */
function recordReply(memo: PeerMemo, revs: Readonly<Record<string, { rev: number }>>, ids: readonly string[], missing: ReadonlySet<string>): void {
  for (const id of ids) {
    const rev = revs[id]!.rev;
    const verdicts = missing.has(id) ? memo.rejected : memo.accepted;
    verdicts.set(id, Math.max(verdicts.get(id) ?? -Infinity, rev));
  }
}

/** One in-flight push message being accumulated. */
interface Chunk {
  /** Each block as read from this store, keyed by its id — the form `pushBlocks` sends. */
  blocks: Record<BlockId, IBlock>;
  meta: Record<string, { rev: number; actionId: ActionId }>;
  /**
   * The cohort commit proof retained for each block's pushed revision, where one exists.
   *
   * A receiver running the default `requirePushCertificate: true` REJECTS a block pushed
   * without one, so this is what makes peer-join catch-up land at all — a push carrying only
   * `meta` is the legacy shape and is refused. Sparse deliberately: a block whose proof was
   * never retained is still offered with its meta, which is the only thing that lets a
   * receiver migrating with the flag off land the replica at this node's revision rather than
   * a fabricated rev 1. Upstream's rule is the other direction and holds here by construction:
   * a proof is never attached WITHOUT its meta, because both are written from the same
   * `latest` in one place.
   */
  proofs: Record<string, BlockCommitProof>;
  /** The sum of the blocks' `jsonEncodedBytes`, judged against `maxChunkBytes`. */
  bytes: number;
}

function emptyChunk(): Chunk {
  return { blocks: {}, meta: {}, proofs: {}, bytes: 0 };
}

/** `map`'s value for `key`, inserting what `make` builds when there is none yet. */
function getOrCreate<K, V>(map: Map<K, V>, key: K, make: () => V): V {
  let value = map.get(key);
  if (value === undefined) {
    value = make();
    map.set(key, value);
  }
  return value;
}

/**
 * Copies every block in one network's own raw store to each peer its libp2p node connects
 * to, so a peer that joined the network after blocks were committed still ends up holding
 * them physically (the receiver persists each push via `saveReplicatedBlock`, which is
 * monotonic and idempotent — crossing pushes from both ends cannot regress a revision).
 *
 * Best-effort throughout: nothing here throws into a libp2p event handler or into a
 * runtime bring-up; a failed chunk is logged and the run continues. A peer is marked
 * caught up only after a run with no thrown chunk, so a peer whose catch-up failed is
 * retried; each block is pushed to each peer once (see "What is pushed" in the module comment).
 */
export class PeerJoinBackfill {
  private readonly config: Required<PeerJoinBackfillConfig>;
  private readonly createPushClient: (peerId: PeerId) => PeerJoinBackfillPushClient;
  private started = false;
  private stopped = false;
  /**
   * Peers caught up since their current connection opened. Cleared for a peer when its last
   * connection closes, so a reconnect re-runs; {@link forceCatchUpPeer} runs past it.
   */
  private readonly done = new Set<string>();
  /**
   * Peers that disconnected while their run was in flight, so that run does not mark them
   * {@link done} after the disconnect cleared it. Cleared when the run ends.
   */
  private readonly disconnectedInFlight = new Set<string>();
  /** Per-peer, per-block verdicts from push replies; see {@link PeerMemo}. */
  private readonly memos = new Map<string, PeerMemo>();
  /**
   * Peers a run has been started for, each with the id to dial it by. A peer not in it is run at
   * once on its first schedule; later schedules wait out `debounceMs`. The id is kept because the
   * commit-driven trigger has only a block id to work from and must reach every peer it has
   * contacted without waiting for that peer's next connection event.
   */
  private readonly contacted = new Map<string, PeerId>();
  /**
   * Per peer, the blocks THIS node has committed since that peer's last clean run — the work a
   * `delta` run offers. Size is bounded the way {@link PeerMemo} is: at most one entry per distinct
   * block id in the store, per peer ever contacted.
   */
  private readonly owed = new Map<string, Set<BlockId>>();
  /**
   * Peers with a catch-up currently running, each with that run (suppresses concurrent
   * duplicates; {@link forceCatchUpPeer} waits on the run).
   */
  private readonly inFlight = new Map<string, Promise<PeerJoinBackfillResult>>();
  /**
   * Peers whose (re-)schedule arrived while their OWN run was in flight, replayed once
   * that run finishes. Load-bearing for the gated path: the gate is judged once, at the start
   * of a run, and the run's pushes take long enough for the very membership commit that would
   * have authorized the peer to land after that check —
   * dropping that schedule (rather than deferring it) leaves the denied peer waiting for a
   * reconnect, which is exactly what the re-arm exists to avoid.
   */
  private readonly rearmAfterFlight = new Set<string>();
  /** Pending per-peer timers — the debounce, or a backoff re-arm. Cleared on stop. */
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Consecutive non-clean runs per peer, cleared when one finishes cleanly. */
  private readonly failures = new Map<string, number>();
  /**
   * Epoch ms before which a peer's catch-up must not be re-run, set alongside a backoff timer
   * that will run it. Its presence is what makes `peer:identify` churn free: a schedule
   * arriving inside the wait is dropped, rather than collapsing the backoff to the debounce.
   */
  private readonly retryAfter = new Map<string, number>();
  /** Peers already reported on `console.warn`; reset when a run finally lands cleanly. */
  private readonly warned = new Set<string>();
  private readonly onPeerIdentify: (evt: CustomEvent<IdentifyResult>) => void;
  private readonly onPeerDisconnect: (evt: CustomEvent<PeerId>) => void;
  private readonly onStorageChange: CollectionChangeListener;
  /** Set while subscribed to {@link PeerJoinBackfillDeps.subscribeStorageChanges}. */
  private unsubscribeStorage: (() => void) | undefined;
  private loggedNoListBlockIds = false;

  constructor(private readonly deps: PeerJoinBackfillDeps, config?: PeerJoinBackfillConfig) {
    this.config = { ...DEFAULT_PEER_JOIN_BACKFILL, ...config };
    this.createPushClient = deps.createPushClient
      ?? ((peerId) => new BlockTransferClient(peerId, deps.peerNetwork, deps.protocolPrefix));
    this.onPeerIdentify = (evt) => {
      const { peerId, protocols } = evt.detail;
      if (speaksBlockTransfer(protocols, this.deps.protocolPrefix)) {
        this.schedulePeer(peerId);
      }
    };
    this.onPeerDisconnect = (evt) => {
      this.forgetCaughtUp(evt.detail.toString());
    };
    this.onStorageChange = (event) => this.noteCommitted(event.tailId, event.blockIds);
  }

  /**
   * The commit-driven trigger: a revision this node just committed is owed to every peer this
   * instance has contacted, and scheduled for the ones it can still reach. Runs inside
   * Optimystic's synchronous change dispatch, so it does map work and arms a timer, and nothing
   * more — no await, and no push, which belongs to the run the timer fires.
   *
   * `tailId` is the discriminator that keeps this from echoing. The store's change feed fires for
   * every block that LANDS, a commit or a push, and only a commit carries the committing
   * collection's chain tail; a replica persisted from someone else's push, and a read-driven
   * promotion, carry none. So the rule is: a node re-offers what IT committed, and a block that
   * arrived by push belongs to its pusher to propagate. Without the filter, a whole-store
   * catch-up of N blocks into a peer would make that peer offer all N straight back.
   */
  private noteCommitted(tailId: BlockId | undefined, blockIds: readonly BlockId[]): void {
    if (this.stopped || tailId === undefined || blockIds.length === 0) return;
    for (const [key, peerId] of this.contacted) {
      const owed = this.owedFor(key);
      for (const blockId of blockIds) {
        owed.add(blockId);
      }
      // Dial nobody this trigger would not otherwise reach. A peer that went away has no
      // connection to push over and its reconnect runs the whole store anyway; a peer whose run is
      // in flight is DEFERRED by `schedulePeer` rather than dialed, which is how a commit landing
      // mid-run still gets carried once that run ends.
      //
      // NOTE: a CONNECTED peer that is not caught up is scheduled from here too, and fires a whole
      // run rather than a delta — which on the control network and a closed strand alike means a
      // `authorizePeer` check per commit burst for a connected peer the gate keeps denying. Deliberate (it picks up an
      // authorization sooner than the next identify would) and cheap, because that gate is an
      // in-memory set lookup and the run ends at the denial without dialing. If a node ever holds
      // many denied-but-connected peers under a steady write stream, restrict this to
      // `runFor(key) === 'delta'`.
      if (this.inFlight.has(key) || this.isConnected(peerId)) {
        this.schedulePeer(peerId, { keepPendingTimer: true });
      }
    }
  }

  /** This peer's owed-block set, created empty on first use. */
  private owedFor(key: string): Set<BlockId> {
    return getOrCreate(this.owed, key, () => new Set());
  }

  /**
   * Which run, if any, a schedule for `key` should fire — the decision deferred from schedule
   * time to fire time, so the commit-driven and connection-driven triggers share one scheduling
   * path and one set of in-flight, re-arm and backoff bookkeeping.
   */
  private runFor(key: string): RunKind | 'none' {
    if (!this.done.has(key)) return 'whole';
    return (this.owed.get(key)?.size ?? 0) > 0 ? 'delta' : 'none';
  }

  /**
   * Drop from `key`'s owed set exactly the ids a clean run worked from — never the ids a commit
   * added while it ran, which the run's offer may already have passed and which therefore need a
   * run of their own.
   */
  private clearOwed(key: string, worked: ReadonlySet<BlockId>): void {
    const owed = this.owed.get(key);
    if (!owed) return;
    for (const id of worked) {
      owed.delete(id);
    }
    if (owed.size === 0) this.owed.delete(key);
  }

  /**
   * Subscribe to `peer:identify` AND schedule a catch-up for already-connected peers whose
   * stored protocols already name this network's block-transfer protocol — a peer that does
   * not speak it (a bare circuit relay, a bootstrap node) is never scheduled at all. Also
   * subscribes to `peer:disconnect`, so a peer caught up before it went away is run again on
   * its return, and to this network's own store
   * ({@link PeerJoinBackfillDeps.subscribeStorageChanges}), so a revision committed while a peer
   * stays connected and caught up is re-offered to it. See {@link speaksBlockTransfer},
   * {@link noteCommitted} and the module comment.
   */
  start(): void {
    if (this.started || this.stopped || !this.config.enabled) return;
    this.started = true;
    this.deps.libp2p.addEventListener('peer:identify', this.onPeerIdentify);
    this.deps.libp2p.addEventListener('peer:disconnect', this.onPeerDisconnect);
    this.unsubscribeStorage = this.deps.subscribeStorageChanges?.(this.onStorageChange);
    // A runtime rebuilt over live connections (resumeStrand) never sees their peer:identify —
    // it already fired before this instance existed, but its result is persisted in the peer
    // store — so walk what is already connected once.
    void this.scheduleConnectedPeers().then((scheduled) => {
      log('[%s] started (%d peer(s) already connected)', this.deps.label, scheduled);
    });
  }

  /** Unsubscribe, clear timers; in-flight runs observe the stopped flag and bail. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.started) {
      this.deps.libp2p.removeEventListener('peer:identify', this.onPeerIdentify);
      this.deps.libp2p.removeEventListener('peer:disconnect', this.onPeerDisconnect);
    }
    this.unsubscribeStorage?.();
    this.unsubscribeStorage = undefined;
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.rearmAfterFlight.clear();
    this.retryAfter.clear();
    log('[%s] stopped', this.deps.label);
  }

  /**
   * A peer's last connection closed: it is no longer caught up, so its next `peer:identify`
   * re-runs. Only `done` is cleared. The memo stays (it keeps the re-run to what moved),
   * `contacted` stays (a link flapping inside one settle window costs one run), and the
   * backoff state stays (clearing it re-dials an unreachable peer on every reconnect; see the
   * module comment's retry paragraph).
   *
   * When the returning peer wrote while away with a cohort that named this node, its own
   * re-run pushes those blocks here and reports them through `reportBlockHeld`, so its
   * under-replication drain does not push them again. Revisit if a measurement shows reconnect
   * re-runs dominating push traffic.
   */
  private forgetCaughtUp(key: string): void {
    this.done.delete(key);
    if (this.inFlight.has(key)) {
      this.disconnectedInFlight.add(key);
    }
  }

  /**
   * (Re-)schedule a debounced catch-up for every currently-connected peer whose protocols, as
   * already stored in the libp2p peer store, name this network's block-transfer protocol. A
   * peer not yet in the peer store — its identify has not finished — is left to the
   * `peer:identify` handler rather than dialed blind; one whose stored protocols are known
   * and lack ours is skipped outright. Idempotent and cheap otherwise (caught-up peers are
   * skipped before any timer is set, and a peer whose run is in flight is deferred to the end
   * of that run rather than dropped). Driven by {@link start}, and — on a gated network — by
   * the embedder whenever the membership verdict can have changed — a control-network
   * membership commit, or a closed strand placing an admission grant — so a peer whose first
   * pass was denied (connected before it was authorized: the production join order on both
   * networks) is retried without waiting for a reconnect. Returns how many distinct peers were
   * considered (for the start() log) — a peer holding several connections is one peer, and is
   * scheduled once.
   */
  async scheduleConnectedPeers(): Promise<number> {
    if (this.stopped) return 0;
    const peers = new Map<string, PeerId>();
    for (const connection of this.deps.libp2p.getConnections()) {
      peers.set(connection.remotePeer.toString(), connection.remotePeer);
    }
    await Promise.all([...peers.values()].map((peerId) => this.scheduleIfKnownToSpeak(peerId)));
    return peers.size;
  }

  /** Schedules `peerId` only if the peer store already knows it speaks this network's protocol. */
  private async scheduleIfKnownToSpeak(peerId: PeerId): Promise<void> {
    let protocols: string[];
    try {
      ({ protocols } = await this.deps.libp2p.peerStore.get(peerId));
    } catch (error) {
      // NotFoundError: identify has not finished. Leave it to the `peer:identify` handler
      // rather than dialing blind. Anything else is unexpected — log it and skip the peer.
      if ((error as Error).name !== 'NotFoundError') {
        log('[%s] peer store read for %s failed — not scheduling: %o', this.deps.label, peerId.toString(), error);
      }
      return;
    }
    if (speaksBlockTransfer(protocols, this.deps.protocolPrefix)) {
      this.schedulePeer(peerId);
    }
  }

  /**
   * The one entry point both triggers use: one run per peer per settle window, except that a peer
   * never run for is run at once (on a zero-delay timer, so a burst of identify events in one
   * turn still collapses, and no work happens inside the libp2p or storage event dispatch). The
   * run's KIND is decided when the timer fires ({@link runFor}), not here.
   *
   * Re-setting an ARMED timer is the right settle behaviour only for a burst that should collapse
   * to one run at its end, which is what connection churn is. Two schedules must leave an armed
   * timer alone instead, or delivery is postponed for as long as they keep arriving: the
   * commit-driven trigger (`keepPendingTimer`), and anything scheduling over a pending `delta` run
   * — a delta's owed set only grows, so the run that eventually fires carries everything added
   * while its timer ran down.
   */
  private schedulePeer(peerId: PeerId, opts: { keepPendingTimer?: boolean } = {}): void {
    const key = peerId.toString();
    const kind = this.runFor(key);
    if (this.stopped || kind === 'none') return;
    if (this.inFlight.has(key)) {
      // Defer rather than drop: the running pass may already be past its gate check (or
      // past the block this schedule was meant to carry), so replay it when that pass ends.
      this.rearmAfterFlight.add(key);
      return;
    }
    // A peer whose last run failed is already re-armed on a backoff timer that will run it, so
    // DROP this schedule instead of shortening the wait — otherwise a peer that cannot be
    // reached is re-dialled on every peer:identify forever (see the module comment's retry
    // paragraph). A denied run never gets here: it does not set a backoff.
    const retryAt = this.retryAfter.get(key);
    if (retryAt !== undefined && Date.now() < retryAt) return;
    const existing = this.timers.get(key);
    if (existing) {
      if (opts.keepPendingTimer || kind === 'delta') return;
      clearTimeout(existing);
    }
    const delayMs = this.contacted.has(key) ? this.config.debounceMs : 0;
    this.timers.set(key, setTimeout(() => {
      this.timers.delete(key);
      void this.catchUpPeer(peerId);
    }, delayMs));
  }

  /**
   * Run one peer's catch-up now, bypassing the debounce. Never rejects. Returns an
   * all-zero result without pushing when the peer is already caught up, already being
   * caught up, or this backfill is stopped.
   */
  async catchUpPeer(peerId: PeerId): Promise<PeerJoinBackfillResult> {
    const key = peerId.toString();
    const kind = this.runFor(key);
    if (this.stopped || kind === 'none' || this.inFlight.has(key)) {
      return emptyResult();
    }
    return await this.trackRun(peerId, kind);
  }

  /**
   * Run one peer's catch-up now and wait for it, even when the peer is memoized as caught up:
   * wait out a run already in flight for it, then run again. The run still skips every block the
   * peer is known to hold (it accepted or refused that revision, or signed it), so for a peer that
   * holds the whole store it pushes nothing and returns `alreadyHeld` equal to the store size.
   * Never rejects.
   *
   * For a caller that must know the peer holds this store before it proceeds, where
   * {@link catchUpPeer}'s empty answer would hide a run that was denied (a `peer:identify`
   * run can pass the gate a moment before the caller authorized the peer) or commits made
   * since the peer was caught up.
   */
  async forceCatchUpPeer(peerId: PeerId): Promise<PeerJoinBackfillResult> {
    const key = peerId.toString();
    for (let pending = this.inFlight.get(key); pending; pending = this.inFlight.get(key)) {
      await pending;
    }
    if (this.stopped) {
      return { ...emptyResult(), failed: true };
    }
    return await this.trackRun(peerId, 'whole');
  }

  /**
   * Register one run in {@link inFlight} before its first await, so no second run for the
   * peer can start beside it, and replay a schedule that arrived while it ran.
   */
  private async trackRun(peerId: PeerId, kind: RunKind): Promise<PeerJoinBackfillResult> {
    const key = peerId.toString();
    this.contacted.set(key, peerId);
    const run = this.settleRun(peerId, kind);
    this.inFlight.set(key, run);
    try {
      const result = await run;
      if (kind === 'whole') this.reportWholeRun(key, result);
      return result;
    } finally {
      this.inFlight.delete(key);
      this.disconnectedInFlight.delete(key);
      // Replay a schedule that arrived mid-run. `schedulePeer` re-checks `done`, so a run
      // that finished clean re-arms nothing; a denied or failed one gets its retry.
      if (this.rearmAfterFlight.delete(key)) {
        this.schedulePeer(peerId);
      }
    }
  }

  /** Tell {@link PeerJoinBackfillDeps.onWholeRun}, isolated so that a run never rejects. */
  private reportWholeRun(key: string, result: PeerJoinBackfillResult): void {
    try {
      this.deps.onWholeRun?.(key, result);
    } catch (error) {
      log('[%s] the listener for the run to peer=%s threw: %o', this.deps.label, key, error);
    }
  }

  /** One run and what follows from its outcome: the memo, or a backoff re-arm. Never rejects. */
  private async settleRun(peerId: PeerId, kind: RunKind): Promise<PeerJoinBackfillResult> {
    const key = peerId.toString();
    // Snapshot the owed set before the first await — a `delta` run's whole id source, and for
    // either kind the set a clean run is allowed to clear. A commit landing DURING the run stays
    // owed, because the offer may already have passed that block at its older revision.
    const worked = new Set(this.owed.get(key) ?? []);
    try {
      const { result, clean, pushFailed } = await this.runCatchUp(peerId, kind, worked);
      // NOTE: a run that hit `maxBlocks` is still "clean" and still marks the peer caught up,
      // so no `peer:identify` run reaches the tail past the ceiling. Loud in the log below
      // (capped > 0). Blocks the peer is known to hold are not offered and do not count toward
      // the ceiling, so a forced run resumes past the prefix already sent. The same tradeoff
      // reaches `clearOwed`: a capped run drops the owed ids it never reached, so those
      // revisions wait for the peer's next reconnect rather than a delta run of their own. If a
      // store can realistically exceed maxBlocks, leave a capped run out of `done` AND out of
      // `clearOwed` so each identify run sends the next `maxBlocks`.
      if (clean && !this.stopped) {
        this.clearOwed(key, worked);
        // A disconnect mid-run cleared `done` already; re-adding it would drop the reconnect.
        // Not judged by `isConnected`: hand-driven runs target peers with no connection.
        if (!this.disconnectedInFlight.has(key)) {
          this.done.add(key);
        }
        this.failures.delete(key);
        this.retryAfter.delete(key);
        this.warned.delete(key);
      } else if (pushFailed && !this.stopped && this.started && this.isConnected(peerId)) {
        // `pushFailed`, not `!clean`: a denial and an inert store are verdicts a retry cannot
        // change, and re-arming on them would retry forever. See the module comment.
        //
        // Gated on `started` too: the re-arm exists to REPLACE a peer:identify-driven retry,
        // so a caller driving `catchUpPeer` by hand against a backfill that was never started
        // owns its own retry policy and must not be left holding a background timer.
        this.scheduleRetryWithBackoff(peerId);
      }
      log('[%s] catch-up peer=%s kind=%s offered=%d alreadyHeld=%d refusedEarlier=%d accepted=%d rejected=%d uncommitted=%d unmaterialized=%d capped=%d oversized=%d denied=%s done=%s',
        this.deps.label, key, kind, result.offered, result.alreadyHeld, result.refusedEarlier, result.accepted, result.rejected.length,
        result.uncommitted, result.unmaterialized, result.capped, result.oversized.length, result.denied, clean);
      return result;
    } catch (error) {
      // runCatchUp already contains a per-chunk catch; this guards the enumeration and
      // metadata reads too — a backfill fault must never surface through a libp2p event.
      log('[%s] catch-up peer=%s failed: %o', this.deps.label, key, error);
      return { ...emptyResult(), failed: true };
    }
  }

  /** Whether this network's libp2p node still holds a connection to that peer. */
  private isConnected(peerId: PeerId): boolean {
    return this.deps.libp2p.getConnections(peerId).length > 0;
  }

  /**
   * Re-arm one peer's catch-up after a run whose push failed, on a wait that doubles
   * per consecutive failure up to `maxRetryBackoffMs`. Sets {@link retryAfter} alongside the
   * timer, which is what makes `peer:identify` churn inside the wait free.
   */
  private scheduleRetryWithBackoff(peerId: PeerId): void {
    const key = peerId.toString();
    const failures = (this.failures.get(key) ?? 0) + 1;
    this.failures.set(key, failures);
    const delayMs = Math.min(
      this.config.retryBackoffMs * 2 ** (failures - 1),
      this.config.maxRetryBackoffMs
    );
    this.retryAfter.set(key, Date.now() + delayMs);
    const existing = this.timers.get(key);
    if (existing) clearTimeout(existing);
    this.timers.set(key, setTimeout(() => {
      this.timers.delete(key);
      this.retryAfter.delete(key);
      void this.catchUpPeer(peerId);
    }, delayMs));
    log('[%s] catch-up peer=%s failed %d time(s) in a row; retrying in %dms',
      this.deps.label, key, failures, delayMs);
    this.warnPersistentFailure(key, failures);
  }

  /**
   * Say ONCE per peer, outside the DEBUG log, that its catch-up is not landing. Without this a
   * machine on a link too slow for a relayed dial produces no statement that anything is wrong:
   * the peer never appears to hold the blocks, and the only trace is a DEBUG line naming a dial
   * timeout. Reset when a run finally lands cleanly, so a peer that recovers can report again.
   */
  private warnPersistentFailure(key: string, failures: number): void {
    if (failures < PEER_JOIN_BACKFILL_WARN_AFTER_FAILURES || this.warned.has(key)) return;
    this.warned.add(key);
    console.warn(
      `[cadre:${this.deps.label}] peer-join block catch-up to peer ${key} has failed ${failures} times in a row `
      + `(dial budget ${this.config.dialTimeoutMs}ms, response budget from `
      + `${this.config.responseTimeoutMs(0)}ms plus the pushed chunk's own bytes). `
      + 'That peer may not be holding blocks committed before it joined. If it is reachable only through a relay, '
      + 'these budgets and libp2p\'s own connection limits are derived from network.linkRoundTripMs (see link-budget.ts); '
      + 'a link slower than that declaration, or a peer that declared a faster one, cannot open a relayed connection at all.'
    );
  }

  /** This peer's memo, created empty on first use. */
  private memoFor(key: string): PeerMemo {
    return getOrCreate(this.memos, key, () => ({ accepted: new Map(), rejected: new Map() }));
  }

  /**
   * Tell the node which blocks of one push reply the peer accepted, at the revision pushed.
   * Best-effort: a failed report is logged and costs only the drain's duplicate push.
   */
  private async reportAccepted(key: string, revs: Readonly<Record<string, { rev: number }>>, ids: readonly string[], missing: ReadonlySet<string>): Promise<void> {
    const report = this.deps.reportBlockHeld;
    if (!report) return;
    for (const id of ids) {
      if (missing.has(id)) continue;
      try {
        await report(id, revs[id]!.rev, key);
      } catch (error) {
        log('[%s] reportBlockHeld for peer=%s block=%s failed: %s', this.deps.label, key, id, (error as Error).message);
      }
    }
  }

  /**
   * The actual copy. `clean` = the gate admitted the peer, the store is listable and no push
   * threw (a block the receiver refused is remembered per block instead, see {@link PeerMemo}).
   * `pushFailed` = at least one push THREW, which is the only non-clean outcome a retry can
   * change; the others are verdicts (denied, inert store).
   */
  private async runCatchUp(peerId: PeerId, kind: RunKind, owed: ReadonlySet<BlockId>): Promise<{ result: PeerJoinBackfillResult; clean: boolean; pushFailed: boolean }> {
    const result = emptyResult();
    const key = peerId.toString();

    // The membership gate, judged at push time (never at schedule time — authorization can
    // change during the debounce window in either direction). Fails CLOSED on a throw: a
    // gate that cannot answer must not leak the store. A denied run is not clean, so the
    // peer is retried later rather than memoized as caught up.
    if (this.deps.authorizePeer) {
      let authorized = false;
      try {
        authorized = await this.deps.authorizePeer(peerId.toString());
      } catch (error) {
        log('[%s] authorizePeer(%s) threw — treating as denied: %o', this.deps.label, peerId.toString(), error);
      }
      if (!authorized) {
        result.denied = true;
        return { result, clean: false, pushFailed: false };
      }
    }

    const blockIds = this.blockIdsFor(kind, owed);
    if (!blockIds) {
      result.failed = true;
      return { result, clean: false, pushFailed: false };
    }

    const client = this.createPushClient(peerId);
    const memo = this.memoFor(key);
    let chunk = emptyChunk();
    let chunkFailed = false;
    let anyChunkDelivered = false;
    /**
     * A peer that has answered no push at all, and failed one, is not reachable on this
     * protocol — abandon rather than spend a dial timeout per remaining chunk. Once ONE
     * push has been answered the peer demonstrably speaks it, so a later failure is a
     * transient blip and the rest of the store is still worth pushing.
     */
    const peerUnreachable = (): boolean => chunkFailed && !anyChunkDelivered;

    const flush = async (): Promise<void> => {
      const { blocks, meta, proofs, bytes } = chunk;
      const ids = Object.keys(blocks);
      if (ids.length === 0) return;
      chunk = emptyChunk();
      // The deadline is this chunk's own, derived from its bytes — a push's transfer time is
      // bandwidth, and one deadline for every chunk size is either too tight for a full chunk
      // or too slack for a small one. See `link-budget.ts` for the measurement behind it.
      const responseTimeoutMs = this.config.responseTimeoutMs(bytes);
      const startedAt = Date.now();
      try {
        // ONE certification value rather than two arguments, so a caller cannot pair a proof
        // for one revision with meta for another — both were written from the same `latest`.
        const response = await client.pushBlocks(blocks, 'replication',
          { blockMeta: meta, blockProofs: proofs }, {
          dialTimeoutMs: this.config.dialTimeoutMs,
          responseTimeoutMs
        });
        anyChunkDelivered = true;
        // Per-chunk cost, which is what `PUSH_TRANSFER_MS_PER_KIB` is measured from: a future
        // re-measurement needs the bytes, the block count and the elapsed time together.
        log('[%s] push to peer=%s delivered %d block(s), %d byte(s) in %dms (budget %dms)',
          this.deps.label, key, ids.length, bytes, Date.now() - startedAt, responseTimeoutMs);
        const missing = new Set(response.missing);
        recordReply(memo, meta, ids, missing);
        await this.reportAccepted(key, meta, ids, missing);
        for (const id of ids) {
          if (missing.has(id)) {
            result.rejected.push(id);
          } else {
            result.accepted += 1;
          }
        }
        if (response.missing.length > 0) {
          log('[%s] peer=%s rejected %d block(s), not offered to it again at these revisions: %o',
            this.deps.label, key, response.missing.length, response.missing);
        }
      } catch (error) {
        chunkFailed = true;
        log('[%s] push to peer=%s failed for %d block(s), %d byte(s) after %dms (budget %dms): %s',
          this.deps.label, key, ids.length, bytes, Date.now() - startedAt, responseTimeoutMs, (error as Error).message);
      }
    };

    for await (const blockId of blockIds) {
      if (this.stopped) break;
      if (result.offered >= this.config.maxBlocks) {
        // Past the ceiling: count what is left (id enumeration only — no more reads or
        // pushes) so the cap is loud in the end-of-run log rather than silent.
        result.capped += 1;
        continue;
      }

      const offer = await this.readOffer(blockId, key, memo, result);
      if (!offer) continue;

      // Flush before adding when this block would overflow either budget. A single block
      // larger than maxChunkBytes still ships — alone, in its own chunk.
      const inChunk = Object.keys(chunk.blocks).length;
      if (inChunk > 0
        && (inChunk + 1 > this.config.maxChunkBlocks || chunk.bytes + offer.bytes > this.config.maxChunkBytes)) {
        await flush();
        if (this.stopped || peerUnreachable()) break;
      }
      chunk.blocks[blockId] = offer.block;
      chunk.meta[blockId] = { rev: offer.latest.rev, actionId: offer.latest.actionId };
      if (offer.proof) {
        chunk.proofs[blockId] = offer.proof;
      }
      chunk.bytes += offer.bytes;
      result.offered += 1;
    }

    if (!this.stopped && !peerUnreachable()) {
      await flush();
    }

    if (result.capped > 0) {
      log('[%s] peer=%s catch-up CAPPED at %d blocks; %d block id(s) not attempted',
        this.deps.label, key, this.config.maxBlocks, result.capped);
    }

    result.failed = chunkFailed || this.stopped;
    return { result, clean: !chunkFailed, pushFailed: chunkFailed };
  }

  /**
   * The ids one run offers: the whole local store, or exactly the blocks this node committed since
   * the peer's last clean run. `undefined` — the inert-store verdict a retry cannot change — only
   * for a whole run over storage that implements no `listBlockIds`; a delta run names its own ids
   * and must not be refused by a store that cannot enumerate.
   */
  private blockIdsFor(kind: RunKind, owed: ReadonlySet<BlockId>): AsyncIterable<BlockId> | Iterable<BlockId> | undefined {
    if (kind === 'delta') return owed;
    const { storage } = this.deps;
    if (!storage.listBlockIds) {
      if (!this.loggedNoListBlockIds) {
        this.loggedNoListBlockIds = true;
        log('[%s] raw storage does not implement listBlockIds(); whole-store catch-up is inert', this.deps.label);
      }
      return undefined;
    }
    return storage.listBlockIds();
  }

  /**
   * Read one block for the push to `key`, or count why it is skipped in `result` and return
   * nothing: not committed, already held by the peer (memo or its own commit signature), not
   * materialized, or over the per-block size limit. The proof is read for EXACTLY the revision the
   * meta will name, from the same `latest`; absent is normal (nothing retained a proof for that
   * revision), and the block still ships with its meta for the receiver to decide.
   */
  private async readOffer(
    blockId: string,
    key: string,
    memo: PeerMemo,
    result: PeerJoinBackfillResult
  ): Promise<{ latest: ActionRev; block: IBlock; bytes: number; proof: BlockCommitProof | undefined } | undefined> {
    const { storage } = this.deps;
    const latest = (await storage.getMetadata(blockId))?.latest;
    if (!latest) {
      result.uncommitted += 1;
      return undefined;
    }
    const verdict = memoVerdict(memo, blockId, latest.rev);
    if (verdict) {
      result.alreadyHeld += 1;
      result.refusedEarlier += verdict === 'refused' ? 1 : 0;
      return undefined;
    }
    const proof = await storage.getBlockProof(blockId, latest.rev);
    if (signedBy(proof, key)) {
      result.alreadyHeld += 1;
      return undefined;
    }
    // NOTE: a block whose latest revision is a DELETE materializes to nothing (a
    // tombstone), so it is skipped here — a peer that joins after such a delete never
    // receives the tombstone from this path and relies on read repair for it. Fine
    // while nothing deletes whole blocks pre-join; if the whole-store coverage gate in
    // strand-membership-closed-strand-e2e ever reports a tombstone residue, teach this
    // to push the promoted delete transform instead of skipping.
    const block = await storage.getMaterializedBlock(blockId, latest.actionId);
    if (!block) {
      result.unmaterialized += 1;
      log('[%s] block=%s has latest rev %d but no materialized content; skipped', this.deps.label, blockId, latest.rev);
      return undefined;
    }
    // A writer refuses a block over MAX_BLOCK_BYTES, and Optimystic sizes the push frame to carry
    // one block at that limit with its meta and proof. A block past the limit grew some other way
    // and may not fit the frame, and a push that does not fit fails on every run.
    const bytes = jsonEncodedBytes(block);
    if (bytes > MAX_BLOCK_BYTES) {
      result.oversized.push(blockId);
      log('[%s] block=%s encodes to %d bytes, over the %d-byte per-block limit; skipped',
        this.deps.label, blockId, bytes, MAX_BLOCK_BYTES);
      return undefined;
    }
    return { latest, block, bytes, proof };
  }
}
