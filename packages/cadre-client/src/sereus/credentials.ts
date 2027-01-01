/**
 * Reading any Sereus credential a person pastes or scans: which kind it is, whether it can be used,
 * and what it says (docs/design/cadre-client-formation.md → "Credential text").
 *
 * SECURITY: never log a credential's text or a decoded bundle; log its kind.
 */
import {
	decodeCadreInvitation, decodeCadreJoinRequest, decodeOwnerGrant, decodeOwnerKeyExport, describeThrown,
	parseNullableStoredDatetimeMs, type CadreInvitation, type CadreJoinRequest, type OwnerGrantBundle,
} from '@serfab/cadre-core';
import { credentialKindOf, findCredential, type CredentialKind, type CredentialPreview } from '../credential-text.js';
import { describeInvitation } from '../invitation-text.js';
import { shortPeerId, type CadreMachine } from '../model.js';
import { CadreFailure } from '../result.js';
import { readNodeCode } from './node-code.js';

export type DecodedCredential =
	| { kind: 'cadre-invitation'; text: string; invitation: CadreInvitation; expiresAt: number | null }
	| { kind: 'owner-grant'; text: string; grant: OwnerGrantBundle; expiresAt: number | null }
	| { kind: 'join-request'; text: string; request: CadreJoinRequest }
	| { kind: 'owner-key'; text: string; locked: boolean }
	| { kind: 'node-code' | 'member-backup' | 'join-response'; text: string };

/** Decode with the kind's own decoder; a throw is `damaged`, with the decoder's words (never the secret). */
function decodeAs(kind: CredentialKind, text: string, locked: boolean): DecodedCredential {
	try {
		switch (kind) {
			case 'cadre-invitation': {
				const invitation = decodeCadreInvitation(text);
				return { kind, text, invitation, expiresAt: parseNullableStoredDatetimeMs(invitation.invite.expiresAt) };
			}
			case 'owner-grant': {
				const grant = decodeOwnerGrant(text);
				return { kind, text, grant, expiresAt: parseNullableStoredDatetimeMs(grant.grant.expiresAt) };
			}
			case 'join-request':
				return { kind, text, request: decodeCadreJoinRequest(text) };
			case 'owner-key':
				decodeOwnerKeyExport(text);
				return { kind, text, locked };
			case 'node-code': {
				const reading = readNodeCode(text);
				if (!reading.ok) throw new Error(reading.detail ?? reading.problem);
				return { kind, text };
			}
			default:
				return { kind, text };
		}
	} catch (err) {
		throw new CadreFailure('invalid-credential', `This ${kind} is damaged: ${describeThrown(err)}`, { reason: 'damaged' });
	}
}

/**
 * Find and decode the credential in `text`, refusing one this build cannot use: none there
 * (`not-a-credential`), a newer version, a damaged one, or an expired invitation or grant.
 */
export function decodeCredential(text: string, nowMs = Date.now()): DecodedCredential {
	const found = findCredential(text);
	const known = found ? credentialKindOf(found) : null;
	if (!found || !known) throw new CadreFailure('invalid-credential', 'This is not a Sereus code.', { reason: 'not-a-credential' });
	if (known.newerVersion) {
		throw new CadreFailure('invalid-credential', `This ${known.kind} is from a newer app; update this one to use it.`, { reason: 'newer-version' });
	}
	const decoded = decodeAs(known.kind, found, known.locked);
	if ('expiresAt' in decoded && decoded.expiresAt !== null && decoded.expiresAt <= nowMs) {
		throw new CadreFailure('invalid-credential', `This ${known.kind} has expired.`, { reason: 'expired' });
	}
	return decoded;
}

/** `decodeCredential`, refusing any kind but `kinds` with `wrong-kind` (the kind found is in the message). */
export function decodeCredentialOf<K extends DecodedCredential['kind']>(text: string, kinds: readonly K[], nowMs = Date.now()): Extract<DecodedCredential, { kind: K }> {
	const decoded = decodeCredential(text, nowMs);
	if (!(kinds as readonly string[]).includes(decoded.kind)) {
		throw new CadreFailure('invalid-credential', `This is a ${decoded.kind}, not a ${kinds.join(' or ')}.`, { reason: 'wrong-kind' });
	}
	return decoded as Extract<DecodedCredential, { kind: K }>;
}

export interface PreviewContext {
	/** This device's identity, when known. */
	identityPeerId: string | null;
	/** The party this device runs in or will start in, when known. */
	partyId: string | null;
	names: Record<string, string>;
	machines: readonly CadreMachine[];
}

/** What a decoded credential says, in the words a screen shows. */
export function previewOf(decoded: DecodedCredential, ctx: PreviewContext): CredentialPreview {
	const words = (members: readonly string[]) => describeInvitation(
		{ expiration: new Date(0), bootstrap: members },
		{ link: '', names: ctx.names, thisDevicePeerId: ctx.identityPeerId, machines: ctx.machines },
	).cadrons;
	switch (decoded.kind) {
		case 'cadre-invitation': {
			const { invitation } = decoded;
			const targeted = invitation.invite.peerId;
			return {
				kind: decoded.kind, partyId: invitation.partyId, targeted,
				targetsThisDevice: targeted === null || ctx.identityPeerId === null ? null : targeted === ctx.identityPeerId,
				expiresAt: decoded.expiresAt, machines: words(invitation.members), sameParty: invitation.partyId === ctx.partyId,
			};
		}
		case 'owner-grant': {
			const { grant } = decoded;
			return {
				kind: decoded.kind, partyId: grant.partyId, label: grant.grant.label, expiresAt: decoded.expiresAt,
				machines: words(grant.members), sameParty: grant.partyId === ctx.partyId,
			};
		}
		case 'join-request': {
			const { request } = decoded;
			return { kind: decoded.kind, peerId: request.peerId, peerCode: shortPeerId(request.peerId), appName: request.appName, hasReply: request.reply !== undefined };
		}
		case 'owner-key':
			return { kind: decoded.kind, locked: decoded.locked };
		default:
			return { kind: decoded.kind };
	}
}
