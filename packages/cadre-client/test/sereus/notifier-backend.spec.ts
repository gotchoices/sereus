/**
 * The notifier backend's messages to cadrons, over a stand-in node: presence reaches the cadrons
 * connected now, and again those that connect later (a device back in the app reconnects after it
 * says so); a test notice goes through a cadron when one runs the package, and is left to the
 * device when none does.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CadreNode } from '@serfab/cadre-core';
import { decodeNotifierRequest, encodeNotifierMessage, type NotifierRequest, type NotifierReply } from '@serfab/cadre-notifier';
import { createExtensionNotifierBackend } from '../../src/sereus/notifier-backend.js';
import { createNotifierModel } from '../../src/notifier-model.js';

const notice = { title: 'Sereus Chat', text: 'New messages', link: 'https://sereus.org/chat/open' };

/**
 * A node whose control connections are `peers`; each peer answers with `answer` (or refuses the
 * protocol). Opening the extension fails with `openError`, by default "not installed".
 */
function fakeNode(answer: (peer: string, request: NotifierRequest) => NotifierReply | 'no-protocol', openError?: Error) {
	const peers: string[] = [];
	const heard: Array<{ peer: string; request: NotifierRequest }> = [];
	const control = {
		getConnections: () => peers.map((p) => ({ remotePeer: { toString: () => p } })),
		dialProtocol: async (target: { toString(): string }, protocol: string) => {
			const peer = target.toString();
			expect(protocol).toBe('/sereus/ext/notifier/notifier/1.0.0');
			const chunks: Uint8Array[] = [];
			let reply: Uint8Array | null = null;
			return {
				send: (b: Uint8Array) => { chunks.push(b); return true; },
				close: async () => {
					const request = decodeNotifierRequest(chunks[0]!)!;
					heard.push({ peer, request });
					const a = answer(peer, request);
					if (a === 'no-protocol') throw new Error('protocol selection failed');
					reply = encodeNotifierMessage(a);
				},
				abort: () => undefined,
				async *[Symbol.asyncIterator]() { if (reply) yield reply; },
			};
		},
	};
	const notInstalled = Object.assign(new Error('not installed'), { name: 'ExtensionNotInstalledError' });
	const node = {
		peerId: { toString: () => 'phone' },
		getControlNode: () => control,
		openExtension: async () => { throw openError ?? notInstalled; },
	} as unknown as CadreNode;
	return { node, peers, heard };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

describe('the notifier backend, to cadrons', () => {
	afterEach(() => { vi.useRealTimers(); });

	it('asks again a cadron that did not answer, a few seconds later', async () => {
		vi.useFakeTimers();
		let failing = true;
		const { node, peers, heard } = fakeNode(() => {
			if (failing) throw new Error('stale connection');
			return { ok: true, value: undefined };
		});
		peers.push('cadron');
		const backend = createExtensionNotifierBackend({ node: () => node, sAppId: 'chat', notice, log: { warn: () => undefined } });
		await backend.seen(Date.now(), true);
		await vi.advanceTimersByTimeAsync(100);
		expect(heard).toHaveLength(1);
		failing = false;
		await vi.advanceTimersByTimeAsync(3_000);
		expect(heard).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(heard, 'heard: nothing more to send').toHaveLength(2);
	});

	it('asks again when no cadron is connected yet (a device resuming)', async () => {
		vi.useFakeTimers();
		const { node, peers, heard } = fakeNode(() => ({ ok: true, value: undefined }));
		const backend = createExtensionNotifierBackend({ node: () => node, sAppId: 'chat', notice, log: { warn: () => undefined } });
		await backend.seen(Date.now(), true);
		await vi.advanceTimersByTimeAsync(100);
		expect(heard).toEqual([]);
		peers.push('cadron');
		await vi.advanceTimersByTimeAsync(3_000);
		expect(heard.map((h) => h.peer)).toEqual(['cadron']);
	});

	it('tells connected cadrons of presence, and later ones once they connect', async () => {
		const { node, peers, heard } = fakeNode(() => ({ ok: true, value: undefined }));
		const backend = createExtensionNotifierBackend({ node: () => node, sAppId: 'chat', notice, log: { warn: () => undefined } });
		peers.push('cadron-a');
		await backend.seen(Date.now(), true);
		await settle();
		expect(heard).toEqual([{ peer: 'cadron-a', request: { kind: 'presence', sAppId: 'chat', present: true } }]);

		peers.push('cadron-b');
		backend.resendPresence();
		await settle();
		expect(heard.map((h) => h.peer), 'only the one that had not heard it').toEqual(['cadron-a', 'cadron-b']);

		await backend.seen(Date.now(), false);
		await settle();
		expect(heard.slice(2).map((h) => [h.peer, h.request.kind === 'presence' && h.request.present])).toEqual([['cadron-a', false], ['cadron-b', false]]);
	});

	it('sends a test through a cadron that runs the package, and leaves it to the device when none does', async () => {
		const settings = { provider: 'ntfy', config: 'ntfys://ntfy.sh/sereus-test' };
		const running = fakeNode((peer) => (peer === 'plain' ? 'no-protocol' : { ok: true, value: undefined }));
		running.peers.push('plain', 'cadron');
		const backend = createExtensionNotifierBackend({ node: () => running.node, sAppId: 'chat', notice, log: { warn: () => undefined } });
		expect(await backend.test!(settings, notice)).toEqual({ ok: true, value: undefined });
		expect(running.heard.find((h) => h.peer === 'cadron')?.request).toEqual({ kind: 'test', settings, notice });

		const none = fakeNode(() => 'no-protocol');
		none.peers.push('plain');
		const alone = createExtensionNotifierBackend({ node: () => none.node, sAppId: 'chat', notice, log: { warn: () => undefined } });
		expect(await alone.test!(settings, notice)).toBeNull();
	});

	it('turning notices off fails when the registration could not be removed, unless nothing was ever installed', async () => {
		const quiet = { warn: () => undefined };
		const model = (openError?: Error) => createNotifierModel({
			notice,
			log: quiet,
			backend: createExtensionNotifierBackend({ node: () => fakeNode(() => 'no-protocol', openError).node, sAppId: 'chat', notice, log: quiet }),
		});
		expect((await model().clear()).ok, 'not installed: nothing registered').toBe(true);
		expect(await model(new Error('control read failed')).clear()).toMatchObject({ ok: false, error: { kind: 'unavailable' } });
	});
});
