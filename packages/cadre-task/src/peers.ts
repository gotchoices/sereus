/**
 * Messages between the party's machines that run one app's tasks (docs/cadre/tasks.md → "Messages
 * between machines"). They carry the same rows the tables do, so a machine that hears one learns
 * what replication would tell it later, in one round trip. The rows stay the record: a message
 * that is lost makes a duplicate more likely and changes nothing else.
 */
import type { AttemptRow, DoneOutcome, DoneRow } from './schema.js';

/**
 * How a runner reaches the party's other machines. On a cadron it is the package context's
 * reachable machines, its `call` and its own protocol (`@serfab/cadre-task/node`); in tests,
 * `createMemoryTaskNetwork` from `@serfab/cadre-task/testing`.
 */
export interface TaskPeers {
	/** The machines this one can reach now. Another machine counts only if it is also in a task's order. */
	reachable(): readonly string[];
	/** Sends one message to `machine` and returns its reply; throws when there is none. */
	send(machine: string, message: Uint8Array): Promise<Uint8Array>;
	/** Starts answering other machines' messages with `handler`. */
	serve(handler: (from: string, message: Uint8Array) => Promise<Uint8Array>): Promise<void>;
}

/** The protocol name a cadron's runner serves its messages on, under the app's extension. */
export const TASK_PROTOCOL = 'task/1.0.0';

/**
 * - `rows`: rows the sender wrote: its attempt when it starts a task, its result when it ends one.
 *   The reply is empty.
 * - `ask`: what the receiver knows of one task, asked by a machine whose turn has come, so it does
 *   not act on a task a machine ranked above it already has. The reply carries the rows.
 */
export type TaskMessage =
	| { readonly kind: 'rows'; readonly attempts: readonly AttemptRow[]; readonly results: readonly DoneRow[] }
	| { readonly kind: 'ask'; readonly key: string };

/** What a machine knows of one task: the reply to `ask`, and the body of `rows`. */
export interface TaskRows {
	readonly attempts: readonly AttemptRow[];
	readonly results: readonly DoneRow[];
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeTaskMessage(message: TaskMessage | TaskRows): Uint8Array {
	return encoder.encode(JSON.stringify(message));
}

/** A message as sent, or null when it is not one this version reads. */
export function decodeTaskMessage(bytes: Uint8Array): TaskMessage | null {
	const m = parse(bytes);
	if (!m) return null;
	if (m.kind === 'ask' && isText(m.key)) return { kind: 'ask', key: m.key };
	if (m.kind === 'rows') {
		const rows = readRows(m);
		return rows ? { kind: 'rows', ...rows } : null;
	}
	return null;
}

/** A reply's rows; an unreadable reply reads as knowing nothing. */
export function decodeTaskRows(bytes: Uint8Array): TaskRows {
	const m = parse(bytes);
	return (m && readRows(m)) ?? { attempts: [], results: [] };
}

function parse(bytes: Uint8Array): Record<string, unknown> | null {
	try {
		const m: unknown = JSON.parse(decoder.decode(bytes));
		return m && typeof m === 'object' ? (m as Record<string, unknown>) : null;
	} catch {
		// Not JSON: a machine on another version, or not this protocol at all. Read as nothing.
		return null;
	}
}

function readRows(m: Record<string, unknown>): TaskRows | null {
	if (!Array.isArray(m.attempts) || !Array.isArray(m.results)) return null;
	const attempts = m.attempts.map(attemptRow);
	const results = m.results.map(doneRow);
	if (attempts.some((r) => r === null) || results.some((r) => r === null)) return null;
	return { attempts: attempts as AttemptRow[], results: results as DoneRow[] };
}

const OUTCOMES: readonly DoneOutcome[] = ['done', 'failed', 'abandoned'];
const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function attemptRow(v: unknown): AttemptRow | null {
	const r = v as Record<string, unknown> | null;
	if (!r || !isText(r.Key) || !isText(r.Machine) || !isTime(r.At) || !isTime(r.Until)) return null;
	return { Key: r.Key, Machine: r.Machine, At: r.At, Until: r.Until };
}

function doneRow(v: unknown): DoneRow | null {
	const r = v as Record<string, unknown> | null;
	if (!r || !isText(r.Key) || !isText(r.Machine) || !isTime(r.At) || !OUTCOMES.includes(r.Outcome as DoneOutcome)) return null;
	if (r.Detail !== null && typeof r.Detail !== 'string') return null;
	return { Key: r.Key, Machine: r.Machine, At: r.At, Outcome: r.Outcome as DoneOutcome, Detail: r.Detail };
}
