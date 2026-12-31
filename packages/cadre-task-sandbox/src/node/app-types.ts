/**
 * One version of an app's code as the runner sees it: a task type per manifest type, whose handler
 * runs the bundle's handler in the sandbox with the host functions the manifest grants
 * (docs/design/cadre-task.md → "What runs in the sandbox").
 */
import type { Database } from '@quereus/quereus';
import type { Task, TaskContext, TaskResult, TaskSpec, TaskType } from '@serfab/cadre-task';
import { appKeyOf, appTaskKey, appTaskTypeName, type AppLimits, type AppManifest, type AppTaskType, type SqlExposure } from '@serfab/cadre-task/app-code';
import type { HostFunction, Sandbox } from '../sandbox.js';
import type { SandboxValue } from '../protocol.js';
import { sqlHostFunctions } from '../sql.js';
import { cryptoHostFunctions, type KeyStore } from '../crypto.js';
import type { HeldCode } from './code-rows.js';
import { appLimits } from './options.js';

/** What the machine gives one app's code beyond the sandbox: its databases and its keys. */
export interface AppReach {
	/** The app's strands this machine runs with the app's schema. */
	strandIds(): readonly string[];
	/** One of {@link strandIds}' databases; refuses any other strand. */
	strandDatabase(strandId: string): Promise<Database>;
	/** The app's own extension. */
	extensionDatabase(): Promise<Database>;
	/** Where the app's made keys are kept. */
	readonly keys: KeyStore;
}

export interface AppTypeDeps {
	readonly sandbox: Sandbox;
	readonly caps: Required<AppLimits>;
	readonly reach: AppReach;
	/** Records a task the handler asked for, under this machine's runner. */
	record(spec: TaskSpec): Promise<void>;
}

/** What a handler receives as `input`. */
export interface HandlerInput {
	readonly type: string;
	/** The app's own key, without the prefix the shared tables add. */
	readonly key: string;
	readonly payload: unknown;
	readonly origin: Task['origin'];
	readonly failures: number;
	readonly notBefore: number | undefined;
	readonly deadline: number;
	readonly eligible: readonly string[] | undefined;
	/** The machine running the handler, as a task's `eligible` names it. */
	readonly machine: string;
	readonly version: number;
	/** The app's strands this machine runs, for `strandSql`. */
	readonly strands: readonly string[];
}

/** A task the handler asks to have recorded, of a type of the same code version. */
interface FollowUp {
	readonly type: string;
	readonly key: string;
	readonly payload?: unknown;
	readonly deadline: number;
	readonly notBefore?: number;
	readonly affinity?: string;
	readonly eligible?: readonly string[];
}

/** The runner's task types for one version of an app's code. */
export function appTaskTypes(code: HeldCode, deps: AppTypeDeps): TaskType<unknown>[] {
	return code.manifest.types.map((type) => ({
		name: appTaskTypeName(code.manifest.appId, code.version, type.name),
		attemptMs: type.attemptMs,
		...(type.eligibility !== undefined ? { eligibility: type.eligibility } : {}),
		...(type.maxFailures !== undefined ? { maxFailures: type.maxFailures } : {}),
		...(type.slotMs !== undefined ? { slotMs: type.slotMs } : {}),
		handle: (task, context) => runHandler(code, type, task, context, deps),
	}));
}

async function runHandler(code: HeldCode, type: AppTaskType, task: Task, context: TaskContext, deps: AppTypeDeps): Promise<TaskResult> {
	const limits = appLimits(deps.caps, code.manifest.limits);
	const { appId } = code.manifest;
	const input: HandlerInput = {
		type: type.name,
		key: appKeyOf(appId, task.key),
		payload: task.payload,
		origin: task.origin,
		failures: task.failures,
		notBefore: task.notBefore,
		deadline: task.deadline,
		eligible: task.eligible,
		machine: context.machine,
		version: code.version,
		strands: deps.reach.strandIds(),
	};
	const value = await deps.sandbox.call({
		code: code.bundle,
		handler: type.handler,
		input: input as unknown as SandboxValue,
		host: codeHost(code.manifest, deps.reach, limits),
		limits: { timeMs: limits.timeMs, memoryMb: limits.memoryMb },
		signal: context.signal,
		log: (level, text) => (level === 'log' ? context.log('%s', text) : context.warn('%s', text)),
	});
	return await settle(value, code, deps);
}

