import { describe, it, expect } from 'vitest';
import {
  StrandAdmissionGrants,
  signAdmissionProof,
  verifyAdmissionProof,
  STRAND_ADMISSION_GRANT_TTL_MS,
  MAX_STRAND_ADMISSION_GRANTS_PER_KEY,
  MAX_STRAND_ADMISSION_GRANTS,
  type StrandAdmissionKeys
} from '../src/strand-admission-proof.js';
import { freshKeyPair } from './strand-spec-helpers.js';

/**
 * Unit coverage for the closed-strand admission proof: what a receiving machine
 * will and will not place, and the grant store a placed proof writes to.
 *
 * Both halves are pure — no database, no libp2p, no real clock. What the
 * verifier deliberately does NOT check (that the proof's peer id is the peer
 * that presented it) belongs to the stream handler that holds the connection,
 * and is covered with that handler (`strand-admission-proof-protocol`); the
 * enforcer side of a placed proof is in `strand-revocation-enforcer.spec.ts`.
 */

const STRAND = 'strand-under-test';
const PEER = 'peer-presenting-the-proof';
const T0 = 1_000_000; // arbitrary epoch base; the store only compares `now` values

function keysOf(memberKeys: string[], redeemableInviteKeys: string[] = []): StrandAdmissionKeys {
  return { memberKeys: new Set(memberKeys), redeemableInviteKeys: new Set(redeemableInviteKeys) };
}

describe('verifyAdmissionProof', () => {
  it('places a live member key as a member claim', () => {
    const member = freshKeyPair();
    const proof = signAdmissionProof(STRAND, PEER, member);

    expect(verifyAdmissionProof(proof, STRAND, keysOf([member.publicKeyB64]))).toBe('member');
  });

  it('places a redeemable invitation key as an invite claim', () => {
    // The kind that covers a joining party's first machine: no Member row for it
    // exists anywhere yet, and the manager already consented by issuing this.
    const invite = freshKeyPair();
    const proof = signAdmissionProof(STRAND, PEER, invite);

    expect(verifyAdmissionProof(proof, STRAND, keysOf([], [invite.publicKeyB64]))).toBe('invite');
  });

  it('refuses a key in neither set — a removed member, a spent invitation, a stranger', () => {
    const stranger = freshKeyPair();
    const proof = signAdmissionProof(STRAND, PEER, stranger);

    // `listOutstandingInvites` owns the consumed/cancelled/expired rules and has
    // its own tests; what this pins is that a key outside the sets it produced
    // proves nothing, however well the signature verifies.
    expect(verifyAdmissionProof(proof, STRAND, keysOf([], []))).toBe(false);
  });

  it('refuses a proof minted for a different strand', () => {
    const member = freshKeyPair();
    const proof = signAdmissionProof('some-other-strand', PEER, member);

    expect(verifyAdmissionProof(proof, STRAND, keysOf([member.publicKeyB64]))).toBe(false);
  });

  it('refuses a tampered signature, and a tampered peer id with it', () => {
    const member = freshKeyPair();
    const keys = keysOf([member.publicKeyB64]);
    const proof = signAdmissionProof(STRAND, PEER, member);

    expect(verifyAdmissionProof({ ...proof, signature: `${proof.signature.slice(0, -2)}xy` }, STRAND, keys)).toBe(false);
    // The peer id is inside the signed digest, so swapping it invalidates the
    // signature — a captured proof cannot be re-pointed at another machine.
    expect(verifyAdmissionProof({ ...proof, peerId: 'some-other-peer' }, STRAND, keys)).toBe(false);
  });

  it('refuses rather than throwing when the signature or key is not valid base64url', () => {
    // The proof is untrusted wire input; the crypto plugin throws on malformed
    // encodings, and that must read as a refusal inside a stream handler.
    const member = freshKeyPair();
    const proof = signAdmissionProof(STRAND, PEER, member);

    expect(verifyAdmissionProof({ ...proof, signature: 'not~valid~base64url' }, STRAND, keysOf([member.publicKeyB64]))).toBe(false);
    expect(verifyAdmissionProof({ ...proof, publicKey: 'not~a~key' }, STRAND, keysOf(['not~a~key']))).toBe(false);
  });
});

