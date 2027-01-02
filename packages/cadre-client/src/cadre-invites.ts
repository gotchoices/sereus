/**
 * Adding a machine that is not an app (a server, a provider container) with a cadre invitation
 * (`client.cadreInvites`), and answering a new app's join request with an owner grant
 * (`client.joinRequests`). Types only: the models over a running node are `@serfab/cadre-client/sereus`.
 *
 * docs/design/cadre-client-formation.md → "Cadre invitations" and "Join requests" has the rules.
 */
import type { CadreJoinReply } from '@serfab/cadre-core';
import type { InvitationText } from './invitation-text.js';
import type { InviteReach, IssuedGrant } from './owners.js';
import type { CadreResult } from './result.js';

export interface IssuedInvite {
	/** The text to hand over (`cadre-host join --invitation <text>`, a QR code). Secret until redeemed. */
	text: string;
	key: string;
	reach: InviteReach;
	/** The peer id it is made for, or null for an open one any machine may redeem. */
	targeted: string | null;
	expiresAt: number | null;
}

export interface IssuedInviteStatus {
	key: string;
	targeted: string | null;
	expiresAt: number | null;
	/** `issuer-gone`: the key that issued it is no longer an owner here. */
	state: 'live' | 'withdrawn' | 'expired' | 'used' | 'issuer-gone';
	usesRecorded: number;
	uses: number | null;
}

export interface CadreInvitesModel {
	/** Before minting: where a machine could redeem one if this device were gone. `issuer-only` means only while this device is reachable. */
	reach(): Promise<CadreResult<InviteReach>>;
	/** Open by default: one use, 24 hours. `peerId` makes it for one machine. */
	create(opts?: { peerId?: string; expiresInMs?: number; uses?: number }): Promise<CadreResult<IssuedInvite>>;
	list(): Promise<CadreResult<IssuedInviteStatus[]>>;
	withdraw(key: string): Promise<CadreResult<boolean>>;
	/** What an invitation names, in the words `invitations.describe` gives a strand invitation. */
	describe(text: string): Promise<CadreResult<InvitationText>>;
}

export interface JoinRequestsModel {
	/**
	 * On the joining device: the request to show or send, and the peer code both screens show. Needs
	 * no running node. `reply` when it is opened as a link to an app on this phone: this app's scheme
	 * and the nonce of its open request (`LinkRequestStore.begin`), where the answer comes back.
	 */
	create(opts: { appName: string; reply?: CadreJoinReply }): Promise<CadreResult<{ text: string; peerCode: string }>>;
	/** On the owner device: what a request says, before the person confirms; `reply` where to open the answer (`joinResponseLink`). */
	read(text: string): Promise<CadreResult<{ peerId: string; peerCode: string; appName: string; alreadyMember: boolean; thisDevice: boolean; reply: CadreJoinReply | null }>>;
	/** On the owner device, after the person confirms: a single-use, 15-minute owner grant for it. */
	answer(text: string): Promise<CadreResult<IssuedGrant>>;
}
