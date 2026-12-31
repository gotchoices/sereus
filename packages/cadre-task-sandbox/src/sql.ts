/**
 * The code's one way to a strand's data: host functions that run SQL on the strand's database,
 * each statement checked against what the app exposed before it runs (`sql-check.ts`;
 * docs/design/cadre-task.md → "What the code can reach"). The code never holds the database.
 */
import type { Database, ExecOptions, SqlValue, Statement, StatementOptions } from '@quereus/quereus';
import { parseAll, type Statement as AstStatement } from '@quereus/quereus/parser';
import type { HostFunction } from './sandbox.js';
import type { SandboxValue } from './protocol.js';
import { exposureCheck, SqlRefusedError, type ExposureCheck, type SqlExposure } from './sql-check.js';

/** How much one sandbox call may do through its SQL functions. */
export interface SqlLimits {
	/** A statement returning more rows than this fails, so a query cannot fill the machine's memory. */
	readonly maxRows: number;
	/**
	 * Rows a statement's operators may produce between them before it fails (Quereus's
	 * `workLimit`). Bounds a statement's time: Quereus does not yield while it runs, so the
	 * sandbox's own timer cannot stop it. A Quereus without the option runs with no bound, and
	 * `warn` says so once per database.
	 */
	readonly workLimit: number;
	/** Statements one sandbox call may send, a batch's each counted. */
	readonly maxStatements: number;
}

export const SQL_DEFAULTS: SqlLimits = { maxRows: 10_000, workLimit: 5_000_000, maxStatements: 1_000 };

export interface SqlHostOptions {
	/** Told of a gap in what the database's Quereus can enforce. Defaults to `console.warn`. */
	readonly warn?: (message: string) => void;
}

/**
 * Quereus's `workLimit` option (gotchoices/quereus#42), passed whether or not the linked Quereus
 * declares it: a Quereus without it ignores the field, which {@link probeWorkLimit} detects.
 */
type WithWorkLimit<T> = T & { readonly workLimit?: number };

/** The kinds of statement a batch may hold: writes, whose rows it does not return. */
const BATCH_KINDS: ReadonlySet<string> = new Set(['insert', 'update', 'delete']);

/**
 * The SQL host functions for one sandbox call, to merge into its `host`. Make them per call,
 * since {@link SqlLimits.maxStatements} counts what they have run.
 *
 * - `sql(statement, params?)` runs one statement and returns its rows as objects (none for a
 *   write). It commits on its own.
 * - `sqlBatch(statements, params?)` runs several writes as one transaction, which holds the
 *   database for its length so no other caller's statement lands inside it. `params` is one
 *   object of named parameters shared by every statement.
 *
 * A refusal, a statement that fails or one past a limit rejects inside the sandbox with the
 * error's message.
 */
export function sqlHostFunctions(db: Database, exposure: SqlExposure, limits: Partial<SqlLimits> = {}, options: SqlHostOptions = {}): { sql: HostFunction; sqlBatch: HostFunction } {
	const checker = exposureCheck(exposure);
	const { maxRows, workLimit, maxStatements } = { ...SQL_DEFAULTS, ...limits };
	const warn = options.warn ?? ((message: string) => console.warn(message));
	let sent = 0;
	const count = (statements: number): void => {
		sent += statements;
		if (sent > maxStatements) throw new Error(`sql: this call sent more than ${maxStatements} statements`);
	};

	const sql: HostFunction = async ([statement, params], { signal }) => {
		const text = statementText(statement, 'sql');
		count(1);
		await noteWorkLimit(db, warn);
		const ast = parseOne(text, 'sql');
		const bound = sqlParams(params);
		return await whileSchemaHolds(db, async () => {
			const stmt = db.prepare(text);
			try {
				checker.check(ast, stmt, bound);
				return await collectRows(stmt, bound, { signal, workLimit }, maxRows);
			} finally {
				await stmt.finalize();
			}
		});
	};

	const sqlBatch: HostFunction = async ([statements, params], { signal }) => {
		const texts = batchTexts(statements);
		count(texts.length);
		await noteWorkLimit(db, warn);
		const bound = batchParams(params);
		const asts = texts.map((text) => parseOne(text, 'sqlBatch'));
		for (const ast of asts) {
			if (!BATCH_KINDS.has(ast.type)) throw new SqlRefusedError(`a ${ast.type} statement in a batch, which takes writes only`);
		}
		await whileSchemaHolds(db, async () => {
			for (const [i, text] of texts.entries()) await checkPrepared(db, checker, asts[i]!, text, bound);
			const run: WithWorkLimit<ExecOptions> = { transaction: true, signal, workLimit };
			await db.exec(joinBatch(texts), bound, run);
		});
		return null;
	};

	return { sql, sqlBatch };
}