describe('StrandAdmissionGrants', () => {
  it('admits a granted peer id and nobody else', () => {
    const grants = new StrandAdmissionGrants();
    grants.grant('proving-key', 'peer-X', T0);

    expect(grants.has('peer-X', T0)).toBe(true);
    expect(grants.has('peer-Y', T0)).toBe(false);
    expect(grants.has('proving-key', T0)).toBe(false);
  });

  it('expires a grant after the TTL and prunes it from the store', () => {
    const grants = new StrandAdmissionGrants();
    grants.grant('proving-key', 'peer-X', T0);

    expect(grants.has('peer-X', T0 + STRAND_ADMISSION_GRANT_TTL_MS - 1)).toBe(true);
    expect(grants.has('peer-X', T0 + STRAND_ADMISSION_GRANT_TTL_MS)).toBe(false);
    expect(grants.size).toBe(0);
  });

  it('re-proving the same peer id refreshes one entry rather than accumulating', () => {
    const grants = new StrandAdmissionGrants();
    grants.grant('proving-key', 'peer-X', T0);
    const half = T0 + STRAND_ADMISSION_GRANT_TTL_MS / 2;
    grants.grant('proving-key', 'peer-X', half);

    expect(grants.size).toBe(1);
    // Past the original expiry, inside the refreshed one.
    expect(grants.has('peer-X', T0 + STRAND_ADMISSION_GRANT_TTL_MS + 1)).toBe(true);
    expect(grants.has('peer-X', half + STRAND_ADMISSION_GRANT_TTL_MS)).toBe(false);
  });

  it('caps grants per proving key, evicting the soonest-expiry grant of THAT key', () => {
    const grants = new StrandAdmissionGrants();
    // Staggered expirations: peer-0's grant expires soonest.
    for (let i = 0; i < MAX_STRAND_ADMISSION_GRANTS_PER_KEY; i++) {
      grants.grant('key-A', `peer-${i}`, T0 + i);
    }
    grants.grant('key-B', 'peer-B', T0);
    grants.grant('key-A', 'peer-overflow', T0 + 1000);

    expect(grants.has('peer-0', T0 + 1000)).toBe(false); // key-A's soonest evicted
    expect(grants.has('peer-1', T0 + 1000)).toBe(true);
    expect(grants.has('peer-overflow', T0 + 1000)).toBe(true);
    expect(grants.has('peer-B', T0 + 1000)).toBe(true); // another key's grant untouched
  });

  it('caps grants in total across every proving key', () => {
    const grants = new StrandAdmissionGrants();
    // One peer id per key, so only the TOTAL cap can bite.
    for (let i = 0; i < MAX_STRAND_ADMISSION_GRANTS; i++) {
      grants.grant(`key-${i}`, `peer-${i}`, T0 + i);
    }
    expect(grants.size).toBe(MAX_STRAND_ADMISSION_GRANTS);

    grants.grant('key-fresh', 'peer-fresh', T0 + 1_000_000);

    expect(grants.size).toBe(MAX_STRAND_ADMISSION_GRANTS);
    expect(grants.has('peer-0', T0 + 1_000_000)).toBe(false); // soonest-expiry evicted
    expect(grants.has('peer-fresh', T0 + 1_000_000)).toBe(true);
  });

  it('charges the per-key cap when a key takes over a peer id another key granted', () => {
    // Otherwise a key could exceed its own cap by re-proving peer ids its
    // neighbours placed — the store's size would not change, so a size-only
    // check would never notice.
    const grants = new StrandAdmissionGrants();
    for (let i = 0; i < MAX_STRAND_ADMISSION_GRANTS_PER_KEY; i++) {
      grants.grant('key-A', `peer-${i}`, T0 + i);
    }
    grants.grant('key-B', 'peer-taken', T0);

    grants.grant('key-A', 'peer-taken', T0 + 1000);

    expect(grants.has('peer-taken', T0 + 1000)).toBe(true);
    expect(grants.has('peer-0', T0 + 1000)).toBe(false); // key-A still paid for the new claim
  });

  it('clear() drops every grant — the owning runtime is being released', () => {
    const grants = new StrandAdmissionGrants();
    grants.grant('key-A', 'peer-X', T0);
    grants.grant('key-B', 'peer-Y', T0);

    grants.clear();

    expect(grants.size).toBe(0);
    expect(grants.has('peer-X', T0)).toBe(false);
  });
});
