/**
 * Closed-strand admission proofs: how a machine shows a strand's other machines
 * that it has a claim on the strand, and the short-lived in-memory grants that
 * remember a proof that was placed.
 *
 * A closed strand's membership rows are the durable statement of who belongs
 * (`strand-revocation-enforcer.ts` derives the admitted and revoked peer sets
 * from them). They are not enough on their own: the very first machine of a
 * joining party has no `MemberPeer` binding anywhere yet, and its first sync
 * must travel through the machines that would be judging it. A proof is the
 * in-band answer — the same authority the rows carry, presented live over a
 * stream instead of waiting for replication.
 *
 * ## What a proof is
 *
 * A signature by an ed25519 key the receiving machine can PLACE in its own
 * snapshot, over the three fields {@link STRAND_ADMISSION_PROOF_DOMAIN},
 * the strand id and the peer id being admitted. Two kinds of key place:
 *
 * - **A live `Strand.Member` key.** Not a weaker claim than a binding — it is
 *   the same authority, since a `MemberPeer` binding is that key's own signed
 *   statement about a peer id (`registerMemberPeer`). A member that proves a
 *   peer id delegates nothing it could not delegate durably by writing the
 *   binding; {@link MAX_STRAND_ADMISSION_GRANTS_PER_KEY} bounds the breadth.
 * - **A redeemable `Strand.Invite` key.** The strand's own manager has already
 *   consented to admit whoever holds it (and the three redeemability rules —
 *   not consumed, not cancelled, not expired — are the same gates a redemption
 *   would hit; `listOutstandingInvites` owns them). This is the kind that
 *   covers a joining party's first machine and a removed party handed a fresh
 *   invitation.
 *
 * What the proof deliberately does NOT carry: a challenge or a nonce. It is
 * replayable by anyone who captures it — and useless to them, because it names
 * one peer id and libp2p's encrypted handshake already established that the
 * peer on the other end of the stream holds that peer id's private key. Binding
 * the proof to the presenting peer is therefore the receiver's one remaining
 * check, and it lives in the handler that holds the connection
 * (`strand-admission-protocol.ts`), not here.
 *
 * ## What a placed proof buys
 *
 * A {@link StrandAdmissionGrants} entry for one peer id, for
 * {@link STRAND_ADMISSION_GRANT_TTL_MS}. In-memory and session-scoped by
 * design: a grant is evidence this machine was shown, not evidence the strand
 * recorded, so it must not outlive the transport it was proved over. A lapse is
 * self-healing — the prover re-presents, and by then its binding has usually
 * replicated and no grant is needed at all.
 *
 * Nothing in this module consults the strand's database or a clock it was not
 * given: {@link verifyAdmissionProof} is pure, and the grant store takes `now`
 * so expiry is testable without fake timers. Both are read from inside libp2p
 * gates, where an await against the database would deadlock.
 */

import debug from 'debug';
import type { Ed25519KeyPair } from './ed25519-key.js';
import { signStrandApproval, verifyStrandApproval } from './strand-membership-writer.js';

const log = debug('sereus:cadre:strand-admission-proof');

/**
 * Domain tag every admission proof signs first. Versioned so a later change to
 * the signed fields is a deliberate migration rather than a silent one: a proof
 * minted under `v1` cannot verify under a `v2` that adds a field.
 */
export const STRAND_ADMISSION_PROOF_DOMAIN = 'sereus.strand-admission.v1';

/**
 * How long one proven admission grant stands without being re-proved.
 *
 * It has to outlast the slowest legitimate case it exists for: a joiner's first
 * sync (`CadreNodeConfig.strandFirstSync.timeoutMs`, six minutes by default —
 * `DEFAULT_STRAND_FIRST_SYNC_TIMEOUT_MS`), plus
 * its membership loop's redemption ladder, plus the `MemberPeer` write that
 * makes the grant unnecessary. Thirty minutes covers that with room, and
 * over-shooting costs little: a lapse is self-healing because the prover
 * re-presents, so the TTL is sized to avoid a MID-JOIN lapse, not to expire
 * promptly.
 *
 * NOTE: this is also the longest a grant outlives the authority behind it. A
 * grant is placed once and never re-checked, so a key removed or an invitation
 * cancelled after the fact leaves the peer id it proved admitted until the TTL
 * runs out. Bounded and deliberate, and the same posture `DelegateAdmissionStore`
 * takes (`delegate-admission.ts`): the deny set always wins over a grant, so a
 * removed party's own recorded machines are cut at once, and what lingers is only
 * an UNCLAIMED peer id a since-removed key had vouched for. If that window ever
 * needs closing, drop every grant whose proving key left the snapshot on refresh —
 * do not shorten the TTL, which would reintroduce mid-join lapses.
 */
