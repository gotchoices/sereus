import { describe, it, expect, vi } from 'vitest';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import type { IdentifyResult, Libp2p, PeerId } from '@libp2p/interface';
import type { Multiaddr } from '@multiformats/multiaddr';
import {
  StrandAdmissionService,
  StrandAdmissionPresenter,
  presentAdmissionProof,
  STRAND_ADMISSION_RETRY_INTERVAL_MS,
  STRAND_ADMISSION_MAX_RETRY_INTERVAL_MS,
  type StrandAdmissionJudge,
  type StrandAdmissionStall,
  type StrandAdmitResponse
} from '../src/strand-admission-protocol.js';
import { signAdmissionProof } from '../src/strand-admission-proof.js';
import { StrandRevocationEnforcer, type StrandRevocationRows } from '../src/strand-revocation-enforcer.js';
import { recordArrivalHoldMs } from '../src/link-budget.js';
import type { TimeoutScheduler } from '../src/timeout-scheduler.js';
import type { Ed25519KeyPair } from '../src/ed25519-key.js';
import { frameMessage, decodeFrames, duplexPair, CapturingStream, PausableStream } from './wake-stream-helpers.js';
import { freshKeyPair } from './strand-spec-helpers.js';

/**
 * Coverage for the closed-strand admission exchange: what the receiver grants,
 * what it refuses, what it does with a request it cannot read, which requests it holds
 * open rather than refusing while it waits for a record, and the presenter
 * behaviours whose breakage is silent — a peer presented to once per sweep and again
 * on the next, and the connection each presentation is recorded against, which is
 * what gets a machine that granted and then restarted presented to again.
 *
 * The judge is a REAL `StrandRevocationEnforcer` over an injected row read, so a
 * granted proof is one that actually moved `isAdmitted` — the proof format and
 * the grant store's own caps and expiry are covered in
 * `strand-admission-proof.spec.ts` and `strand-revocation-enforcer.spec.ts`.
 */

const STRAND = 'strand-under-test';

/** Sweep cadence the presenter tests run at, so a sweep timer is tellable from a ladder rung. */
const SWEEP_MS = 1_000_000;

/** A real Ed25519 peer id, so nothing here depends on an unparsable string being tolerated. */
async function freshPeerId(): Promise<string> {
  return peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toString();
}

/** An enforcer whose snapshot holds `memberKeys` and nothing else; unrefreshed when `read` is false. */
async function judgeOver(memberKeys: string[], read = true): Promise<StrandRevocationEnforcer> {
  const rows: StrandRevocationRows = {
    memberKeys: new Set(memberKeys),
    bindings: [],
    redeemableInviteKeys: new Set()
  };
  const enforcer = new StrandRevocationEnforcer({ label: STRAND, readRows: async () => rows });
  if (read) {
    await enforcer.refresh();
  }
  return enforcer;
}

/**
 * An enforcer whose every read sees whatever has ARRIVED by then, and the handle that makes a
 * key arrive — a membership row replicating to this machine between two refreshes, which is
 * what a hold waits for. Never refreshed here: each test says when the first read happens.
 */
function judgeOverArrivingKeys(initial: string[] = []): {
  enforcer: StrandRevocationEnforcer;
  arrive(memberKey: string): void;
} {
  const memberKeys = new Set(initial);
  const enforcer = new StrandRevocationEnforcer({
    label: STRAND,
    readRows: async (): Promise<StrandRevocationRows> => ({
      memberKeys: new Set(memberKeys),
      bindings: [],
      redeemableInviteKeys: new Set()
    })
  });
  return { enforcer, arrive: (memberKey) => { memberKeys.add(memberKey); } };
}

/** One framed proof, ready to drive {@link runHandleStream} with. */
function proofStream(peerId: string, key: Ed25519KeyPair): CapturingStream {
  return new CapturingStream([frameMessage(signAdmissionProof(STRAND, peerId, key))]);
}

/**
 * Let `count` parked requests reach their holds: the handler reads each frame first, which
 * takes a few turns of the microtask queue, so "is it holding yet" cannot be asserted
 * synchronously.
 */
async function awaitHolds(service: StrandAdmissionService, count = 1): Promise<void> {
  for (let turns = 0; turns < 100 && service.heldCount < count; turns++) {
    await flushTail();
  }
  expect(service.heldCount, 'the requests never reached their holds').toBeGreaterThanOrEqual(count);
}

/**
 * The real enforcer with the refresh a hold asks for under the test's control: `refresh()`
 * parks until `settleRead()` runs one, which is what makes "how many membership reads did
 * these holds cost" assertable at all.
 */
function gatedRefresh(enforcer: StrandRevocationEnforcer): {
  judge: StrandAdmissionJudge;
  reads(): number;
  settleRead(): Promise<void>;
} {
  const parked: Array<() => void> = [];
  let reads = 0;
  return {
    reads: () => reads,
    settleRead: async () => {
      const release = parked.shift();
      expect(release, 'no read had been asked for').toBeDefined();
      // The real read first, so the listeners a hold subscribes with fire exactly where they
      // do in production — inside the refresh, before the caller's await resolves.
      await enforcer.refresh();
      release?.();
      await flushTail();
    },
    judge: {
      get ready(): boolean { return enforcer.ready; },
      placeAdmissionProof: (proof, strandId) => enforcer.placeAdmissionProof(proof, strandId),
      refresh: () => { reads++; return new Promise<void>((resolve) => { parked.push(resolve); }); },
      onSnapshotRefreshed: (listener) => enforcer.onSnapshotRefreshed(listener)
    }
  };
}

