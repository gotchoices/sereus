import { describe, expect, it } from 'vitest';
import { createMemoryAccess, createMemoryFolder, createSharedFolder, type SelfFacts, type SharedFolderModel } from '../../src/shared-folder/index.js';
import type { LoadState } from '../../src/loader.js';
import type { Readable } from '../../src/store.js';
import { cadron, NOW, PARTY } from './fixtures.js';

function facts(peerId: string, appId = `org.example.${peerId}`): SelfFacts {
	return { peerId, app: { id: appId, name: peerId.toUpperCase(), scheme: peerId }, partyId: PARTY, role: 'owner', cadre: { partyId: PARTY, name: 'Home', cadrons: [cadron('c1')] } };
}

function slot() {
	let text: string | undefined;
	return { load: async () => text, save: async (t: string) => { text = t; } };
}

function model(self: SelfFacts | null, access = createMemoryAccess(), choices = slot()): SharedFolderModel {
	return createSharedFolder({ access, self: () => self, choices, now: () => NOW });
}

/** A store's value once it has finished loading. */
async function loaded<T>(store: Readable<LoadState<T>>): Promise<LoadState<T>> {
	return new Promise(resolve => {
		const stop = store.subscribe(v => {
			if (v.state !== 'loading' && !v.refreshing) {
				queueMicrotask(() => stop());
				resolve(v);
			}
		});
	});
}

