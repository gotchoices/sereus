/**
 * The words for notices (the person's cadrons tell this device something arrived while the app
 * was closed), the same in every framework. English; an app with a string catalog keys these by
 * the state they are named for.
 */
import type { NotifierStatus } from '@serfab/cadre-client';

export const NOTICE_OFFER = {
	'machine-added': 'Your cadre now has a machine that stays on. It can tell this phone when something arrives while the app is closed. Set up notices?',
	'messages-waited': 'Messages arrived while the app was closed. Your cadre can tell this phone next time. Set up notices?',
} as const;

export const NOTICE_SECRET_WARNING = 'These settings hold the service\'s secret. Anyone with them can send notices to this phone.';

/** One line for the state of notices on this device. */
export function noticeStatusWords(s: NotifierStatus): string {
	if (!s.enabled) return 'Notices are off.';
	if (s.saveFailed) return 'Your last change did not reach your other machines. Make it again.';
	if (s.saving) return 'Saving: your other machines use the previous settings until this arrives.';
	if (s.machineAwake === false) return 'No machine that stays on is up, so nobody can send notices now.';
	if (s.lastFailure) return `The last notice could not be sent: ${s.lastFailure.message}`;
	return `On, with ${s.description ?? s.provider ?? 'a service'}.`;
}
