/**
 * Where the runner reads and writes its rows. The runner sees only this interface: in use it is
 * the app's extension database ({@link createQuereusTaskStore}); in tests, `createMemoryTaskStore`
 * from `@serfab/cadre-task/testing`.
 */
import type { Database, SqlValue } from '@quereus/quereus';
import { TASK_TABLE, type AttemptRow, type DoneOutcome, type DoneRow, type TaskRow, type WorkerRow } from './schema.js';

export interface TaskStore {
	workers(): Promise<WorkerRow[]>;
	putWorker(row: WorkerRow): Promise<void>;
	/** Recorded tasks that no machine has finished or abandoned. */
	openTasks(): Promise<TaskRow[]>;
	putTask(row: TaskRow): Promise<void>;
	attempts(key: string): Promise<AttemptRow[]>;
	putAttempt(row: AttemptRow): Promise<void>;
	results(key: string): Promise<DoneRow[]>;
	/** The results of every task whose key starts with `keyPrefix`. */
	resultsUnder(keyPrefix: string): Promise<DoneRow[]>;
	putResult(row: DoneRow): Promise<void>;
	/**
	 * Calls `onChange` when another machine's rows may have arrived. May call it when nothing
	 * changed; the runner re-reads. Returns an unsubscribe.
	 */
	watch(onChange: () => void): () => void;
}

/**
 * The store over an app's extension database: `database` is the extension handle's (an app) or
 * the package context's (a cadron), and `schemaName` is the extension id the tables were declared in.
 */
export function createQuereusTaskStore(database: Database, schemaName: string): TaskStore {
	const t = (table: string): string => `${schemaName}.${table}`;
	const rows = async (sql: string, params: SqlValue[] = []): Promise<Record<string, SqlValue>[]> => {
		const out: Record<string, SqlValue>[] = [];
		for await (const row of database.eval(sql, params)) {
			out.push(row);
		}
		return out;
	};
	const put = async (table: string, columns: readonly string[], values: SqlValue[]): Promise<void> => {
		await database.exec(`insert or replace into ${t(table)} (${columns.join(', ')}) values (${columns.map(() => '?').join(', ')})`, values);
	};
	return {
		workers: async () => (await rows(`select * from ${t(TASK_TABLE.worker)}`)).map(workerRow),
		putWorker: (r) => put(TASK_TABLE.worker, ['Machine', 'AlwaysOn', 'Types', 'At'], [r.Machine, r.AlwaysOn, r.Types, r.At]),
		openTasks: async () => (await rows(
			`select * from ${t(TASK_TABLE.task)} as k where not exists (select 1 from ${t(TASK_TABLE.done)} as d where d.Key = k.Key and d.Outcome <> 'failed')`,
		)).map(taskRow),
		putTask: (r) => put(
			TASK_TABLE.task,
			['Key', 'Type', 'Affinity', 'Payload', 'NotBefore', 'Deadline', 'PinnedTo', 'RecordedBy', 'At'],
			[r.Key, r.Type, r.Affinity, r.Payload, r.NotBefore, r.Deadline, r.PinnedTo, r.RecordedBy, r.At],
		),
		attempts: async (key) => (await rows(`select * from ${t(TASK_TABLE.attempt)} where Key = ?`, [key])).map(attemptRow),
		putAttempt: (r) => put(TASK_TABLE.attempt, ['Key', 'Machine', 'At', 'Until'], [r.Key, r.Machine, r.At, r.Until]),
		results: async (key) => (await rows(`select * from ${t(TASK_TABLE.done)} where Key = ?`, [key])).map(doneRow),
		resultsUnder: async (prefix) => (await rows(`select * from ${t(TASK_TABLE.done)} where substr(Key, 1, ?) = ?`, [prefix.length, prefix])).map(doneRow),
		putResult: (r) => put(TASK_TABLE.done, ['Key', 'Machine', 'At', 'Outcome', 'Detail'], [r.Key, r.Machine, r.At, r.Outcome, r.Detail]),
		watch: (onChange) => {
			const watches = Object.values(TASK_TABLE).map((table) => ({ table: { schema: schemaName, table }, columns: 'all' as const, scope: { kind: 'full' as const } }));
			// Returns nothing, so Quereus never waits on the runner inside a commit.
			const subscription = database.watch({ watches, nonDeterministicSources: [], unboundParameters: [] }, () => { onChange(); });
			return () => subscription.unsubscribe();
		},
	};
}

// Quereus returns integers as number or bigint depending on size; the rows hold epoch ms and flags.
const num = (v: SqlValue): number => Number(v);
const str = (v: SqlValue): string => String(v);
const strOrNull = (v: SqlValue): string | null => (v === null || v === undefined ? null : String(v));

function workerRow(r: Record<string, SqlValue>): WorkerRow {
	return { Machine: str(r.Machine), AlwaysOn: num(r.AlwaysOn), Types: str(r.Types), At: num(r.At) };
}
function taskRow(r: Record<string, SqlValue>): TaskRow {
	return {
		Key: str(r.Key), Type: str(r.Type), Affinity: str(r.Affinity), Payload: str(r.Payload),
		NotBefore: num(r.NotBefore), Deadline: num(r.Deadline), PinnedTo: strOrNull(r.PinnedTo), RecordedBy: str(r.RecordedBy), At: num(r.At),
	};
}
function attemptRow(r: Record<string, SqlValue>): AttemptRow {
	return { Key: str(r.Key), Machine: str(r.Machine), At: num(r.At), Until: num(r.Until) };
}
function doneRow(r: Record<string, SqlValue>): DoneRow {
	return { Key: str(r.Key), Machine: str(r.Machine), At: num(r.At), Outcome: str(r.Outcome) as DoneOutcome, Detail: strOrNull(r.Detail) };
}
