/**
 * `@serfab/cadre-task/app-code`: an app's task code, supplied by the app and signed by an owner, for
 * the party's always-on machines to run in a sandbox (docs/cadre/app-code.md).
 *
 * Platform-neutral: the app's device publishes code with {@link publishAppCode}, and an always-on
 * machine's `@serfab/cadre-task-sandbox/node` package reads and runs it. Both declare the same
 * extension, {@link APP_CODE_EXTENSION}, which holds the code rows and the task tables of every
 * sandboxed app.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { EXTENSION_SCHEMA_VERSION_TAG, type ExtensionApproval, type ExtensionDefinition, type ExtensionHandle, type SAppConfig } from '@serfab/cadre-core';
import { TASK_TABLES, TASK_TABLES_VERSION } from './schema.js';
import { createQuereusTaskStore } from './store.js';
import { taskRowOf } from './runner.js';
import type { Eligibility, TaskSpec } from './types.js';

/** What the code may do to one exposed table. */
export type TableAction = 'read' | 'insert' | 'update' | 'delete';

/** The kinds of statement an exposure can allow. DDL, pragmas, transaction control and analysis never are. */
export type StatementKind = 'select' | 'values' | 'insert' | 'update' | 'delete';

export const TABLE_ACTIONS: readonly TableAction[] = ['read', 'insert', 'update', 'delete'];
export const STATEMENT_KINDS: readonly StatementKind[] = ['select', 'values', 'insert', 'update', 'delete'];

/** What a database shows the code: the app chooses it, so nothing in it is fixed here. */
export interface SqlExposure {
	/**
	 * The tables the code may reach, as `schema.name` or `name` for one in `main`, each with what
	 * it may do there. A chit table a handler only adds to is `['read', 'insert']`. A view is
	 * judged by the tables it reads, so those are the ones to list.
	 */
	readonly tables: Readonly<Record<string, readonly TableAction[]>>;
	/** Functions allowed beyond the sandbox's computation functions, such as a plugin's `digest` or `verify`. */
	readonly functions?: readonly string[];
	/** The kinds of statement allowed. Defaults to all of {@link STATEMENT_KINDS}. */
	readonly statements?: readonly StatementKind[];
}

/** One task type the code defines, and the registered handler that does it. */
export interface AppTaskType {
	/** Unique within the manifest: `[a-z][a-z0-9-]*`. */
	readonly name: string;
	/** The name the bundle registers its handler under. */
	readonly handler: string;
	readonly attemptMs: number;
	readonly eligibility?: Eligibility;
	readonly maxFailures?: number;
	readonly slotMs?: number;
}

/**
 * Data that becomes tasks: when a watched strand table changes, the machine runs `select` on that
 * strand, checked against the manifest's strand exposure, and each row is a task of `type`.
 *
 * The row's columns: `key` (required, and the same on every machine for the same work), `deadline`
 * (required, epoch ms), and optionally `payload` (JSON text), `affinity`, `notBefore` (epoch ms) and
 * `eligible` (a JSON array of machine ids, such as the machines that hold an agent key).
 */
export interface AppTrigger {
	readonly type: string;
	/** Strand tables, as `App.<Table>`, whose changes run the select. */
	readonly watch: readonly string[];
	readonly select: string;
}

/** Limits the code asks for. A machine's own configuration caps each one. */
export interface AppLimits {
	readonly timeMs?: number;
	readonly memoryMb?: number;
	readonly maxRows?: number;
	readonly workLimit?: number;
	readonly maxStatements?: number;
}

/** The signers the code may ask the host for (docs/cadre/app-code.md → "Signing"). */
export type AppSigner = 'made';
export const APP_SIGNERS: readonly AppSigner[] = ['made'];

/** What the code may reach, and nothing else: the host grants exactly this. */
export interface AppManifest {
	/** The app whose strands the code reaches: its `SAppConfig.id`. */
	readonly appId: string;
	readonly types: readonly AppTaskType[];
	readonly triggers?: readonly AppTrigger[];
	/** What the code may do on the app's strands. Absent: none. */
	readonly strand?: SqlExposure;
	/** What the code may do in the app's own extension. Absent: nothing. */
	readonly extension?: SqlExposure;
	readonly signers?: readonly AppSigner[];
	readonly limits?: AppLimits;
}

/** One version of an app's code, as its device publishes it. */
export interface AppCode {
	readonly manifest: AppManifest;
	/** Raised with every change; a machine runs a task under the version it began under. */
	readonly version: number;
	/** The bundle: script text whose top level calls `register({ <handler>: async (input, host) => … })`. */
	readonly bundle: string;
	/** The app's strand schema, signed by its author, which the machine claims the app's strands with. Required for a strand exposure. */
	readonly sApp?: SAppConfig;
	/** The app's own extension, which the machine opens with this. Required for an extension exposure. */
	readonly extension?: ExtensionDefinition;
}

