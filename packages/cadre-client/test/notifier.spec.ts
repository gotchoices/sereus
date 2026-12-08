import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	createNotifierModel, describeNotifier, generateTopic, noticeRequest, notifierHandover,
	notifierSettings, parseNotifierConfig, type CadreMachine, type NotifierSettings,
} from '../src/index.js';

const notice = { title: 'Sereus Chat', text: 'New messages in Sereus Chat', link: 'https://sereus.org/chat/open' };
const value = <T>(r: { ok: true; value: T } | { ok: false; error: { message: string } }): T => {
	if (!r.ok) throw new Error(r.error.message);
	return r.value;
};

describe('notifier settings', () => {
	it('a topic is sereus- and 26 base32 characters, different each time', () => {
		const a = generateTopic();
		expect(a).toMatch(/^sereus-[a-z2-7]{26}$/);
		expect(generateTopic()).not.toBe(a);
	});

	it('ntfy: a fresh topic on ntfy.sh, or the person\'s server, with a token', () => {
		const plain = value(notifierSettings('ntfy'));
		expect(plain.config).toMatch(/^ntfys:\/\/ntfy\.sh\/sereus-[a-z2-7]{26}$/);
		const own = value(notifierSettings('ntfy', { server: 'http://ntfy.home.lan:8080/', token: 'tk_a/b', topic: 'kept' }));
		expect(own.config).toBe('ntfy://tk_a%2Fb@ntfy.home.lan:8080/kept');
		expect(value(parseNotifierConfig(own))).toEqual({ provider: 'ntfy', secure: false, host: 'ntfy.home.lan:8080', topic: 'kept', token: 'tk_a/b' });
	});

	it('webhook: the pasted https address', () => {
		const s = value(notifierSettings('webhook', { url: ' https://hooks.example.com/x?y=1 ' }));
		expect(s.config).toBe('jsons://hooks.example.com/x?y=1');
		expect(value(parseNotifierConfig(s))).toEqual({ provider: 'webhook', url: 'https://hooks.example.com/x?y=1' });
	});

	it('refuses what cannot be used, by reason', () => {
		const reason = (r: { ok: boolean; error?: { reason?: string } }) => (r.ok ? 'ok' : r.error?.reason);
		expect(reason(notifierSettings('webhook', {}))).toBe('missing-field');
		expect(reason(notifierSettings('webhook', { url: 'ftp://x' }))).toBe('not-https');
		expect(reason(notifierSettings('ntfy', { server: 'not a url' }))).toBe('not-https');
		expect(reason(notifierSettings('pigeon'))).toBe('unknown-provider');
		expect(reason(parseNotifierConfig({ provider: 'ntfy', config: 'ntfys://ntfy.sh/' }))).toBe('unreadable');
	});

	it('hands a generated topic over by subscribe link, or the text to copy', () => {
		const onNtfySh: NotifierSettings = { provider: 'ntfy', config: 'ntfys://ntfy.sh/sereus-abc' };
		expect(notifierHandover(onNtfySh, 'Sereus Chat')).toEqual({
			subscribeLink: 'ntfy://ntfy.sh/sereus-abc?display=Sereus%20Chat', copyText: 'sereus-abc',
		});
		expect(notifierHandover({ provider: 'ntfy', config: 'ntfy://home:8080/t1' }, 'X')).toEqual({
			subscribeLink: 'ntfy://home:8080/t1?display=X&secure=false', copyText: 'http://home:8080/t1',
		});
		expect(notifierHandover({ provider: 'webhook', config: 'jsons://h/p' }, 'X')).toBeNull();
	});

	it('describes settings without their secret', () => {
		expect(describeNotifier({ provider: 'ntfy', config: 'ntfys://tok@ntfy.sh/sereus-abcdefghijklmnop' })).toBe('ntfy · ntfy.sh · sereus-abcd…');
		expect(describeNotifier({ provider: 'webhook', config: 'jsons://hooks.example.com/secret/path' })).toBe('Web address · hooks.example.com');
	});
});

describe('notice requests', () => {
	it('ntfy: POST to the topic, title and link as headers, token as bearer', () => {
		const r = value(noticeRequest({ provider: 'ntfy', config: 'ntfys://tok@ntfy.sh/sereus-abc' }, { ...notice, title: 'Sérëus Chat' }));
		expect(r).toEqual({
			url: 'https://ntfy.sh/sereus-abc', method: 'POST', body: 'New messages in Sereus Chat',
			headers: { Title: 'Sereus Chat', Click: 'https://sereus.org/chat/open', Tags: 'speech_balloon', Authorization: 'Bearer tok' },
		});
	});

	it('webhook: POST JSON with title, message and click', () => {
		const r = value(noticeRequest({ provider: 'webhook', config: 'jsons://hooks.example.com/x' }, notice));
		expect(r.url).toBe('https://hooks.example.com/x');
		expect(JSON.parse(r.body)).toEqual({ title: notice.title, message: notice.text, click: notice.link });
	});
});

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
