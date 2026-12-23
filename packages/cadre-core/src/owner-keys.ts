/**
 * Owner keys as an app lists, adds and removes them (`CadreNode.listOwnerKeys`,
 * `CadreNode.addOwner`, `CadreNode.planOwnerKeyRemoval`, `CadreNode.removeOwner`): the
 * projection of the live `OwnerKey` rows an owner-key screen shows, the read-only plan behind a
 * removal's confirmation step, the check that a requested re-vouch stays inside that plan, and
 * the by-name refusals. Pure; the reads and writes themselves are `CadreNode`'s and
 * `ControlDatabase`'s.
 */

import type {
	CadreOwnerKey,
	CadrePeerRow,
	OwnerGrantStatus,
	OwnerKeyAddRefusal,
	OwnerKeyDependents,
	OwnerKeyRemovalPlan,
	OwnerKeyRemovalRefusal,
	OwnerKeyRow,
	RemoveOwnerOptions,
} from './types.js';

/**
 * `CadreNode.addOwner` refused by name, before any write. `code` says which rule
 * ({@link OwnerKeyAddRefusal}), for an app to switch on; the message is for a log.
 */
export class OwnerKeyAddRefusedError extends Error {
	readonly code: OwnerKeyAddRefusal;
	readonly key: string;

	constructor(key: string, code: OwnerKeyAddRefusal) {
		super(`Cannot add owner key ${key}: ${OWNER_KEY_ADD_REFUSAL_REASON[code]}`);
		this.name = 'OwnerKeyAddRefusedError';
		this.code = code;
		this.key = key;
	}
}

const OWNER_KEY_ADD_REFUSAL_REASON: Record<OwnerKeyAddRefusal, string> = {
	'alone': 'this node has no connection to the rest of the cadre, and an owner key added now would reach no other machine; try again once connected',
};

/**
 * `CadreNode.removeOwner` refused by name; the owner key was not removed. `code` says which rule
 * ({@link OwnerKeyRemovalRefusal}), for an app to switch on; the message is for a log.
 */
export class OwnerKeyRemovalRefusedError extends Error {
	readonly code: OwnerKeyRemovalRefusal;
	readonly key: string;

	constructor(key: string, code: OwnerKeyRemovalRefusal, options?: ErrorOptions) {
		super(`Cannot remove owner key ${key}: ${OWNER_KEY_REMOVAL_REFUSAL_REASON[code]}`, options);
		this.name = 'OwnerKeyRemovalRefusedError';
		this.code = code;
		this.key = key;
	}
}

const OWNER_KEY_REMOVAL_REFUSAL_REASON: Record<OwnerKeyRemovalRefusal, string> = {
	'not-an-owner': 'this node holds no enrolled owner key',
	'unknown': 'it is not a live owner key here',
	'last-owner': 'it is the only live owner key',
	'self': 'it is the owner key of this node, and an owner key cannot sign its own removal; ask another owner key',
	'alone': 'this node has no connection to the rest of the cadre, and a device or owner key re-vouched now might not reach the other machines; try again once connected',
};

const OWNER_REMOVAL_STAMP = /^removal:(\d{1,15})$/;

/**
 * The `Revocation` stamp the next owner-key removal claims, `removal:<n>`, given the retired
 * `OwnerKey` stamps held here: one above the highest number already claimed. Machines holding the
 * same removals answer the same stamp, which is what makes two concurrent removals collide
 * (`ControlDatabase.deleteOwnerKey`).
 */
export function nextOwnerRemovalStamp(retiredStamps: Iterable<string>): string {
	let last = 0;
	for (const stamp of retiredStamps) {
		const claimed = OWNER_REMOVAL_STAMP.exec(stamp);
		if (claimed) {
			last = Math.max(last, Number(claimed[1]));
		}
	}
	return `removal:${last + 1}`;
}

/** An owner key as an approval prompt names it: `"label" (key)`, or the key alone when it has no label. */
export function namedOwnerKey(key: string, label: string | null): string {
	return label === null ? key : `"${label}" (${key})`;
}

/**
 * One {@link CadreOwnerKey} per live row, in the rows' order. `heldKey` is the key of this
 * node's owner signer, if one is wired; `anchor` is this node's trusted-owner anchor.
 */
export function describeOwnerKeys(rows: readonly OwnerKeyRow[], heldKey: string | null, anchor: ReadonlySet<string>): CadreOwnerKey[] {
	return rows.map((row) => ({
		key: row.key,
		label: row.label,
		vouchedBy: row.vouchOwner,
		heldHere: row.key === heldKey,
		trusted: anchor.has(row.key),
	}));
}

