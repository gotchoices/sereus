/**
 * Sereus credentials as text: which kind a pasted or scanned text is, by its prefix, and finding
 * one inside a link or a message. Plain string handling, so a scanner or a paste field can route
 * a text without loading the stack; decoding one is `readCredential` in `@serfab/cadre-client/sereus`.
 *
 * Every Sereus credential is `sereus-<name>:<version>.` and then a body. The bodies are base64url,
 * except a node code's, which `nodeCodeFromUrl` finds.
 *
 * SECURITY: several kinds carry a secret (an invitation's or grant's private key, an owner key, a
 * node code's claim secret). Never log the text; log the kind.
 */
import type { InvitationCadronText } from './invitation-text.js';
import { nodeCodeFromUrl } from './node-code-text.js';

export type CredentialKind =
	| 'cadre-invitation'
	| 'owner-grant'
	| 'join-request'
	| 'node-code'
	| 'owner-key'
	| 'member-backup'
	| 'join-response';

/** Each kind's prefix name (`sereus-<name>:`) and the one version this build reads. */
const NAMES: Readonly<Record<string, { kind: CredentialKind; version: number; locked?: true }>> = {
	'sereus-invite': { kind: 'cadre-invitation', version: 1 },
	'sereus-owner-grant': { kind: 'owner-grant', version: 1 },
	'sereus-join-request': { kind: 'join-request', version: 1 },
	'sereus-join': { kind: 'node-code', version: 1 },
	'sereus-owner-key': { kind: 'owner-key', version: 1 },
	'sereus-owner-key-locked': { kind: 'owner-key', version: 1, locked: true },
	'sereus-member-backup': { kind: 'member-backup', version: 1 },
	'sereus-join-response': { kind: 'join-response', version: 1 },
};

/** `sereus-<name>:<version>.` at the start of a text. */
const PREFIX = /^(sereus-[a-z]+(?:-[a-z]+)*):(\d+)\./;

/** A prefix and the base64url body after it, anywhere in a text. */
const EMBEDDED = /sereus-[a-z]+(?:-[a-z]+)*:\d+\.[A-Za-z0-9_-]+/g;

export type CredentialTextKind =
	| { kind: CredentialKind; locked: boolean; newerVersion: boolean }
	| null;

/** The kind a text's prefix names, or null when it starts with no Sereus prefix. */
export function credentialKindOf(text: string): CredentialTextKind {
	const match = PREFIX.exec(text.trim());
	const known = match ? NAMES[match[1]!] : undefined;
	if (!match || !known) return null;
	return { kind: known.kind, locked: known.locked === true, newerVersion: Number(match[2]) > known.version };
}

/**
 * The credential in a text: the text itself when it starts with a Sereus prefix, else the first
 * one inside it (a link's path or query, a sentence), after one round of percent-decoding. Null
 * when it holds none.
 */
export function findCredential(text: string): string | null {
	const trimmed = text.trim();
	if (credentialKindOf(trimmed)) return trimmed;
	let decoded = trimmed;
	try { decoded = decodeURIComponent(trimmed); } catch { /* keep as is */ }
	const nodeCode = nodeCodeFromUrl(decoded);
	for (const found of decoded.match(EMBEDDED) ?? []) {
		if (credentialKindOf(found)?.kind !== 'node-code') return found;
	}
	return nodeCode;
}

/**
 * What a credential is, before anything acts on it (`client.inspectCredential`): enough for a
 * screen to say what it will do, or to send the person to the screen that takes it.
 */
export type CredentialPreview =
	| {
		kind: 'cadre-invitation';
		partyId: string;
		/** The peer id it is made for, or null for an open one any machine may redeem. */
		targeted: string | null;
		/** Whether it is made for this device: null for an open one, or when this device's identity is unknown. */
		targetsThisDevice: boolean | null;
		expiresAt: number | null;
		/** The machines it names, in the cadre screen's words. */
		machines: InvitationCadronText[];
		/** It is for the party this device is in now. */
		sameParty: boolean;
	}
	| { kind: 'owner-grant'; partyId: string; label: string | null; expiresAt: number | null; machines: InvitationCadronText[]; sameParty: boolean }
	| { kind: 'join-request'; peerId: string; peerCode: string; /** As the request states it; unverified. */ appName: string; hasReply: boolean }
	| { kind: 'owner-key'; locked: boolean }
	/** Named so a screen can send the person to the place that takes it. */
	| { kind: 'node-code' | 'member-backup' | 'join-response' };