export const STRAND_ADMISSION_GRANT_TTL_MS = 30 * 60_000;

/**
 * Cap on live grants per proving key (soonest-expiry evicted first). This is
 * what bounds a single member or invitation holder handing stream access to a
 * fleet of peer ids — a party runs a handful of machines, not eight.
 */
export const MAX_STRAND_ADMISSION_GRANTS_PER_KEY = 8;

/** Cap on live grants in total (soonest-expiry evicted first). */
export const MAX_STRAND_ADMISSION_GRANTS = 64;

/** A machine's signed claim on a closed strand, as it travels on the wire. */
export interface StrandAdmissionProof {
  /** The strand the claim is about. */
  strandId: string;
  /** The peer id the proof admits — must be the peer that presented it. */
  peerId: string;
  /** The proving key's public half: a member key or an invitation key, base64url. */
  publicKey: string;
  /**
   * Base64url ed25519 signature over the variadic digest of
   * `[`{@link STRAND_ADMISSION_PROOF_DOMAIN}`, strandId, peerId]`.
   */
  signature: string;
}

/** What a proof turned out to be — see the module doc for why these two kinds. */
export type StrandAdmissionProofKind = 'member' | 'invite';

/**
 * The slice of a membership snapshot a proof is placed against.
 * `StrandRevocationRows` satisfies it structurally, so the enforcer passes its
 * last-read rows straight in.
 */
export interface StrandAdmissionKeys {
  /** Every live `Strand.Member.Key`. */
  memberKeys: ReadonlySet<string>;
  /** The public key of every invitation that can still be redeemed. */
  redeemableInviteKeys: ReadonlySet<string>;
}

/**
 * The digest elements a proof signs, in order. One place owns the field order so
 * the signer and the verifier cannot drift apart.
 */
function admissionProofFields(strandId: string, peerId: string): readonly string[] {
  return [STRAND_ADMISSION_PROOF_DOMAIN, strandId, peerId];
}

/**
 * Mint a proof admitting `peerId` on `strandId`, signed by `keyPair` — a party's
 * membership keypair, or the keypair of a staged invitation.
 *
 * Signs through {@link signStrandApproval}, the same variadic-digest construction
 * every `Strand.*` approval uses, so a proof's encoding matches everything else
 * this layer signs.
 */
export function signAdmissionProof(
  strandId: string,
  peerId: string,
  keyPair: Ed25519KeyPair
): StrandAdmissionProof {
  return {
    strandId,
    peerId,
    publicKey: keyPair.publicKeyB64,
    signature: signStrandApproval(admissionProofFields(strandId, peerId), keyPair.privateKeyB64)
  };
}

/**
 * What `proof` proves against `keys`, or false when it proves nothing this
 * machine can place. Pure: no database, no clock, nothing but its arguments.
 *
 * Checks, in order: the proof is about `strandId`; the proving key is one this
 * snapshot can place (a live member key, else a redeemable invitation key); the
 * signature holds over `[domain, strandId, peerId]`.
 *
 * It does NOT check that `proof.peerId` is the peer that presented the proof.
 * That check needs the connection, so it belongs to the caller
 * (`strand-admission-protocol.ts`) — and without it a proof places for whatever
 * peer id it names, which is why no caller may skip it.
 */
export function verifyAdmissionProof(
  proof: StrandAdmissionProof,
  strandId: string,
  keys: StrandAdmissionKeys
): StrandAdmissionProofKind | false {
  if (proof.strandId !== strandId) {
    log('Proof names strand %s, not %s — refusing', proof.strandId, strandId);
    return false;
  }
  const kind = proofKeyKind(proof.publicKey, keys);
  if (!kind) {
    log('Proof key %s is neither a live member nor a redeemable invitation — refusing', proof.publicKey);
    return false;
  }
  if (!signatureHolds(proof)) {
    return false;
  }
  return kind;
}

/** Which half of the snapshot places `publicKey`, member first; false if neither does. */
function proofKeyKind(publicKey: string, keys: StrandAdmissionKeys): StrandAdmissionProofKind | false {
  if (keys.memberKeys.has(publicKey)) {
    return 'member';
  }
  return keys.redeemableInviteKeys.has(publicKey) ? 'invite' : false;
}

/**
 * Does `proof`'s signature verify over its own fields? Contained: the proof is
 * untrusted input, and a malformed base64url key or signature makes the crypto
 * plugin THROW rather than return false, which must read as "refused" and never
 * escape into the stream handler.
 */
function signatureHolds(proof: StrandAdmissionProof): boolean {
  try {
    return verifyStrandApproval(
      admissionProofFields(proof.strandId, proof.peerId),
      proof.signature,
      proof.publicKey
    );
  } catch (error) {
    log('Proof signature could not be checked (malformed key or signature) — refusing: %o', error);
    return false;
  }
}

