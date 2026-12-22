import { describe, it, expect, vi } from 'vitest';
import type { Libp2p, PeerId } from '@libp2p/interface';
import { jsonEncodedBytes, MAX_BLOCK_BYTES, type ActionRev, type CollectionChangeEvent, type CollectionChangeListener, type IBlock, type IPeerNetwork } from '@optimystic/db-core';
import { buildBlockTransferProtocol, type BlockCommitProof, type IRawStorage } from '@optimystic/db-p2p';
import {
  catchUpShortfall,
  PeerJoinBackfill,
  type PeerJoinBackfillDeps,
  type PeerJoinBackfillConfig,
  type PeerJoinBackfillPushClient
} from '../src/peer-join-backfill.js';
import { peerJoinPushBudget } from '../src/link-budget.js';

/**
 * Unit coverage for the peer-join block catch-up (shared by strand and control
 * networks). Everything here drives `catchUpPeer` (or the peer:identify-driven
 * scheduling path) against a FAKE raw store and a captured push client — no libp2p
 * node is dialled. The physical two-node evidence lives in the integration suite
 * (`strand-membership-closed-strand-e2e.integration.ts` for strands,
 * `control-offline-read-after-restart.integration.ts` for the control network).
 */

// ── Fakes ────────────────────────────────────────────────────────────────────

/** One fake block: its committed tip (absent = pending-only) and its content (absent = unmaterialized). */
interface FakeBlock {
  latest?: ActionRev;
  block?: IBlock;
  /**
   * The cohort commit proof retained for `latest.rev`, if any. Absent is the ordinary case and
   * the one most of these cases use: a block whose proof was never retained still ships, carrying
   * only its meta, and the receiver decides what to do with it.
   */
  proof?: BlockCommitProof;
}

/** A block whose JSON encoding is padded to a controllable size. */
function makeBlock(id: string, fill = ''): IBlock {
  return { header: { id, type: 'test', collectionId: 'col' }, fill } as unknown as IBlock;
}

/** A committed, materialized fake block at rev 1 (the common case). */
function committed(id: string, rev = 1, fill = ''): FakeBlock {
  return { latest: { rev, actionId: `a-${id}-${rev}` }, block: makeBlock(id, fill) };
}

/**
 * A stand-in retained proof. The backfill only relays the artifact it read — it never verifies
 * one — so these cases pin identity through the wire, not proof validity. Its commit round names
 * `signers` as approving, which is all the backfill reads from a proof.
 */
function fakeProof(marker: string, signers: string[] = []): BlockCommitProof {
  const commits = Object.fromEntries(signers.map((id) => [id, { type: 'approve', signature: `sig-${id}` }]));
  return { marker, commits } as unknown as BlockCommitProof;
}

/**
 * The minimal IRawStorage the backfill reads: listBlockIds + getMetadata +
 * getMaterializedBlock over a literal map. Every write-side method throws — the
 * catch-up must never write to its own store.
 */
function makeStorage(blocks: Record<string, FakeBlock>, opts: { listBlockIds?: boolean } = {}): IRawStorage {
  const refuse = (name: string) => async () => { throw new Error(`backfill must not call ${name}`); };
  const storage: IRawStorage = {
    getMetadata: async (blockId) => {
      const entry = blocks[blockId];
      if (!entry) return undefined;
      return { ranges: [], ...(entry.latest ? { latest: entry.latest } : {}) };
    },
    getMaterializedBlock: async (blockId, actionId) => {
      const entry = blocks[blockId];
      return entry?.latest?.actionId === actionId ? entry.block : undefined;
    },
    saveMetadata: refuse('saveMetadata'),
    getRevision: refuse('getRevision'),
    saveRevision: refuse('saveRevision'),
    listRevisions: () => { throw new Error('backfill must not call listRevisions'); },
    getPendingTransaction: refuse('getPendingTransaction'),
    savePendingTransaction: refuse('savePendingTransaction'),
    deletePendingTransaction: refuse('deletePendingTransaction'),
    listPendingTransactions: () => { throw new Error('backfill must not call listPendingTransactions'); },
    getTransaction: refuse('getTransaction'),
    saveTransaction: refuse('saveTransaction'),
    // Backfill READS proofs — a push that carries none is refused by a receiver running the
    // default `requirePushCertificate: true`, so reading them is the point, not a leak. It must
    // never WRITE one, so that half still refuses.
    getBlockProof: async (blockId, rev) => {
      const entry = blocks[blockId];
      return entry?.latest?.rev === rev ? entry.proof : undefined;
    },
    saveBlockProof: refuse('saveBlockProof'),
    // Backfill reads proofs through `getBlockProof` only; these raw halves of it stay unused.
    getProofEntry: refuse('getProofEntry'),
    saveProofEntry: refuse('saveProofEntry'),
    getCommitProof: refuse('getCommitProof'),
    saveCommitProof: refuse('saveCommitProof'),
    saveMaterializedBlock: refuse('saveMaterializedBlock'),
    promotePendingTransaction: refuse('promotePendingTransaction'),
    deleteBlock: refuse('deleteBlock'),
    // Nothing to make durable: the store is a read-only literal map.
    flush: async () => {},
    whenDurable: async () => {},
    durability: 'none'
  };
  if (opts.listBlockIds !== false) {
    storage.listBlockIds = async function* () {
      yield* Object.keys(blocks);
    };
  }
  return storage;
}

/** The prefix `makeBackfill` and most direct constructions below use. */
const DEFAULT_TEST_PROTOCOL_PREFIX = '/optimystic/strand-strand-test';

/**
 * A fake libp2p surface: event registry, a controllable connection list, and a peer store.
 * `PeerJoinBackfill` schedules a peer on `peer:identify` (or, for one already connected when
 * it starts, by reading protocols back from the peer store), so both are fakes here rather
 * than just `connection:open` — a peer connected but not yet identified must behave
 * differently from one identified without the block-transfer protocol.
 */
