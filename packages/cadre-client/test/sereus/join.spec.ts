/** `client.join` over a stand-in edge node: the checks before anything stops, progress, the mapping after. */
import { describe, expect, it } from 'vitest';
import { CadreInviteRejectedError, OwnerGrantRejectedError } from '@serfab/cadre-core';
import { StrandsNeedOwnerJoinError, type EdgeJoinProgress, type JoinCadreOptions, type JoinCadreResult } from '@serfab/cadre-core/edge-node';
import { createJoin, membershipOf, nextSteps } from '../../src/sereus/join.js';
import type { CadreHost } from '../../src/sereus/host.js';
import type { OwnersModel } from '../../src/owners.js';
import type { JoinProgress } from '../../src/join.js';
import { grantText, invitationText, MEMBER } from './credential-fixtures.js';

const ME = 'me-peer';

function setup(opts: {
	partyId?: string | null;
	running?: boolean;
	joinCadre?: (options: JoinCadreOptions) => Promise<JoinCadreResult>;
	redeemGrant?: OwnersModel['redeemGrant'];
} = {}) {
	const joined: unknown[] = [];
	const host = {
		node: {
			node: opts.running ? {} : null,
			partyId: () => opts.partyId ?? null,
			ownerEnrolled: () => false,
		},
		identityPeerId: async () => ME,
		status: () => ({ state: 'running', owner: 'enrolled' }),
		joinCadre: async (credential: unknown, options: JoinCadreOptions) => {
			joined.push(credential);
			return opts.joinCadre ? opts.joinCadre(options) : { peerId: 'member', redeemedAt: '', asOwner: true };
		},
	} as unknown as CadreHost;
	const owners = { redeemGrant: opts.redeemGrant ?? (async () => ({ ok: true, value: { ownerKey: 'k', alreadyOwner: false, wired: true } })) } as OwnersModel;
	const join = createJoin({ host, owners, identityPeerId: async () => ME, names: async () => ({}) });
	return { join, joined };
}
const errorOf = (r: { ok: boolean; error?: { kind: string; reason?: string } }) => (r.ok ? null : { kind: r.error!.kind, reason: r.error!.reason });

describe('checks before anything stops', () => {
	it('refuses a kind it does not take, naming it', async () => {
		const { join, joined } = setup();
		expect(errorOf(await join.join('sereus-join-request:1.eyJ4IjoxfQ'))).toMatchObject({ kind: 'invalid-credential' });
		expect(joined).toEqual([]);
	});

	it('refuses an invitation made for another device', async () => {
		const { join, joined } = setup();
		expect(errorOf(await join.join(invitationText({ peerId: 'someone-else' })))).toEqual({ kind: 'invalid-credential', reason: 'other-device' });
		expect(joined).toEqual([]);
	});

	it('refuses an expired credential', async () => {
		const { join, joined } = setup();
		expect(errorOf(await join.join(grantText({ expiresInMs: -5000 })))).toEqual({ kind: 'invalid-credential', reason: 'expired' });
		expect(joined).toEqual([]);
	});

	it('redeems a grant for the party it already runs in, with nothing stopped', async () => {
		let redeemed = false;
		const { join, joined } = setup({ partyId: 'party-a', running: true, redeemGrant: async () => { redeemed = true; return { ok: true, value: { ownerKey: 'k', alreadyOwner: false, wired: false } }; } });
		const r = await join.join(grantText({ partyId: 'party-a' }));
		expect(redeemed).toBe(true);
		expect(joined).toEqual([]);
		expect(r.ok && r.value).toMatchObject({ asOwner: true, ownerWired: false, next: ['wire-owner-later'] });
	});
});

