/**
 * The code's one way to a strand's data: a host function that runs one SQL statement on the
 * strand's database, limited by a Quereus statement authorizer to what the app exposed
 * (docs/design/cadre-task.md → "What the code can reach"). The code never holds the database;
 * every statement it sends is prepared here with the authorizer, so a table, function, action or
 * kind of statement the exposure does not name is refused while the statement plans, by any route.
 */
import { Parser, type Authorizer, type AuthorizationRequest, type Database, type SqlValue } from '@quereus/quereus';
import type { HostFunction } from './sandbox.js';
import type { SandboxValue } from './protocol.js';

/** What the code may do to one exposed table or view. */
export type TableAction = 'read' | 'insert' | 'update' | 'delete';

/** The kinds of statement an exposure can allow. DDL, pragmas, transaction control and analysis never are. */
export type StatementKind = 'select' | 'values' | 'insert' | 'update' | 'delete';

export const TABLE_ACTIONS: readonly TableAction[] = ['read', 'insert', 'update', 'delete'];
export const STATEMENT_KINDS: readonly StatementKind[] = ['select', 'values', 'insert', 'update', 'delete'];

/** What a strand's database shows the code: the app chooses it, so nothing in it is fixed here. */
export interface SqlExposure {
	/**
	 * The tables and views the code may reach, as `schema.name` or `name` for one in `main`, each
	 * with what it may do there. A chit table a handler only adds to is `['read', 'insert']`.
	 */
	readonly tables: Readonly<Record<string, readonly TableAction[]>>;
	/** Functions allowed beyond {@link SAFE_FUNCTIONS}, such as a plugin's `digest` or `verify`. */
	readonly functions?: readonly string[];
	/** The kinds of statement allowed. Defaults to all of {@link STATEMENT_KINDS}. */
	readonly statements?: readonly StatementKind[];
}

/** How much one sandbox call may do through `host.sql`. */
export interface SqlLimits {
	/** A statement returning more rows than this fails, so a query cannot fill the machine's memory. */
	readonly maxRows: number;
	/**
	 * Rows a statement's operators may produce between them before it fails (Quereus's
	 * `workLimit`). Bounds a statement's time: Quereus does not yield while it runs, so the
	 * sandbox's own timer cannot stop it.
	 */
	readonly workLimit: number;
	/** Statements one sandbox call may send. */
	readonly maxStatements: number;
}

export const SQL_DEFAULTS: SqlLimits = { maxRows: 10_000, workLimit: 5_000_000, maxStatements: 1_000 };

/**
 * Functions any exposure allows: Quereus's built-ins that compute from their arguments. Left out
 * on purpose are those that read the catalog or the engine's own state, such as `schema`,
 * `table_info`, `function_info`, `query_plan` and `execution_trace`, because what a function
 * reads inside is not checked by the authorizer.
 */
export const SAFE_FUNCTIONS: ReadonlySet<string> = new Set([
	// numbers
	'abs', 'ceil', 'ceiling', 'clamp', 'floor', 'pow', 'power', 'round', 'sqrt', 'random', 'randomblob',
	// choice
	'choose', 'coalesce', 'greatest', 'iif', 'least', 'nullif',
	// conversion and type
	'blob', 'boolean', 'integer', 'real', 'text', 'typeof', 'hex', 'unhex',
	// text
	'glob', 'instr', 'length', 'like', 'lower', 'lpad', 'ltrim', 'replace', 'reverse', 'rpad', 'rtrim',
	'split_string', 'substr', 'substring', 'trim', 'upper',
	// date, time and spans
	'date', 'datetime', 'epoch_ms', 'epoch_s', 'epoch_s_frac', 'isisodate', 'isisodatetime', 'julianday',
	'strftime', 'time', 'timespan', 'timespan_days', 'timespan_hours', 'timespan_minutes', 'timespan_months',
	'timespan_seconds', 'timespan_total_days', 'timespan_total_hours', 'timespan_total_minutes',
	'timespan_total_seconds', 'timespan_weeks', 'timespan_years',
	// json
	'json', 'json_array', 'json_array_length', 'json_each', 'json_extract', 'json_group_array', 'json_group_object',
	'json_insert', 'json_object', 'json_patch', 'json_quote', 'json_remove', 'json_replace', 'json_schema',
	'json_set', 'json_tree', 'json_type', 'json_valid',
	// series
	'generate_series',
	// aggregates
	'avg', 'count', 'group_concat', 'max', 'min', 'stddev_pop', 'stddev_samp', 'string_concat', 'sum', 'total',
	'var_pop', 'var_samp',
	// window
	'cume_dist', 'dense_rank', 'first_value', 'lag', 'last_value', 'lead', 'ntile', 'percent_rank', 'rank', 'row_number',
]);

/**
 * The authorizer for an exposure: its statement kinds, its tables with their actions, the safe
 * functions and the exposure's own. What a table's definition reads or calls when the code
 * writes (its defaults, checks and foreign keys) is allowed, because the schema chose it, not
 * the code.
 */