function makeLibp2p(
  connections: Array<{ remotePeer: PeerId; protocols?: string[] }> = [],
  opts: { protocolPrefix?: string } = {}
) {
  const speaksProtocol = buildBlockTransferProtocol(opts.protocolPrefix ?? DEFAULT_TEST_PROTOCOL_PREFIX);
  const handlers = new Map<string, Set<(evt: unknown) => void>>();
  const open = connections.map((c) => ({ remotePeer: c.remotePeer }));
  // A peer passed in `connections` is one whose identify already completed before this fake
  // existed — mirroring resumeStrand over live connections — so it starts out KNOWN to the
  // peer store, speaking the protocol by default unless the test says otherwise.
  const protocolsByPeer = new Map<string, string[]>(
    connections.map((c) => [c.remotePeer.toString(), c.protocols ?? [speaksProtocol]])
  );
  const holds = (remotePeer: PeerId) => open.some((c) => c.remotePeer.toString() === remotePeer.toString());
  return {
    node: {
      addEventListener: (type: string, handler: (evt: unknown) => void) => {
        const set = handlers.get(type) ?? new Set();
        set.add(handler);
        handlers.set(type, set);
      },
      removeEventListener: (type: string, handler: (evt: unknown) => void) => {
        handlers.get(type)?.delete(handler);
      },
      // Narrows to one peer when asked about one, as libp2p's own does — the catch-up asks
      // before re-arming a failed run, so a fake that ignored the argument would answer
      // "connected" for every peer that ever connected.
      getConnections: (peerId?: PeerId) =>
        peerId ? open.filter((c) => c.remotePeer.toString() === peerId.toString()) : open,
      peerStore: {
        // Mirrors @libp2p/peer-store: an unidentified peer id THROWS rather than resolving
        // undefined — that is what lets `scheduleConnectedPeers()` tell "identify hasn't
        // finished yet" apart from "identified with no matching protocol".
        get: async (peerId: PeerId) => {
          const protocols = protocolsByPeer.get(peerId.toString());
          if (protocols === undefined) {
            throw Object.assign(new Error('Not found'), { name: 'NotFoundError' });
          }
          return { protocols };
        }
      }
    } as unknown as Libp2p,
    /**
     * Simulates a connection opening and its identify completing — the sequence
     * `PeerJoinBackfill` actually schedules on. `protocols` defaults to this network's own
     * block-transfer protocol (an ordinary speaking peer); pass `[]` for a relay or bootstrap
     * node whose identify never names it.
     */
    dispatchConnectionOpen(remotePeer: PeerId, protocols: string[] = [speaksProtocol]) {
      // Record the connection before the event: a peer that just opened one IS connected, and
      // anything consulting getConnections() has to agree with the event it was handed.
      if (!holds(remotePeer)) open.push({ remotePeer });
      protocolsByPeer.set(remotePeer.toString(), protocols);
      for (const handler of handlers.get('peer:identify') ?? []) {
        handler({ detail: { peerId: remotePeer, protocols } });
      }
    },
    /** Drop a peer's connection without an event — this module has no `connection:close` path. */
    dropConnection(remotePeer: PeerId) {
      const at = open.findIndex((c) => c.remotePeer.toString() === remotePeer.toString());
      if (at >= 0) open.splice(at, 1);
    },
    /** Close a peer's last connection and fire libp2p's `peer:disconnect` (its detail is the PeerId). */
    dispatchDisconnect(remotePeer: PeerId) {
      const at = open.findIndex((c) => c.remotePeer.toString() === remotePeer.toString());
      if (at >= 0) open.splice(at, 1);
      for (const handler of handlers.get('peer:disconnect') ?? []) {
        handler({ detail: remotePeer });
      }
    },
    listenerCount(type: string) {
      return handlers.get(type)?.size ?? 0;
    }
  };
}

function peer(id: string): PeerId {
  return { toString: () => id } as unknown as PeerId;
}

/**
 * A fake of Optimystic's storage-wide change feed — the catch-up's second trigger. The feed fires
 * for every block that LANDS in a node's store, and only a COMMIT carries the committing
 * collection's chain tail, so the two emitters here differ in exactly the one field the module
 * discriminates on.
 */
