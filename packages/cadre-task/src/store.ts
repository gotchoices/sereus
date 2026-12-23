/**
 * Where the runner reads and writes its rows. The runner sees only this interface: in use it is
 * the app's extension database ({@link createQuereusTaskStore}); in tests, `MemoryTaskStore` from
 * `@serfab/cadre-task/testing`.
 */
import type { Database } from '@quereus/quereus';
import type { AttemptRow, DoneRow, TaskRow, WorkerRow } from './schema.js';

export interface TaskStore {
	workers(): Promise<WorkerRow[]>;
	putWorker(row: WorkerRow): Promise<void>;
	/** Recorded tasks that no machine has finished or abandoned. */
	openTasks(): Promise<TaskRow[]>;
	putTask(row: TaskRow): Promise<void>;
	attempts(key: string): Promise<AttemptRow[]>;
	putAttempt(row: AttemptRow): Promise<void>;
	results(key: string): Promise<DoneRow[]>;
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
export function createQuereusTaskStore(_database: Database, _schemaName: string): TaskStore {
	throw new Error('cadre-task: createQuereusTaskStore is not implemented yet');
}