describe('createSharedFolder', () => {
	it('makes an empty org-sereus the Sereus folder and writes this app\'s facts', async () => {
		const folder = createMemoryFolder();
		const m = model(facts('w1'), createMemoryAccess([folder]));
		expect(await m.pick()).toEqual({ ok: true, value: { outcome: 'first' } });
		expect(m.state.get().access).toBe('granted');
		expect([...folder.files.keys()].sort()).toEqual(['apps/w1.1.json', 'cadres/party-1.w1.1.json', 'sereus-folder.json']);
	});

	it('asks before adopting an empty folder of another name', async () => {
		const folder = createMemoryFolder('My Stuff');
		const m = model(facts('w1'), createMemoryAccess([folder]));
		expect(await m.pick()).toEqual({ ok: true, value: { outcome: 'confirm-name', name: 'My Stuff' } });
		expect(m.state.get().access).toBe('none');
		const confirmed = await m.confirmFolder();
		expect(confirmed.ok).toBe(true);
		expect(folder.files.has('sereus-folder.json')).toBe(true);
	});

	it('uses a folder of another name only once the person confirms it', async () => {
		const folder = createMemoryFolder('org-series');
		const access = createMemoryAccess([folder]);
		const m = model(facts('w1'), access);
		await m.pick();
		const early = await m.refresh();
		expect(early.ok ? undefined : early.error.kind).toBe('folder-unavailable');
		expect(folder.files.size).toBe(0);
		expect((await m.confirmFolder()).ok).toBe(true);
		expect(m.state.get().access).toBe('granted');
		expect(folder.files.has('apps/w1.1.json')).toBe(true);
	});

	it('after a restart, releases access kept to a picked folder that was never confirmed', async () => {
		const folder = createMemoryFolder('org-series');
		const access = createMemoryAccess([folder]);
		await model(facts('w1'), access).pick();
		const restarted = model(facts('w1'), access);
		const result = await restarted.refresh();
		expect(result.ok ? undefined : [result.error.kind, result.error.reason]).toEqual(['folder-unavailable', 'no-access']);
		expect(restarted.state.get().access).toBe('none');
		expect(access.granted).toBeNull();
		expect(folder.files.size).toBe(0);
	});

	it('refuses a folder holding other files, and releases the access', async () => {
		const folder = createMemoryFolder();
		folder.files.set('taxes.pdf', '…');
		const access = createMemoryAccess([folder]);
		const m = model(facts('w1'), access);
		expect(await m.pick()).toEqual({ ok: true, value: { outcome: 'not-empty' } });
		expect(access.granted).toBeNull();
	});

	it('sends the person to the child when the parent was picked', async () => {
		const parent = createMemoryFolder('Documents');
		parent.files.set('org-sereus/sereus-folder.json', JSON.stringify({ format: 'sereus-folder', version: 1, createdAt: NOW }));
		expect(await model(facts('w1'), createMemoryAccess([parent])).pick()).toEqual({ ok: true, value: { outcome: 'parent', child: 'org-sereus' } });
	});

	it('reports a cancelled picker', async () => {
		expect(await model(facts('w1'), createMemoryAccess([null])).pick()).toEqual({ ok: true, value: { outcome: 'cancelled' } });
	});

	it('does not rewrite facts that have not changed', async () => {
		const folder = createMemoryFolder();
		const m = model(facts('w1'), createMemoryAccess([folder]));
		await m.pick();
		expect(await m.refresh()).toEqual({ ok: true, value: 'unchanged' });
		expect(folder.files.has('apps/w1.2.json')).toBe(false);
	});

	it('says it wrote when a fact changed', async () => {
		const folder = createMemoryFolder();
		let self = facts('w1');
		const m = createSharedFolder({ access: createMemoryAccess([folder]), self: () => self, choices: slot(), now: () => NOW });
		await m.pick();
		self = { ...self, cadre: { partyId: PARTY, name: 'Home', cadrons: [cadron('c1'), cadron('c2')] } };
		expect(await m.refresh()).toEqual({ ok: true, value: 'written' });
	});

	it('says it has nothing to write before the app knows itself', async () => {
		const m = model(null, createMemoryAccess([createMemoryFolder()]));
		await m.pick();
		expect(await m.refresh()).toEqual({ ok: true, value: 'no-self' });
	});

	it('writes nothing for an app that only reads, but still reads', async () => {
		const folder = createMemoryFolder();
		const writer = model(facts('w1'), createMemoryAccess([folder]));
		await writer.pick();
		const reader = model(null, createMemoryAccess([folder]));
		await reader.pick();
		expect([...folder.files.keys()].filter(k => k.startsWith('apps/'))).toEqual(['apps/w1.1.json']);
		const apps = await loaded(reader.apps);
		expect(apps.value?.map(a => a.peerId)).toEqual(['w1']);
	});

	it('fails with folder-unavailable when no folder was picked', async () => {
		const result = await model(facts('w1')).refresh();
		expect(result.ok ? undefined : [result.error.kind, result.error.reason]).toEqual(['folder-unavailable', 'no-access']);
	});

	it('publishes a setting, marks this app\'s own from a reinstall, and stops publishing', async () => {
		const folder = createMemoryFolder();
		const first = model(facts('w1', 'org.example.notes'), createMemoryAccess([folder]));
		await first.pick();
		expect((await first.publishSetting('ai', 'anthropic', 'My key', { apiKey: 'k' })).ok).toBe(true);
		const reinstalled = model(facts('w9', 'org.example.notes'), createMemoryAccess([folder]));
		await reinstalled.pick();
		const seen = await loaded(reinstalled.settings('ai'));
		expect(seen.value?.map(s => [s.entryId, s.mine])).toEqual([['anthropic', true]]);
		await first.unpublishSetting('ai', 'anthropic');
		expect([...folder.files.keys()].some(k => k.startsWith('ai/'))).toBe(false);
	});

	it('offers an answered entry again only once it has changed', async () => {
		let now = NOW;
		const folder = createMemoryFolder();
		const publisher = createSharedFolder({ access: createMemoryAccess([folder]), self: () => facts('w1'), choices: slot(), now: () => now });
		await publisher.pick();
		await publisher.publishSetting('ai', 'anthropic', 'My key', { apiKey: 'k1' });
		const importer = model(facts('w2'), createMemoryAccess([folder]));
		await importer.pick();
		await loaded(importer.settings('ai'));
		await importer.remember('ai', 'anthropic', 'yes');
		const choice = importer.choice('ai', 'anthropic');
		const values: Array<{ answer?: string; changedSince: boolean }> = [];
		const stop = choice.subscribe(v => values.push(v));
		expect(values.at(-1)).toEqual({ answer: 'yes', changedSince: false });
		now += 1000;
		await publisher.publishSetting('ai', 'anthropic', 'My key', { apiKey: 'k2' });
		await importer.settings('ai').refresh();
		expect(values.at(-1)).toEqual({ answer: 'yes', changedSince: true });
		stop();
	});

	it('leaves: deletes its own files, releases the access, forgets the answers', async () => {
		const folder = createMemoryFolder();
		const access = createMemoryAccess([folder]);
		const choices = slot();
		const m = model(facts('w1'), access, choices);
		await m.pick();
		await m.publishSetting('ai', 'anthropic', 'My key', { apiKey: 'k' });
		await m.remember('ai', 'anthropic', 'yes');
		expect((await m.leave()).ok).toBe(true);
		expect([...folder.files.keys()]).toEqual(['sereus-folder.json']);
		expect(access.granted).toBeNull();
		expect(m.state.get().access).toBe('none');
		expect(await choices.load()).toBe('{}');
	});
});
