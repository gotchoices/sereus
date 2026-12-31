/**
 * The operator's options for the app-code package: the most any app's code may use on this
 * machine. A manifest may ask for less, never more (docs/design/cadre-task.md → "What the code
 * can reach").
 */
import { objectOf, positiveInteger, positiveNumber, type Checker } from '@serfab/config-check';
import type { AppLimits } from '@serfab/cadre-task/app-code';
import { SANDBOX_DEFAULTS } from '../sandbox.js';
import { SQL_DEFAULTS } from '../sql.js';

export interface AppHostOptions {
	/** Calls run at once on this machine; more wait for a worker. */
	readonly workers: number;
	/** The caps on every app's limits. */
	readonly limits: Required<AppLimits>;
	/** The runner's wait per rank, for a task type that sets none. */
	readonly slotMs?: number;
}

type RawOptions = { workers?: number; slotMs?: number } & AppLimits;

export const DEFAULT_LIMITS: Required<AppLimits> = {
	timeMs: SANDBOX_DEFAULTS.timeMs,
	memoryMb: SANDBOX_DEFAULTS.memoryMb,
	maxRows: SQL_DEFAULTS.maxRows,
	workLimit: SQL_DEFAULTS.workLimit,
	maxStatements: SQL_DEFAULTS.maxStatements,
};

export const checkOptions: Checker<RawOptions> = objectOf<RawOptions>({
	workers: positiveInteger,
	slotMs: positiveNumber,
	timeMs: positiveNumber,
	memoryMb: positiveNumber,
	maxRows: positiveInteger,
	workLimit: positiveInteger,
	maxStatements: positiveInteger,
});

/** The options as checked, with each absent one at its default. */
export function readOptions(raw: unknown): AppHostOptions {
	const o = (raw ?? {}) as RawOptions;
	return {
		workers: o.workers ?? SANDBOX_DEFAULTS.workers,
		limits: {
			timeMs: o.timeMs ?? DEFAULT_LIMITS.timeMs,
			memoryMb: o.memoryMb ?? DEFAULT_LIMITS.memoryMb,
			maxRows: o.maxRows ?? DEFAULT_LIMITS.maxRows,
			workLimit: o.workLimit ?? DEFAULT_LIMITS.workLimit,
			maxStatements: o.maxStatements ?? DEFAULT_LIMITS.maxStatements,
		},
		...(o.slotMs !== undefined ? { slotMs: o.slotMs } : {}),
	};
}

/** What one app's code runs with: what it asked for, capped by the machine's. */
export function appLimits(caps: Required<AppLimits>, asked: AppLimits = {}): Required<AppLimits> {
	const capped = (key: keyof AppLimits): number => Math.min(caps[key], asked[key] ?? caps[key]);
	return { timeMs: capped('timeMs'), memoryMb: capped('memoryMb'), maxRows: capped('maxRows'), workLimit: capped('workLimit'), maxStatements: capped('maxStatements') };
}
