import { describe, expect, it } from 'vitest';
import type { CadreStatus } from '../../src/model.js';
import type { IssuedGrantStatus } from '../../src/owners.js';
import { cadreOk, type CadreResult } from '../../src/result.js';
import { createMemoryAccess, createMemoryFolder, type MemoryFolder } from '../../src/shared-folder/index.js';
import type { CadreClient } from '../../src/sereus/client.js';
import { createClientSharedFolder, JOIN_OFFER_TIMES_MS, JOIN_OFFER_USES, type ClientSharedFolderModel } from '../../src/sereus/shared-folder.js';

const NOW = 1_800_000_000_000;
const PARTY = 'party-1';
const GRANT = 'sereus-owner-grant:1.secret';

/** The owner-grant calls of one cadre, shared by every app's fake client. */
function grantBook() {
	const grants = new Map<string, IssuedGrantStatus>();
	let minted = 0;
	return {
		grants,
		createGrant: async (o: { label?: string; expiresInMs?: number | null; uses?: number }) => {
			const key = `g${++minted}`;
			const expiresAt = NOW + (o.expiresInMs ?? 0);
			grants.set(key, { key, label: o.label ?? null, expiresAt, state: 'live', usesRecorded: 0, uses: o.uses ?? 1 });
			return cadreOk({ text: `${GRANT}${minted}`, key, reach: 'anywhere' as const, expiresAt, uses: o.uses ?? 1 });
		},
		listGrants: async () => cadreOk([...grants.values()]),
		withdrawGrant: async (key: string) => {
			const g = grants.get(key);
			if (g) grants.set(key, { ...g, state: 'withdrawn' });
			return cadreOk(!!g);
		},
	};
}

function client(peerId: string, book: ReturnType<typeof grantBook>, opts: { owner?: boolean; partyId?: string } = {}): CadreClient {
	const status: CadreStatus = {
		running: true, partyId: opts.partyId ?? PARTY, peerId, ownerEnrolled: opts.owner ?? true, ownerFingerprint: 'fp',
		machines: [{ peerId, thisDevice: true, addresses: [], alwaysOn: null, lastSeenAt: null, connected: true }],
	};
	return {
		cadre: { status: async (): Promise<CadreResult<CadreStatus>> => cadreOk(status) },
		changes: { removed: () => () => undefined },
		owners: book,
	} as unknown as CadreClient;
}

function slot() {
	let text: string | undefined;
	return { load: async () => text, save: async (t: string) => { text = t; } };
}

async function app(peerId: string, folder: MemoryFolder, book: ReturnType<typeof grantBook>, clock: { now: number }, opts: { owner?: boolean; partyId?: string } = {}): Promise<ClientSharedFolderModel> {
	const access = createMemoryAccess([folder]);
	const m = createClientSharedFolder(client(peerId, book, opts), {
		access, choices: slot(), now: () => clock.now, app: { id: `org.example.${peerId}`, name: peerId },
	});
	expect((await m.pick()).ok).toBe(true);
	return m;
}

describe('letting other apps join through the folder', () => {
	it('writes an open grant another app takes for client.join', async () => {
		const folder = createMemoryFolder();
		const book = grantBook();
		const clock = { now: NOW };
		const health = await app('health', folder, book, clock);
		const offer = await health.offerJoin();
		expect(offer).toMatchObject({ ok: true, value: { partyId: PARTY, expiresAt: NOW + JOIN_OFFER_TIMES_MS.hour, locked: false, usesRecorded: 0 } });
		expect([...book.grants.values()][0]).toMatchObject({ uses: JOIN_OFFER_USES, label: 'Other Sereus apps' });

		const notes = await app('notes', folder, book, clock, { partyId: 'own-party' });
		expect(await notes.joinGrant(PARTY)).toEqual({ ok: true, value: `${GRANT}1` });
	});

	it('seals the grant with a password, and the joining app needs it', async () => {
		const folder = createMemoryFolder();
		const book = grantBook();
		const clock = { now: NOW };
		const health = await app('health', folder, book, clock);
		expect((await health.offerJoin({ forMs: JOIN_OFFER_TIMES_MS.quarterHour, password: 'plum tree' })).ok).toBe(true);
		expect([...folder.files.values()].join()).not.toContain(GRANT);

		const notes = await app('notes', folder, book, clock, { partyId: 'own-party' });
		expect(await notes.joinGrant(PARTY)).toMatchObject({ ok: false, error: { kind: 'invalid-credential', reason: 'passphrase-required' } });
		expect(await notes.joinGrant(PARTY, 'pear')).toMatchObject({ ok: false, error: { kind: 'invalid-credential', reason: 'wrong-passphrase' } });
		expect(await notes.joinGrant(PARTY, 'plum tree')).toEqual({ ok: true, value: `${GRANT}1` });
	});

	it('stop withdraws the grant and deletes it from the entry', async () => {
		const folder = createMemoryFolder();
		const book = grantBook();
		const clock = { now: NOW };
		const health = await app('health', folder, book, clock);
		await health.offerJoin();
		expect(await health.cancelJoin()).toEqual({ ok: true, value: undefined });
		expect(book.grants.get('g1')?.state).toBe('withdrawn');
		expect(health.joinOffer.get()).toBeNull();
		const notes = await app('notes', folder, book, clock, { partyId: 'own-party' });
		expect(await notes.joinGrant(PARTY)).toMatchObject({ ok: false, error: { kind: 'not-found' } });
	});

	it('drops the grant once it expired or was used up, counting who joined', async () => {
		const folder = createMemoryFolder();
		const book = grantBook();
		const clock = { now: NOW };
		const health = await app('health', folder, book, clock);
		await health.offerJoin();
		book.grants.set('g1', { ...book.grants.get('g1')!, usesRecorded: 2 });
		await health.refresh();
		expect(health.joinOffer.get()?.usesRecorded).toBe(2);

		clock.now = NOW + JOIN_OFFER_TIMES_MS.hour + 1;
		await health.refresh();
		expect(health.joinOffer.get()).toBeNull();
		expect([...folder.files.values()].join()).not.toContain(GRANT);
	});

	it('brings the offer back after a restart, from what it wrote to the folder', async () => {
		const folder = createMemoryFolder();
		const book = grantBook();
		const clock = { now: NOW };
		await (await app('health', folder, book, clock)).offerJoin();

		const again = createClientSharedFolder(client('health', book), {
			access: { ...createMemoryAccess(), open: async () => ({ folder }) }, choices: slot(), now: () => clock.now, app: { id: 'org.example.health', name: 'health' },
		});
		await again.refresh();
		expect(again.joinOffer.get()).toMatchObject({ key: 'g1', partyId: PARTY });
		expect(await again.cancelJoin()).toEqual({ ok: true, value: undefined });
		expect(book.grants.get('g1')?.state).toBe('withdrawn');
	});

	it('refuses an app that is no owner, and more than a day', async () => {
		const folder = createMemoryFolder();
		const book = grantBook();
		const clock = { now: NOW };
		const member = await app('chat', folder, book, clock, { owner: false });
		expect(await member.offerJoin()).toMatchObject({ ok: false, error: { kind: 'not-supported', reason: 'not-an-owner' } });
		const owner = await app('health', folder, book, clock);
		expect(await owner.offerJoin({ forMs: JOIN_OFFER_TIMES_MS.day + 1 })).toMatchObject({ ok: false, error: { kind: 'not-supported' } });
		expect(book.grants.size).toBe(0);
	});
});