function serviceOver(judge: StrandAdmissionJudge, maxConcurrent?: number): StrandAdmissionService {
  return new StrandAdmissionService({ strandId: STRAND, judge, ...(maxConcurrent !== undefined && { maxConcurrent }) });
}

/**
 * A receiver that answers every request at once, holding none. The presenter tests are about
 * what the PRESENTER does with an answer, and a receiver holding each unplaceable proof for
 * {@link recordArrivalHoldMs} would make every one of them wait that out. A hold cap of zero
 * is the documented overflow: the answer is the one the ladder reaches with no hold behind it.
 */
function answeringAtOnce(judge: StrandAdmissionJudge): StrandAdmissionService {
  return new StrandAdmissionService({ strandId: STRAND, judge, maxHolds: 0 });
}

/** Invoke the private read→decide→reply stream handler, as the strand-addr spec does. */
function runHandleStream(service: StrandAdmissionService, stream: unknown, remotePeerId: string): Promise<void> {
  return (service as unknown as { handleStream(s: unknown, p: string): Promise<void> })
    .handleStream(stream, remotePeerId);
}

/**
 * What a stubbed `node.dial` hands back: a connection whose `newStream` runs the whole
 * exchange in process, over a loopback pair, against `service` as the peer `prover`.
 * `id` is what the presenter records as the connection it presented over, so a test
 * that varies it is varying what a later identify looks like. `gate`, when given,
 * parks the stream so an identify can be fired mid-attempt.
 */
function admitConnection(service: StrandAdmissionService, prover: string, id: string, gate?: Promise<void>) {
  return {
    id,
    newStream: async () => {
      await gate;
      const { clientStream, serverStream } = duplexPair();
      void runHandleStream(service, serverStream, prover);
      return clientStream;
    }
  };
}

/** Fire `peer:identify` for `peer` on `connectionId`, as libp2p does per new connection and per push. */
function identifyOn(
  onIdentify: ((evt: CustomEvent<IdentifyResult>) => void) | undefined,
  peer: PeerId,
  connectionId: string
): void {
  onIdentify?.({ detail: { peerId: peer, connection: { id: connectionId } } } as unknown as CustomEvent<IdentifyResult>);
}

/**
 * Give the presentation tail its turn, so that "presented nothing" is assertable: the
 * presenter's identify checks run on the tail rather than in the event handler, and a
 * closure that decides to present nothing awaits nothing first, so one macrotask after
 * a settled tail is enough for it to have run.
 */
function flushTail(): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, 0); });
}

describe('the admission exchange, client to receiver', () => {
  it('grants a live member key\'s proof and admits the peer that presented it', async () => {
    // The whole round trip over a loopback stream pair: the client's request framing,
    // the receiver's reply framing, the peer-id binding, the grant the placement
    // records — which is the only thing that makes `isAdmitted` say yes for a peer
    // with no binding — and the connection the attempt reports having run over, which
    // is what the presenter records a presentation against.
    const member = freshKeyPair();
    const judge = await judgeOver([member.publicKeyB64]);
    const service = serviceOver(judge);
    const proverKey = await generateKeyPair('Ed25519');
    const prover = peerIdFromPrivateKey(proverKey);
    const node = {
      peerId: prover,
      dial: async () => admitConnection(service, prover.toString(), 'conn-1')
    } as unknown as Libp2p;

    const proof = signAdmissionProof(STRAND, prover.toString(), member);
    const attempt = await presentAdmissionProof(node, await receiverPeerId(), proof);

    expect(attempt).toEqual({ outcome: 'granted', connectionId: 'conn-1' });
    expect(judge.isAdmitted(prover.toString())).toBe(true);
    expect(judge.grantCount).toBe(1);
  });
});

/** A dial target standing in for the machine being presented to; only its `toString` is read. */
async function receiverPeerId(): Promise<PeerId> {
  return peerIdFromPrivateKey(await generateKeyPair('Ed25519'));
}