/** The extension id the code rows and the sandboxed apps' task tables live under. */
export const APP_CODE_EXTENSION_ID = 'cadretask';
/** Raised with every change to the extension's schema, {@link TASK_TABLES_VERSION} included. */
export const APP_CODE_EXTENSION_SCHEMA_VERSION = TASK_TABLES_VERSION;
/** The owner approval's action for a code row. */
export const APP_CODE_ACTION = 'code';

/**
 * The extension every sandboxed app shares. An `AppCode` row has one writer, the device that
 * published that version; a version is never rewritten, so a newer version is a new row.
 */
export const APP_CODE_EXTENSION: ExtensionDefinition = {
	id: APP_CODE_EXTENSION_ID,
	schemaVersion: APP_CODE_EXTENSION_SCHEMA_VERSION,
	schema: `
declare schema ${APP_CODE_EXTENSION_ID} {
	table AppCode (
		AppId text,
		Version integer,
		Manifest text not null,
		Bundle text not null,
		SApp text null,
		Extension text null,
		OwnerKey text not null,
		Signature text not null,
		At integer not null,
		primary key (AppId, Version)
	) with tags ("${EXTENSION_SCHEMA_VERSION_TAG}" = ${APP_CODE_EXTENSION_SCHEMA_VERSION});
	${TASK_TABLES}
}
`,
};

/** A stored code row. */
export interface AppCodeRow {
	AppId: string;
	Version: number;
	Manifest: string;
	Bundle: string;
	SApp: string | null;
	Extension: string | null;
	OwnerKey: string;
	Signature: string;
	At: number;
}

const NAME = /^[a-z][a-z0-9-]*$/;

/** Why `manifest` cannot be run; empty when it can. A host refuses code whose manifest has any. */
export function manifestProblems(manifest: AppManifest): string[] {
	const problems: string[] = [];
	if (typeof manifest.appId !== 'string' || manifest.appId === '') problems.push('appId is missing');
	const typeNames = new Set<string>();
	for (const [i, type] of (manifest.types ?? []).entries()) {
		problems.push(...taskTypeProblems(type, `types[${i}]`));
		if (typeNames.has(type.name)) problems.push(`types[${i}]: a second type is named ${type.name}`);
		typeNames.add(type.name);
	}
	if (typeNames.size === 0) problems.push('types: the code defines no task type');
	for (const [i, trigger] of (manifest.triggers ?? []).entries()) {
		if (!typeNames.has(trigger.type)) problems.push(`triggers[${i}]: no task type is named ${trigger.type}`);
		if (!Array.isArray(trigger.watch) || trigger.watch.length === 0) problems.push(`triggers[${i}]: watch names no table`);
		if (typeof trigger.select !== 'string' || trigger.select.trim() === '') problems.push(`triggers[${i}]: select is missing`);
	}
	if ((manifest.triggers ?? []).length > 0 && !manifest.strand) problems.push('triggers: a trigger reads a strand, so the manifest needs a strand exposure');
	problems.push(...exposureProblems(manifest.strand, 'strand'), ...exposureProblems(manifest.extension, 'extension'));
	for (const signer of manifest.signers ?? []) {
		if (!APP_SIGNERS.includes(signer)) problems.push(`signers: no signer is named ${String(signer)}`);
	}
	for (const [name, value] of Object.entries(manifest.limits ?? {})) {
		if (!isPositive(value)) problems.push(`limits.${name} must be a positive number`);
	}
	return problems;
}

/** Why `code` cannot be published or run; empty when it can. */
export function appCodeProblems(code: AppCode): string[] {
	const problems = manifestProblems(code.manifest);
	if (!Number.isSafeInteger(code.version) || code.version <= 0) problems.push('version must be a positive integer');
	if (typeof code.bundle !== 'string' || code.bundle === '') problems.push('bundle is empty');
	if (code.manifest.strand && !code.sApp) problems.push('sApp: a strand exposure needs the app\'s strand schema');
	if (code.sApp && code.sApp.id !== code.manifest.appId) problems.push(`sApp: it is app ${code.sApp.id}'s, not ${code.manifest.appId}'s`);
	if (code.manifest.extension && !code.extension) problems.push('extension: an extension exposure needs the app\'s extension definition');
	return problems;
}

function taskTypeProblems(type: AppTaskType, at: string): string[] {
	const problems: string[] = [];
	if (typeof type.name !== 'string' || !NAME.test(type.name)) problems.push(`${at}.name must match ${NAME.source}`);
	if (typeof type.handler !== 'string' || type.handler === '') problems.push(`${at}.handler is missing`);
	if (!isPositive(type.attemptMs)) problems.push(`${at}.attemptMs must be a positive number`);
	if (type.eligibility !== undefined && type.eligibility !== 'always-on' && type.eligibility !== 'any') problems.push(`${at}.eligibility must be always-on or any`);
	if (type.maxFailures !== undefined && !isPositive(type.maxFailures)) problems.push(`${at}.maxFailures must be a positive number`);
	if (type.slotMs !== undefined && !isPositive(type.slotMs)) problems.push(`${at}.slotMs must be a positive number`);
	return problems;
}

