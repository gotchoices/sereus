description: A machine serving an invitation-only workspace will soon need to answer "may this machine read and write here?" instead of only "has this machine been thrown out?". This adds the facts and the signature check behind that answer, and changes nobody's access yet.
architecture: docs/strands/membership.md
files: packages/cadre-core/src/strand-revocation-enforcer.ts, packages/cadre-core/src/strand-membership-writer.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/delegate-admission.ts, packages/cadre-core/test/strand-revocation-enforcer.spec.ts
difficulty: medium
----

# The strand's admission judge gets its facts

A closed strand's machines keep an in-memory snapshot of the membership rows and refuse the machines of a party that was removed (`strand-revocation-enforcer.ts`, the deny set). Three more tickets turn that into an allowlist — a machine with no recorded claim on the strand is refused rather than served. This ticket lands only the facts and the pure functions: the snapshot learns which machines are claimed and which invitations can still be redeemed, and a new verifier decides whether a signature proves a claim. **Nothing in this ticket changes who is admitted**: no connection gate, stream gate or cohort predicate reads the new fields, and the existing test suite must pass unchanged.

The whole design, including why the later tickets need what this one builds, is in the handoff section at the bottom of `3-strand-closed-admission-is-an-allowlist`. Read it before starting.

## What the snapshot gains

`StrandRevocationRows` is what one refresh reads. It gains one field:

```ts
export interface StrandRevocationRows {
	/** Every live `Strand.Member.Key`. */
	memberKeys: ReadonlySet<string>;
	/** Every `Strand.MemberPeer` row (live-membered and orphaned alike). */
	bindings: readonly StrandMemberPeerBinding[];
	/** The public key of every invitation that can still be redeemed here. */
	redeemableInviteKeys: ReadonlySet<string>;
}
```

`readStrandRevocationRows` fills it from `listOutstandingInvites` (`strand-membership-writer.ts`), which already applies the three rules — not consumed, not cancelled, not expired — against the same canonical datetime encoding the rows are stored in. Reuse it rather than rescanning the three tables by hand.

**Scan order stays bindings-first.** The existing comment on `readStrandRevocationRows` explains why reading `Strand.MemberPeer` before `Strand.Member` is load-bearing (a join that commits between the two scans must not be read as a revocation). Keep that pair in that order and put the invitation scans **after** both, so neither is disturbed. A newly issued invitation that a refresh reads too early is simply absent from that snapshot, and the next refresh — which the extended watch below raises for exactly that write — picks it up.

The refresh now does five whole-table scans instead of two. Extend the existing `NOTE:` on the function to say five and keep its conclusion (the fix, if these tables ever grow, is a reliable filtered read, not a bigger scan).

## What the derivation gains

`deriveRevokedPeerIds` becomes a derivation of two disjoint sets, returned together:

- **admitted** — every peer id with at least one binding whose member key has a live `Member` row.
- **revoked** — every peer id with at least one orphaned binding and no live-membered one (exactly today's set, unchanged).

The two are disjoint by construction: a peer id bound under both a live and a dead member key lands in `admitted` and is already excluded from today's deny set by the same rule. State that as the invariant in the doc comment, because the gate flip in ticket 3 relies on it — the judge never has to decide which of two verdicts wins.

A peer id in neither set is **unclaimed**: today that means "served", from ticket 3 on it means "refused".

## The readiness flag

The enforcer gains `ready`, false until its first successful `readRows`. Once true it never goes back: a later failed read keeps the previous snapshot (today's behaviour) and keeps `ready` true, because the snapshot it kept is still the best evidence this machine holds.

`ready` exists because the snapshot cannot be read before the strand's database is published, and the database cannot be built without talking to the strand's other machines. So every launch has a window in which the judge holds no evidence at all, and the only posture consistent with "deny only on evidence held locally" is to admit during it. Ticket 3 is where that window becomes visible; this ticket only records the flag.

## Admission grants

A machine that proves a claim in-band (ticket 2) gets a short-lived, in-memory grant for its peer id. The store is a close parallel of `DelegateAdmissionStore` in `delegate-admission.ts` — read that first and follow its shape: lazy prune on every read and write, soonest-expiry eviction at each cap, injectable `now` so expiry tests need no fake timers.

```ts
/** How long one proven admission grant stands without being re-proved. */
export const STRAND_ADMISSION_GRANT_TTL_MS = 30 * 60_000;

/** Cap on live grants per proving key. */
export const MAX_STRAND_ADMISSION_GRANTS_PER_KEY = 8;

/** Cap on live grants in total. */
export const MAX_STRAND_ADMISSION_GRANTS = 64;

export class StrandAdmissionGrants {
	/** Record (or refresh) a grant admitting `peerId`, proved by `provingKey`. */
	grant(provingKey: string, peerId: string, now?: number): void;
	/** Is `peerId` covered by a live grant? */
	has(peerId: string, now?: number): boolean;
	/** Drop every grant — the owning runtime is being released. */
	clear(): void;
	/** Live grant count: test and diagnostic surface. */
	get size(): number;
}
```

Keyed by peer id, so re-proving the same peer id refreshes one entry rather than accumulating. The per-key cap is what bounds a single member or invitation holder handing stream access to a fleet of peer ids.

The TTL has to outlast the slowest legitimate case it exists for: a joiner's first sync (`CadreNodeConfig.strandFirstSync.timeoutMs`, 6 minutes by default) plus its membership loop's redemption ladder plus the binding write. 30 minutes covers that with room, and a lapse is self-healing because the prover re-presents (ticket 2). Say that in the constant's doc comment rather than leaving the number bare.

## Verifying a proof

A proof is a signature over three fields by a key the snapshot can place. Sign and verify through the membership writers' existing variadic-digest helpers, so the encoding matches everything else that signs for a strand:

```ts
/** Domain tag for an admission proof. Versioned so a later change to the fields is a deliberate migration. */
export const STRAND_ADMISSION_PROOF_DOMAIN = 'sereus.strand-admission.v1';

export interface StrandAdmissionProof {
	strandId: string;
	/** The peer id the proof admits — must be the peer that presented it. */
	peerId: string;
	/** The proving key's public half: a member key or an invitation key. */
	publicKey: string;
	/** Signature over [domain, strandId, peerId] by the proving key. */
	signature: string;
}

/** What a proof turned out to be, or false when it proves nothing this machine can place. */
export type StrandAdmissionProofKind = 'member' | 'invite';

/** The slice of a snapshot a proof is placed against. `StrandRevocationRows` satisfies it structurally. */
export interface StrandAdmissionKeys {
	memberKeys: ReadonlySet<string>;
	redeemableInviteKeys: ReadonlySet<string>;
}

export function verifyAdmissionProof(
	proof: StrandAdmissionProof,
	strandId: string,
	keys: StrandAdmissionKeys
): StrandAdmissionProofKind | false;
```

The function is pure and reads nothing but its arguments — no database, no clock. It checks, in order: the strand id matches this strand; the proving key is in `memberKeys` (`'member'`) or `redeemableInviteKeys` (`'invite'`); the signature verifies over `[domain, strandId, peerId]`. It does **not** check that `peerId` is the presenting peer — that is the caller's job in ticket 2, because only the handler holds the connection.

The enforcer holds the last-read keys so the handler in ticket 2 can place a proof without a database read of its own: add a method that answers a proof against the current snapshot and records the grant on success, rather than exposing the key sets.

`strand-membership-writer.ts` exports `signStrandApproval(fields, privateKeyB64)` but has no variadic verify counterpart (`verifyStrandPayload` takes a single payload string). Add `verifyStrandApproval(fields, signatureB64, publicKeyB64)` beside it, with the same digest construction `signStrandApproval` uses, and have the proof verifier call it.

## The watch

The refresh subscription is on `Strand.Member` and `Strand.MemberPeer` (`strand-instance-manager.ts`, the `watchChanges` closure). Add `Strand.Invite`, `Strand.ConsumedInvite` and `Strand.CancelledInvite`. Without them a newly issued invitation would not reach the snapshot until the 5-minute backstop, and the machine that issued it is the one a joiner dials seconds later. The write commits on the same Quereus database the subscription is on, so the issuing machine refreshes inside the coalescing window.

Update the module doc's "When the deny set is refreshed" list to name the five tables.

## Edge cases & interactions

| Case | Expected | How it is verified |
|---|---|---|
| A peer id bound under one live and one dead member key | Admitted, and not revoked | Unit test on the derivation |
| A peer id with only orphaned bindings | Revoked, and not admitted | Unit test on the derivation |
| A peer id with no binding at all, snapshot ready | In neither set | Unit test on the derivation |
| A peer id with no binding at all, snapshot not ready | `isAdmitted` true | Unit test |
| A read that throws or never settles | Previous snapshot kept; `ready` unchanged | Inspection of `doRefresh`, which already contains every failure |
| An expired, consumed or cancelled invitation | Not in `redeemableInviteKeys` | `listOutstandingInvites` owns the rule and has its own tests; one proof-verification test pins that the verifier refuses a key outside the set |
| An invitation issued seconds ago on this machine | In the next snapshot | Inspection: the extended watch raises the change on the local commit |
| Grant store at a cap | Soonest-expiry grant evicted, fresh grant recorded | Unit test, mirroring `delegate-admission.spec.ts` |
| An open strand | No enforcer is constructed at all (`Type !== 'c'`), so none of this runs | Inspection of the existing guard in `buildStrandRuntime` |
| A strand whose membership tables this machine stores none of | The scans are remote reads that can fail; the failure path is unchanged | Inspection |

## TODO

- Add `redeemableInviteKeys` to `StrandRevocationRows` and fill it from `listOutstandingInvites` in `readStrandRevocationRows`, after the two existing scans; update the scan-order and scan-count comments.
- Add `verifyStrandApproval` beside `signStrandApproval` in `strand-membership-writer.ts`.
- Replace `deriveRevokedPeerIds` with a derivation returning the disjoint admitted and revoked sets; document the disjointness invariant.
- Add the `ready` flag, set on the first successful read and never cleared.
- Add `isAdmitted(peerId)`: revoked → false; admitted → true; a live grant → true; not ready → true; otherwise false. Export it on the enforcer and widen `StrandRevocationJudge` to include it. Wire it to nothing.
- Add `StrandAdmissionGrants` with its TTL and caps, modelled on `DelegateAdmissionStore`; hold one per enforcer and `clear()` it on `stop()`.
- Add `STRAND_ADMISSION_PROOF_DOMAIN`, `StrandAdmissionProof`, `StrandAdmissionKeys` and `verifyAdmissionProof`, plus the enforcer method that places a proof against the current snapshot and records the grant on success.
- Extend the `watchChanges` table list in `strand-instance-manager.ts` to the three invitation tables; update the module doc's refresh list.
- Rewrite the module doc's opening section: it describes a deny set only, and must now describe both halves of the snapshot and say plainly that no gate reads the admitted set yet. Keep the file, class, `CadreNodeConfig.strandRevocationEnforcement` and `refreshRevocationEnforcement` names as they are — they are embedder-facing and a rename buys nothing here.
- Tests in `strand-revocation-enforcer.spec.ts`: one test over the derivation's four peer classes above, one over `isAdmitted`'s not-ready and grant branches.
- New `packages/cadre-core/test/strand-admission-proof.spec.ts`: `verifyAdmissionProof` returns `'member'` for a live member key's signature and `'invite'` for a redeemable invitation key's, and false for a key in neither set, a wrong strand id and a tampered signature; plus the grant store's expiry and both caps.
- `yarn workspace @serfab/cadre-core test` and `yarn lint`.