describe('StrandAdmissionService.decide — the decision matrix', () => {
  it('refuses a proof that names a peer other than the one presenting it', async () => {
    // The one check the pure verifier cannot make, and what makes a captured proof
    // useless to anyone but the peer it names: the signature here is perfectly good.
    const member = freshKeyPair();
    const judge = await judgeOver([member.publicKeyB64]);
    const [claimed, presenting] = await Promise.all([freshPeerId(), freshPeerId()]);

    const status = serviceOver(judge).decide(signAdmissionProof(STRAND, claimed, member), presenting);

    expect(status).toBe('refused');
    expect(judge.grantCount).toBe(0);
  });

  it('refuses a proof the judge cannot place', async () => {
    // A stranger's key, a removed member's, a spent invitation's and a tampered
    // signature are all one answer here: whatever the verifier declines
    // (`strand-admission-proof.spec.ts` separates those cases) becomes `refused`
    // rather than a throw out of the decision.
    const stranger = freshKeyPair();
    const judge = await judgeOver([freshKeyPair().publicKeyB64]);
    const peerId = await freshPeerId();

    const status = serviceOver(judge).decide(signAdmissionProof(STRAND, peerId, stranger), peerId);

    expect(status).toBe('refused');
    expect(judge.grantCount).toBe(0);
  });

  it('tells onGranted which peer a placed proof admitted, and survives a listener that throws', async () => {
    // The whole point of the listener: a joiner's proof can only arrive on the connection that
    // already had its block catch-up denied, so this call is what re-offers the strand's store
    // inside the join (`strand-instance-manager.ts`). And it must not cost the prover its
    // answer — the grant is recorded before the listener runs, so a throw out of a host's
    // listener may not turn `granted` into a reset stream.
    const member = freshKeyPair();
    const judge = await judgeOver([member.publicKeyB64]);
    const granted: string[] = [];
    const service = new StrandAdmissionService({
      strandId: STRAND,
      judge,
      onGranted: (peerId) => {
        granted.push(peerId);
        throw new Error('host listener failed');
      }
    });
    const [admitted, stranger] = await Promise.all([freshPeerId(), freshPeerId()]);

    expect(service.decide(signAdmissionProof(STRAND, admitted, member), admitted)).toBe('granted');
    expect(service.decide(signAdmissionProof(STRAND, stranger, freshKeyPair()), stranger)).toBe('refused');

    expect(granted).toEqual([admitted]);
  });

  it('answers unavailable before any membership read has succeeded', async () => {
    // Not `refused`: the key sets are empty, so every proof would refuse, and the
    // prover must come back rather than give up. The allowlist rests on that
    // distinction: a machine that has read nothing admits every peer, so telling a
    // prover `refused` there would make it give up on a machine that is serving it.
    const member = freshKeyPair();
    const judge = await judgeOver([member.publicKeyB64], false);
    const peerId = await freshPeerId();

    const status = serviceOver(judge).decide(signAdmissionProof(STRAND, peerId, member), peerId);

    expect(status).toBe('unavailable');
    expect(judge.grantCount).toBe(0);
  });
});

describe('StrandAdmissionService.handleStream — unreadable requests and the stream cap', () => {
  it('resets the stream on a malformed frame, answering nothing and granting nothing', async () => {
    // A frame declaring a 2,000,000-byte body but carrying a few bytes. Unlike
    // strand-addr, which answers `unavailable`, there is no request to answer here
    // and a peer sending garbage is told nothing.
    const judge = await judgeOver([freshKeyPair().publicKeyB64]);
    const service = serviceOver(judge);
    const malformed = new Uint8Array(8);
    new DataView(malformed.buffer).setUint32(0, 2_000_000, false);
    const stream = new CapturingStream([malformed]);

    await runHandleStream(service, stream, await freshPeerId());

    expect(stream.sent).toEqual([]);
    expect(stream.aborted).toBeInstanceOf(Error);
    expect(judge.grantCount).toBe(0);
    expect(service.activeCount).toBe(0);
  });

  it('resets the stream on a frame that is well-formed but is not a proof', async () => {
    // The shape guard: the body is untrusted JSON, and the verifier's parameter is
    // typed — a `null` or a half-filled object would throw on property access
    // inside it rather than refuse.
    const judge = await judgeOver([freshKeyPair().publicKeyB64]);
    const service = serviceOver(judge);
    const stream = new CapturingStream([frameMessage({ strandId: STRAND, peerId: 42 })]);

    await runHandleStream(service, stream, await freshPeerId());

    expect(stream.sent).toEqual([]);
    expect(stream.aborted).toBeInstanceOf(Error);
    expect(judge.grantCount).toBe(0);
  });

  it('answers unavailable over the concurrent-stream cap, without reading or judging anything', async () => {
    const enforcer = await judgeOver([freshKeyPair().publicKeyB64]);
    let placements = 0;
    const counted: StrandAdmissionJudge = {
      get ready() { return enforcer.ready; },
      placeAdmissionProof: (proof, strandId) => {
        placements++;
        return enforcer.placeAdmissionProof(proof, strandId);
      },
      refresh: () => enforcer.refresh(),
      onSnapshotRefreshed: (listener) => enforcer.onSnapshotRefreshed(listener)
    };
    const service = serviceOver(counted, 2);

    // Hold the cap full with two parked reads. The synchronous `activeStreams++`
    // runs before the first await, so two calls saturate the cap before the
    // overflow attempt is made.
    const held = [new PausableStream(), new PausableStream()];
    const remote = await freshPeerId();
    for (const stream of held) void runHandleStream(service, stream, remote);
    expect(service.activeCount).toBe(2);

    const overflow = new PausableStream();
    await runHandleStream(service, overflow, remote);

    expect(decodeFrames<StrandAdmitResponse>(overflow.sent)).toEqual({ status: 'unavailable' });
    expect(overflow.closed).toBe(true);
    expect(placements).toBe(0);
    expect(service.activeCount).toBe(2);

    // Release the parked reads so their read-timeout timers clear before teardown.
    for (const stream of held) stream.release();
  });
});