function makeChangeFeed() {
  const listeners = new Set<CollectionChangeListener>();
  const emit = (event: CollectionChangeEvent) => {
    for (const listener of [...listeners]) listener(event);
  };
  return {
    subscribe: (listener: CollectionChangeListener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    /** A commit this node made: `tailId` names the collection's chain tail. */
    commit(blockIds: string[], rev: number) {
      emit({ collectionId: 'col', blockIds, actionId: `a-commit-${rev}`, rev, tailId: blockIds[0] });
    },
    /** A block landing from someone else's push — a replica-persist carries no tail. */
    push(blockIds: string[], rev: number) {
      emit({ collectionId: 'col', blockIds, actionId: `a-push-${rev}`, rev });
    },
    listenerCount: () => listeners.size
  };
}

interface CapturedPush {
  /** The keys of the blocks record, as the receiver reads them: its `missing` names these. */
  ids: string[];
  blocks: Record<string, IBlock>;
  reason: string | undefined;
  meta: { blockMeta?: Record<string, { rev: number; actionId: string }>; blockProofs?: Record<string, unknown> } | undefined;
  options: { dialTimeoutMs?: number; responseTimeoutMs?: number } | undefined;
}

/**
 * A push client that records every call. `respond` shapes each response (default: all
 * accepted); throw from it to simulate a dead peer.
 */
function makePushClient(
  respond: (push: CapturedPush) => { missing: string[] } = () => ({ missing: [] })
) {
  const pushes: CapturedPush[] = [];
  const client: PeerJoinBackfillPushClient = {
    pushBlocks: async (blocks, reason, meta, options) => {
      const push: CapturedPush = { ids: Object.keys(blocks), blocks: { ...blocks }, reason, meta, options };
      pushes.push(push);
      const { missing } = respond(push);
      return { accepted: push.ids.filter((id) => !missing.includes(id)), missing };
    }
  };
  return { pushes, client };
}

function makeBackfill(
  blocks: Record<string, FakeBlock>,
  config?: PeerJoinBackfillConfig,
  overrides: Partial<PeerJoinBackfillDeps> & { respond?: (push: CapturedPush) => { missing: string[] } } = {}
) {
  const { respond, ...depOverrides } = overrides;
  const { pushes, client } = makePushClient(respond);
  const fake = makeLibp2p();
  const deps: PeerJoinBackfillDeps = {
    label: 'strand-test',
    libp2p: fake.node,
    peerNetwork: {} as IPeerNetwork,
    storage: makeStorage(blocks),
    protocolPrefix: '/optimystic/strand-strand-test',
    createPushClient: () => client,
    ...depOverrides
  };
  return { backfill: new PeerJoinBackfill(deps, config), pushes, fake };
}

/** Poll until `condition` holds (short real-timer waits for the debounced paths). */
async function until(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition never held');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('PeerJoinBackfill', () => {
  it('copies every committed+materialized block, with blockMeta carrying the source (rev, actionId)', async () => {
    const blocks: Record<string, FakeBlock> = { b1: committed('b1', 1), b2: committed('b2', 7), b3: committed('b3', 2) };
    const { backfill, pushes } = makeBackfill(blocks);

    const result = await backfill.catchUpPeer(peer('p1'));

    expect(result.offered).toBe(3);
    expect(result.accepted).toBe(3);
    expect(result.rejected).toEqual([]);
    expect(result.uncommitted).toBe(0);
    expect(result.unmaterialized).toBe(0);
    expect(result.capped).toBe(0);

    // The pushed record is keyed by block id: a push that reached the receiver keyed by array
    // index had every block reported missing (gotchoices/sereus#52).
    const allIds = pushes.flatMap((p) => p.ids).sort();
    expect(allIds).toEqual(['b1', 'b2', 'b3']);
    for (const push of pushes) {
      expect(push.reason).toBe('replication');
      // Both deadlines are DERIVED from the declared link round trip (`link-budget.ts`), not
      // typed here — a fixed 3000 ms dial could never open a relayed connection at all — and
      // the response half from THIS chunk's bytes as well.
      const pushedBytes = push.ids.reduce((sum, id) => sum + jsonEncodedBytes(push.blocks[id]!), 0);
      expect(push.options).toEqual({
        dialTimeoutMs: peerJoinPushBudget().dialTimeoutMs,
        responseTimeoutMs: peerJoinPushBudget().responseTimeoutMs(pushedBytes)
      });
      for (const id of push.ids) {
        expect(push.meta?.blockMeta?.[id]).toEqual({ rev: blocks[id]!.latest!.rev, actionId: blocks[id]!.latest!.actionId });
        expect(push.blocks[id]).toEqual(blocks[id]!.block);
      }
    }
  });

  it('attaches the retained commit proof for the revision it pushes, and nothing for a block without one', async () => {
    // A push carrying no proof is refused by a receiver running the default
    // `requirePushCertificate: true`, so "the proof reached the wire" is what makes peer-join
    // catch-up land at all. Pinned here because the failure is silent at the sender: the push
    // succeeds locally and the block simply never appears on the peer.
    const blocks: Record<string, FakeBlock> = {
      withProof: { ...committed('withProof', 3), proof: fakeProof('proof-for-rev-3') },
      bare: committed('bare', 1),
    };
    const { backfill, pushes } = makeBackfill(blocks);

    await backfill.catchUpPeer(peer('p1'));

    const certification = pushes[0]?.meta;
    expect(certification?.blockProofs?.withProof).toBe(blocks.withProof!.proof);
    // Absent, not null or an empty object: a proof is never invented for a block that has none,
    // and its meta still ships so a receiver migrating with the flag off can still land it.
    expect(certification?.blockProofs).not.toHaveProperty('bare');
    expect(certification?.blockMeta?.bare).toBeDefined();
  });

  it('skips a block whose metadata has no latest — counted uncommitted, never pushed', async () => {
    const { backfill, pushes } = makeBackfill({
      pendingOnly: { block: makeBlock('pendingOnly') },
      real: committed('real')
    });

    const result = await backfill.catchUpPeer(peer('p1'));

    expect(result.uncommitted).toBe(1);
    expect(result.offered).toBe(1);
    expect(pushes.flatMap((p) => p.ids)).toEqual(['real']);
  });

  it('skips a block with latest but no materialized content — counted unmaterialized', async () => {
    const { backfill, pushes } = makeBackfill({
      tombstone: { latest: { rev: 3, actionId: 'a-tombstone-3' } },
      real: committed('real')
    });

    const result = await backfill.catchUpPeer(peer('p1'));

    expect(result.unmaterialized).toBe(1);
    expect(result.offered).toBe(1);
    expect(pushes.flatMap((p) => p.ids)).toEqual(['real']);
  });

  it('chunks by block count — no push carries more than maxChunkBlocks', async () => {
    const blocks = Object.fromEntries(
      Array.from({ length: 5 }, (_, i) => [`b${i}`, committed(`b${i}`)])
    );
    const { backfill, pushes } = makeBackfill(blocks, { maxChunkBlocks: 2 });

    const result = await backfill.catchUpPeer(peer('p1'));

    expect(result.offered).toBe(5);
    expect(result.accepted).toBe(5);
    expect(pushes.map((p) => p.ids.length)).toEqual([2, 2, 1]);
  });

  it('chunks by byte budget — a multi-block chunk never exceeds maxChunkBytes', async () => {
    // Each block's JSON is ~120 bytes with this fill; a 300-byte budget fits two.
    const fill = 'x'.repeat(60);
    const blocks = Object.fromEntries(
      Array.from({ length: 4 }, (_, i) => [`b${i}`, committed(`b${i}`, 1, fill)])
    );
    const budget = 300;
    const { backfill, pushes } = makeBackfill(blocks, { maxChunkBytes: budget });

    const result = await backfill.catchUpPeer(peer('p1'));

    expect(result.offered).toBe(4);
    expect(pushes.length).toBeGreaterThan(1);
    for (const push of pushes) {
      const bytes = Object.values(push.blocks).reduce((sum, block) => sum + jsonEncodedBytes(block), 0);
      // A multi-block chunk stays inside the budget; only a single oversized block
      // may exceed it (covered by the ship-alone test below).
      if (push.ids.length > 1) expect(bytes).toBeLessThanOrEqual(budget);
    }
  });

  it('ships a single block larger than maxChunkBytes alone rather than dropping it', async () => {
    const { backfill, pushes } = makeBackfill(
      {
        small: committed('small'),
        huge: committed('huge', 1, 'y'.repeat(500)),
        small2: committed('small2')
      },
      { maxChunkBytes: 100 }
    );

    const result = await backfill.catchUpPeer(peer('p1'));

    expect(result.offered).toBe(3);
    expect(result.accepted).toBe(3);
    const hugePush = pushes.find((p) => p.ids.includes('huge'));
    expect(hugePush?.ids).toEqual(['huge']);
  });

  it('skips a block whose encoded size exceeds MAX_BLOCK_BYTES, naming it', async () => {
    // The fill alone is the limit, so the block's JSON (header and punctuation) is past it.
    const { backfill, pushes } = makeBackfill({
      giant: committed('giant', 1, 'z'.repeat(MAX_BLOCK_BYTES)),
      real: committed('real')
    });

    const result = await backfill.catchUpPeer(peer('p1'));

    expect(result.oversized).toEqual(['giant']);
    expect(result.offered).toBe(1);
    expect(pushes.flatMap((p) => p.ids)).toEqual(['real']);
  });

  it('stops offering at maxBlocks — capped counts the remainder, which is never pushed', async () => {
    const blocks = Object.fromEntries(
      Array.from({ length: 7 }, (_, i) => [`b${i}`, committed(`b${i}`)])
    );
    const { backfill, pushes } = makeBackfill(blocks, { maxBlocks: 3 });

    const result = await backfill.catchUpPeer(peer('p1'));

    expect(result.offered).toBe(3);
    expect(result.capped).toBe(4);
    expect(pushes.flatMap((p) => p.ids).length).toBe(3);
  });

  describe('pushes each block to each peer once', () => {
    it('pushes nothing on a forced run after a clean one: every block is already held', async () => {
      const { backfill, pushes } = makeBackfill({ b1: committed('b1'), b2: committed('b2', 3) });

      const first = await backfill.catchUpPeer(peer('p1'));
      const forced = await backfill.forceCatchUpPeer(peer('p1'));

      expect(forced.offered).toBe(0);
      expect(forced.alreadyHeld).toBe(first.offered);
      expect(pushes.length).toBe(1);
    });

    it('remembers a refused block per revision: not offered again until its local revision moves', async () => {
      // The receiver refuses a revision whose commit proof this node never retained (the default
      // `requirePushCertificate: true`), and that verdict does not change on a retry. Re-pushing it
      // on every identify is what made a join cost the whole store twice (Optimystic#39).
      const blocks: Record<string, FakeBlock> = { b1: committed('b1'), b2: committed('b2', 1) };
      const { backfill, pushes } = makeBackfill(blocks, undefined, {
        respond: (push) => ({ missing: push.ids.filter((id) => id === 'b2' && push.meta?.blockMeta?.[id]?.rev === 1) })
      });

      const first = await backfill.catchUpPeer(peer('p1'));
      expect(first.rejected).toEqual(['b2']);
      // A refusal is a verdict, not a failure: the peer is caught up, so identify churn is dropped.
      expect((await backfill.catchUpPeer(peer('p1'))).offered).toBe(0);
      const forced = await backfill.forceCatchUpPeer(peer('p1'));
      expect(forced.alreadyHeld).toBe(2);
      expect(catchUpShortfall(forced), 'the peer still lacks b2').toBe('blocks-refused');
      expect(pushes.length).toBe(1);

      blocks.b2 = committed('b2', 2);
      const moved = await backfill.forceCatchUpPeer(peer('p1'));
      expect(moved.accepted).toBe(1);
      expect(pushes.map((push) => push.ids)).toEqual([['b1', 'b2'], ['b2']]);
    });

    it('does not push a revision to a peer whose approval its commit proof carries, and does push it to another', async () => {
      // The joiner holding the founder's solo commits must not push them back to the founder; the
      // proof's commit round is the only evidence of who already applied a revision.
      const signedProof = fakeProof('rev-2', ['founder']);
      const { backfill, pushes } = makeBackfill({
        signed: { ...committed('signed', 2), proof: signedProof },
        plain: committed('plain')
      });

      const toSigner = await backfill.catchUpPeer(peer('founder'));
      expect(toSigner.alreadyHeld).toBe(1);
      expect(pushes[0]!.ids).toEqual(['plain']);

      await backfill.catchUpPeer(peer('other'));
      expect(pushes[1]!.ids.sort()).toEqual(['plain', 'signed']);
      expect(pushes[1]!.meta?.blockProofs?.signed).toBe(signedProof);
    });
  });

  it('reports each accepted block to reportBlockHeld at the revision pushed, and no refused one', async () => {
    // Without the report, Optimystic's under-replication drain pushes the peer every block this
    // catch-up just delivered again, one request per block.
    const reports: Array<[string, number, string]> = [];
    const { backfill } = makeBackfill({ b1: committed('b1', 3), b2: committed('b2', 1) }, undefined, {
      respond: (push) => ({ missing: push.ids.filter((id) => id === 'b2') }),
      reportBlockHeld: async (blockId, rev, peerId) => { reports.push([blockId, rev, peerId]); }
    });

    await backfill.catchUpPeer(peer('p1'));
    expect(reports).toEqual([['b1', 3, peer('p1').toString()]]);
  });

  it('keeps going when reportBlockHeld rejects: the push result is unchanged', async () => {
    const { backfill } = makeBackfill({ b1: committed('b1'), b2: committed('b2') }, undefined, {
      reportBlockHeld: async () => { throw new Error('ledger closed'); }
    });

    const result = await backfill.catchUpPeer(peer('p1'));
    expect(result.accepted).toBe(2);
    expect(result.rejected).toEqual([]);
  });

  it('resolves (never rejects) when a push throws, and does not mark the peer done', async () => {
    let calls = 0;
    const { backfill, pushes } = makeBackfill(
      { b1: committed('b1') },
      undefined,
      {
        respond: () => {
          calls += 1;
          if (calls === 1) throw new Error('dial failed');
          return { missing: [] };
        }
      }
    );

    const first = await backfill.catchUpPeer(peer('p1'));
    expect(first.offered).toBe(1);
    expect(first.accepted).toBe(0);
    expect(first.rejected).toEqual([]);

    // Not marked done: the next run pushes again — and this time succeeds.
    const second = await backfill.catchUpPeer(peer('p1'));
    expect(second.accepted).toBe(1);
    expect(pushes.length).toBe(2);

    // NOW it is done: a third run pushes nothing.
    const third = await backfill.catchUpPeer(peer('p1'));
    expect(third.offered).toBe(0);
    expect(pushes.length).toBe(2);
  });

  it('keeps pushing after a mid-run chunk failure once the peer has answered one push, and retries only the blocks not accepted', async () => {
    // A transient blip on a peer that demonstrably speaks the protocol must not abandon
    // the rest of the store — only a peer that has answered NOTHING is treated as dead.
    let calls = 0;
    const { backfill, pushes } = makeBackfill(
      { b1: committed('b1'), b2: committed('b2'), b3: committed('b3') },
      { maxChunkBlocks: 1 },
      {
        respond: () => {
          calls += 1;
          if (calls === 2) throw new Error('stream reset');
          return { missing: [] };
        }
      }
    );

    const result = await backfill.catchUpPeer(peer('p1'));

    expect(pushes.length).toBe(3);
    expect(result.accepted).toBe(2);
    // Not caught up, so the next run retries — resuming with the one block that did not land.
    const retry = await backfill.catchUpPeer(peer('p1'));
    expect(retry.alreadyHeld).toBe(2);
    expect(pushes[3]!.ids).toEqual(['b2']);
  });

  it('abandons the run after the first failed chunk instead of dialing an unreachable peer per chunk', async () => {
    // A peer that does not speak this strand's block-transfer protocol (a bare relay)
    // fails every dial. One chunk per block, so without fail-fast this would be 3 pushes.
    const { backfill, pushes } = makeBackfill(
      { b1: committed('b1'), b2: committed('b2'), b3: committed('b3') },
      { maxChunkBlocks: 1 },
      { respond: () => { throw new Error('protocol not supported'); } }
    );

    const result = await backfill.catchUpPeer(peer('relay'));

    expect(pushes.length).toBe(1);
    expect(result.accepted).toBe(0);

    // Not marked done — the next peer:identify retries the whole store from the start.
    const retry = await backfill.catchUpPeer(peer('relay'));
    expect(pushes.length).toBe(2);
    expect(retry.accepted).toBe(0);
  });

  it('marks the peer done after a clean run — a second peer:identify pushes nothing', async () => {
    const { backfill, pushes, fake } = makeBackfill({ b1: committed('b1') }, { debounceMs: 1 });
    backfill.start();

    fake.dispatchConnectionOpen(peer('p1'));
    await until(() => pushes.length === 1);

    fake.dispatchConnectionOpen(peer('p1'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(pushes.length).toBe(1);

    backfill.stop();
  });

  it('re-runs for a caught-up peer that disconnected and came back, pushing only what moved', async () => {
    const blocks: Record<string, FakeBlock> = { b1: committed('b1', 1), b2: committed('b2', 1) };
    const { backfill, pushes, fake } = makeBackfill(blocks, { debounceMs: 1 });
    backfill.start();

    fake.dispatchConnectionOpen(peer('p1'));
    await until(() => pushes.length === 1);

    fake.dispatchDisconnect(peer('p1'));
    blocks.b1 = committed('b1', 2);
    blocks.b3 = committed('b3', 1);
    fake.dispatchConnectionOpen(peer('p1'));
    await until(() => pushes.length === 2, 500);
    expect(pushes[1]!.ids.sort()).toEqual(['b1', 'b3']);

    backfill.stop();
  });

  it('re-runs on reconnect for a peer that disconnected while its clean run was in flight', async () => {
    // The push is answered just before the connection closes, so the run settles clean after
    // the disconnect; marking the peer caught up then would drop its reconnect.
    const blocks: Record<string, FakeBlock> = { b1: committed('b1', 1) };
    let disconnectMidPush = (): void => {};
    const { backfill, pushes, fake } = makeBackfill(blocks, { debounceMs: 1 }, {
      respond: () => { disconnectMidPush(); return { missing: [] }; }
    });
    disconnectMidPush = () => {
      disconnectMidPush = () => {};
      fake.dispatchDisconnect(peer('p1'));
    };
    backfill.start();

    fake.dispatchConnectionOpen(peer('p1'));
    await until(() => pushes.length === 1);

    blocks.b2 = committed('b2', 1);
    fake.dispatchConnectionOpen(peer('p1'));
    await until(() => pushes.length === 2, 500);
    expect(pushes[1]!.ids).toEqual(['b2']);

    backfill.stop();
  });

  it('re-arms a failed catch-up on a backoff, and drops connection churn inside that wait', async () => {
    // The 2026-09-26 relayed reproduction: one peer re-opened a connection about every 14.5 s
    // for a 200-second run, each event starting a catch-up whose dial could not finish. Churn
    // inside the wait must cost nothing, and the retry must still happen without one.
    const { backfill, pushes, fake } = makeBackfill(
      { b1: committed('b1') },
      { debounceMs: 1, retryBackoffMs: 1000, maxRetryBackoffMs: 1000 },
      { respond: () => { throw new Error('dial timeout') } }
    );
    backfill.start();

    fake.dispatchConnectionOpen(peer('p1'));
    await until(() => pushes.length === 1);

    for (let i = 0; i < 20; i++) {
      fake.dispatchConnectionOpen(peer('p1'));
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(pushes.length).toBe(1);

    // …and the re-arm fires on its own, with no further peer:identify.
    await until(() => pushes.length === 2, 4000);

    backfill.stop();
  });

  it('does not re-arm a peer that is no longer connected', async () => {
    // The trigger is peer:identify, so a peer that went away already has its retry. Re-arming
    // one anyway would leave the node dialing a peer it cannot see, once per backoff, for the
    // rest of its uptime.
    let dropPeer = (): void => {};
    const { backfill, pushes, fake } = makeBackfill(
      { b1: committed('b1') },
      { debounceMs: 1, retryBackoffMs: 30, maxRetryBackoffMs: 30 },
      { respond: () => { dropPeer(); throw new Error('dial timeout') } }
    );
    // The peer goes away mid-push, which is exactly what a dial failing to it looks like.
    dropPeer = () => fake.dropConnection(peer('p1'));
    backfill.start();

    fake.dispatchConnectionOpen(peer('p1'));
    await until(() => pushes.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(pushes.length).toBe(1);

    backfill.stop();
  });

  it('runs a never-contacted peer without waiting out the debounce, and reconnect flapping costs one run', async () => {
    const { backfill, pushes, fake } = makeBackfill(
      { b1: committed('b1'), b2: committed('b2') },
      { debounceMs: 10_000 }
    );
    backfill.start();

    for (let i = 0; i < 5; i++) {
      fake.dispatchConnectionOpen(peer('p1'));
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    await until(() => pushes.length > 0, 1000);
    await new Promise((resolve) => setTimeout(resolve, 60));

    // One debounced run — both blocks fit one chunk, so exactly one push.
    expect(pushes.length).toBe(1);
    expect(pushes[0]!.ids.sort()).toEqual(['b1', 'b2']);

    backfill.stop();
  });

  it('catches up peers that were already connected when start() ran (resumeStrand over live connections)', async () => {
    const { pushes, client } = makePushClient();
    const fake = makeLibp2p([{ remotePeer: peer('pre-connected') }]);
    const backfill = new PeerJoinBackfill({
      label: 'strand-test',
      libp2p: fake.node,
      peerNetwork: {} as IPeerNetwork,
      storage: makeStorage({ b1: committed('b1') }),
      protocolPrefix: '/optimystic/strand-strand-test',
      createPushClient: () => client
    }, { debounceMs: 1 });

    backfill.start();
    await until(() => pushes.length === 1);
    expect(pushes[0]!.ids).toEqual(['b1']);

    backfill.stop();
  });

  it('stop() mid-run abandons the remaining chunks', async () => {
    const blocks = { b1: committed('b1'), b2: committed('b2'), b3: committed('b3') };
    // One block per chunk, and the first push stops the backfill while in flight.
    const holder: { backfill?: PeerJoinBackfill } = {};
    const { backfill, pushes } = makeBackfill(blocks, { maxChunkBlocks: 1 }, {
      respond: () => {
        holder.backfill!.stop();
        return { missing: [] };
      }
    });
    holder.backfill = backfill;

    const result = await backfill.catchUpPeer(peer('p1'));

    expect(pushes.length).toBe(1);
    // Stopped before the run finished — nothing more may be pushed, ever.
    expect(result.offered).toBeLessThan(3);
    expect(catchUpShortfall(result), 'all it offered was accepted, and it did not get through the store').toBe('push-incomplete');
    const after = await backfill.catchUpPeer(peer('p1'));
    expect(after.offered).toBe(0);
    expect(pushes.length).toBe(1);
  });

  it('is inert (no throw, zero pushes) when the storage backend lacks listBlockIds', async () => {
    const { pushes, client } = makePushClient();
    const fake = makeLibp2p();
    const backfill = new PeerJoinBackfill({
      label: 'strand-test',
      libp2p: fake.node,
      peerNetwork: {} as IPeerNetwork,
      storage: makeStorage({ b1: committed('b1') }, { listBlockIds: false }),
      protocolPrefix: '/optimystic/strand-strand-test',
      createPushClient: () => client
    });

    const result = await backfill.catchUpPeer(peer('p1'));
    expect(result.offered).toBe(0);
    expect(catchUpShortfall(result)).toBe('push-incomplete');
    expect(pushes.length).toBe(0);
  });

  it('start() respects enabled: false and stop() removes the listener', async () => {
    const { backfill: disabled, fake: disabledFake } = makeBackfill({ b1: committed('b1') }, { enabled: false });
    disabled.start();
    expect(disabledFake.listenerCount('peer:identify')).toBe(0);

    const { backfill, fake } = makeBackfill({ b1: committed('b1') });
    backfill.start();
    expect(fake.listenerCount('peer:identify')).toBe(1);
    backfill.stop();
    expect(fake.listenerCount('peer:identify')).toBe(0);
  });

  it('pushes nothing to a peer the authorizePeer gate refuses, and does not memoize it', async () => {
    // The control-network gate: a connected peer that is not (yet) an authorized member
    // must receive NOTHING — the control store is the party's whole membership. And the
    // denial must not be memoized: the production join order is connect-then-authorize,
    // so the same peer is expected to pass a LATER run over the same connection.
    let authorized = false;
    const { backfill, pushes } = makeBackfill(
      { b1: committed('b1') },
      undefined,
      { authorizePeer: async () => authorized }
    );

    const denied = await backfill.catchUpPeer(peer('joiner'));
    expect(denied.denied).toBe(true);
    expect(denied.offered).toBe(0);
    expect(pushes.length).toBe(0);

    // Authorization lands (membership change) — the next run pushes normally.
    authorized = true;
    const allowed = await backfill.catchUpPeer(peer('joiner'));
    expect(allowed.denied).toBe(false);
    expect(allowed.accepted).toBe(1);
    expect(pushes.length).toBe(1);

    // And a clean gated run still memoizes: a third call pushes nothing more.
    const third = await backfill.catchUpPeer(peer('joiner'));
    expect(third.offered).toBe(0);
    expect(pushes.length).toBe(1);
  });

  it('fails CLOSED when the authorizePeer gate throws — denied, nothing pushed, no rejection', async () => {
    const { backfill, pushes } = makeBackfill(
      { b1: committed('b1') },
      undefined,
      { authorizePeer: async () => { throw new Error('control DB unavailable'); } }
    );

    const result = await backfill.catchUpPeer(peer('p1'));
    expect(result.denied).toBe(true);
    expect(pushes.length).toBe(0);
  });

  it('consults the gate at push time, not at schedule time', async () => {
    // Authorization is revoked DURING the debounce window; the push must not happen.
    let authorized = true;
    const { backfill, pushes, fake } = makeBackfill(
      { b1: committed('b1') },
      { debounceMs: 20 },
      { authorizePeer: async () => authorized }
    );
    backfill.start();

    fake.dispatchConnectionOpen(peer('p1'));
    authorized = false;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(pushes.length).toBe(0);

    backfill.stop();
  });

  it('scheduleConnectedPeers() re-arms a denied-but-still-connected peer without a reconnect', async () => {
    // The membership-change hook: peer:identify fired once (and was denied); when the
    // peer is later authorized nothing reconnects, so the embedder drives this instead.
    let authorized = false;
    const { pushes, client } = makePushClient();
    const fake = makeLibp2p([{ remotePeer: peer('joiner') }], { protocolPrefix: '/optimystic/control-test' });
    const backfill = new PeerJoinBackfill({
      label: 'control-test',
      libp2p: fake.node,
      peerNetwork: {} as IPeerNetwork,
      storage: makeStorage({ b1: committed('b1') }),
      protocolPrefix: '/optimystic/control-test',
      authorizePeer: async () => authorized,
      createPushClient: () => client
    }, { debounceMs: 1 });

    backfill.start();
    // The start() pass runs and is denied.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(pushes.length).toBe(0);

    authorized = true;
    void backfill.scheduleConnectedPeers();
    await until(() => pushes.length === 1);
    expect(pushes[0]!.ids).toEqual(['b1']);

    backfill.stop();
  });

  it('suppresses a concurrent duplicate run for the same peer', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    // Hold the first run open inside its push so the second call observably overlaps it.
    const captured = makePushClient();
    const stalledClient: PeerJoinBackfillPushClient = {
      pushBlocks: async (...args) => {
        await gate;
        return captured.client.pushBlocks(...args);
      }
    };
    const fake = makeLibp2p();
    const backfill = new PeerJoinBackfill({
      label: 'strand-test',
      libp2p: fake.node,
      peerNetwork: {} as IPeerNetwork,
      storage: makeStorage({ b1: committed('b1') }),
      protocolPrefix: '/optimystic/strand-strand-test',
      createPushClient: () => stalledClient
    });

    const first = backfill.catchUpPeer(peer('p1'));
    const second = await backfill.catchUpPeer(peer('p1'));
    expect(second.offered).toBe(0); // duplicate suppressed while the first is in flight

    release!();
    const firstResult = await first;
    expect(firstResult.accepted).toBe(1);
    expect(captured.pushes.length).toBe(1);
  });

  it('replays a re-arm that arrived while the peer\'s own denied run was in flight', async () => {
    // The race the membership re-arm exists for, tightened one notch: the gate check is a
    // control-database read, so the commit that authorizes the joiner can land AFTER that
    // check and BEFORE the run ends. Dropping the re-arm in that window (rather than
    // deferring it) would leave the peer waiting for a reconnect — the exact outcome the
    // re-arm was added to prevent.
    let authorized = false;
    let releaseGate: (() => void) | undefined;
    const gateHeld = new Promise<void>((resolve) => { releaseGate = resolve; });
    const { pushes, client } = makePushClient();
    const fake = makeLibp2p([{ remotePeer: peer('joiner') }], { protocolPrefix: '/optimystic/control-test' });
    const backfill = new PeerJoinBackfill({
      label: 'control-test',
      libp2p: fake.node,
      peerNetwork: {} as IPeerNetwork,
      storage: makeStorage({ b1: committed('b1') }),
      protocolPrefix: '/optimystic/control-test',
      // The first check answers "not a member" but only settles after the test has driven
      // the re-arm — standing in for a slow membership read.
      authorizePeer: async () => {
        if (!authorized) {
          await gateHeld;
          return false;
        }
        return true;
      },
      createPushClient: () => client
    }, { debounceMs: 1 });

    const run = backfill.catchUpPeer(peer('joiner'));
    // Membership commits mid-run; the embedder re-arms while the run is still in flight.
    authorized = true;
    void backfill.scheduleConnectedPeers();
    releaseGate!();
    expect((await run).denied).toBe(true);
    expect(pushes.length).toBe(0);

    // The deferred re-arm replays itself — no reconnect, no second embedder call.
    await until(() => pushes.length === 1);
    expect(pushes[0]!.ids).toEqual(['b1']);

    backfill.stop();
  });

  it('forceCatchUpPeer waits out a run denied before the caller authorized the peer, then pushes', async () => {
    // A member admitting an invitation's device: the device's peer:identify run passed the gate
    // a moment before the member authorized it, and is still in flight when the member asks.
    // `catchUpPeer` would answer that with an empty result and the device would hold nothing.
    let authorized = false;
    let releaseGate: (() => void) | undefined;
    const gateHeld = new Promise<void>((resolve) => { releaseGate = resolve; });
    const { pushes, client } = makePushClient();
    const backfill = new PeerJoinBackfill({
      label: 'control-test',
      libp2p: makeLibp2p().node,
      peerNetwork: {} as IPeerNetwork,
      storage: makeStorage({ b1: committed('b1') }),
      protocolPrefix: '/optimystic/control-test',
      authorizePeer: async () => {
        if (!authorized) {
          await gateHeld;
          return false;
        }
        return true;
      },
      createPushClient: () => client
    });

    const identifyRun = backfill.catchUpPeer(peer('device'));
    authorized = true;
    const forced = backfill.forceCatchUpPeer(peer('device'));
    releaseGate!();

    expect((await identifyRun).denied).toBe(true);
    expect((await forced).accepted).toBe(1);
    expect(pushes.map((push) => push.ids)).toEqual([['b1']]);
  });

  it('does not replay a re-arm that arrived during a run which finished clean', async () => {
    // The other half: a mid-run re-arm must not cost a second whole-store push once the
    // peer is caught up. `done` is set before the deferred replay is considered.
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const captured = makePushClient();
    const stalledClient: PeerJoinBackfillPushClient = {
      pushBlocks: async (...args) => {
        await gate;
        return captured.client.pushBlocks(...args);
      }
    };
    const fake = makeLibp2p([{ remotePeer: peer('p1') }]);
    const backfill = new PeerJoinBackfill({
      label: 'strand-test',
      libp2p: fake.node,
      peerNetwork: {} as IPeerNetwork,
      storage: makeStorage({ b1: committed('b1') }),
      protocolPrefix: '/optimystic/strand-strand-test',
      createPushClient: () => stalledClient
    }, { debounceMs: 1 });

    const run = backfill.catchUpPeer(peer('p1'));
    void backfill.scheduleConnectedPeers();
    release!();
    expect((await run).accepted).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(captured.pushes.length).toBe(1);

    backfill.stop();
  });

  it('schedules a multi-connection peer once and reports distinct peers', async () => {
    const fake = makeLibp2p([
      { remotePeer: peer('p1') },
      { remotePeer: peer('p1') },
      { remotePeer: peer('p2') }
    ]);
    const { pushes, client } = makePushClient();
    const backfill = new PeerJoinBackfill({
      label: 'strand-test',
      libp2p: fake.node,
      peerNetwork: {} as IPeerNetwork,
      storage: makeStorage({ b1: committed('b1') }),
      protocolPrefix: '/optimystic/strand-strand-test',
      createPushClient: () => client
    }, { debounceMs: 1 });

    expect(await backfill.scheduleConnectedPeers()).toBe(2);
    await until(() => pushes.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(pushes.length).toBe(2); // one whole-store pass per PEER, not per connection

    backfill.stop();
  });

  it('re-offers a block whose local revision advanced to a caught-up peer that never disconnected, and only that block', async () => {
    // The hole this trigger closes: an always-on replica that did not sign a commit stayed one
    // revision behind it for as long as the connection lasted. Connection churn is the only other
    // trigger, and a peer that never disconnects produces none.
    const blocks: Record<string, FakeBlock> = { b1: committed('b1', 1), b2: committed('b2', 1), b3: committed('b3', 1) };
    const feed = makeChangeFeed();
    const { backfill, pushes, fake } = makeBackfill(blocks, { debounceMs: 5 }, { subscribeStorageChanges: feed.subscribe });
    backfill.start();

    fake.dispatchConnectionOpen(peer('p1'));
    await until(() => pushes.length === 1);
    expect(pushes[0]!.ids.sort()).toEqual(['b1', 'b2', 'b3']);

    // The peer stays connected and caught up; this node commits a new revision of one block.
    blocks.b2 = committed('b2', 2);
    feed.commit(['b2'], 2);

    await until(() => pushes.length === 2, 500);
    expect(pushes[1]!.ids).toEqual(['b2']);
    expect(pushes[1]!.meta?.blockMeta?.b2).toEqual({ rev: 2, actionId: 'a-b2-2' });

    backfill.stop();
    // The subscription is the module's own and is released with it.
    expect(feed.listenerCount()).toBe(0);
  });

  it('acts on a commit but not on a block that merely landed from a push', async () => {
    // The rule that keeps the two ends from echoing: a node re-offers what IT committed. The feed
    // fires for a pushed replica too, and acting on that would make a whole-store catch-up of N
    // blocks bounce all N straight back to its sender.
    const blocks: Record<string, FakeBlock> = { b1: committed('b1', 1), b2: committed('b2', 1), b3: committed('b3', 1) };
    const feed = makeChangeFeed();
    const { backfill, pushes, fake } = makeBackfill(blocks, { debounceMs: 5 }, { subscribeStorageChanges: feed.subscribe });
    backfill.start();

    fake.dispatchConnectionOpen(peer('p1'));
    await until(() => pushes.length === 1);

    // b2 arrives from the peer's own push; b3 this node commits itself.
    blocks.b2 = committed('b2', 2);
    feed.push(['b2'], 2);
    blocks.b3 = committed('b3', 2);
    feed.commit(['b3'], 2);

    // The commit's own delta run is the proof: were the tail-less event acted on too, b2 would
    // ride along in it.
    await until(() => pushes.length === 2, 500);
    expect(pushes[1]!.ids).toEqual(['b3']);

    backfill.stop();
  });

  it('delivers a commit to a caught-up peer whose identify keeps re-firing', async () => {
    // `peer:identify` fires on every identify-push from a connected peer (an address or protocol
    // change), and re-setting the armed timer on each would postpone the delta run's delivery for
    // as long as the churn lasted — the owed set only grows, so there is nothing to collapse.
    const blocks: Record<string, FakeBlock> = { b1: committed('b1', 1) };
    const feed = makeChangeFeed();
    const { backfill, pushes, fake } = makeBackfill(blocks, { debounceMs: 60 }, { subscribeStorageChanges: feed.subscribe });
    backfill.start();

    fake.dispatchConnectionOpen(peer('p1'));
    await until(() => pushes.length === 1);

    blocks.b1 = committed('b1', 2);
    feed.commit(['b1'], 2);
    // Churn well inside the settle window, so each event lands on a timer that is still armed.
    const churn = setInterval(() => fake.dispatchConnectionOpen(peer('p1')), 10);
    try {
      await until(() => pushes.length === 2, 500);
    } finally {
      clearInterval(churn);
    }
    expect(pushes[1]!.ids).toEqual(['b1']);

    backfill.stop();
  });

  it('never dials, re-arms, or warns about a peer whose identify omits the block-transfer protocol, while a speaking peer is caught up normally', async () => {
    // gotchoices/sereus#18: a relay is a connected peer of every strand node but speaks no
    // `/optimystic/strand-<id>/…` protocol, so a push to it can never land. Before this
    // filter existed it was scheduled anyway, failed every dial, and after three failures
    // printed a `console.warn` naming the relay — forever, on every reconnect.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // A relay push, if ever attempted, fails outright — standing in for a protocol the
    // relay does not speak at all. The speaker's push succeeds normally.
    const relay = makePushClient(() => { throw new Error('protocol not supported'); });
    const speaker = makePushClient();
    const fake = makeLibp2p();
    const backfill = new PeerJoinBackfill({
      label: 'strand-test',
      libp2p: fake.node,
      peerNetwork: {} as IPeerNetwork,
      storage: makeStorage({ b1: committed('b1') }),
      protocolPrefix: '/optimystic/strand-strand-test',
      createPushClient: (peerId) => (peerId.toString() === 'relay' ? relay.client : speaker.client)
    }, { debounceMs: 1, retryBackoffMs: 10, maxRetryBackoffMs: 10 });
    backfill.start();

    fake.dispatchConnectionOpen(peer('relay'), []);
    fake.dispatchConnectionOpen(peer('speaker'));

    await until(() => speaker.pushes.length === 1);
    // Give a wrongly-scheduled relay retry every chance the backoff would have had to fire.
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(relay.pushes.length).toBe(0);
    expect(warn).not.toHaveBeenCalled();

    backfill.stop();
    warn.mockRestore();
  });
});
