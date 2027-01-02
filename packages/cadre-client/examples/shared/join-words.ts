/**
 * The words for joining, owner keys and grants, the same in every framework: a React Native,
 * Svelte or NativeScript screen imports these and differs only in markup. English; an app with a
 * string catalog keys these by the state or reason they are named for.
 */
import type { CredentialPreview, JoinNextStep, JoinProgress } from '@serfab/cadre-client';

/** What a code is, said before anything acts on it. */
export function credentialWords(preview: CredentialPreview): string {
	switch (preview.kind) {
		case 'cadre-invitation':
			return preview.targetsThisDevice === false ? 'An invitation made for another device.' : 'An invitation to join a cadre.';
		case 'owner-grant':
			return preview.sameParty ? 'An owner grant for your cadre: this device becomes an owner.' : 'An owner grant: this app joins that cadre as an owner.';
		case 'join-request':
			return `A request to join your cadre from an app that calls itself ${preview.appName} (${preview.peerCode}).`;
		case 'owner-key':
			return preview.locked ? 'An owner key, locked with a passphrase.' : 'An owner key.';
		case 'node-code':
			return 'A cadron\'s code: add it on the cadre screen.';
		case 'member-backup':
			return 'A backup of this app\'s place in a cadre.';
		case 'join-response':
			return 'An answer from another app.';
	}
}

/** The joining screen's line for each state. */
export function progressWords(p: JoinProgress): string {
	switch (p.state) {
		case 'idle': return '';
		case 'starting': return 'Connecting to your cadre…';
		case 'redeeming': return 'Asking one of your machines…';
		case 'waiting':
			return p.reason === 'no-member-answered'
				? `Waiting for one of your machines that stays on (${p.machines.map(m => m.label).join(', ')}).`
				: 'One of your machines answered and is not ready yet.';
		case 'admitted': return p.asOwner ? 'Joined.' : 'Joined. This app cannot add conversations to your cadre yet.';
		case 'moving': return 'Adding this app\'s data to your cadre. Nothing is copied.';
		case 'done': return 'Joined.';
		case 'failed': return p.error.message;
	}
}

/** Each step a join leaves, as the button or line that offers it. */
export const NEXT_STEP: Record<JoinNextStep, string> = {
	'finish-move': 'Finish adding this app\'s data',
	'dissolve-former': 'Delete the cadre this app used before',
	'wire-owner-later': 'This device is a member for now; it becomes an owner on its next start.',
	'needs-ownership': 'To add conversations, make an owner grant on a device that manages your cadre.',
};

export const GRANT_WARNING = 'Whoever holds this code becomes an owner of your cadre.';
export const REQUEST_COMPARE = 'Check that this code matches the one the other app shows.';
export const BACKUP_KEY_WARNING = 'This is the key to your cadre. Keep it offline, and never share it.';

/** "Expires in 14:32" for a grant's countdown. */
export function expiresIn(expiresAt: number | null, now = Date.now()): string {
	if (expiresAt === null) return 'Never expires';
	const s = Math.max(0, Math.round((expiresAt - now) / 1000));
	return `Expires in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** "Let other apps join": the choices of how long, in the order to show them; one hour is the default. */
export const JOIN_OFFER_CHOICES = [
	{ key: 'quarterHour', label: '15 minutes' },
	{ key: 'hour', label: '1 hour' },
	{ key: 'day', label: '1 day' },
] as const;

export const JOIN_OFFER_OPEN_WARNING = 'Without a password, any app you let into the Sereus folder can join your cadre while this is on.';
export const JOIN_OFFER_PASSWORD_HINT = 'With a password, you type it in each app you set up. Nothing stores it.';

/** The line while "Let other apps join" is on. */
export function joinOfferWords(offer: { expiresAt: number; locked: boolean; usesRecorded: number }, now = Date.now()): string {
	const joined = offer.usesRecorded === 1 ? '1 app has joined' : `${offer.usesRecorded} apps have joined`;
	return `Other apps can join${offer.locked ? ' with your password' : ''}. ${expiresIn(offer.expiresAt, now)}. ${joined}.`;
}

/** What an app being set up says when the folder names a cadre but no app is letting others join. */
export function noGrantWords(ownerAppName: string | undefined): string {
	return `Open ${ownerAppName ?? 'an app that manages your cadre'} and choose Let other apps join, then come back.`;
}
