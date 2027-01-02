/**
 * `client.cadreInvites` over `CadreNode`'s cadre-invitation calls, and `client.joinRequests`
 * answered with an owner grant (docs/design/cadre-client-formation.md → "Cadre invitations",
 * "Join requests").
 *
 * SECURITY: an invitation's or a grant's text is a secret until redeemed. Nothing here logs one.
 */
import { encodeCadreJoinRequest, parseNullableStoredDatetimeMs, type CadreInviteStatus, type CadreNode } from '@serfab/cadre-core';
import type { CadreInvitesModel, IssuedInviteStatus, JoinRequestsModel } from '../cadre-invites.js';
import { describeInvitation } from '../invitation-text.js';
import { shortPeerId, type CadreMachine } from '../model.js';
import type { OwnersModel } from '../owners.js';
import { cadreAttempt, CadreFailure, cadreValue } from '../result.js';
import { invitationWithMembers } from './credential-members.js';
import { decodeCredentialOf } from './credentials.js';

export interface CadreInvitesDeps {
	requireNode(): CadreNode;
	/** The addresses an invitation names, in the person's order (`planBootstrap`); empty keeps cadre-core's. */
	members?: () => Promise<string[]>;
	names(): Promise<Record<string, string>>;
	machines(): Promise<CadreMachine[]>;
	now?: () => number;
}

/** An invitation row's standing in the words `IssuedInviteStatus` uses. */
export function inviteStatusOf(status: CadreInviteStatus, nowMs: number): IssuedInviteStatus {
	const { invite } = status;
	const expiresAt = parseNullableStoredDatetimeMs(invite.expiresAt);
	const state: IssuedInviteStatus['state'] = status.withdrawn ? 'withdrawn'
		: expiresAt !== null && expiresAt <= nowMs ? 'expired'
		: invite.totalUses !== null && status.usesRecorded >= invite.totalUses ? 'used'
		: status.live ? 'live' : 'issuer-gone';
	return { key: invite.key, targeted: invite.peerId, expiresAt, state, usesRecorded: status.usesRecorded, uses: invite.totalUses };
}

export function createCadreInvites({ requireNode, names, machines, members = async () => [], now = Date.now }: CadreInvitesDeps): CadreInvitesModel {
	return {
		reach: () => cadreAttempt(() => requireNode().invitationReach()),

		create: (opts = {}) => cadreAttempt(async () => {
			const { invitation, encoded, reach } = await requireNode().createCadreInvitation(opts);
			return {
				text: invitationWithMembers(encoded, await members()), key: invitation.invite.key, reach, targeted: invitation.invite.peerId,
				expiresAt: parseNullableStoredDatetimeMs(invitation.invite.expiresAt),
			};
		}),

		list: () => cadreAttempt(async () => (await requireNode().listCadreInvitations()).map(s => inviteStatusOf(s, now()))),

		withdraw: key => cadreAttempt(() => requireNode().withdrawCadreInvitation(key)),

		describe: text => cadreAttempt(async () => {
			const { invitation, text: found, expiresAt } = decodeCredentialOf(text, ['cadre-invitation'], now());
			const [nameMap, list] = await Promise.all([names(), machines()]);
			// cadre-core gives every cadre invitation an expiry (24 hours by default).
			return describeInvitation(
				{ expiration: new Date(expiresAt ?? now()), bootstrap: invitation.members },
				{ link: found, names: nameMap, thisDevicePeerId: requireNode().peerId?.toString() ?? null, machines: list },
			);
		}),
	};
}

export interface JoinRequestsDeps {
	owners: OwnersModel;
	identityPeerId(): Promise<string | null>;
	machines(): Promise<CadreMachine[]>;
}

export function createJoinRequests({ owners, identityPeerId, machines }: JoinRequestsDeps): JoinRequestsModel {
	async function read(text: string) {
		const { request } = decodeCredentialOf(text, ['join-request']);
		const [identity, list] = await Promise.all([identityPeerId(), machines()]);
		return {
			peerId: request.peerId, peerCode: shortPeerId(request.peerId), appName: request.appName,
			alreadyMember: list.some(m => m.peerId === request.peerId && !m.thisDevice),
			thisDevice: request.peerId === identity,
			reply: request.reply ?? null,
		};
	}

	return {
		create: ({ appName, reply }) => cadreAttempt(async () => {
			const peerId = await identityPeerId();
			if (!peerId) throw new CadreFailure('not-supported', 'This app does not give the client its identity.');
			return { text: encodeCadreJoinRequest({ v: 1, peerId, appName, ...(reply ? { reply } : {}) }), peerCode: shortPeerId(peerId) };
		}),

		read: text => cadreAttempt(() => read(text)),

		answer: text => cadreAttempt(async () => {
			const request = await read(text);
			if (request.thisDevice) {
				throw new CadreFailure('invalid-credential', 'This is this device\'s own request: answer it on the device that manages your cadre.', { reason: 'this-device' });
			}
			if (request.alreadyMember) {
				throw new CadreFailure('invalid-credential', 'That device is already one of your machines.', { reason: 'already-member' });
			}
			return cadreValue(await owners.createGrant({ uses: 1, label: request.appName }));
		}),
	};
}