describe('StrandAdmissionService — a request held until its record arrives', () => {
  it('holds a proof it cannot place and grants it once the member row reaches this machine', async () => {
    // The behaviour the hold exists for. The key is in this machine's storage before the
    // request arrives and behind its snapshot, which is exactly the shape of a join: the
    // joiner's party wrote the row seconds ago and this machine has not re-read since. Today
    // that is an immediate `refused` and a retry a second later; now the one refresh the hold
    // asks for finds the row and the first request is answered `granted`.
    const member = freshKeyPair();
    const { enforcer, arrive } = judgeOverArrivingKeys();
    await enforcer.refresh();
    const service = serviceOver(enforcer);
    const prover = await freshPeerId();
    const stream = proofStream(prover, member);
    arrive(member.publicKeyB64);

    await runHandleStream(service, stream, prover);

    expect(decodeFrames<StrandAdmitResponse>(stream.sent)).toEqual({ status: 'granted' });
    expect(enforcer.isAdmitted(prover)).toBe(true);
    expect(service.heldCount).toBe(0);
  });

  it('holds a proof that arrives before the first membership read, and grants it once that read succeeds', async () => {
    // The other "not yet": the key sets are empty because nothing has been read, so every
    // proof would refuse. The hold's refresh IS the first read here, which is what turns a
    // launch-window `unavailable` into an answer on the first request.
    const member = freshKeyPair();
    const { enforcer } = judgeOverArrivingKeys([member.publicKeyB64]);
    expect(enforcer.ready).toBe(false);
    const service = serviceOver(enforcer);
    const prover = await freshPeerId();
    const stream = proofStream(prover, member);

    await runHandleStream(service, stream, prover);

    expect(decodeFrames<StrandAdmitResponse>(stream.sent)).toEqual({ status: 'granted' });
    expect(enforcer.isAdmitted(prover)).toBe(true);
  });

  it('answers at once over the hold cap, with the status it would have given unheld', async () => {
    // The cap is what keeps a flood of proofs nothing can place from holding streams open, and
    // over it the answer is today's — no hold, no timer, nothing subscribed. The scheduler
    // fires nothing, so the first request stays held for the whole test and `shutdown()` is
    // what ends it: a hold left awaiting a refresh that will never come would stall teardown.
    const stranger = freshKeyPair();
    const { enforcer } = judgeOverArrivingKeys([freshKeyPair().publicKeyB64]);
    await enforcer.refresh();
    const scheduler = fakeScheduler();
    const service = new StrandAdmissionService({ strandId: STRAND, judge: enforcer, maxHolds: 1, scheduler });
    const [first, second] = await Promise.all([freshPeerId(), freshPeerId()]);
    const held = proofStream(first, stranger);
    const over = proofStream(second, stranger);

    void runHandleStream(service, held, first);
    await awaitHolds(service);
    await runHandleStream(service, over, second);

    expect(decodeFrames<StrandAdmitResponse>(over.sent)).toEqual({ status: 'refused' });
    expect(held.sent).toEqual([]);
    expect(scheduler.delays()).toEqual([recordArrivalHoldMs()]);

    await service.shutdown();
    await flushTail();

    expect(decodeFrames<StrandAdmitResponse>(held.sent)).toEqual({ status: 'refused' });
    expect(service.heldCount).toBe(0);
  });

  it('costs three holds arriving together two membership reads, the second starting after the last of them', async () => {
    // The refresh a hold asks for is the one database read an unplaced peer can cause on this
    // machine, so what bounds it is load-bearing rather than an optimization: one read in
    // flight, and ONE more behind it however many holds arrived while it ran. Three holds
    // must therefore cost two reads — not three (a read per hold) and not one (a hold that
    // arrived mid-read answered off a snapshot read before it got here).
    const stranger = freshKeyPair();
    const { enforcer } = judgeOverArrivingKeys([freshKeyPair().publicKeyB64]);
    await enforcer.refresh();
    const gated = gatedRefresh(enforcer);
    const service = new StrandAdmissionService({
      strandId: STRAND, judge: gated.judge, maxHolds: 3, scheduler: fakeScheduler()
    });
    const peers = await Promise.all([freshPeerId(), freshPeerId(), freshPeerId()]);

    void runHandleStream(service, proofStream(peers[0]!, stranger), peers[0]!);
    await awaitHolds(service);
    expect(gated.reads()).toBe(1);

    void runHandleStream(service, proofStream(peers[1]!, stranger), peers[1]!);
    void runHandleStream(service, proofStream(peers[2]!, stranger), peers[2]!);
    await awaitHolds(service, 3);
    expect(gated.reads(), 'a hold stacked another read on the one in flight').toBe(1);

    await gated.settleRead();
    expect(gated.reads(), 'the two holds that arrived mid-read got no read of their own').toBe(2);

    await gated.settleRead();
    expect(gated.reads(), 'the chain kept reading with nothing asking').toBe(2);

    await service.shutdown();
  });
});

/**
 * A scheduler that fires nothing on its own; `fire()` runs the pending timer a real
 * clock would reach first — the shortest delay, ties going to the one armed first — so a
 * test can take a ladder rung without the far-off sweep behind it coming due. `armed()`
 * is how a test waits for a pass to SETTLE: the presenter arms its successor only once
 * the pass it is running has finished presenting.
 *
 * `delays()` reports the delay of every pending timer, in the order they were armed,
 * which is what separates the presenter's two cadences — a retry ladder's rung is
 * armed by the pass that did not grant, the sweep by the pass that finished.
 */
function fakeScheduler(): TimeoutScheduler & { fire(): void; armed(): number; delays(): number[] } {
  const pending: Array<{ fn: () => void; ms: number }> = [];
  return {
    armed: () => pending.length,
    delays: () => pending.map((entry) => entry.ms),
    setTimeout: (fn, ms) => { pending.push({ fn, ms }); return fn; },
    clearTimeout: (handle) => {
      const index = pending.findIndex((entry) => entry.fn === handle);
      if (index >= 0) pending.splice(index, 1);
    },
    fire: () => {
      let soonest = -1;
      pending.forEach((entry, index) => {
        if (soonest < 0 || entry.ms < pending[soonest]!.ms) soonest = index;
      });
      expect(soonest, 'no timer was armed').toBeGreaterThanOrEqual(0);
      pending.splice(soonest, 1)[0]!.fn();
    }
  };
}

