/**
 * The Sereus folder over a running cadre client: this app's facts come from the client's status,
 * so its notice and its cadre's cadrons reach the folder without the app assembling them, and an
 * owner app can let the person's other apps join through it
 * (docs/design/cadre-client-shared-folder.md → "API", "Letting other apps join").
 *
 * SECURITY: a join grant's text and its password are secrets. Nothing here logs either.
 */

import type { CadreStatus } from '../model.js';
import { cadreAttempt, CadreFailure, cadreValue, type CadreResult } from '../result.js';
import { writable, type Readable } from '../store.js';
import type { ChoicesSlot } from '../shared-folder/choices.js';
import type { AppEntry, CadreEntry, CadronFact, FolderGrant } from '../shared-folder/entries.js';
import type { SharedFolderAccess } from '../shared-folder/folder.js';
import { createSharedFolder, type SelfFacts, type SharedFolderModel } from '../shared-folder/model.js';
import type { CadreClient } from './client.js';
import { openWithPassphrase, PassphraseSealError, sealWithPassphrase, type PassphraseSealed } from '../passphrase-seal.js';

/** The times the person chooses between for "Let other apps join"; one hour is the default. */
export const JOIN_OFFER_TIMES_MS = { quarterHour: 15 * 60_000, hour: 60 * 60_000, day: 24 * 60 * 60_000 } as const;
/** How many apps one offer admits at most: a bound, not a choice the person makes. */
export const JOIN_OFFER_USES = 20;
/** The label the offer's owner grant carries in the owner-grant list. */
export const JOIN_OFFER_LABEL = 'Other Sereus apps';

/** "Let other apps join" while it is on. */
export interface JoinOffer {
	partyId: string;
	/** The owner grant's key, to find it in `client.owners.listGrants()`. */
	key: string;
	/** Epoch ms. */
	expiresAt: number;
	/** Sealed with a password. */
	locked: boolean;
	/** How many apps have joined with it. */
	usesRecorded: number;
}

/** What the app says about itself in its notice; the rest comes from the client. */
export interface FolderAppIdentity {
	app: AppEntry['app'];
	/** What this app answers by link, such as `join-request-link`. */
	answers?: string[];
}

export interface ClientSharedFolderOptions extends FolderAppIdentity {
	access: SharedFolderAccess;
	choices: ChoicesSlot;
	/** False for an app that reads the folder but writes no notice of its own. Default true. */
	writeFacts?: boolean;
	now?: () => number;
}

/**
 * This app's facts from a status reading. Only always-on machines are listed as cadrons; a phone
 * or another app is no cadron. A cadron this client saw removed is listed as removed, so the
 * folder's other readers drop it.
 */
export function selfFactsOf(status: CadreStatus, identity: FolderAppIdentity, removed: ReadonlyMap<string, number>, now: number): SelfFacts | null {
	if (!status.peerId) return null;
	const live: CadronFact[] = status.machines
		.filter(m => !m.thisDevice && m.alwaysOn === true && !removed.has(m.peerId))
		.map(m => ({ peerId: m.peerId, addrs: m.addresses, alwaysOn: true, updatedAt: now, ...(m.name ? { name: m.name } : {}) }));
	const gone: CadronFact[] = [...removed].map(([peerId, at]) => ({ peerId, addrs: [], removed: true, updatedAt: at }));
	return {
		peerId: status.peerId,
		app: identity.app,
		role: status.ownerEnrolled ? 'owner' : 'member',
		...(identity.answers ? { answers: identity.answers } : {}),
		...(status.partyId ? {
			partyId: status.partyId,
			cadre: {
				partyId: status.partyId, cadrons: [...live, ...gone],
				...(status.ownerFingerprint ? { ownerFingerprint: status.ownerFingerprint } : {}),
			},
		} : {}),
	};
}

