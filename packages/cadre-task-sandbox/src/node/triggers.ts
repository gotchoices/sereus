/**
 * Triggers: data that becomes tasks. When a watched table of one of the app's strands changes, the
 * machine runs each trigger's select there, checked against the manifest's strand exposure, and
 * derives a task from each row (docs/design/cadre-task.md → "The manifest").
 */
import type { Database } from '@quereus/quereus';
import type { TaskSpec } from '@serfab/cadre-task';
import { appTaskKey, appTaskTypeName, type AppLimits, type AppTrigger } from '@serfab/cadre-task/app-code';
import { sqlHostFunctions } from '../sql.js';
import type { HeldCode } from './code-rows.js';

/** The tasks one trigger's rows describe, and why any row describes none. */
export interface TriggerOutcome {
	readonly specs: TaskSpec[];
	readonly problems: string[];
}

/** Runs every trigger of `code` on one strand's database. */
export async function runTriggers(code: HeldCode, db: Database, limits: Required<AppLimits>, signal: AbortSignal): Promise<TriggerOutcome> {
	const exposure = code.manifest.strand;
	const outcome: TriggerOutcome = { specs: [], problems: [] };
	if (!exposure) return outcome;
	for (const [i, trigger] of (code.manifest.triggers ?? []).entries()) {
		// Fresh per trigger, so each select has the whole statement allowance.
		const { sql } = sqlHostFunctions(db, exposure, { maxRows: limits.maxRows, workLimit: limits.workLimit, maxStatements: 1 });
		const rows = await sql([trigger.select], { signal }) as Record<string, unknown>[];
		for (const row of rows) {
			const spec = specOf(row, trigger, code);
			if (typeof spec === 'string') outcome.problems.push(`triggers[${i}]: ${spec}`);
			else outcome.specs.push(spec);
		}
	}
	return outcome;
}

/** The tables, as `App.<Table>`, whose changes run the code's triggers. */
export function watchedTables(code: HeldCode): Set<string> {
	return new Set((code.manifest.triggers ?? []).flatMap((t) => t.watch));
}

function specOf(row: Record<string, unknown>, trigger: AppTrigger, code: HeldCode): TaskSpec | string {
	const { appId } = code.manifest;
	const key = row.key;
	const deadline = numberOf(row.deadline);
	if (typeof key !== 'string' || key === '') return 'a row has no key';
	if (deadline === undefined) return `the row for ${key} has no deadline`;
	const notBefore = numberOf(row.notBefore);
	const payload = jsonOf(row.payload);
	const eligible = jsonOf(row.eligible);
	if (payload === invalid) return `the row for ${key} has a payload that is not JSON`;
	if (eligible !== undefined && (!Array.isArray(eligible) || !eligible.every((m) => typeof m === 'string'))) {
		return `the row for ${key} has an eligible that is not a JSON list of machine ids`;
	}
	return {
		type: appTaskTypeName(appId, code.version, trigger.type),
		key: appTaskKey(appId, key),
		payload: payload ?? null,
		deadline,
		...(notBefore !== undefined ? { notBefore } : {}),
		...(typeof row.affinity === 'string' ? { affinity: appTaskKey(appId, row.affinity) } : {}),
		...(eligible !== undefined ? { eligible: eligible as string[] } : {}),
	};
}

const invalid = Symbol('invalid');

function jsonOf(value: unknown): unknown {
	if (value === null || value === undefined) return undefined;
	if (typeof value !== 'string') return invalid;
	try {
		return JSON.parse(value) as unknown;
	} catch {
		// Reported by the caller as the row's problem.
		return invalid;
	}
}

function numberOf(value: unknown): number | undefined {
	if (typeof value === 'number' && Number.isFinite(value)) return value;
	if (typeof value === 'bigint') return Number(value);
	return undefined;
}