describe('StrandAdmissionPresenter — one presentation per peer per sweep', () => {
  it('presents once per peer however many targets name it, and again on the next sweep', async () => {
    // The dedupe set and the clearing of it are the pair whose breakage is silent:
    // forget to dedupe and a peer named by both a bootstrap address and an open
    // connection — which is the normal case for a joiner's seed machine — is
    // presented to twice a sweep; forget to clear and a grant lapses at the TTL
    // with the presenter still running and nothing refreshing it. The bootstrap
    // target below overlaps `getConnections`, so both halves are under assertion.
    const member = freshKeyPair();
    const judge = await judgeOver([member.publicKeyB64]);
    const service = answeringAtOnce(judge);
    const own = await receiverPeerId();
    const peers = await Promise.all([receiverPeerId(), receiverPeerId()]);
    const dialed: string[] = [];
    const node = {
      peerId: own,
      getConnections: () => peers.map((remotePeer) => ({ remotePeer })),
      addEventListener: () => {},
      removeEventListener: () => {},
      dial: async (target: PeerId | Multiaddr[]) => {
        dialed.push(dialedPeerId(target));
        return admitConnection(service, own.toString(), `conn-${dialed.length}`);
      }
    } as unknown as Libp2p;
    const scheduler = fakeScheduler();
    const presenter = new StrandAdmissionPresenter({
      strandId: STRAND,
      node,
      provingKeys: () => [member],
      bootstrapAddrs: [`/ip4/127.0.0.1/tcp/4001/p2p/${peers[0]!.toString()}`],
      repeatMs: 1_000,
      scheduler
    });

    presenter.start();
    await vi.waitFor(() => expect(scheduler.armed()).toBe(1));
    expect(dialed.length).toBe(2);
    expect(presenter.presentedCount).toBe(2);
    // One grant, not two: the store is keyed by peer id, and both receivers judged
    // the SAME prover, so each holds one entry for it.
    expect(judge.grantCount).toBe(1);

    scheduler.fire();
    await vi.waitFor(() => expect(scheduler.armed()).toBe(1));

    presenter.stop();
    expect(dialed.filter((id) => id === peers[0]!.toString()).length).toBe(2);
    expect(dialed.filter((id) => id === peers[1]!.toString()).length).toBe(2);
  });
});

describe('StrandAdmissionPresenter — the retry ladder', () => {
  it('presents again a second after a peer that could not judge yet, and stops once it grants', async () => {
    // The reproduction for gotchoices/sereus#72: the machine a joiner was handed
    // addresses for had not finished its first membership read, so it answered
    // `unavailable` — and before the ladder the joiner waited out the sweep (half the
    // grant TTL, fifteen minutes) with no database, long past the first-sync gate.
    const member = freshKeyPair();
    const judge = await judgeOver([member.publicKeyB64], false);
    const service = answeringAtOnce(judge);
    const own = await receiverPeerId();
    const peer = await receiverPeerId();
    const node = {
      peerId: own,
      getConnections: () => [{ remotePeer: peer, id: 'conn-1' }],
      addEventListener: () => {},
      removeEventListener: () => {},
      dial: async () => admitConnection(service, own.toString(), 'conn-1')
    } as unknown as Libp2p;
    const scheduler = fakeScheduler();
    const presenter = new StrandAdmissionPresenter({
      strandId: STRAND,
      node,
      provingKeys: () => [member],
      repeatMs: SWEEP_MS,
      scheduler
    });

    presenter.start();
    // The launch pass settled with a rung of its own armed ahead of the next sweep —
    // not the sweep alone, which is all the pre-ladder presenter had.
    await vi.waitFor(() => expect(scheduler.delays()).toEqual([STRAND_ADMISSION_RETRY_INTERVAL_MS, SWEEP_MS]));
    expect(judge.grantCount).toBe(0);

    // The receiver's first membership read lands — the state it reaches within seconds
    // of a peer it can read from appearing — and the rung comes due.
    await judge.refresh();
    scheduler.fire();
    await vi.waitFor(() => expect(judge.grantCount).toBe(1));
    expect(judge.isAdmitted(own.toString())).toBe(true);

    // The grant cleared the peer's ladder: only the sweep is left armed, which is
    // what refreshes the grant before it lapses. Waited for rather than asserted
    // once, because the prover clears the ladder when it READS the granted reply,
    // which is some way behind the receiver recording the grant.
    await vi.waitFor(() => expect(scheduler.delays()).toEqual([SWEEP_MS]));
    presenter.stop();
  });

  it('doubles the rung on a peer that keeps refusing, and restarts it only on a NEW connection', async () => {
    // The three ways an identify can land on a peer mid-ladder, which is the only
    // branching the ladder has: a push on the connection the last attempt ran over is
    // no evidence anything changed and must leave the rung where it is, while a
    // different connection is the strongest evidence available and goes back to the
    // bottom rung.
    const judge = await judgeOver([freshKeyPair().publicKeyB64], false);
    const service = answeringAtOnce(judge);
    const own = await receiverPeerId();
    const peer = await receiverPeerId();
    let dials = 0;
    let onIdentify: ((evt: CustomEvent<IdentifyResult>) => void) | undefined;
    const node = {
      peerId: own,
      getConnections: () => [{ remotePeer: peer, id: 'conn-1' }],
      addEventListener: (_type: string, fn: (evt: CustomEvent<IdentifyResult>) => void) => { onIdentify = fn; },
      removeEventListener: () => {},
      dial: async () => {
        dials++;
        return admitConnection(service, own.toString(), 'conn-1');
      }
    } as unknown as Libp2p;
    const scheduler = fakeScheduler();
    const presenter = new StrandAdmissionPresenter({
      strandId: STRAND,
      node,
      provingKeys: () => [freshKeyPair()],
      repeatMs: SWEEP_MS,
      scheduler
    });

    presenter.start();
    await vi.waitFor(() => expect(scheduler.delays()).toEqual([STRAND_ADMISSION_RETRY_INTERVAL_MS, SWEEP_MS]));

    // That rung comes due and is refused again, so the next one is twice as far out.
    scheduler.fire();
    await vi.waitFor(() => expect(scheduler.delays()).toEqual([SWEEP_MS, STRAND_ADMISSION_RETRY_INTERVAL_MS * 2]));
    expect(dials).toBe(2);

    // Awaited rather than asserted straight after the event: the comparison runs on the
    // presentation tail now, not in the identify handler.
    identifyOn(onIdentify, peer, 'conn-1');
    await flushTail();
    expect(scheduler.delays()).toEqual([SWEEP_MS, STRAND_ADMISSION_RETRY_INTERVAL_MS * 2]);
    expect(dials).toBe(2);

    identifyOn(onIdentify, peer, 'conn-2');
    await vi.waitFor(() => expect(scheduler.delays()).toEqual([SWEEP_MS, STRAND_ADMISSION_RETRY_INTERVAL_MS]));

    presenter.stop();
    expect(scheduler.armed()).toBe(0);
  });
});