export interface ClientSharedFolderModel extends SharedFolderModel {
	/** "Let other apps join" while it is on, or null. Brought back from the folder after a restart. */
	readonly joinOffer: Readable<JoinOffer | null>;
	/**
	 * Let the person's other apps join this cadre for `forMs` (default one hour, at most a day): mint
	 * an owner grant for up to {@link JOIN_OFFER_USES} apps and write it into the cadre's entry,
	 * sealed when a password is given. Replaces an offer already on. Only an owner app can.
	 */
	offerJoin(opts?: { forMs?: number; password?: string }): Promise<CadreResult<JoinOffer>>;
	/** Stop: withdraw the grant and delete it from the entry. */
	cancelJoin(): Promise<CadreResult<void>>;
	/**
	 * The live join grant another app left in a cadre's entry, opened with the password when it is
	 * sealed, for `client.join`. `not-found` when none is live; `invalid-credential` with
	 * `passphrase-required` or `wrong-passphrase` for a sealed one.
	 */
	joinGrant(partyId: string, password?: string): Promise<CadreResult<string>>;
}

/** The most a sealed grant may be: grant text is a few kilobytes. */
const MAX_SEALED_GRANT_BYTES = 16 * 1024;

/** A refusal from the seal, in the words of a join grant. */
function grantRefusal(err: unknown): never {
	if (!(err instanceof PassphraseSealError)) throw err;
	if (err.code === 'wrong-passphrase') throw new CadreFailure('invalid-credential', 'The password does not open this join grant', { reason: 'wrong-passphrase' });
	if (err.code === 'cost-too-high') throw new CadreFailure('invalid-credential', 'The sealed join grant asks for more work to open than this app allows', { reason: 'cost-too-high' });
	throw new CadreFailure('invalid-credential', 'The sealed join grant in the Sereus folder is damaged', { reason: 'damaged' });
}

async function sealGrantText(text: string, password: string): Promise<PassphraseSealed> {
	if (password.length === 0) throw new CadreFailure('not-supported', 'A password must not be empty; leave it out for an open grant');
	return sealWithPassphrase(new TextEncoder().encode(text), password);
}

async function openGrantText(locked: FolderGrant['locked'], password: string): Promise<string> {
	const plain = await openWithPassphrase(locked, password, { maxSealedBytes: MAX_SEALED_GRANT_BYTES }).catch(grantRefusal);
	return new TextDecoder().decode(plain);
}

/** The offer and the grant written with it. */
interface OfferState { offer: JoinOffer; grant: FolderGrant }

/**
 * The Sereus folder for an app with a running client. `refresh` reads the client's status first,
 * so the app calls it on start, on return to the foreground and on `client.changes.cadre`.
 */
