/**
 * The machines a cadre invitation or an owner grant names, in the person's order: their cadron
 * preferences (preferred first, names, the cap, this device, private addresses), planned as for a
 * strand invitation (`planBootstrap`), instead of cadre-core's own choice
 * (docs/design/cadre-client-formation.md → "Cadre invitations").
 *
 * A bundle's `members` are unsigned dial hints: the redeemer tries them in order and the responder
 * checks only the credential itself, so replacing them before the text leaves the device changes
 * nothing a member verifies ([The bundle](docs/cadre/membership.md → "The bundle")).
 *
 * SECURITY: the texts are secrets; nothing here logs one.
 */
import {
	CADRE_INVITATION_MAX_ADDRS, decodeCadreInvitation, decodeOwnerGrant, encodeCadreInvitation, encodeOwnerGrant,
} from '@serfab/cadre-core';

/**
 * The planned addresses, capped at what a bundle names; null when the plan has none (no cadron
 * with an address this device may hand out), which keeps cadre-core's list.
 */
function bundleMembers(planned: readonly string[]): string[] | null {
	const members = [...new Set(planned)].slice(0, CADRE_INVITATION_MAX_ADDRS);
	return members.length > 0 ? members : null;
}

/** A cadre invitation's text naming `planned` instead; unchanged when the plan is empty. */
export function invitationWithMembers(text: string, planned: readonly string[]): string {
	const members = bundleMembers(planned);
	return members ? encodeCadreInvitation({ ...decodeCadreInvitation(text), members }) : text;
}

/** An owner grant's text naming `planned` instead; unchanged when the plan is empty. */
export function grantWithMembers(text: string, planned: readonly string[]): string {
	const members = bundleMembers(planned);
	return members ? encodeOwnerGrant({ ...decodeOwnerGrant(text), members }) : text;
}