describe('StrandAdmissionPresenter — what a presentation is recorded against', () => {
  it('presents again to a machine that granted and then restarted, and not on the connection it used', async () => {
    // The reproduction. A grant lives in the memory of the machine that took it, so that
    // machine's restart drops it — and the restart also ends the connection the proof
    // travelled over. Recorded against the peer id alone, the presenter believed it had
    // already introduced itself and presented nothing on the replacement connection, so
    // the restarted machine refused this one until the next sweep: up to fifteen minutes
    // with no reads and no commits. The other half is the same comparison's other answer,
    // and the reason a peer id alone was ever enough: an identify-push on the connection
    // already presented over must present nothing.
    const member = freshKeyPair();
    const judge = await judgeOver([member.publicKeyB64]);
    const service = answeringAtOnce(judge);
    const own = await receiverPeerId();
    const peer = await receiverPeerId();
    let connectionId = 'conn-1';
    let dials = 0;
    let onIdentify: ((evt: CustomEvent<IdentifyResult>) => void) | undefined;
    const node = {
      peerId: own,
      getConnections: () => [{ remotePeer: peer, id: connectionId }],
      addEventListener: (_type: string, fn: (evt: CustomEvent<IdentifyResult>) => void) => { onIdentify = fn; },
      removeEventListener: () => {},
      dial: async () => {
        dials++;
        return admitConnection(service, own.toString(), connectionId);
      }
    } as unknown as Libp2p;
    const scheduler = fakeScheduler();
    const presenter = new StrandAdmissionPresenter({
      strandId: STRAND,
      node,
      provingKeys: () => [member],
      repeatMs: SWEEP_MS,
      scheduler
    });

    presenter.start();
    // The launch sweep was granted, so this peer holds no ladder — only the sweep is
    // armed, and nothing but the record can tell a later identify what to do.
    await vi.waitFor(() => expect(scheduler.delays()).toEqual([SWEEP_MS]));
    expect(dials).toBe(1);
    expect(judge.isAdmitted(own.toString())).toBe(true);

    identifyOn(onIdentify, peer, 'conn-1');
    await flushTail();
    expect(dials).toBe(1);

    // The serving machine restarted: the grant went with its process, and the connection
    // the redial loop puts in its place is one nothing has been presented over.
    connectionId = 'conn-2';
    identifyOn(onIdentify, peer, 'conn-2');
    await vi.waitFor(() => expect(dials).toBe(2));

    presenter.stop();
  });

  it('adds no presentation for the identify its own dial causes, mid-attempt', async () => {
    // libp2p identifies a connection as soon as it opens one, so the sweep's attempt and
    // the identify for the connection it just opened race. Both of the identify path's
    // checks run on the presentation tail for this reason: read in the event handler, the
    // claim would see a peer recorded with no connection yet — what the sweep reserves
    // before it dials — and present a second time, doubling every sweep's presentations
    // to every seed machine, which is a joiner's normal case. The breakage is silent, so
    // the ordering is pinned here.
    const member = freshKeyPair();
    const judge = await judgeOver([member.publicKeyB64]);
    const service = answeringAtOnce(judge);
    const own = await receiverPeerId();
    const peer = await receiverPeerId();
    let dials = 0;
    let onIdentify: ((evt: CustomEvent<IdentifyResult>) => void) | undefined;
    let releaseStream!: () => void;
    const parked = new Promise<void>((resolve) => { releaseStream = resolve; });
    const node = {
      peerId: own,
      getConnections: () => [{ remotePeer: peer, id: 'conn-1' }],
      addEventListener: (_type: string, fn: (evt: CustomEvent<IdentifyResult>) => void) => { onIdentify = fn; },
      removeEventListener: () => {},
      dial: async () => {
        dials++;
        return admitConnection(service, own.toString(), 'conn-1', parked);
      }
    } as unknown as Libp2p;
    const scheduler = fakeScheduler();
    const presenter = new StrandAdmissionPresenter({
      strandId: STRAND,
      node,
      provingKeys: () => [member],
      repeatMs: SWEEP_MS,
      scheduler
    });

    presenter.start();
    await vi.waitFor(() => expect(dials).toBe(1));

    // The identify for the connection the dial just opened, while that attempt is still
    // parked on its stream and has recorded nothing.
    identifyOn(onIdentify, peer, 'conn-1');
    releaseStream();

    await vi.waitFor(() => expect(scheduler.delays()).toEqual([SWEEP_MS]));
    await flushTail();
    expect(dials).toBe(1);
    expect(presenter.presentedCount).toBe(1);

    presenter.stop();
  });
});

