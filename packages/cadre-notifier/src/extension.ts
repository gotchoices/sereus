/**
 * The notifier as a control-database extension (sereus `docs/cadre/notifier.md`,
 * `docs/cadre/extensions.md`): the tables a party's devices and its always-on machines share.
 * Stack-free: a device's backend (cadre-client) and the package a cadron loads (`./node`) both
 * build on it.
 *
 * ## The tables, one writer per row
 *
 * - `Registration` — one row per device and app that asked for notices, written only by that
 *   device: the service settings (a secret), and the notice the app wants sent.
 * - `Seen` — one row per device and app, written only by that device: when it was last in the app,
 *   and whether it is in the app now. A durable mark every cadron reads; a cadron the device is
 *   connected to also hears it arrive and leave at once, by message (`./protocol.ts`), and the
 *   newer of the two counts.
 * - The task tables (`@serfab/cadre-task`): each notice is a task, so one of the party's always-on
 *   machines sends it, and its `TaskDone` rows are where a device reads whether its notices went
 *   ({@link noticeTaskKey}, {@link noticeDelivery}).
 * - `Sent` — no longer written. Version 1 recorded sends there; a later version cannot drop a table
 *   (sereus `docs/cadre/control-schema.md` → "What a new version may change").
 *
 * Nothing is written by two machines, so nothing conflicts (extensions.md → "Give each row one
 * writer").
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { TASK_TABLES, type DoneRow } from '@serfab/cadre-task/schema';
import type { Notice, NotifierProviderId, NotifierSettings } from './service.js';

/** The extension id: its Quereus schema name. */
export const NOTIFIER_EXTENSION_ID = 'notifier';
/** Raised with every change to {@link NOTIFIER_EXTENSION_SCHEMA}. */
export const NOTIFIER_EXTENSION_SCHEMA_VERSION = 2;
/**
 * cadre-core's `EXTENSION_SCHEMA_VERSION_TAG`, repeated so this module loads no cadre-core; a
 * test pins the two equal.
 */
export const NOTIFIER_SCHEMA_VERSION_TAG = 'sereus.extensionSchemaVersion';

export const NOTIFIER_EXTENSION_SCHEMA = `
declare schema notifier {
	table Registration (
		Device text,
		SAppId text,
		Provider text not null,
		Config text not null,
		Title text not null,
		Body text not null,
		Link text not null,
		At integer not null,
		primary key (Device, SAppId)
	) with tags ("${NOTIFIER_SCHEMA_VERSION_TAG}" = ${NOTIFIER_EXTENSION_SCHEMA_VERSION});
	table Seen (
		Device text,
		SAppId text,
		At integer not null,
		Present integer not null,
		primary key (Device, SAppId)
	);
	table Sent (
		Sender text,
		Device text,
		SAppId text,
		At integer not null,
		Ok integer not null,
		Error text null,
		primary key (Sender, Device, SAppId)
	);
	${TASK_TABLES}
}
`;

/** cadre-core's `ExtensionDefinition`, as a plain value (this module loads no cadre-core). */
export const NOTIFIER_EXTENSION = {
	id: NOTIFIER_EXTENSION_ID,
	schemaVersion: NOTIFIER_EXTENSION_SCHEMA_VERSION,
	schema: NOTIFIER_EXTENSION_SCHEMA,
} as const;

export interface RegistrationRow {
	Device: string;
	SAppId: string;
	Provider: NotifierProviderId;
	Config: string;
	Title: string;
	Body: string;
	Link: string;
	At: number;
}
export interface SeenRow {
	Device: string;
	SAppId: string;
	At: number;
	Present: number;
}
export interface SentRow {
	Sender: string;
	Device: string;
	SAppId: string;
	At: number;
	Ok: number;
	Error: string | null;
}

/** A registration's settings and notice, as the senders use them. */
export function registrationNotice(row: RegistrationRow): { settings: NotifierSettings; notice: Notice } {
	return {
		settings: { provider: row.Provider, config: row.Config },
		notice: { title: row.Title, text: row.Body, link: row.Link },
	};
}

/** A notice task's result row, as a device reads it. */
export type { DoneRow };

/** The notice task's type name. */
export const NOTICE_TASK_TYPE = 'notice';

const encoder = new TextEncoder();

/**
 * Every notice to one address for one app shares this prefix. The address is hashed: it is a
 * secret, and a key is written in more places than the registration that holds it.
 */
export function noticeTaskPrefix(config: string, sAppId: string): string {
	return `notice:${bytesToHex(sha256(encoder.encode(config))).slice(0, 32)}:${sAppId}:`;
}

/**
 * The key of the notice for one address, app and visit. Every machine of the party computes the
 * same key from the replicated rows, so one machine sends it. A new visit gives a new key, which is
 * what "once, then not again until it has been back" rests on. `round` is {@link noticeRound}.
 */
export function noticeTaskKey(config: string, sAppId: string, visit: number, round: number): string {
	return `${noticeTaskPrefix(config, sAppId)}${visit}:${round}`;
}

/** What a notice task's handler records when the notice was no longer needed by its turn. */
export const NOTICE_NOT_NEEDED = 'not needed';

function wasSent(row: DoneRow): boolean {
	return row.Outcome === 'done' && !row.Detail?.startsWith(NOTICE_NOT_NEEDED);
}

/**
 * The round of the next notice for one visit, from the `TaskDone` rows under its address's prefix,
 * or undefined when a notice for that visit already went. Each task that ended without a notice,
 * given up or not needed by its turn, uses up a round, so a later arrival gets a key of its own.
 */
export function noticeRound(rows: readonly DoneRow[], config: string, sAppId: string, visit: number): number | undefined {
	const visitPrefix = `${noticeTaskPrefix(config, sAppId)}${visit}:`;
	const forVisit = rows.filter((r) => r.Key.startsWith(visitPrefix));
	if (forVisit.some(wasSent)) return undefined;
	return new Set(forVisit.filter((r) => r.Outcome !== 'failed').map((r) => r.Key)).size;
}

/**
 * Whether notices to one address went, from the `TaskDone` rows under its prefix: the last one
 * sent, and the last failure.
 */
export function noticeDelivery(rows: readonly DoneRow[]): { lastSentAt: number | null; lastFailure: { at: number; message: string } | null } {
	const sent = rows.filter(wasSent);
	const failed = rows.filter((r) => r.Outcome !== 'done').sort((a, b) => b.At - a.At)[0];
	return {
		lastSentAt: sent.reduce<number | null>((m, r) => (m === null || r.At > m ? r.At : m), null),
		lastFailure: failed ? { at: failed.At, message: failed.Detail ?? 'not sent' } : null,
	};
}
