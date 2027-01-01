import { describe, expect, it } from 'vitest';
import { credentialKindOf, findCredential } from '../src/credential-text.js';

describe('credentialKindOf', () => {
	it('names each kind by its prefix', () => {
		expect(credentialKindOf('sereus-invite:1.abc')?.kind).toBe('cadre-invitation');
		expect(credentialKindOf('sereus-owner-grant:1.abc')?.kind).toBe('owner-grant');
		expect(credentialKindOf('sereus-join-request:1.abc')?.kind).toBe('join-request');
		expect(credentialKindOf('sereus-join:1.abc')?.kind).toBe('node-code');
		expect(credentialKindOf('sereus-owner-key:1.abc')).toEqual({ kind: 'owner-key', locked: false, newerVersion: false });
		expect(credentialKindOf('sereus-owner-key-locked:1.abc')).toEqual({ kind: 'owner-key', locked: true, newerVersion: false });
		expect(credentialKindOf('sereus-member-backup:1.abc')?.kind).toBe('member-backup');
		expect(credentialKindOf('sereus-join-response:1.abc')?.kind).toBe('join-response');
	});

	it('says when a version is newer than this build reads', () => {
		expect(credentialKindOf('sereus-invite:2.abc')).toEqual({ kind: 'cadre-invitation', locked: false, newerVersion: true });
	});

	it('knows nothing of other text', () => {
		expect(credentialKindOf('hello')).toBeNull();
		expect(credentialKindOf('sereus-unknown:1.abc')).toBeNull();
	});
});

describe('findCredential', () => {
	it('returns the text itself when it is one', () => {
		expect(findCredential('  sereus-invite:1.abc_-9  ')).toBe('sereus-invite:1.abc_-9');
	});

	it('finds one in a link path, a link query and a sentence', () => {
		expect(findCredential('https://app.example/join/sereus-owner-grant:1.abcDEF')).toBe('sereus-owner-grant:1.abcDEF');
		expect(findCredential('https://app.example/?code=sereus-invite%3A1.xyz&x=1')).toBe('sereus-invite:1.xyz');
		expect(findCredential('Here is my code: sereus-join-request:1.q_w-e. Thanks')).toBe('sereus-join-request:1.q_w-e');
	});

	it('finds a node code, whose body may hold dots', () => {
		expect(findCredential('https://node.example/claim#sereus-join:1.a.b~c')).toBe('sereus-join:1.a.b~c');
	});

	it('returns null when there is none', () => {
		expect(findCredential('https://app.example/?q=1')).toBeNull();
	});
});
