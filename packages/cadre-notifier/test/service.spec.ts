import { describe, expect, it } from 'vitest';
import {
	describeNotifier, generateTopic, noticeRequest, notifierHandover, notifierSettings, parseNotifierConfig,
	type NotifierSettings,
} from '../src/index.js';
import { noticeTarget } from '../src/address.js';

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
		const own = value(notifierSettings('ntfy', { server: 'https://ntfy.example.org:8443/', token: 'tk_a/b', topic: 'kept' }));
		expect(own.config).toBe('ntfys://tk_a%2Fb@ntfy.example.org:8443/kept');
		expect(value(parseNotifierConfig(own))).toEqual({ provider: 'ntfy', host: 'ntfy.example.org:8443', topic: 'kept', token: 'tk_a/b' });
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
		expect(reason(notifierSettings('ntfy', { server: 'http://ntfy.example.org' }))).toBe('not-https');
		expect(reason(notifierSettings('webhook', { url: 'http://hooks.example.com/x' }))).toBe('not-https');
		expect(reason(notifierSettings('webhook', { url: 'https://192.168.1.10/x' }))).toBe('private-address');
		expect(reason(parseNotifierConfig({ provider: 'ntfy', config: 'ntfy://ntfy.example.org/t' }))).toBe('not-https');
		expect(reason(parseNotifierConfig({ provider: 'webhook', config: 'json://hooks.example.com/x' }))).toBe('not-https');
		expect(reason(notifierSettings('pigeon'))).toBe('unknown-provider');
		expect(reason(parseNotifierConfig({ provider: 'ntfy', config: 'ntfys://ntfy.sh/' }))).toBe('unreadable');
	});

	it('hands a generated topic over by subscribe link, or the text to copy', () => {
		const onNtfySh: NotifierSettings = { provider: 'ntfy', config: 'ntfys://ntfy.sh/sereus-abc' };
		expect(notifierHandover(onNtfySh, 'Sereus Chat')).toEqual({
			subscribeLink: 'ntfy://ntfy.sh/sereus-abc?display=Sereus%20Chat', copyText: 'sereus-abc',
		});
		expect(notifierHandover({ provider: 'ntfy', config: 'ntfys://ntfy.example.org:8443/t1' }, 'X')).toEqual({
			subscribeLink: 'ntfy://ntfy.example.org:8443/t1?display=X', copyText: 'https://ntfy.example.org:8443/t1',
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

describe('where a notice may go', () => {
	it.each([
		['http://ntfy.example.org/t', 'not-https'],
		['ftp://ntfy.example.org/t', 'not-https'],
		['https://localhost/t', 'private-address'],
		['https://cadre.localhost./t', 'private-address'],
		['https://127.0.0.1:8765/api', 'private-address'],
		['https://2130706433/', 'private-address'],
		['https://0x7f.1/', 'private-address'],
		['https://0.0.0.0/', 'private-address'],
		['https://10.1.2.3/', 'private-address'],
		['https://172.16.0.1/', 'private-address'],
		['https://172.31.255.255/', 'private-address'],
		['https://192.168.0.1/', 'private-address'],
		['https://169.254.169.254/latest/meta-data/', 'private-address'],
		['https://100.64.0.1/', 'private-address'],
		['https://[::]/', 'private-address'],
		['https://[::1]/', 'private-address'],
		['https://[fe80::1]/', 'private-address'],
		['https://[fd12:3456::1]/', 'private-address'],
		['https://[fc00::1]/', 'private-address'],
		['https://[::ffff:127.0.0.1]/', 'private-address'],
		['https://[::ffff:a9fe:a9fe]/', 'private-address'],
		['https://[64:ff9b::10.0.0.1]/', 'private-address'],
		['not a url', 'unreadable'],
		['https://ntfy.sh/sereus-abc', 'ok'],
		['https://172.32.0.1/', 'ok'],
		['https://100.128.0.1/', 'ok'],
		['https://[2606:4700::1111]/', 'ok'],
	])('%s: %s', (url, expected) => {
		const target = noticeTarget(url);
		expect(target.ok ? 'ok' : target.problem).toBe(expected);
	});
});