describe('StrandAdmissionPresenter — after this machine\'s own join finishes', () => {
  it('stops the interval sweep and still presents over a connection that replaces one', async () => {
    // The reproduction. The membership loop latching done is read off THIS machine's
    // database, so it says nothing about what any other machine can see — and a machine
    // that missed the binding's commit refuses this peer on the database protocols AND
    // leaves it out of its own cohorts, so it can never read the binding it is missing.
    // Stopping the presenter outright at done therefore left a bound machine with no way
    // to be served by such a peer: a two-machine strand woken from hibernation stayed
    // wedged for a whole five-minute re-read interval, and the joiner's rows never
    // arrived (`a-woken-closed-strand-machine-refuses-on-evidence-it-does-not-have`).
    // Both halves are asserted: the interval is gone, the offer a new connection prompts
    // is not.
    const member = freshKeyPair();
    const judge = await judgeOver([member.publicKeyB64]);
    const service = answeringAtOnce(judge);
    const own = await receiverPeerId();
    const peer = await receiverPeerId();
    let connectionId = 'conn-1';
    let dials = 0;
    let onIdentify: ((evt: CustomEvent<IdentifyResult>) => void) | undefined;
    const node = {
      peerId: own,
      getConnections: () => [{ remotePeer: peer, id: connectionId }],
      addEventListener: (_type: string, fn: (evt: CustomEvent<IdentifyResult>) => void) => { onIdentify = fn; },
      removeEventListener: () => {},
      dial: async () => {
        dials++;
        return admitConnection(service, own.toString(), connectionId);
      }
    } as unknown as Libp2p;
    const scheduler = fakeScheduler();
    const presenter = new StrandAdmissionPresenter({
      strandId: STRAND,
      node,
      provingKeys: () => [member],
      repeatMs: SWEEP_MS,
      scheduler
    });

    presenter.start();
    await vi.waitFor(() => expect(scheduler.delays()).toEqual([SWEEP_MS]));
    expect(dials).toBe(1);

    // The membership loop has latched done: this machine's binding is in place HERE.
    presenter.stopSweeping();
    expect(scheduler.delays(), 'the interval sweep is still armed').toEqual([]);

    // The peer's own view of the strand is behind, and the connection it had has been
    // replaced — the one event that is evidence something has changed.
    connectionId = 'conn-2';
    identifyOn(onIdentify, peer, 'conn-2');
    await vi.waitFor(() => expect(dials).toBe(2));
    await flushTail();
    expect(scheduler.armed(), 'a granted offer armed something').toBe(0);

    presenter.stop();
  });
});

