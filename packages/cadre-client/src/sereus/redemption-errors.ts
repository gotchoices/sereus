/**
 * cadre-core's refusals around joining and ownership, as `CadreFailure`s with a stable kind and
 * reason (docs/design/cadre-client-formation.md → "Errors" and "Results"). One table for the
 * join, redeeming an owner grant and the owner-key calls, so each refusal is worded once.
 */
import {
	CadreInviteRejectedError, CadreInviteReplyInvalidError, CadreInviteUnreachableError,
	OwnerGrantRejectedError, OwnerGrantReplyInvalidError, OwnerGrantUnreachableError,
	OwnerKeyAddRefusedError, OwnerKeyExportError, OwnerKeyRemovalRefusedError, OwnerKeySlotOccupiedError,
	type OwnerKeyExportErrorCode,
} from '@serfab/cadre-core';
import { FormerPartyNotEmptyError, StrandMovePendingError, StrandsNeedOwnerJoinError } from '@serfab/cadre-core/edge-node';
import { CadreFailure } from '../result.js';

/** An owner-key decoder's code as the reason of `invalid-credential`. */
const EXPORT_REASON: Record<OwnerKeyExportErrorCode, string> = {
	'malformed': 'damaged',
	'wrong-passphrase': 'wrong-passphrase',
	'passphrase-required': 'passphrase-required',
	'not-an-owner-key': 'wrong-kind',
	'cost-too-high': 'cost-too-high',
};

/** `error` as the failure a screen handles, or null when it is none of cadre-core's named refusals. */
export function redemptionFailure(error: unknown): CadreFailure | null {
	if (error instanceof CadreInviteRejectedError || error instanceof OwnerGrantRejectedError) {
		return new CadreFailure('join-refused', error.message, { reason: error.code, retryable: error.retryable, cause: error });
	}
	if (error instanceof CadreInviteUnreachableError || error instanceof OwnerGrantUnreachableError) {
		return new CadreFailure('join-unreachable', error.message, { cause: error });
	}
	if (error instanceof CadreInviteReplyInvalidError || error instanceof OwnerGrantReplyInvalidError) {
		return new CadreFailure('join-refused', error.message, { reason: 'reply-invalid', retryable: false, cause: error });
	}
	if (error instanceof StrandsNeedOwnerJoinError) {
		return new CadreFailure('needs-owner-grant', error.message, { cause: error });
	}
	if (error instanceof StrandMovePendingError) return new CadreFailure('move-pending', error.message, { cause: error });
	if (error instanceof FormerPartyNotEmptyError) return new CadreFailure('former-not-empty', error.message, { cause: error });
	if (error instanceof OwnerKeyAddRefusedError || error instanceof OwnerKeyRemovalRefusedError) {
		return new CadreFailure('owner-refused', error.message, { reason: error.code, retryable: error.code === 'alone', cause: error });
	}
	if (error instanceof OwnerKeySlotOccupiedError) {
		return new CadreFailure('owner-refused', error.message, { reason: 'slot-occupied', cause: error });
	}
	if (error instanceof OwnerKeyExportError) {
		return new CadreFailure('invalid-credential', error.message, { reason: EXPORT_REASON[error.code], cause: error });
	}
	return null;
}

/** Run `op`, turning cadre-core's named refusals into failures; anything else is rethrown as is. */
export async function withRedemptionFailures<T>(op: () => Promise<T>): Promise<T> {
	try {
		return await op();
	} catch (error) {
		throw redemptionFailure(error) ?? error;
	}
}