async function checkPrepared(db: Database, checker: ExposureCheck, ast: AstStatement, text: string, params: Record<string, SqlValue> | undefined): Promise<void> {
	const stmt = db.prepare(text);
	try {
		checker.check(ast, stmt, params);
	} finally {
		await stmt.finalize();
	}
}

async function collectRows(stmt: Statement, params: SqlValue[] | Record<string, SqlValue> | undefined, run: WithWorkLimit<StatementOptions>, maxRows: number): Promise<SandboxValue[]> {
	const rows: SandboxValue[] = [];
	for await (const row of stmt.all(params, run)) {
		if (rows.length >= maxRows) throw new Error(`sql: the statement returned more than ${maxRows} rows`);
		rows.push(row as { [column: string]: SqlValue & SandboxValue });
	}
	return rows;
}

/**
 * Runs `body` and fails it if the schema changed meanwhile. A statement is checked against the
 * schema it was prepared under; Quereus plans it again on a change, and that plan was never
 * checked. A read's rows are then withheld. A write that ran has run: the error says so.
 */
async function whileSchemaHolds<T>(db: Database, body: () => Promise<T>): Promise<T> {
	let changed = false;
	const stop = db.schemaManager.getChangeNotifier().addListener(() => { changed = true; });
	try {
		const result = await body();
		if (changed) throw new Error('sql: the schema changed while the statement ran, so it was not checked against the plan that ran; any write it made stands');
		return result;
	} finally {
		stop();
	}
}

/**
 * A batch's statements as one text for `exec`. Each is known to be one statement; the newline
 * before each `;` ends a trailing `--` comment, and a recount proves the join made no other.
 */
function joinBatch(texts: readonly string[]): string {
	const joined = texts.join('\n;\n');
	if (parseAll(joined).length !== texts.length) throw new SqlRefusedError('a batch whose statements do not stay apart when joined');
	return joined;
}

function statementText(value: SandboxValue, fn: string): string {
	if (typeof value !== 'string') throw new TypeError(`${fn}: the statement must be a string`);
	return value;
}

function batchTexts(value: SandboxValue): string[] {
	if (!Array.isArray(value) || value.length === 0) throw new TypeError('sqlBatch: the statements must be a non-empty array of strings');
	return (value as SandboxValue[]).map((text) => statementText(text, 'sqlBatch'));
}

/** One statement only, judged by Quereus's own parser, so a text cannot hide a second one. */
function parseOne(sql: string, fn: string): AstStatement {
	const statements = parseAll(sql);
	if (statements.length !== 1) throw new SqlRefusedError(`${fn}: one statement per text (got ${statements.length})`);
	return statements[0]!;
}

function sqlParams(params: SandboxValue): SqlValue[] | Record<string, SqlValue> | undefined {
	if (params === undefined || params === null) return undefined;
	if (Array.isArray(params)) return params as SqlValue[];
	if (typeof params === 'object' && !(params instanceof Uint8Array)) return params as Record<string, SqlValue>;
	throw new TypeError('sql: parameters must be an array or an object');
}

function batchParams(params: SandboxValue): Record<string, SqlValue> | undefined {
	const bound = sqlParams(params);
	if (Array.isArray(bound)) throw new TypeError('sqlBatch: parameters must be one object of named parameters');
	return bound;
}

const supportsWorkLimit = new WeakMap<Database, Promise<boolean>>();

/** Warns once per database whose Quereus ignores a work limit, which it does without complaint. */
async function noteWorkLimit(db: Database, warn: (message: string) => void): Promise<void> {
	let support = supportsWorkLimit.get(db);
	if (!support) {
		support = probeWorkLimit(db).then((supported) => {
			if (!supported) warn('cadre-task-sandbox: this Quereus ignores StatementOptions.workLimit, so a statement from app code runs with no bound on its work (gotchoices/quereus#42)');
			return supported;
		});
		supportsWorkLimit.set(db, support);
	}
	await support;
}

/** Whether `workLimit: 1` stops a statement that produces ten rows. */
export async function probeWorkLimit(db: Database): Promise<boolean> {
	const stmt = db.prepare('select value from generate_series(1, 10)');
	try {
		const run: WithWorkLimit<StatementOptions> = { workLimit: 1 };
		for await (const _row of stmt.all(undefined, run)) { /* drain */ }
		return false;
	} catch (error) {
		if (error instanceof Error && error.name === 'WorkLimitError') return true;
		throw error;
	} finally {
		await stmt.finalize();
	}
}
