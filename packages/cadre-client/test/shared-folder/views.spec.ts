import { describe, expect, it } from 'vitest';
import { appsView, cadresView, offerOrder, settingOffer, type FolderSetting, type ReadEntry } from '../../src/shared-folder/index.js';
import { APP_ENTRY_MAX_AGE_MS } from '../../src/shared-folder/views.js';
import { appEntry, cadreEntry, cadron, NOW, settingEntry } from './fixtures.js';

const asRead = (entry: ReadEntry['entry']): ReadEntry => ({ name: { id: 'x', writer: entry.writer.peerId, seq: 1 }, entry });

describe('views', () => {
	it('merges two apps\' description of one cadre, per field and per cadron', () => {
		const older = cadreEntry('w1', [cadron('c1', NOW - 10, { name: 'old name', alwaysOn: true }), cadron('c2', NOW - 10)], NOW - 10, { name: 'Home' });
		const newer = cadreEntry('w2', [cadron('c1', NOW, { name: 'home server' })], NOW, { ownerFingerprint: 'fp' });
		const [cadre] = cadresView([asRead(older), asRead(newer)], NOW);
		expect(cadre?.name).toBe('Home');
		expect(cadre?.ownerFingerprint).toBe('fp');
		expect(cadre?.cadrons.map(c => [c.peerId, c.name, c.alwaysOn])).toEqual([['c1', 'home server', true], ['c2', undefined, undefined]]);
		expect(cadre?.describedBy.map(d => d.peerId)).toEqual(['w2', 'w1']);
	});

	it('lets a newer removal override an older listing', () => {
		const listed = cadreEntry('w1', [cadron('c1', NOW - 10)], NOW - 10);
		const removed = cadreEntry('w2', [cadron('c1', NOW, { removed: true })], NOW);
		expect(cadresView([asRead(listed), asRead(removed)], NOW)[0]?.cadrons).toEqual([]);
	});

	it('offers only a grant within its time and uses', () => {
		const spent = cadreEntry('w1', [], NOW, { grant: { key: 'a', expiresAt: NOW + 1000, uses: 0, text: 't' } });
		const expired = cadreEntry('w2', [], NOW - 5, { grant: { key: 'b', expiresAt: NOW - 1, uses: 3, text: 't' } });
		const live = cadreEntry('w3', [], NOW - 10, { grant: { key: 'c', expiresAt: NOW + 1000, uses: 3, text: 't' } });
		expect(cadresView([asRead(spent), asRead(expired), asRead(live)], NOW)[0]?.grant?.key).toBe('c');
	});

	it('hides stale apps and lists the rest newest first', () => {
		const stale = appEntry('w1', NOW - APP_ENTRY_MAX_AGE_MS - 1);
		const view = appsView([asRead(stale), asRead(appEntry('w2', NOW - 5)), asRead(appEntry('w3', NOW))], NOW);
		expect(view.map(a => a.peerId)).toEqual(['w3', 'w2']);
	});

	describe('setting offers', () => {
		const setting = (writer: string, mine: boolean): FolderSetting => ({ ...settingEntry(writer, 'anthropic'), mine });

		it('offers a reload for this app\'s own entry and an import for another app\'s', () => {
			expect(settingOffer(setting('w1', true), { changedSince: false })).toBe('reload');
			expect(settingOffer(setting('w2', false), { changedSince: false })).toBe('import');
		});

		it('offers nothing once answered, and an update when the entry changed since', () => {
			expect(settingOffer(setting('w2', false), { answer: 'no', changedSince: false })).toBeNull();
			expect(settingOffer(setting('w2', false), { answer: 'yes', changedSince: true })).toBe('update');
		});

		it('puts this app\'s own entries first', () => {
			expect(offerOrder([setting('w2', false), setting('w1', true)]).map(s => s.writer.peerId)).toEqual(['w1', 'w2']);
		});
	});
});
