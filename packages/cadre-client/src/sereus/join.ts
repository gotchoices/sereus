/**
 * `client.join` over the host's edge-node calls: the checks before anything stops, the join's
 * progress in the screen's words, the mapping after, and the steps a join leaves
 * (docs/design/cadre-client-formation.md → "Joining" and "Membership states").
 *
 * SECURITY: the credential is a secret until redeemed. Nothing here logs it.
 */
import { CadreInviteRejectedError, OwnerGrantRejectedError, type CadreNode, type StrandMoveReport } from '@serfab/cadre-core';
import type { EdgeJoinProgress, EdgeNodeStatus, JoinCadreResult, StrandMoveOutcome } from '@serfab/cadre-core/edge-node';
import { describeInvitation, destinationPeerId } from '../invitation-text.js';
import type { JoinMachineOutcome, JoinModel, JoinNextStep, JoinOutcome, JoinProgress, Membership, MoveOutcome } from '../join.js';
import type { OwnersModel } from '../owners.js';
import { cadreAttempt, CadreFailure, describeThrown } from '../result.js';
import { writable } from '../store.js';
import { decodeCredentialOf, type DecodedCredential } from './credentials.js';
import type { CadreHost } from './host.js';
import { redemptionFailure, withRedemptionFailures } from './redemption-errors.js';

export interface JoinDeps {
	host: CadreHost;
	owners: OwnersModel;
	identityPeerId(): Promise<string | null>;
	names(): Promise<Record<string, string>>;
	now?: () => number;
}

type JoinCredentialText = Extract<DecodedCredential, { kind: 'cadre-invitation' | 'owner-grant' }>;

/** A member's refusal code from one address's error, when it answered. */
function refusalCode(error: Error): string | null {
	return error instanceof CadreInviteRejectedError || error instanceof OwnerGrantRejectedError ? error.code : null;
}

function moveOutcomeOf(move: StrandMoveOutcome | undefined): MoveOutcome | undefined {
	if (!move) return undefined;
	if (move.state === 'deferred') return { state: 'deferred', moved: 0, refused: 0, failed: 0, reason: move.reason };
	return reportOutcome(move.report, move.state);
}

function reportOutcome(report: StrandMoveReport, state: 'done' | 'partial'): MoveOutcome {
	return { state, moved: report.moved.length, refused: report.refused.length, failed: report.failed.length };
}

/** The steps a join leaves, in the order the app offers them. */
export function nextSteps(result: Pick<JoinCadreResult, 'asOwner' | 'formerPartyId' | 'strandMove' | 'extensionMove'>, ownerWired: boolean): JoinNextStep[] {
	const unfinished = [result.strandMove, result.extensionMove].some(m => m !== undefined && m.state !== 'done');
	return [
		...(unfinished ? ['finish-move' as const] : []),
		...(result.formerPartyId ? ['dissolve-former' as const] : []),
		...(result.asOwner && !ownerWired ? ['wire-owner-later' as const] : []),
		...(!result.asOwner ? ['needs-ownership' as const] : []),
	];
}

export function membershipOf(status: EdgeNodeStatus, origin: 'founded' | 'joined' | undefined, formerPartyId: string | undefined): Membership {
	switch (status.state) {
		case 'running':
			return origin === 'joined' ? { state: 'joined', ...(formerPartyId ? { formerPartyId } : {}) } : { state: 'founded' };
		case 'joining':
		case 'starting':
			return { state: 'joining' };
		case 'removed':
			return { state: 'removed', partyId: status.partyId, by: status.removal.signerKey, ...(status.formerPartyId ? { formerPartyId: status.formerPartyId } : {}) };
		case 'failed':
			return { state: 'failed', message: describeThrown(status.error) };
		default:
			return { state: 'stopped' };
	}
}