describe('StrandAdmissionPresenter — a key this machine acquires after it started', () => {
  it('starts quiet with no key to prove with, and presents as soon as one is staged', async () => {
    // The reproduction for the first half of gotchoices/sereus#75: whether the presenter
    // ran at all was decided from the keys held at launch, and the machine a joined
    // closed strand is STARTED on is often not the one the join was performed on. So the
    // invitation staged when the pending-join row replicates here, and the party's own
    // membership key arriving the same way, reached a presenter that had already decided
    // to present nothing until the next launch.
    const member = freshKeyPair();
    const judge = await judgeOver([member.publicKeyB64]);
    const service = answeringAtOnce(judge);
    const own = await receiverPeerId();
    const peer = await receiverPeerId();
    const keys: Ed25519KeyPair[] = [];
    let dials = 0;
    let onIdentify: ((evt: CustomEvent<IdentifyResult>) => void) | undefined;
    const node = {
      peerId: own,
      getConnections: () => [{ remotePeer: peer, id: 'conn-1' }],
      addEventListener: (_type: string, fn: (evt: CustomEvent<IdentifyResult>) => void) => { onIdentify = fn; },
      removeEventListener: () => {},
      dial: async () => {
        dials++;
        return admitConnection(service, own.toString(), 'conn-1');
      }
    } as unknown as Libp2p;
    const scheduler = fakeScheduler();
    const presenter = new StrandAdmissionPresenter({
      strandId: STRAND,
      node,
      provingKeys: () => keys,
      repeatMs: SWEEP_MS,
      scheduler
    });

    presenter.start();
    // Listening and sweeping rather than inert, and quiet with it: an empty key list
    // mints no proof, so the launch pass opened no stream and armed no rung.
    await vi.waitFor(() => expect(scheduler.delays()).toEqual([SWEEP_MS]));
    expect(onIdentify).toBeDefined();
    expect(dials).toBe(0);

    // A peer identifying is no different while there is nothing to present.
    identifyOn(onIdentify, peer, 'conn-1');
    await flushTail();
    expect(dials).toBe(0);

    // The invitation lands, and the kick `notifyMembershipInviteStaged` makes presents it
    // now — no sweep has come due, and at this cadence none would for eleven days.
    keys.push(member);
    presenter.sweepNow('a fresh invitation');
    await vi.waitFor(() => {
      expect(judge.isAdmitted(own.toString())).toBe(true);
      // One sweep timer, not two: the kick's pass replaced the pending interval rather
      // than arming a second cadence beside it.
      expect(scheduler.armed()).toBe(1);
    });
    expect(dials).toBe(1);

    presenter.stop();
  });

  it('advances a ladder whose rung finds no key, and presents on the next rung once one arrives', async () => {
    // The window between a joiner's invitation being spent and the party's own
    // membership key replicating here: the key list is empty when the rung comes due.
    // The rung used to drop the ladder and wait out the sweep — fifteen minutes, where
    // the next rung is at most one.
    const invite = freshKeyPair();
    const member = freshKeyPair();
    // The invitation's key is placeable nowhere, so the first presentation is refused and
    // the party's key is what finally places.
    const judge = await judgeOver([member.publicKeyB64]);
    const service = answeringAtOnce(judge);
    const own = await receiverPeerId();
    const peer = await receiverPeerId();
    let keys: Ed25519KeyPair[] = [invite];
    let dials = 0;
    const node = {
      peerId: own,
      getConnections: () => [{ remotePeer: peer, id: 'conn-1' }],
      addEventListener: () => {},
      removeEventListener: () => {},
      dial: async () => {
        dials++;
        return admitConnection(service, own.toString(), 'conn-1');
      }
    } as unknown as Libp2p;
    const scheduler = fakeScheduler();
    const presenter = new StrandAdmissionPresenter({
      strandId: STRAND,
      node,
      provingKeys: () => keys,
      repeatMs: SWEEP_MS,
      scheduler
    });

    presenter.start();
    await vi.waitFor(() => expect(scheduler.delays()).toEqual([STRAND_ADMISSION_RETRY_INTERVAL_MS, SWEEP_MS]));
    expect(dials).toBe(1);

    // The invitation is spent and nothing has replaced it yet. The rung presents nothing
    // and arms the next one, where it used to leave the ladder for the sweep to find.
    keys = [];
    scheduler.fire();
    await vi.waitFor(() => expect(scheduler.delays()).toEqual([SWEEP_MS, STRAND_ADMISSION_RETRY_INTERVAL_MS * 2]));
    expect(dials).toBe(1);

    // The party's key arrives, by replication rather than through either kick, and the
    // armed rung is what presents it.
    keys = [member];
    scheduler.fire();
    await vi.waitFor(() => expect(judge.isAdmitted(own.toString())).toBe(true));
    expect(dials).toBe(2);

    presenter.stop();
  });
});

describe('StrandAdmissionPresenter — reporting a peer that is not admitting this machine', () => {
  it('reports a stalled ladder once, at the rung that reaches the cap', async () => {
    // Every outcome on this side was log-only, so a join stuck because the machines it
    // must reach all keep refusing its proof looked exactly like a slow link. A ladder
    // climbing all the way to its cap is the evidence that tells the two apart, and the
    // cap is the threshold the doubling sizes: the launch pass and six rungs.
    const judge = await judgeOver([], false);
    const service = answeringAtOnce(judge);
    const own = await receiverPeerId();
    const peer = await receiverPeerId();
    let dials = 0;
    const stalls: StrandAdmissionStall[] = [];
    const node = {
      peerId: own,
      getConnections: () => [{ remotePeer: peer, id: 'conn-1' }],
      addEventListener: () => {},
      removeEventListener: () => {},
      dial: async () => {
        dials++;
        return admitConnection(service, own.toString(), 'conn-1');
      }
    } as unknown as Libp2p;
    const scheduler = fakeScheduler();
    const presenter = new StrandAdmissionPresenter({
      strandId: STRAND,
      node,
      provingKeys: () => [freshKeyPair()],
      repeatMs: SWEEP_MS,
      scheduler,
      onStalled: (stall) => stalls.push(stall)
    });

    presenter.start();
    for (const rungMs of [0, 1, 2, 3, 4, 5].map((rung) => STRAND_ADMISSION_RETRY_INTERVAL_MS * 2 ** rung)) {
      await vi.waitFor(() => expect(scheduler.delays()).toContain(rungMs));
      scheduler.fire();
    }

    // Seven presentations, none granted, and the eighth is a minute out: that is the
    // report, carrying the peer that is refusing and its last answer.
    await vi.waitFor(() => expect(scheduler.delays()).toContain(STRAND_ADMISSION_MAX_RETRY_INTERVAL_MS));
    expect(dials).toBe(7);
    expect(stalls).toEqual([{ peerId: peer.toString(), outcome: 'unavailable', attempts: 7 }]);

    // Once per ladder: the capped rung keeps presenting, and says nothing further.
    scheduler.fire();
    await vi.waitFor(() => expect(dials).toBe(8));
    expect(stalls.length).toBe(1);

    presenter.stop();
  });
});

/** The peer id a recorded dial target names, whether it was a peer id or a group of its addresses. */
function dialedPeerId(target: PeerId | Multiaddr[]): string {
  if (!Array.isArray(target)) {
    return target.toString();
  }
  const p2p = target[0]!.getComponents().find((component) => component.name === 'p2p');
  return p2p?.value ?? '<addresses naming no peer>';
}