function exposureProblems(exposure: SqlExposure | undefined, at: string): string[] {
	if (!exposure) return [];
	const problems: string[] = [];
	for (const [table, actions] of Object.entries(exposure.tables ?? {})) {
		for (const action of actions) {
			if (!TABLE_ACTIONS.includes(action)) problems.push(`${at}.tables.${table}: no action is named ${String(action)}`);
		}
	}
	for (const kind of exposure.statements ?? []) {
		if (!STATEMENT_KINDS.includes(kind)) problems.push(`${at}.statements: no statement kind is named ${String(kind)}`);
	}
	return problems;
}

function isPositive(value: unknown): boolean {
	return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** The task type name a machine runs one version's type under: tasks never pass between versions. */
export function appTaskTypeName(appId: string, version: number, type: string): string {
	return `${appId}@${version}:${type}`;
}

/** The parts of a name {@link appTaskTypeName} made; undefined for any other name. */
export function parseAppTaskTypeName(name: string): { appId: string; version: number; type: string } | undefined {
	const match = /^(.+)@(\d+):([a-z][a-z0-9-]*)$/.exec(name);
	return match ? { appId: match[1]!, version: Number(match[2]), type: match[3]! } : undefined;
}

/**
 * The key a sandboxed app's task is kept under: the app's key, prefixed with the app, since every
 * sandboxed app's tasks share one set of tables. Its handler sees the app's key alone.
 */
export function appTaskKey(appId: string, key: string): string {
	return `${appId}/${key}`;
}

/** The app's own key within a key {@link appTaskKey} made. */
export function appKeyOf(appId: string, taskKey: string): string {
	return taskKey.startsWith(`${appId}/`) ? taskKey.slice(appId.length + 1) : taskKey;
}

/**
 * The fields an owner approves for a code row: the app, the version, and a hash of each stored
 * text, so a machine checks exactly the texts it will run. The texts are hashed as stored.
 */
export function appCodeApprovalFields(row: Pick<AppCodeRow, 'AppId' | 'Version' | 'Manifest' | 'Bundle' | 'SApp' | 'Extension'>): string[] {
	const hash = (text: string | null): string => (text === null ? '' : bytesToHex(sha256(utf8ToBytes(text))));
	return [row.AppId, String(row.Version), hash(row.Manifest), hash(row.Bundle), hash(row.SApp), hash(row.Extension)];
}

/** The stored row for `code`, before its approval. */
export function appCodeTexts(code: AppCode): Pick<AppCodeRow, 'AppId' | 'Version' | 'Manifest' | 'Bundle' | 'SApp' | 'Extension'> {
	return {
		AppId: code.manifest.appId,
		Version: code.version,
		Manifest: JSON.stringify(code.manifest),
		Bundle: code.bundle,
		SApp: code.sApp ? JSON.stringify(code.sApp) : null,
		Extension: code.extension ? JSON.stringify(code.extension) : null,
	};
}

/** The handle a device holds on {@link APP_CODE_EXTENSION}: `CadreNode.openExtension`'s or `installExtension`'s. */
export type AppCodeHandle = Pick<ExtensionHandle, 'database' | 'signOwner'>;

/**
 * Publishes one version of an app's code from the person's device: an owner approves it
 * (`signOwner`, so the person may be asked), and the row replicates to the party's machines, which
 * run the highest version they hold. A version is published once: publishing it again fails.
 */
export async function publishAppCode(handle: AppCodeHandle, code: AppCode, now: () => number = Date.now): Promise<AppCodeRow> {
	const problems = appCodeProblems(code);
	if (problems.length > 0) {
		throw new TypeError(`cadre-task: this code cannot be published: ${problems.join('; ')}`);
	}
	const texts = appCodeTexts(code);
	const approval: ExtensionApproval = await handle.signOwner(APP_CODE_ACTION, appCodeApprovalFields(texts));
	const row: AppCodeRow = { ...texts, OwnerKey: approval.ownerKey, Signature: approval.signature, At: now() };
	await handle.database.exec(
		`insert into ${APP_CODE_EXTENSION_ID}.AppCode (AppId, Version, Manifest, Bundle, SApp, Extension, OwnerKey, Signature, At) values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		[row.AppId, row.Version, row.Manifest, row.Bundle, row.SApp, row.Extension, row.OwnerKey, row.Signature, row.At],
	);
	return row;
}

/**
 * Records a task for one version of an app's sandboxed code, from a device or any machine with the
 * extension open: `spec` names the manifest's type and the app's own key, as a handler's `record`
 * does. Whichever always-on machine's turn comes does it. `recordedBy` is the writer's peer id.
 */
export async function recordAppTask(handle: Pick<ExtensionHandle, 'database'>, recordedBy: string, appId: string, version: number, spec: TaskSpec, now: () => number = Date.now): Promise<void> {
	const store = createQuereusTaskStore(handle.database, APP_CODE_EXTENSION_ID);
	const scoped: TaskSpec = {
		...spec,
		type: appTaskTypeName(appId, version, spec.type),
		key: appTaskKey(appId, spec.key),
		...(spec.affinity !== undefined ? { affinity: appTaskKey(appId, spec.affinity) } : {}),
	};
	await store.putTask(taskRowOf(scoped, recordedBy, now()));
}
