import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	createNotifierModel, writable, type ActionProgress, type CadreMachine, type NotifierSettings,
} from '../src/index.js';

const notice = { title: 'Sereus Chat', text: 'New messages in Sereus Chat', link: 'https://sereus.org/chat/open' };
const value = <T>(r: { ok: true; value: T } | { ok: false; error: { message: string } }): T => {
	if (!r.ok) throw new Error(r.error.message);
	return r.value;
};

describe('createNotifierModel', () => {
	afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

	const machine = (over: Partial<CadreMachine>): CadreMachine => ({
		peerId: 'p', thisDevice: false, addresses: [], alwaysOn: true, lastSeenAt: null, connected: false, ...over,
	});

	it('registers, reports and clears; status says whether a machine is awake', async () => {
		let stored: string | undefined;
		let machines: CadreMachine[] = [machine({ thisDevice: true, connected: true }), machine({ connected: true })];
		const changes = vi.fn();
		const model = createNotifierModel({
			slot: { load: async () => stored, save: async (t) => { stored = t; } },
			notice, machines: async () => machines, onChange: changes,
		});
		expect(value(await model.status())).toMatchObject({ enabled: false, description: null, machineAwake: true });
		const settings = value(model.prepare('ntfy'));
		expect(value(await model.save(settings))).toBeUndefined();
		expect(value(await model.status())).toMatchObject({ enabled: true, provider: 'ntfy', lastSentAt: null });
		expect(JSON.parse(stored!).settings).toEqual(settings);
		expect(changes).toHaveBeenCalled();
		machines = [machine({ thisDevice: true, connected: true })];
		expect(value(await model.status()).machineAwake).toBe(false);
		await model.clear();
		expect(value(await model.status()).enabled).toBe(false);
	});

	it('reads the saved state again when it could not be read as the client was built', async () => {
		const settings: NotifierSettings = { provider: 'ntfy', config: 'ntfys://ntfy.sh/sereus-test' };
		let locked = true;
		const model = createNotifierModel({
			notice, log: { warn: () => undefined },
			slot: {
				load: async () => { if (locked) throw new Error('the phone is locked'); return JSON.stringify({ settings }); },
				save: async () => undefined,
			},
			writes: writable<ActionProgress | undefined>(undefined),
		});
		await Promise.resolve(); // the first read, for a change an earlier run left on its way
		locked = false;
		expect(value(await model.status()).enabled).toBe(true);
	});

	it('each offer is made once, and not once notices are set up', async () => {
		const model = createNotifierModel({ notice });
		expect(await model.shouldOffer('machine-added')).toBe(true);
		await model.offered('machine-added');
		expect(await model.shouldOffer('machine-added')).toBe(false);
		expect(await model.shouldOffer('messages-waited')).toBe(true);
		await model.save(value(model.prepare('ntfy')));
		expect(await model.shouldOffer('messages-waited')).toBe(false);
	});

	it('presence: marked on arrival, while present, and on leaving', async () => {
		vi.useFakeTimers();
		const seen: number[] = [];
		const model = createNotifierModel({
			notice, presenceEveryMs: 1000,
			backend: {
				register: async () => ({ ok: true, value: undefined }), unregister: async () => ({ ok: true, value: undefined }),
				seen: async (at) => { seen.push(at); }, delivery: async () => ({ lastSentAt: null, lastFailure: null }),
			},
		});
		model.present(true);
		expect(seen).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(2500);
		expect(seen).toHaveLength(3);
		model.present(false);
		expect(seen).toHaveLength(4);
		await vi.advanceTimersByTimeAsync(5000);
		expect(seen).toHaveLength(4);
	});

	it('a change is saving until the record it counts toward is held, or was refused; a presence mark is neither', async () => {
		const at = (reached: 'local' | 'held'): ActionProgress => ({
			id: 'extension-writes:notifier', kind: 'extension-writes', subject: 'notifier',
			startedAt: 1, updatedAt: 1, reached, target: 'held', awaiting: [], pursuing: reached === 'local',
		});
		const writes = writable<ActionProgress | undefined>(at('held'));
		let refuse = () => {};
		const done = async () => ({ ok: true, value: undefined }) as const;
		const changes = vi.fn();
		const model = createNotifierModel({
			notice, writes, onChange: changes,
			backend: {
				register: done, unregister: done, seen: async () => undefined,
				onChangeRefused: (listener) => { refuse = listener; },
				delivery: async () => ({ lastSentAt: null, lastFailure: null }),
			},
		});
		const marks = async () => { const s = value(await model.status()); return [s.saving, s.saveFailed]; };

		writes.set(at('local'));
		expect(await marks(), 'a presence mark').toEqual([false, false]);
		writes.set(at('held'));

		await model.save(value(model.prepare('ntfy')));
		changes.mockClear();
		writes.set(at('local'));
		expect(await marks()).toEqual([true, false]);
		expect(changes, 'a screen reads the status again').toHaveBeenCalled();
		writes.set(at('held'));
		expect(await marks()).toEqual([false, false]);
		writes.set(at('local'));
		expect(await marks(), 'a presence mark after it').toEqual([false, false]);

		await model.clear();
		refuse();
		writes.set(at('held')); // the refused write is acknowledged
		expect(await marks()).toEqual([false, true]);
		await model.clear();
		expect((await marks())[1], 'made again').toBe(false);
	});

	it('test sends a test notice straight to the service, and reports a refusal', async () => {
		const calls: Array<{ url: string; init: { headers: Record<string, string>; body: string } }> = [];
		let status = 200;
		vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string>; body: string }) => {
			calls.push({ url, init });
			return { ok: status < 300, status, text: async () => '' };
		});
		const model = createNotifierModel({ notice });
		const settings: NotifierSettings = { provider: 'ntfy', config: 'ntfys://ntfy.sh/sereus-abc' };
		expect((await model.test(settings)).ok).toBe(true);
		expect(calls[0]).toMatchObject({ url: 'https://ntfy.sh/sereus-abc', init: { body: 'Test: New messages in Sereus Chat' } });
		status = 403;
		const refused = await model.test(settings);
		expect(refused.ok ? null : refused.error).toMatchObject({ kind: 'notifier-unreachable', reason: '403', retryable: false });
	});
});
