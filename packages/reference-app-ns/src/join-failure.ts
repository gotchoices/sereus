/**
 * join-failure.ts — the plain words the "Join cadre" modal shows for each way a
 * join can fail before a member admits the phone: `CadreNode.redeemCadreInvitation`'s
 * errors, and the edge node's refusal before it switches party.
 *
 * A hand-copied twin of reference-app-rn's `src/join-failure.ts`; the two apps
 * share no code by design (packages/reference-app-ns/README.md).
 */

import {
	CadreInviteRejectedError,
	CadreInviteReplyInvalidError,
	CadreInviteUnreachableError,
	describeThrown,
} from '@serfab/cadre-core';
import { StrandsNeedOwnerJoinError } from '@serfab/cadre-core/edge-node';

const TRY_AGAIN = 'The member could not complete the join right now; try again';

/**
 * One line per rejection code the member can answer with. Keyed by the error's own
 * `code` type, so a code added to cadre-core fails typecheck here until it has words.
 */
const REJECTION_TEXT: Record<CadreInviteRejectedError['code'], string> = {
	'invite-spent': 'This invitation is expired, withdrawn or used up',
	'invite-invalid': 'This invitation is not valid for this device',
	'party-mismatch': 'That member serves a different cadre',
	'issuer-unknown': 'That member does not know the owner who issued this invitation yet; try again shortly',
	busy: TRY_AGAIN,
	conflict: TRY_AGAIN,
	'control-data-unreachable': 'That member is missing part of your cadre\'s records and cannot reach the machine that has them; try again when that machine is online',
	internal: TRY_AGAIN,
	unrecognized: TRY_AGAIN,
};

/** What to tell the person holding the phone about `err`, thrown by a join attempt. */
export function describeJoinFailure(err: unknown): string {
	if (err instanceof CadreInviteRejectedError) return REJECTION_TEXT[err.code];
	if (err instanceof CadreInviteUnreachableError) return 'No member named in the invitation could be reached';
	if (err instanceof CadreInviteReplyInvalidError) return 'A member answered, but its answer did not verify';
	if (err instanceof StrandsNeedOwnerJoinError) {
		// No strands means pending joins or invitations only.
		const held = err.strandCount > 0 ? `this phone's ${err.strandCount} strand(s)` : "what this phone's own cadre holds";
		return `This invitation makes the phone a member, and only an owner can bring ${held} along. Join with an owner grant instead, made in the owner app under Owner keys.`;
	}
	return describeThrown(err);
}