export function createClientSharedFolder(client: CadreClient, opts: ClientSharedFolderOptions): ClientSharedFolderModel {
	const now = opts.now ?? (() => Date.now());
	const removed = new Map<string, number>();
	const joinOffer = writable<JoinOffer | null>(null);
	let offered: OfferState | null = null;
	let recoveredFor: string | null = null;
	let facts: SelfFacts | null = null;
	client.changes.removed(peerId => removed.set(peerId, now()));
	const model = createSharedFolder({
		access: opts.access,
		choices: opts.choices,
		now,
		self: () => (opts.writeFacts === false ? null : withOffer(facts)),
	});

	const setOffer = (next: OfferState | null) => { offered = next; joinOffer.set(next?.offer ?? null); };

	/** The facts with the live offer's grant in the cadre's entry. */
	function withOffer(f: SelfFacts | null): SelfFacts | null {
		if (!f?.cadre || !offered || offered.offer.partyId !== f.cadre.partyId) return f;
		return { ...f, cadre: { ...f.cadre, grant: offered.grant } };
	}

	/** After a restart: the offer this app wrote before, when its grant is still within its time. */
	async function recoverOffer(partyId: string): Promise<void> {
		if (recoveredFor === partyId) return;
		recoveredFor = partyId;
		const own = await model.readOwn('cadres', partyId);
		const grant = own.ok ? (own.value as CadreEntry | null)?.grant : undefined;
		if (!grant || grant.expiresAt <= now() || offered) return;
		setOffer({ offer: { partyId, key: grant.key, expiresAt: grant.expiresAt, locked: !!grant.locked, usesRecorded: 0 }, grant });
	}

	/** Drop an offer that expired, was used up or withdrawn elsewhere; note how many apps joined. */
	async function settleOffer(): Promise<void> {
		if (!offered) return;
		if (offered.offer.expiresAt <= now()) return setOffer(null);
		const grants = await client.owners.listGrants();
		if (!grants.ok) return;  // keep the offer; the next refresh checks again
		const status = grants.value.find(g => g.key === offered?.offer.key);
		if (!status || status.state !== 'live') return setOffer(null);
		const left = (status.uses ?? JOIN_OFFER_USES) - status.usesRecorded;
		setOffer({ offer: { ...offered.offer, usesRecorded: status.usesRecorded }, grant: { ...offered.grant, uses: Math.max(0, left) } });
	}

	/** Read the status into the facts, bring back or settle the offer; a failed read keeps the last facts. */
	async function readFacts(): Promise<void> {
		const status = await client.cadre.status();
		if (status.ok) facts = selfFactsOf(status.value, opts, removed, now());
		if (facts?.cadre) await recoverOffer(facts.cadre.partyId);
		await settleOffer();
	}

	async function withdrawOffer(): Promise<void> {
		if (!offered) return;
		const { key } = offered.offer;
		setOffer(null);
		cadreValue(await client.owners.withdrawGrant(key));
	}

	/** Rewrite this app's entries after the offer changed; the write's own failure is the caller's. */
	async function rewrite(): Promise<void> {
		cadreValue(await model.refresh());
	}

	async function offerJoin(o: { forMs?: number; password?: string }): Promise<JoinOffer> {
		const forMs = o.forMs ?? JOIN_OFFER_TIMES_MS.hour;
		if (!(forMs > 0 && forMs <= JOIN_OFFER_TIMES_MS.day)) throw new CadreFailure('not-supported', 'Other apps may join for at most one day');
		await readFacts();
		const cadre = facts?.cadre;
		if (!cadre || facts?.role !== 'owner') throw new CadreFailure('not-supported', 'Only an owner of the cadre can let other apps join', { reason: 'not-an-owner' });
		await withdrawOffer();
		const minted = cadreValue(await client.owners.createGrant({ label: JOIN_OFFER_LABEL, expiresInMs: forMs, uses: JOIN_OFFER_USES }));
		const { key, text } = minted;
		const expiresAt = minted.expiresAt ?? now() + forMs;
		const sealed = o.password !== undefined ? { locked: await sealGrantText(text, o.password) } : { text };
		const offer: JoinOffer = { partyId: cadre.partyId, key, expiresAt, locked: o.password !== undefined, usesRecorded: 0 };
		setOffer({ offer, grant: { key, expiresAt, uses: JOIN_OFFER_USES, ...sealed } });
		await rewrite();
		return offer;
	}

	async function joinGrant(partyId: string, password: string | undefined): Promise<string> {
		const grant = cadreValue(await model.readCadres()).find(c => c.partyId === partyId)?.grant;
		if (!grant) throw new CadreFailure('not-found', 'No app is letting other apps join this cadre right now');
		if (grant.text !== undefined) return grant.text;
		if (password === undefined) throw new CadreFailure('invalid-credential', 'This join grant is sealed with a password', { reason: 'passphrase-required' });
		return openGrantText(grant.locked, password);
	}

	return {
		...model,
		joinOffer,
		offerJoin: (o = {}) => cadreAttempt(() => offerJoin(o)),
		cancelJoin: () => cadreAttempt(async () => { await withdrawOffer(); await readFacts(); await rewrite(); }),
		joinGrant: (partyId, password) => cadreAttempt(() => joinGrant(partyId, password)),
		pick: async () => { await readFacts(); return model.pick(); },
		confirmFolder: async () => { await readFacts(); return model.confirmFolder(); },
		refresh: async () => { await readFacts(); return model.refresh(); },
		leave: async () => { await readFacts(); return model.leave(); },
		publishSetting: async (...args) => { await readFacts(); return model.publishSetting(...args); },
		unpublishSetting: async (...args) => { await readFacts(); return model.unpublishSetting(...args); },
	};
}
