import { describe, expect, it } from 'vitest';
import { EXTENSION_SCHEMA_VERSION_TAG } from '@serfab/cadre-core';
import { NOTIFIER_EXTENSION, NOTIFIER_SCHEMA_VERSION_TAG, type RegistrationRow } from '../src/index.js';
import { NOTIFIER_PRESENT_TTL_MS, planNotices } from '../src/plan.js';

describe('planNotices', () => {
	const reg = (device: string, over: Partial<RegistrationRow> = {}): RegistrationRow => ({
		Device: device, SAppId: 'chat', Provider: 'ntfy', Config: `ntfys://ntfy.sh/${device}`,
		Title: 'T', Body: 'B', Link: 'https://x', At: 1000, ...over,
	});
	const T = 1_000_000;

	it('tells each registered device once while nobody is in the app', () => {
		const plan = planNotices({ registrations: [reg('phone'), reg('tablet')], seen: [
			{ Device: 'phone', SAppId: 'chat', At: T - 60_000, Present: 0 },
		], sent: [], sAppId: 'chat', at: T, now: T });
		expect(plan.notify.map((r) => r.Device)).toEqual(['phone', 'tablet']);
	});

	it('tells nobody while one of the devices is in the app', () => {
		const plan = planNotices({ registrations: [reg('phone'), reg('tablet')], seen: [
			{ Device: 'tablet', SAppId: 'chat', At: T - 60_000, Present: 1 },
		], sent: [], sAppId: 'chat', at: T, now: T });
		expect(plan.notify).toEqual([]);
		expect(plan.skipped.map((s) => s.why)).toEqual(['someone-present', 'someone-present']);
		expect(plan.recheckAt, 'planned again when that presence goes stale').toBe(T - 60_000 + NOTIFIER_PRESENT_TTL_MS);
	});

	it('a presence mark too old to trust does not hold notices back', () => {
		const plan = planNotices({ registrations: [reg('phone')], seen: [
			{ Device: 'tablet', SAppId: 'chat', At: T - 20 * 60_000, Present: 1 },
		], sent: [], sAppId: 'chat', at: T, now: T });
		expect(plan.notify.map((r) => r.Device)).toEqual(['phone']);
	});

	it('once until the device has been back', () => {
		const seen = [{ Device: 'phone', SAppId: 'chat', At: T - 60_000, Present: 0 }];
		const sent = [{ Sender: 's1', Device: 'phone', SAppId: 'chat', At: T - 30_000, Ok: 1, Error: null }];
		expect(planNotices({ registrations: [reg('phone')], seen, sent, sAppId: 'chat', at: T, now: T }).skipped[0]!.why).toBe('already-notified');
		const back = [{ Device: 'phone', SAppId: 'chat', At: T - 20_000, Present: 0 }];
		expect(planNotices({ registrations: [reg('phone')], seen: back, sent, sAppId: 'chat', at: T, now: T }).notify).toHaveLength(1);
		// A failed send does not count as told.
		const failed = [{ ...sent[0]!, Ok: 0, Error: 'x' }];
		expect(planNotices({ registrations: [reg('phone')], seen, sent: failed, sAppId: 'chat', at: T, now: T }).notify).toHaveLength(1);
	});

	it("an arrival just after a device's last mark is its own write", () => {
		const seen = [{ Device: 'phone', SAppId: 'chat', At: T - 5_000, Present: 0 }];
		expect(planNotices({ registrations: [reg('phone')], seen, sent: [], sAppId: 'chat', at: T, now: T }).skipped[0]!.why).toBe('own-write');
	});

	it('one notice per address, and other apps are left alone', () => {
		const plan = planNotices({ registrations: [reg('phone'), reg('tablet', { Config: 'ntfys://ntfy.sh/phone' }), reg('x', { SAppId: 'health' })],
			seen: [], sent: [], sAppId: 'chat', at: T, now: T });
		expect(plan.notify.map((r) => r.Device)).toEqual(['phone']);
		expect(plan.skipped.map((s) => s.why).sort()).toEqual(['other-app', 'same-address']);
	});

	it("the schema's version tag is cadre-core's", () => {
		expect(NOTIFIER_SCHEMA_VERSION_TAG).toBe(EXTENSION_SCHEMA_VERSION_TAG);
		expect(NOTIFIER_EXTENSION.schema).toContain(`"${EXTENSION_SCHEMA_VERSION_TAG}" = ${NOTIFIER_EXTENSION.schemaVersion}`);
	});
});