describe('the join', () => {
	it('passes progress through in the screen\'s words and ends done', async () => {
		const seen: JoinProgress['state'][] = [];
		const { join } = setup({
			joinCadre: async ({ onProgress }) => {
				const steps: EdgeJoinProgress[] = [
					{ state: 'redeeming', pass: 1 },
					{ state: 'waiting', pass: 1, retryAtMs: 1, reason: 'member-not-ready', outcomes: [{ addr: MEMBER, error: new OwnerGrantRejectedError('busy', 'busy') }] },
					{ state: 'admitted', asOwner: true },
				];
				for (const s of steps) onProgress?.(s);
				return { peerId: 'member', redeemedAt: '', asOwner: true, formerPartyId: 'old', strandMove: { state: 'deferred', reason: 'owner-key-not-wired' } };
			},
		});
		const off = join.progress.subscribe(p => seen.push(p.state));
		const r = await join.join(grantText());
		off();
		expect(seen).toEqual(['idle', 'starting', 'redeeming', 'waiting', 'admitted', 'done']);
		expect(r.ok && r.value).toMatchObject({ partyId: 'party-a', answeredBy: 'member', formerPartyId: 'old', move: { state: 'deferred' }, next: ['finish-move', 'dissolve-former'] });
	});

	it('names the machine that was not ready, with its code', async () => {
		let waiting: JoinProgress | undefined;
		const { join } = setup({
			joinCadre: async ({ onProgress }) => {
				onProgress?.({ state: 'waiting', pass: 1, retryAtMs: 1, reason: 'member-not-ready', outcomes: [{ addr: MEMBER, error: new OwnerGrantRejectedError('busy', 'busy') }] });
				return { peerId: null, redeemedAt: '', asOwner: true };
			},
		});
		join.progress.subscribe(p => { if (p.state === 'waiting') waiting = p; });
		await join.join(grantText());
		expect(waiting).toMatchObject({ machines: [{ label: 'home.example', code: 'busy' }] });
	});

	it('maps a final refusal, and the spent code at expiry to expired', async () => {
		const refused = setup({ joinCadre: async () => { throw new CadreInviteRejectedError('party-mismatch', 'other cadre'); } });
		expect(errorOf(await refused.join.join(invitationText()))).toEqual({ kind: 'join-refused', reason: 'party-mismatch' });

		const expiring = setup({ joinCadre: async () => { await new Promise(r => setTimeout(r, 1200)); throw new CadreInviteRejectedError('invite-spent', 'expired'); } });
		expect(errorOf(await expiring.join.join(invitationText({ expiresInMs: 1000 })))).toEqual({ kind: 'invalid-credential', reason: 'expired' });
	});

	it('says an app with strands needs an owner grant', async () => {
		const { join } = setup({ joinCadre: async () => { throw Object.assign(Object.create(StrandsNeedOwnerJoinError.prototype), { message: 'needs a grant' }); } });
		expect(errorOf(await join.join(invitationText()))?.kind).toBe('needs-owner-grant');
	});

	it('reports a cancelled join as cancelled', async () => {
		const controller = new AbortController();
		const { join } = setup({ joinCadre: async () => { controller.abort(); throw controller.signal.reason; } });
		expect(errorOf(await join.join(grantText(), { signal: controller.signal }))?.kind).toBe('join-cancelled');
	});
});

describe('after the join', () => {
	it('lists the steps in order', () => {
		expect(nextSteps({ asOwner: false }, false)).toEqual(['needs-ownership']);
		expect(nextSteps({ asOwner: true, formerPartyId: 'old', extensionMove: { state: 'partial', report: {} as never } }, false))
			.toEqual(['finish-move', 'dissolve-former', 'wire-owner-later']);
	});

	it('words membership from the edge node status and the saved start', () => {
		expect(membershipOf({ state: 'running', node: {} as never, owner: 'enrolled' }, 'joined', 'old')).toEqual({ state: 'joined', formerPartyId: 'old' });
		expect(membershipOf({ state: 'running', node: {} as never, owner: 'enrolled' }, 'founded', undefined)).toEqual({ state: 'founded' });
		expect(membershipOf({ state: 'removed', partyId: 'p', removal: { partyId: 'p', stampId: 's', signerKey: 'k', at: 1 } }, 'joined', undefined))
			.toEqual({ state: 'removed', partyId: 'p', by: 'k' });
	});
});
