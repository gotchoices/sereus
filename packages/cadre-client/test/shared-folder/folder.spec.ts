import { describe, expect, it } from 'vitest';
import { createMemoryFolder, readKind, removeWriter, writeEntry } from '../../src/shared-folder/index.js';
import { appEntry, cadreEntry, cadron, NOW } from './fixtures.js';

describe('reading and writing', () => {
	it('reads the highest seq that parses, skipping a half-written newer file', async () => {
		const folder = createMemoryFolder();
		folder.files.set('cadres/party-1.w1.1.json', JSON.stringify(cadreEntry('w1', [cadron('c1')])));
		folder.files.set('cadres/party-1.w1.2.json', '{"format":"sereus-fol');
		const [read] = await readKind(folder, 'cadres', NOW);
		expect(read?.name.seq).toBe(1);
	});

	it('writes the next seq, then deletes only its own older files', async () => {
		const folder = createMemoryFolder();
		await writeEntry(folder, 'cadres', 'party-1', 'w1', cadreEntry('w1', []));
		await writeEntry(folder, 'cadres', 'party-1', 'w2', cadreEntry('w2', []));
		const seq = await writeEntry(folder, 'cadres', 'party-1', 'w1', cadreEntry('w1', [cadron('c1')]));
		expect(seq).toBe(2);
		expect([...folder.files.keys()].sort()).toEqual(['cadres/party-1.w1.2.json', 'cadres/party-1.w2.1.json']);
	});

	it('moves to the next seq when the provider renames a taken name', async () => {
		const folder = createMemoryFolder();
		folder.renameOnConflict = true;
		folder.files.set('apps/w1.1.json', 'left by a crash');
		folder.files.set('apps/w1.2.json', 'also taken');
		const seq = await writeEntry(folder, 'apps', 'w1', 'w1', appEntry('w1'));
		expect(seq).toBe(3);
		const read = await readKind(folder, 'apps', NOW);
		expect(read.map(r => r.name.seq)).toEqual([3]);
	});

	it('removes all of one writer\'s files, never another\'s', async () => {
		const folder = createMemoryFolder();
		await writeEntry(folder, 'apps', 'w1', 'w1', appEntry('w1'));
		await writeEntry(folder, 'apps', 'w2', 'w2', appEntry('w2'));
		await writeEntry(folder, 'cadres', 'party-1', 'w1', cadreEntry('w1', []));
		await removeWriter(folder, ['apps', 'cadres'], 'w1');
		expect([...folder.files.keys()]).toEqual(['apps/w2.1.json']);
	});

	it('does not open a file larger than the limit', async () => {
		const folder = createMemoryFolder();
		folder.files.set('apps/w1.1.json', JSON.stringify({ ...appEntry('w1'), padding: 'x'.repeat(70_000) }));
		expect(await readKind(folder, 'apps', NOW)).toEqual([]);
	});
});