export function createJoin({ host, owners, identityPeerId, names, now = Date.now }: JoinDeps): JoinModel {
	const progress = writable<JoinProgress>({ state: 'idle' });
	let running = false;

	const need = <K extends keyof CadreHost>(member: K): NonNullable<CadreHost[K]> => {
		const value = host[member];
		if (!value) throw new CadreFailure('not-supported', `This app does not give the client \`${String(member)}\`.`);
		// Bound, so a host written with methods keeps its `this`.
		return (typeof value === 'function' ? value.bind(host) : value) as NonNullable<CadreHost[K]>;
	};

	const ownerWired = () => {
		const status = host.status?.();
		return status?.state === 'running' && status.owner === 'enrolled';
	};

	/** Checks 1, 2 and 4 (docs/design/cadre-client-formation.md → "Checks before anything stops"). */
	async function checked(text: string): Promise<JoinCredentialText> {
		const decoded = decodeCredentialOf(text, ['cadre-invitation', 'owner-grant'], now());
		if (decoded.kind === 'cadre-invitation') {
			const targeted = decoded.invitation.invite.peerId;
			const identity = targeted === null ? null : await identityPeerId();
			if (targeted !== null && identity !== null && targeted !== identity) {
				throw new CadreFailure('invalid-credential', 'This invitation was made for another device.', { reason: 'other-device' });
			}
		}
		return decoded;
	}

	/** Check 3: a credential for the party this device already runs in. */
	async function joinedAlready(decoded: JoinCredentialText): Promise<JoinOutcome> {
		const partyId = host.node.partyId()!;
		if (decoded.kind === 'owner-grant') {
			const redeemed = await owners.redeemGrant(decoded.text);
			if (!redeemed.ok) throw new CadreFailure(redeemed.error.kind, redeemed.error.message, redeemed.error);
			const { wired } = redeemed.value;
			return { partyId, asOwner: true, ownerWired: wired, answeredBy: null, next: wired ? [] : ['wire-owner-later'] };
		}
		const asOwner = host.node.ownerEnrolled();
		return { partyId, asOwner, ownerWired: asOwner, answeredBy: null, next: asOwner ? [] : ['needs-ownership'] };
	}

	function machinesOf(outcomes: readonly { addr: string; error: Error }[], nameMap: Record<string, string>): JoinMachineOutcome[] {
		const words = describeInvitation({ expiration: new Date(0), bootstrap: outcomes.map(o => o.addr) }, { link: '', names: nameMap }).addresses;
		return outcomes.map((o, i) => ({ peerId: destinationPeerId(o.addr), label: words[i]?.label ?? '', addr: o.addr, code: refusalCode(o.error) }));
	}

	function report(p: EdgeJoinProgress, nameMap: Record<string, string>): void {
		switch (p.state) {
			case 'redeeming': progress.set({ state: 'redeeming', pass: p.pass }); break;
			case 'waiting':
				progress.set({ state: 'waiting', reason: p.reason, retryAtMs: p.retryAtMs, machines: machinesOf(p.outcomes, nameMap) });
				break;
			case 'admitted': progress.set({ state: 'admitted', asOwner: p.asOwner }); break;
			case 'moving-strands': progress.set({ state: 'moving' }); break;
		}
	}

	/** A failure as the screen words it: cancelled, expired while waiting, or cadre-core's named refusal. */
	function failureOf(err: unknown, decoded: JoinCredentialText, signal: AbortSignal | undefined): unknown {
		if (signal?.aborted) return new CadreFailure('join-cancelled', 'The join was cancelled; this app is back where it was.');
		const spent = (err instanceof CadreInviteRejectedError && err.code === 'invite-spent') || (err instanceof OwnerGrantRejectedError && err.code === 'grant-spent');
		// cadre-core ends a wait at the credential's expiry with the spent code, judged by this device's clock.
		if (spent && decoded.expiresAt !== null && decoded.expiresAt <= now()) {
			return new CadreFailure('invalid-credential', `This ${decoded.kind} expired before one of your machines accepted it.`, { reason: 'expired', cause: err });
		}
		return redemptionFailure(err) ?? err;
	}

	async function joinOther(decoded: JoinCredentialText, opts: { signal?: AbortSignal; relayAddrs?: string[] }): Promise<JoinOutcome> {
		const joinCadre = need('joinCadre');
		const credential = decoded.kind === 'owner-grant' ? decoded.grant : decoded.invitation;
		progress.set({ state: 'starting' });
		const nameMap = await names().catch(() => ({}));
		let result: JoinCadreResult;
		try {
			result = await joinCadre(credential, {
				...(opts.signal ? { signal: opts.signal } : {}),
				...(opts.relayAddrs ? { relayAddrs: opts.relayAddrs } : {}),
				onProgress: p => report(p, nameMap),
			});
		} catch (err) {
			throw failureOf(err, decoded, opts.signal);
		}
		const wired = ownerWired();
		const move = moveOutcomeOf(result.strandMove);
		return {
			partyId: credential.partyId, asOwner: result.asOwner, ownerWired: wired, answeredBy: result.peerId,
			...(result.formerPartyId ? { formerPartyId: result.formerPartyId } : {}),
			...(move ? { move } : {}),
			next: nextSteps(result, wired),
		};
	}

	return {
		progress: { subscribe: progress.subscribe, get: progress.get },

		join: async (text, opts = {}) => {
			if (running) return { ok: false, error: new CadreFailure('unavailable', 'A join is already running.', { reason: 'busy' }).cadreError };
			running = true;
			try {
				const result = await cadreAttempt(async () => {
					const decoded = await checked(text);
					const samePartyAsNow = (decoded.kind === 'owner-grant' ? decoded.grant.partyId : decoded.invitation.partyId) === host.node.partyId();
					return samePartyAsNow && host.node.node ? await joinedAlready(decoded) : await joinOther(decoded, opts);
				});
				progress.set(result.ok ? { state: 'done', outcome: result.value } : { state: 'failed', error: result.error });
				return result;
			} finally {
				running = false;
			}
		},

		pendingMove: () => cadreAttempt(async () => {
			const pending = await need('pendingStrandMove')();
			if (!pending) return null;
			return { fromPartyId: pending.fromPartyId, toPartyId: pending.toPartyId, strands: pending.strandIds.length, refused: pending.refused.length, extensions: pending.extensionIds.length };
		}),

		finishMove: () => cadreAttempt(async () => {
			const report = await withRedemptionFailures(() => need('finishStrandMove')());
			if (!report) return null;
			return reportOutcome(report, report.refused.length + report.failed.length > 0 ? 'partial' : 'done');
		}),

		dissolveFormer: (opts = {}) => cadreAttempt(() => withRedemptionFailures(() => need('dissolveFormerParty')(opts.discard ? { discard: opts.discard } : {}))),

		membership: () => cadreAttempt(async () => {
			const status = need('status')();
			const saved = await host.loadSavedStart?.();
			const unfinished = host.unfinishedRemoval?.() ?? null;
			const node: CadreNode | null = host.node.node;
			const rotations = node ? await node.listPendingPartyKeyRotations().catch(() => []) : [];
			return {
				membership: membershipOf(status, saved?.options.origin, saved?.options.formerPartyId),
				unfinishedRemoval: unfinished ? { partyId: unfinished.partyId, message: describeThrown(unfinished.error) } : null,
				pendingKeyRotations: rotations.map(r => ({ strandId: r.strandId, waitingOn: r.waitingOn })),
			};
		}),

		firstLaunch: () => cadreAttempt(async () => {
			const [saved, identity] = await Promise.all([need('loadSavedStart')(), need('identityPeerId')()]);
			return { needsChoice: saved === undefined, identityPeerId: identity };
		}),
	};
}
