import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	createNotifierModel, type CadreMachine, type NotifierSettings,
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

describe('createNotifierModel: a change on its way to the other machines', () => {
	it('says saving from save or clear until the backend says it arrived; only the latest change clears it', async () => {
		const arrivals: Array<() => void> = [];
		let changes = 0;
		const model = createNotifierModel({
			notice,
			backend: {
				register: async () => ({ ok: true, value: undefined }),
				unregister: async () => ({ ok: true, value: undefined }),
				seen: async () => undefined,
				delivery: async () => ({ lastSentAt: null, lastFailure: null }),
				whenSaved: () => new Promise<void>((resolve) => { arrivals.push(resolve); }),
			},
			onChange: () => { changes++; },
		});
		const settings: NotifierSettings = { provider: 'ntfy', config: 'ntfys://ntfy.sh/sereus-abc' };
		const saving = async () => value(await model.status()).saving;

		expect(await saving()).toBe(false);
		await model.save(settings);
		expect(await saving()).toBe(true);
		await model.clear();
		arrivals[0]!();
		await new Promise((r) => setTimeout(r, 0));
		expect(await saving(), 'the first arrival is not the latest change').toBe(true);
		arrivals[1]!();
		await new Promise((r) => setTimeout(r, 0));
		expect(await saving()).toBe(false);
		expect(changes).toBeGreaterThanOrEqual(3);
	});

	it('never says saving for a backend that keeps nothing elsewhere', async () => {
		const model = createNotifierModel({ notice });
		await model.save({ provider: 'ntfy', config: 'ntfys://ntfy.sh/sereus-abc' });
		expect(value(await model.status()).saving).toBe(false);
	});
});