export function exposureAuthorizer(exposure: SqlExposure): Authorizer {
	const statements = statementKinds(exposure.statements ?? STATEMENT_KINDS);
	const tables = tableActions(exposure.tables);
	const functions = new Set([...SAFE_FUNCTIONS, ...(exposure.functions ?? []).map((name) => name.toLowerCase())]);
	return (request: AuthorizationRequest): boolean => {
		if (request.action === 'statement') return statements.has(request.statement);
		if (request.origin === 'schema') return true;
		if (request.action === 'function') return functions.has(request.name);
		return tables.get(qualifiedName(`${request.schema}.${request.name}`))?.has(request.action) ?? false;
	};
}

function statementKinds(kinds: readonly StatementKind[]): ReadonlySet<string> {
	for (const kind of kinds) {
		if (!STATEMENT_KINDS.includes(kind)) throw new TypeError(`sql exposure: ${String(kind)} is not a statement kind the code may send`);
	}
	return new Set(kinds);
}

function tableActions(tables: SqlExposure['tables']): ReadonlyMap<string, ReadonlySet<TableAction>> {
	const map = new Map<string, Set<TableAction>>();
	for (const [name, actions] of Object.entries(tables)) {
		for (const action of actions) {
			if (!TABLE_ACTIONS.includes(action)) throw new TypeError(`sql exposure: ${name} names an unknown action ${String(action)}`);
		}
		const key = qualifiedName(name);
		map.set(key, new Set([...(map.get(key) ?? []), ...actions]));
	}
	return map;
}

/**
 * The `sql` host function for one sandbox call: `host.sql(statement, params?)` runs one statement
 * and returns its rows as objects (none for a write). A refusal, a statement that fails, or a
 * statement past a limit rejects inside the sandbox with the error's message. Make one per call,
 * since {@link SqlLimits.maxStatements} counts what this one has run.
 */
export function sqlHostFunction(db: Database, exposure: SqlExposure, limits: Partial<SqlLimits> = {}): HostFunction {
	const authorizer = exposureAuthorizer(exposure);
	const { maxRows, workLimit, maxStatements } = { ...SQL_DEFAULTS, ...limits };
	let sent = 0;
	return async ([statement, params], { signal }) => {
		if (typeof statement !== 'string') throw new TypeError('sql: the statement must be a string');
		if (++sent > maxStatements) throw new Error(`sql: this call sent more than ${maxStatements} statements`);
		await assertQuereusLimits(db);
		assertOneStatement(statement);
		const stmt = db.prepare(statement, undefined, { authorizer });
		try {
			const rows: SandboxValue[] = [];
			for await (const row of stmt.all(sqlParams(params), { signal, workLimit })) {
				if (rows.length >= maxRows) throw new Error(`sql: the statement returned more than ${maxRows} rows`);
				rows.push(row as { [column: string]: SqlValue & SandboxValue });
			}
			return rows;
		} finally {
			await stmt.finalize();
		}
	};
}

const checked = new WeakMap<Database, Promise<void>>();

/**
 * Fails unless `db`'s Quereus honours a statement's authorizer and work limit. An older Quereus
 * ignores both options without complaint, which would leave the code unlimited, so each database
 * is probed once before its first statement from the code. The probe compares error names, not
 * classes, because the database may come from another copy of Quereus than this package's.
 */
export function assertQuereusLimits(db: Database): Promise<void> {
	let check = checked.get(db);
	if (!check) {
		check = probeQuereus(db);
		checked.set(db, check);
	}
	return check;
}

async function probeQuereus(db: Database): Promise<void> {
	const refused = await probeError(db, 'select 1', { authorizer: () => false }, {});
	if (refused !== 'AuthorizationError') throw new Error('sql: this Quereus does not honour a statement authorizer (needs PrepareOptions.authorizer)');
	const stopped = await probeError(db, 'select value from generate_series(1, 10)', {}, { workLimit: 1 });
	if (stopped !== 'WorkLimitError') throw new Error('sql: this Quereus does not honour a work limit (needs StatementOptions.workLimit)');
}

/** Runs `sql` and returns the name of the error it fails with, or `undefined` when it runs. */
async function probeError(db: Database, sql: string, prepare: { authorizer?: Authorizer }, run: { workLimit?: number }): Promise<string | undefined> {
	try {
		const stmt = db.prepare(sql, undefined, prepare);
		try {
			for await (const _row of stmt.all(undefined, run)) { /* drain */ }
		} finally {
			await stmt.finalize();
		}
		return undefined;
	} catch (error) {
		return error instanceof Error ? error.name : 'not an Error';
	}
}

/** One statement only, judged by Quereus's own parser, so a batch cannot hide a second one. */
function assertOneStatement(sql: string): void {
	const count = new Parser().parseAll(sql).length;
	if (count !== 1) throw new Error(`sql: send one statement at a time (got ${count})`);
}

function sqlParams(params: SandboxValue): SqlValue[] | Record<string, SqlValue> | undefined {
	if (params === undefined || params === null) return undefined;
	if (Array.isArray(params)) return params as SqlValue[];
	if (typeof params === 'object' && !(params instanceof Uint8Array)) return params as Record<string, SqlValue>;
	throw new TypeError('sql: parameters must be an array or an object');
}

/** `name` alone means `main.name`; names compare without case, as SQL's do. */
function qualifiedName(name: string): string {
	const lower = name.toLowerCase();
	return lower.includes('.') ? lower : `main.${lower}`;
}
