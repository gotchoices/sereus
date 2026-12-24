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
 * The key of the next notice to one address for one app: its prefix and a round. A cadron's view
 * of the device's `Seen` row can lag the others' by the whole time the device is away, so the
 * visit is not in the key; only the task rows cadrons write are ({@link noticeRound}). Whether the
 * notice is still due for the device's last visit is decided by the machine whose turn it is
 * ({@link noticeSentVisit}).
 */
export function noticeTaskKey(config: string, sAppId: string, round: number): string {
	return `${noticeTaskPrefix(config, sAppId)}${round}`;
}

/** What a notice task's handler records when the notice was no longer needed by its turn. */
export const NOTICE_NOT_NEEDED = 'not needed';
/** What a sent notice's row records, followed by the device visit it follows (the device's clock). */
export const NOTICE_SENT_FOR_VISIT = 'sent for visit ';

function wasSent(row: DoneRow): boolean {
	return row.Outcome === 'done' && !row.Detail?.startsWith(NOTICE_NOT_NEEDED);
}

/** The detail a sent notice records: the visit it follows. */
export function noticeSentDetail(visit: number): string {
	return `${NOTICE_SENT_FOR_VISIT}${visit}`;
}

/**
 * The round of the next notice to one address, from the `TaskDone` rows under its prefix: how many
 * of its tasks are settled, sent or not. Only cadrons write those rows, so cadrons that can reach
 * each other agree on it.
 */
export function noticeRound(rows: readonly DoneRow[]): number {
	return new Set(rows.filter((r) => r.Outcome !== 'failed').map((r) => r.Key)).size;
}

/**
 * The latest device visit a notice was sent for, from the `TaskDone` rows under one address's
 * prefix, or undefined when none records one. A device whose last visit is no later has been told.
 */
export function noticeSentVisit(rows: readonly DoneRow[]): number | undefined {
	let latest: number | undefined;
	for (const r of rows) {
		if (r.Outcome !== 'done' || !r.Detail?.startsWith(NOTICE_SENT_FOR_VISIT)) continue;
		const visit = Number(r.Detail.slice(NOTICE_SENT_FOR_VISIT.length));
		if (Number.isFinite(visit) && (latest === undefined || visit > latest)) latest = visit;
	}
	return latest;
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
