import { describe, expect, it } from 'vitest';
import { entryFileName, parseEntry, parseEntryFileName, SEREUS_FOLDER_NAME } from '../../src/shared-folder/index.js';
import { appEntry, cadreEntry, cadron, NOW, settingEntry } from './fixtures.js';

describe('names', () => {
	it('has no dot in the default folder name, which iOS would read as an extension', () => {
		expect(SEREUS_FOLDER_NAME).toBe('org-sereus');
		expect(SEREUS_FOLDER_NAME).not.toContain('.');
	});

	it('round-trips entry file names, apps without an id', () => {
		expect(entryFileName('cadres', { id: 'p1', writer: 'w1', seq: 3 })).toBe('p1.w1.3.json');
		expect(entryFileName('apps', { id: 'w1', writer: 'w1', seq: 2 })).toBe('w1.2.json');
		expect(parseEntryFileName('cadres', 'p1.w1.3.json')).toEqual({ id: 'p1', writer: 'w1', seq: 3 });
		expect(parseEntryFileName('apps', 'w1.2.json')).toEqual({ id: 'w1', writer: 'w1', seq: 2 });
	});

	it('ignores names a provider or another program chose', () => {
		for (const name of ['p1.w1.3 (1).json', 'p1.w1.03.json', 'p1.w1.0.json', 'p1.w1.json', 'notes.txt', 'p1.w1.3.json.tmp']) {
			expect(parseEntryFileName('cadres', name)).toBeUndefined();
		}
	});

	it('refuses to build a name from a part with a dot', () => {
		expect(() => entryFileName('cadres', { id: 'a.b', writer: 'w', seq: 1 })).toThrow();
	});
});

describe('entries', () => {
	it('round-trips each kind', () => {
		const cadre = cadreEntry('w1', [cadron('c1', NOW, { name: 'home', alwaysOn: true })], NOW, { name: 'Home', grant: { key: 'g', expiresAt: NOW + 1, uses: 1, text: 'sereus-owner-grant:1.x' } });
		expect(parseEntry('apps', JSON.stringify(appEntry('w1')), NOW)).toEqual(appEntry('w1'));
		expect(parseEntry('cadres', JSON.stringify(cadre), NOW)).toEqual(cadre);
		expect(parseEntry('ai', JSON.stringify(settingEntry('w1', 'k1')), NOW)).toEqual(settingEntry('w1', 'k1'));
	});

	it('ignores unknown fields and keeps the known ones', () => {
		const text = JSON.stringify({ ...appEntry('w1'), futureField: 1, app: { ...appEntry('w1').app, colour: 'red' } });
		expect(parseEntry('apps', text, NOW)).toEqual(appEntry('w1'));
	});

	it('skips what does not check out', () => {
		const bad: Array<[string, string]> = [
			['apps', '{"format":"sereus-folder-entry"'],                                              // half-written
			['apps', JSON.stringify({ ...appEntry('w1'), version: 2 })],                               // newer version
			['apps', JSON.stringify({ ...appEntry('w1'), updatedAt: NOW + 61_000 })],                   // from the future
			['cadres', JSON.stringify(appEntry('w1'))],                                                // another kind's entry
			['apps', JSON.stringify({ ...appEntry('w1'), role: 'admin' })],                             // unknown role
			['cadres', JSON.stringify(cadreEntry('w1', [{ peerId: 'c1' } as never]))],                  // cadron without addrs
			['cadres', JSON.stringify(cadreEntry('w1', [], NOW, { grant: { key: 'g', expiresAt: NOW, uses: 1 } }))],  // grant in neither form
		];
		for (const [kind, text] of bad) expect(parseEntry(kind, text, NOW)).toBeUndefined();
	});
});
