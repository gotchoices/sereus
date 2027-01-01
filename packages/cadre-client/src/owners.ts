/**
 * Owner keys and owner grants, as a screen sees them (`client.owners`). Types only: the model over a
 * running node is `@serfab/cadre-client/sereus`.
 *
 * An owner key is the person's authority over the cadre; an owner grant is a short-lived text that
 * seats a new owner key on whichever device redeems it. docs/cadre/owner-keys.md has the model;
 * docs/design/cadre-client-formation.md → "Owner grants" and "Owner keys" has this API's rules.
 */
import type { CadreResult } from './result.js';

/** Where a device could redeem what this one mints, if this one were gone (cadre-core's `CadreInvitationReach`). */
export type InviteReach = 'anywhere' | 'local-network' | 'issuer-only';

export interface OwnerKeyRow {
	/** The ed25519 public key (base64url). */
	key: string;
	/** Short and stable, for the person to compare across devices (`ownerFingerprint`). */
	fingerprint: string;
	/** The person's name for it ("phone", "paper backup"). */
	label: string | null;
	/** This device signs with it. */
	heldHere: boolean;
	/** This device accepts what it signs. */
	trusted: boolean;
	/** The owner key that added it, or whose grant seated it; null for the founding key. */
	vouchedBy: string | null;
}

export interface OwnerKeyRemovalPlan {
	key: string;
	/** Why it cannot be removed from this device, or null when it can. */
	refusal: 'not-an-owner' | 'unknown' | 'last-owner' | 'self' | null;
	/** Owner keys and machines (peer ids) the key vouched, which drop out unless re-vouched first. */
	dependents: { owners: string[]; peers: string[] };
	/** This device's own machine row was vouched by the key; `remove` re-vouches it, unasked. */
	revouchesOwnRow: boolean;
	/** This device's own owner key was vouched by it; another owner must re-vouch it afterwards. */
	ownDependency: boolean;
	/** Live grants the key issued, which stop working when it goes ("the backup made with this key stops working"). */
	grantsStopping: IssuedGrantStatus[];
}

export interface IssuedGrant {
	/** The text to hand over: a QR code, a paste, a file. Secret until redeemed. */
	text: string;
	/** The grant's key, for `withdrawGrant` and to find it in `listGrants`. */
	key: string;
	reach: InviteReach;
	/** Epoch ms; null for a backup grant, which never expires. */
	expiresAt: number | null;
	/** Redemptions allowed; null for no limit. */
	uses: number | null;
}

export interface IssuedGrantStatus {
	key: string;
	label: string | null;
	expiresAt: number | null;
	/** `issuer-gone`: the key that issued it is no longer an owner here, so it cannot be redeemed. */
	state: 'live' | 'withdrawn' | 'expired' | 'used' | 'issuer-gone';
	usesRecorded: number;
	uses: number | null;
}

export interface OwnersModel {
	/** The cadre's owner keys. */
	list(): Promise<CadreResult<OwnerKeyRow[]>>;
	/** Seat a key the person brings (a hardware key's, another device's); false when it already is one. */
	add(publicKey: string, opts?: { label?: string }): Promise<CadreResult<boolean>>;
	/** This device's owner key as the kit's export text, locked with a passphrase when one is given. Never log it. */
	exportKey(opts?: { label?: string; passphrase?: string }): Promise<CadreResult<{ publicKey: string; text: string }>>;
	/** Put an exported key in this device's owner slot; `wired` when this device now signs with it. */
	importKey(text: string, passphrase?: string): Promise<CadreResult<{ publicKey: string; wired: boolean }>>;
	/** What removing a key would do, read without writing, for the confirmation. */
	planRemoval(key: string): Promise<CadreResult<OwnerKeyRemovalPlan>>;
	/** Remove a key, re-vouching first the dependents named (each from the plan). */
	remove(key: string, opts?: { revouch?: { owners?: readonly string[]; peers?: readonly string[] } }): Promise<CadreResult<{ removed: boolean; revouched: number }>>;
	/**
	 * Mint a grant: whoever redeems it becomes an owner. cadre-core's defaults (15 minutes, one use).
	 * `expiresInMs: null`, a grant that never expires, is refused unless `backup` is true.
	 */
	createGrant(opts?: { label?: string; expiresInMs?: number | null; uses?: number; backup?: boolean }): Promise<CadreResult<IssuedGrant>>;
	listGrants(): Promise<CadreResult<IssuedGrantStatus[]>>;
	/** False when it was already withdrawn or is unknown here. */
	withdrawGrant(key: string): Promise<CadreResult<boolean>>;
	/** On a device already in the cadre: become an owner with a grant. Nothing stops or moves. */
	redeemGrant(text: string): Promise<CadreResult<{ ownerKey: string; alreadyOwner: boolean; wired: boolean }>>;
}
