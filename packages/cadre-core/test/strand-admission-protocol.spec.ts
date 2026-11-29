import { describe, it, expect } from 'vitest';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import type { Libp2p, PeerId } from '@libp2p/interface';
import {
  StrandAdmissionService,
  presentAdmissionProof,
  type StrandAdmissionJudge,
  type StrandAdmitResponse
} from '../src/strand-admission-protocol.js';
import { signAdmissionProof, type StrandAdmissionProof } from '../src/strand-admission-proof.js';
import { StrandRevocationEnforcer, type StrandRevocationRows } from '../src/strand-revocation-enforcer.js';
import { frameMessage, decodeFrames, duplexPair, CapturingStream, PausableStream } from './wake-stream-helpers.js';
import { freshKeyPair } from './strand-spec-helpers.js';

/**
 * Coverage for the receiver of the closed-strand admission exchange: what it
 * grants, what it refuses, and what it does with a request it cannot read.
 *
 * The judge is a REAL `StrandRevocationEnforcer` over an injected row read, so a
 * granted proof is one that actually moved `isAdmitted` — the proof format and
 * the grant store's own caps and expiry are covered in
 * `strand-admission-proof.spec.ts` and `strand-revocation-enforcer.spec.ts`.
 */

const STRAND = 'strand-under-test';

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

function serviceOver(judge: StrandAdmissionJudge, maxConcurrent?: number): StrandAdmissionService {
  return new StrandAdmissionService({ strandId: STRAND, judge, ...(maxConcurrent !== undefined && { maxConcurrent }) });
}

/** Invoke the private read→decide→reply stream handler, as the strand-addr spec does. */
function runHandleStream(service: StrandAdmissionService, stream: unknown, remotePeerId: string): Promise<void> {
  return (service as unknown as { handleStream(s: unknown, p: string): Promise<void> })
    .handleStream(stream, remotePeerId);
}

describe('the admission exchange, client to receiver', () => {
  it('grants a live member key\'s proof and admits the peer that presented it', async () => {
    // The whole round trip over a loopback stream pair: the client's request framing,
    // the receiver's reply framing, the peer-id binding, and the grant the placement
    // records — which is the only thing that makes `isAdmitted` say yes for a peer
    // with no binding.
    const member = freshKeyPair();
    const judge = await judgeOver([member.publicKeyB64]);
    const service = serviceOver(judge);
    const proverKey = await generateKeyPair('Ed25519');
    const prover = peerIdFromPrivateKey(proverKey);
    const node = {
      peerId: prover,
      dialProtocol: async () => {
        const { clientStream, serverStream } = duplexPair();
        void runHandleStream(service, serverStream, prover.toString());
        return clientStream;
      }
    } as unknown as Libp2p;

    const proof = signAdmissionProof(STRAND, prover.toString(), member);
    const outcome = await presentAdmissionProof(node, await receiverPeerId(), proof);

    expect(outcome).toBe('granted');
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

  it('refuses a tampered signature', async () => {
    const member = freshKeyPair();
    const judge = await judgeOver([member.publicKeyB64]);
    const peerId = await freshPeerId();
    const proof = signAdmissionProof(STRAND, peerId, member);
    const tampered: StrandAdmissionProof = { ...proof, signature: flipLastChar(proof.signature) };

    const status = serviceOver(judge).decide(tampered, peerId);

    expect(status).toBe('refused');
    expect(judge.grantCount).toBe(0);
  });

  it('refuses a key the snapshot cannot place', async () => {
    // A stranger's key, a removed member's, or a spent invitation's: all the same
    // answer, because all of them are absent from both halves of the snapshot.
    const stranger = freshKeyPair();
    const judge = await judgeOver([freshKeyPair().publicKeyB64]);
    const peerId = await freshPeerId();

    const status = serviceOver(judge).decide(signAdmissionProof(STRAND, peerId, stranger), peerId);

    expect(status).toBe('refused');
    expect(judge.grantCount).toBe(0);
  });

  it('answers unavailable before any membership read has succeeded', async () => {
    // Not `refused`: the key sets are empty, so every proof would refuse, and the
    // prover must come back rather than give up. The flip to an allowlist
    // (`strand-closed-admission-is-an-allowlist`) relies on this distinction.
    const member = freshKeyPair();
    const judge = await judgeOver([member.publicKeyB64], false);
    const peerId = await freshPeerId();

    const status = serviceOver(judge).decide(signAdmissionProof(STRAND, peerId, member), peerId);

    expect(status).toBe('unavailable');
    expect(judge.grantCount).toBe(0);
  });
});

/** Change the last character of a base64url value to something else in the alphabet. */
function flipLastChar(value: string): string {
  const last = value.slice(-1);
  return `${value.slice(0, -1)}${last === 'A' ? 'B' : 'A'}`;
}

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
      }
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
