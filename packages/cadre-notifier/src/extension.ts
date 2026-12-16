/**
 * The notifier as a control-database extension (sereus `docs/design/notifier.md`,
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
 * - `Sent` — one row per sending machine, device and app, written only by that machine: when it
 *   last sent that device a notice, and whether it went.
 *
 * Nothing is written by two machines, so nothing conflicts (extensions.md → "Give each row one
 * writer"). Readers combine rows: the last notice a device was sent is the latest over all senders.
 */
import type { Notice, NotifierProviderId, NotifierSettings } from './service.js';

/** The extension id: its Quereus schema name. */
export const NOTIFIER_EXTENSION_ID = 'notifier';
/** Raised with every change to {@link NOTIFIER_EXTENSION_SCHEMA}. */
export const NOTIFIER_EXTENSION_SCHEMA_VERSION = 1;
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
