import { describe, expect, it } from 'vitest';
import { createMemoryFolder, createSharedFolder, type MemoryFolder } from '@serfab/cadre-client/shared-folder';
import { folderAccessOver, type NativeFolder } from '../../src/shared-folder/folder-access.js';

/** The native module as the adapter sees it, over an in-memory folder: text in, text out. */
function fakeNative(folder: MemoryFolder, picks: Array<string | null>) {
	let state: 'none' | 'granted' | 'lost' = 'none';
	const prepared: string[] = [];
	const native: NativeFolder = {
		accessState: async () => state,
		folderName: async () => (state === 'granted' ? folder.name : null),
		prepareDefault: async (name, markerName, markerText) => {
			prepared.push(`${name}/${markerName}:${JSON.parse(markerText).format}`);
			return true;
		},
		pick: async () => {
			const name = picks.shift() ?? null;
			if (name) state = 'granted';
			return name;
		},
		forget: async () => { state = 'none'; },
		listFiles: kind => folder.list(kind),
		readFile: (kind, name, maxBytes) => folder.read(kind, name, maxBytes),
		createFile: (kind, name, text) => folder.create(kind, name, text),
		removeFile: (kind, name) => folder.remove(kind, name),
	};
	return { native, prepared, lose: () => { state = 'lost'; } };
}

describe('folderAccessOver', () => {
	it('picks the default folder through the native module, which the model then writes in', async () => {
		const folder = createMemoryFolder();
		const { native, prepared } = fakeNative(folder, ['org-sereus']);
		const model = createSharedFolder({
			access: folderAccessOver(native),
			self: () => ({ peerId: 'w1', app: { id: 'org.example.health', name: 'Health' } }),
			choices: { load: async () => undefined, save: async () => undefined },
		});
		expect(await model.pick()).toEqual({ ok: true, value: { outcome: 'first' } });
		expect(prepared).toEqual(['org-sereus/sereus-folder.json:sereus-folder']);
		expect([...folder.files.keys()].sort()).toEqual(['apps/w1.1.json', 'sereus-folder.json']);
	});

	it('reports a cancelled picker as no folder', async () => {
		const { native } = fakeNative(createMemoryFolder(), [null]);
		expect(await folderAccessOver(native).pick()).toBeNull();
	});

	it('says why no folder is open', async () => {
		const { native, lose } = fakeNative(createMemoryFolder(), ['org-sereus']);
		const access = folderAccessOver(native);
		expect(await access.open()).toEqual({ unavailable: 'none' });
		await access.pick();
		expect('folder' in await access.open()).toBe(true);
		lose();
		expect(await access.open()).toEqual({ unavailable: 'lost' });
	});

	it('passes text through, and a refused name as false', async () => {
		const folder = createMemoryFolder();
		const { native } = fakeNative(folder, ['org-sereus']);
		const picked = await folderAccessOver(native).pick();
		const data = '{"é":1}';
		expect(await picked!.create('apps', 'w1.1.json', data)).toBe(true);
		expect(await picked!.create('apps', 'w1.1.json', data)).toBe(false);
		expect(await picked!.read('apps', 'w1.1.json', 100)).toBe('{"é":1}');
	});
});