/**
 * The host functions one call gets, made per call since their statement count is the call's:
 * - `strandSql(strandId, statement, params?)` and `strandSqlBatch(strandId, statements, params?)`
 *   on one of the app's strands, under the manifest's strand exposure;
 * - `extensionSql` and `extensionSqlBatch` on the app's own extension, under its extension exposure;
 * - hashing and signature checks, and made keys when the manifest names the `made` signer.
 */
export function codeHost(manifest: AppManifest, reach: AppReach, limits: Required<AppLimits>): Record<string, HostFunction> {
	const sqlLimits = { maxRows: limits.maxRows, workLimit: limits.workLimit, maxStatements: limits.maxStatements };
	const made = new Map<Database, ReturnType<typeof sqlHostFunctions>>();
	const functionsFor = (db: Database, exposure: SqlExposure): ReturnType<typeof sqlHostFunctions> => {
		const existing = made.get(db);
		if (existing) return existing;
		const fns = sqlHostFunctions(db, exposure, sqlLimits);
		made.set(db, fns);
		return fns;
	};
	const host: Record<string, HostFunction> = {
		...cryptoHostFunctions(manifest.signers?.includes('made') ? { keys: reach.keys } : {}),
	};
	const strand = manifest.strand;
	if (strand) {
		const on = async (strandId: SandboxValue, fn: string): Promise<ReturnType<typeof sqlHostFunctions>> => {
			if (typeof strandId !== 'string') throw new TypeError(`${fn}: the first argument is a strand id`);
			return functionsFor(await reach.strandDatabase(strandId), strand);
		};
		host.strandSql = async ([strandId, ...rest], context) => (await on(strandId, 'strandSql')).sql(rest, context);
		host.strandSqlBatch = async ([strandId, ...rest], context) => (await on(strandId, 'strandSqlBatch')).sqlBatch(rest, context);
	}
	const extension = manifest.extension;
	if (extension) {
		const on = async (): Promise<ReturnType<typeof sqlHostFunctions>> => functionsFor(await reach.extensionDatabase(), extension);
		host.extensionSql = async (args, context) => (await on()).sql(args, context);
		host.extensionSqlBatch = async (args, context) => (await on()).sqlBatch(args, context);
	}
	return host;
}

/**
 * What the handler returned, as the runner's result. Nothing, or `{ outcome: 'done' }`, is done;
 * `{ outcome: 'failed', detail }` is failed. `record` lists tasks to record of the same code
 * version, such as the next step at a later not-before time; they are recorded before the task
 * counts as done.
 */
async function settle(value: SandboxValue, code: HeldCode, deps: AppTypeDeps): Promise<TaskResult> {
	if (value === null || value === undefined) {
		return { outcome: 'done' };
	}
	if (typeof value !== 'object' || Array.isArray(value) || value instanceof Uint8Array) {
		return { outcome: 'failed', detail: 'the handler returned neither nothing nor a result object' };
	}
	const result = value as { outcome?: unknown; detail?: unknown; record?: unknown };
	if (result.outcome === 'failed') {
		return { outcome: 'failed', detail: typeof result.detail === 'string' ? result.detail : 'the handler reported a failure' };
	}
	if (result.outcome !== undefined && result.outcome !== 'done') {
		return { outcome: 'failed', detail: `the handler returned an unknown outcome ${String(result.outcome)}` };
	}
	for (const followUp of followUps(result.record, code)) {
		await deps.record(followUp);
	}
	return typeof result.detail === 'string' ? { outcome: 'done', detail: result.detail } : { outcome: 'done' };
}

function followUps(record: unknown, code: HeldCode): TaskSpec[] {
	if (record === undefined) return [];
	if (!Array.isArray(record)) throw new TypeError('the handler\'s record is not a list of tasks');
	const { appId } = code.manifest;
	const types = new Set(code.manifest.types.map((t) => t.name));
	return (record as FollowUp[]).map((f, i) => {
		if (!f || typeof f.key !== 'string' || typeof f.deadline !== 'number' || !types.has(f.type)) {
			throw new TypeError(`the handler's record[${i}] needs a key, a deadline and a type of its code`);
		}
		return {
			type: appTaskTypeName(appId, code.version, f.type),
			key: appTaskKey(appId, f.key),
			payload: f.payload ?? null,
			deadline: f.deadline,
			...(f.notBefore !== undefined ? { notBefore: f.notBefore } : {}),
			...(f.affinity !== undefined ? { affinity: f.affinity } : {}),
			...(f.eligible !== undefined ? { eligible: f.eligible } : {}),
		};
	});
}