/** What {@link planOwnerKeyRemoval} judges from: one node's live rows and its own standing. */
export interface OwnerKeyRemovalPlanInput {
	key: string;
	/** Live `CadrePeer` rows (`ControlDatabase.queryCadrePeers`). */
	rows: readonly CadrePeerRow[];
	/** Live `OwnerKey` rows (`ControlDatabase.queryOwnerKeyRows`). */
	owners: readonly OwnerKeyRow[];
	/** Every owner grant with its standing (`ControlDatabase.listOwnerGrantStatuses`); the live ones the key issued are the plan's `grants`. */
	grants: readonly OwnerGrantStatus[];
	selfPeerId: string | null;
	/** The key of this node's owner signer when it is an enrolled owner (`CadreNode.ownerSignerEnrolledIn`), or null when it cannot sign owner writes. */
	selfOwnerKey: string | null;
	/** This node's trusted-owner anchor, for the listed entry's `trusted`. */
	anchor: ReadonlySet<string>;
}

/**
 * The plan for removing owner key `key` from these rows. The refusals come first and by name: a
 * node that cannot sign; a key with no live row; the only live owner key (`MinOneOwner`), ahead
 * of `self` so a sole owner asking to remove its own key hears the rule no other owner could
 * get past either; and this node's own key, since the schema's remove branch wants a signer
 * other than the removed key. With this node enrolled, a different live key always leaves two
 * owners in one read, so `last-owner` reaches only that case. A removal another machine makes
 * after this read is caught by the write (`ControlDatabase.deleteOwnerKey`).
 *
 * `dependents` are the rows the key vouched, which every reader judges against its anchor
 * through `VouchOwner`: once the key is removed they stop passing the membership predicate on
 * every machine unless re-vouched first. This node's own rows are not among them. Its own
 * `CadrePeer` row is re-vouched unasked (`revouchesOwnRow`): left on the removed key, every other
 * machine would drop the remover. Its own `OwnerKey` row is reported as `ownDependency`, since
 * re-vouching it would mean signing its own removal.
 *
 * `grants` are the live owner grants the key issued: a redemption wants a live issuer, so they
 * stop working with the removal. They are listed, not withdrawn (`removeOwner` leaves them: a
 * tombstone over a grant that can no longer be redeemed would add nothing).
 */
export function planOwnerKeyRemoval(input: OwnerKeyRemovalPlanInput): OwnerKeyRemovalPlan {
	const row = input.owners.find((owner) => owner.key === input.key) ?? null;
	return {
		ownerKey: row === null ? null : describeOwnerKeys([row], input.selfOwnerKey, input.anchor)[0],
		refusal: removalRefusalFor(input, row !== null),
		dependents: dependentsOf(input),
		revouchesOwnRow: input.rows.some((own) => own.peerId === input.selfPeerId && own.vouchOwner === input.key),
		ownDependency: input.owners.some((own) => own.key === input.selfOwnerKey && own.vouchOwner === input.key),
		grants: input.grants.filter((status) => status.live && status.grant.issuerKey === input.key).map((status) => status.grant),
	};
}

function removalRefusalFor(input: OwnerKeyRemovalPlanInput, live: boolean): OwnerKeyRemovalPlan['refusal'] {
	if (input.selfOwnerKey === null) {
		return 'not-an-owner';
	}
	if (!live) {
		return 'unknown';
	}
	if (input.owners.length <= 1) {
		return 'last-owner';
	}
	if (input.key === input.selfOwnerKey) {
		return 'self';
	}
	return null;
}

function dependentsOf(input: OwnerKeyRemovalPlanInput): OwnerKeyDependents {
	return {
		owners: input.owners
			.filter((owner) => owner.vouchOwner === input.key && owner.key !== input.key && owner.key !== input.selfOwnerKey)
			.map((owner) => owner.key),
		peers: input.rows
			.filter((row) => row.vouchOwner === input.key && row.peerId !== input.selfPeerId)
			.map((row) => row.peerId),
	};
}

/**
 * The re-vouch `CadreNode.removeOwner` makes: what the caller asked for, checked against the
 * plan, plus this node's own row (`selfPeerId`, first) when `plan.revouchesOwnRow`. Every
 * requested key and peer must be in `plan.dependents`, so a caller cannot re-vouch a row the
 * removed key never vouched. Throws naming the offenders, before anything is written.
 * Duplicates are dropped.
 */
export function revouchWithinPlan(plan: OwnerKeyRemovalPlan, revouch: RemoveOwnerOptions['revouch'], selfPeerId: string | null): OwnerKeyDependents {
	const owners = [...new Set(revouch?.owners ?? [])];
	const peers = [...new Set(revouch?.peers ?? [])];
	const strayOwners = owners.filter((key) => !plan.dependents.owners.includes(key));
	const strayPeers = peers.filter((peerId) => !plan.dependents.peers.includes(peerId));
	// NOTE: a row that moved off the key between the app's plan and this check (another owner's re-vouch, or the first-growth sweep re-signing a row with no `Sig` once the node reconnects) throws this plain error, and the apps' next Remove re-reads the plan. If users report the wording, give it a refusal code.
	if (strayOwners.length > 0 || strayPeers.length > 0) {
		throw new Error(
			`removeOwner: re-vouch names rows the removed owner key did not vouch: ${[...strayOwners, ...strayPeers].join(', ')}`,
		);
	}
	return { owners, peers: plan.revouchesOwnRow && selfPeerId !== null ? [selfPeerId, ...peers] : peers };
}