/** One recorded admission grant. */
interface StrandAdmissionGrant {
  /** The member or invitation key whose signature placed this peer id. */
  provingKey: string;
  /** Epoch ms after which the grant is inert. */
  expiresAt: number;
}

/**
 * In-memory store of placed admission grants, keyed by PEER ID so re-proving the
 * same peer id refreshes one entry rather than accumulating — a prover that
 * re-presents on every peer-connect cannot grow the store. Expired entries are
 * pruned lazily on every read and write; injectable `now` keeps expiry testable
 * without fake timers. A close parallel of `DelegateAdmissionStore`
 * (`delegate-admission.ts`), deliberately: same caps-with-eviction shape, same
 * session-scoped lifetime, different key.
 *
 * NOTE: that parallel is now a duplicate — `size`, `clear`, `prune` and
 * `evictAtCap` are the same code in both classes, and only `grant` and `has`
 * differ. Two copies of 40 lines is cheaper than the indirection that would
 * remove them; a THIRD store of this shape is the point at which to extract a
 * shared TTL-with-caps base and have both of these extend it. That third store
 * now exists (`StrandRefusalReports` in `strand-refusal-report.ts`), so the
 * extraction is due: ticket `debt-ttl-with-caps-store-copied-three-times`.
 */
export class StrandAdmissionGrants {
  private readonly grants = new Map<string, StrandAdmissionGrant>();
  private readonly ttlMs: number;

  constructor(ttlMs: number = STRAND_ADMISSION_GRANT_TTL_MS) {
    this.ttlMs = ttlMs;
  }

  /** Number of live (unexpired at last prune) grants — test/diagnostic surface. */
  get size(): number {
    return this.grants.size;
  }

  /**
   * Record (or refresh) a grant admitting `peerId`, proved by `provingKey`,
   * valid for the store's TTL from `now`. Enforces
   * {@link MAX_STRAND_ADMISSION_GRANTS_PER_KEY} and
   * {@link MAX_STRAND_ADMISSION_GRANTS}, evicting the soonest-expiry grant
   * first — biased against the stalest claim, never against the fresh proof.
   *
   * A key TAKING OVER a peer id another key had granted still pays the per-key
   * cap, even though the store's size does not change: without that, a key
   * could exceed its own cap by re-proving peer ids its neighbours placed.
   */
  grant(provingKey: string, peerId: string, now: number = Date.now()): void {
    this.prune(now);
    const existing = this.grants.get(peerId);
    if (existing?.provingKey !== provingKey) {
      this.evictAtCap(MAX_STRAND_ADMISSION_GRANTS_PER_KEY, (g) => g.provingKey === provingKey);
    }
    if (existing === undefined) {
      this.evictAtCap(MAX_STRAND_ADMISSION_GRANTS, () => true);
    }
    this.grants.set(peerId, { provingKey, expiresAt: now + this.ttlMs });
    log('Admission grant recorded: %s proved by %s (%d live)', peerId, provingKey, this.grants.size);
  }

  /** Is `peerId` covered by a live grant? Prunes expired entries as it goes. */
  has(peerId: string, now: number = Date.now()): boolean {
    this.prune(now);
    return this.grants.has(peerId);
  }

  /**
   * Drop every grant. Called when the owning runtime is released: a grant is
   * scoped to the transport it was proved over, and outliving it would admit a
   * peer id against a session that no longer exists.
   */
  clear(): void {
    this.grants.clear();
  }

  /** Drop every grant whose expiry has passed. */
  private prune(now: number): void {
    for (const [peerId, grant] of this.grants) {
      if (grant.expiresAt <= now) {
        this.grants.delete(peerId);
      }
    }
  }

  /**
   * If the grants matching `filter` are at `cap`, evict the soonest-expiry one
   * among them to make room for the insert the caller is about to do.
   */
  private evictAtCap(cap: number, filter: (grant: StrandAdmissionGrant) => boolean): void {
    let count = 0;
    let victimPeerId: string | undefined;
    let victimExpiry = Number.POSITIVE_INFINITY;
    for (const [peerId, grant] of this.grants) {
      if (!filter(grant)) {
        continue;
      }
      count++;
      if (grant.expiresAt < victimExpiry) {
        victimExpiry = grant.expiresAt;
        victimPeerId = peerId;
      }
    }
    if (count >= cap && victimPeerId !== undefined) {
      this.grants.delete(victimPeerId);
      log('Admission grant cap %d hit — evicted soonest-expiry grant for %s', cap, victimPeerId);
    }
  }
}
