import { describe, expect, it } from 'vitest';
import {
	describeNotifier, generateTopic, noticeRequest, notifierHandover, notifierSettings, parseNotifierConfig,
	type NotifierSettings,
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
