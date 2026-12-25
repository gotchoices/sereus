/**
 * The code's one way to a strand's data: a host function that runs one SQL statement on the
 * strand's database, limited by a Quereus statement authorizer to the tables the app exposed
 * (docs/design/cadre-task.md → "What the code can reach"). The code never holds the database;
 * every statement it sends is prepared here with the authorizer, so a table, function or kind
 * of statement the exposure does not name is refused while the statement plans, by any route.
 */
import { Parser, type Authorizer, type AuthorizationRequest, type Database, type SqlValue } from '@quereus/quereus';
import type { HostFunction } from './sandbox.js';
import type { SandboxValue } from './protocol.js';

/** What a strand's database shows the code. */
export interface SqlExposure {
	/** The tables and views the code may read and write, as `schema.name`, or `name` for one in `main`. */
	readonly tables: readonly string[];
	/** Functions allowed beyond {@link SAFE_FUNCTIONS}, such as a plugin's `digest` or `verify`. */
	readonly functions?: readonly string[];
}

export interface SqlHostOptions {
	/** A statement returning more rows than this fails, so a query cannot fill the machine's memory. */
	readonly maxRows?: number;
}

export const SQL_DEFAULTS = { maxRows: 10_000 } as const;

/** The kinds of statement the code may send. No DDL, pragmas, transaction control or analysis. */
const STATEMENT_KINDS: ReadonlySet<string> = new Set(['select', 'values', 'insert', 'update', 'delete']);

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
 * The authorizer for an exposure: the five statement kinds, reads and writes of the exposed
 * relations, the safe functions and the exposure's own. What a table's definition reads or
 * calls when the code writes (its defaults, checks and foreign keys) is allowed, because the
 * schema chose it, not the code.
 */
export function exposureAuthorizer(exposure: SqlExposure): Authorizer {
	const tables = new Set(exposure.tables.map(qualifiedName));
	const functions = new Set([...SAFE_FUNCTIONS, ...(exposure.functions ?? []).map((name) => name.toLowerCase())]);
	return (request: AuthorizationRequest): boolean => {
		if (request.action === 'statement') return STATEMENT_KINDS.has(request.statement);
		if (request.origin === 'schema') return true;
		if (request.action === 'function') return functions.has(request.name);
		return tables.has(qualifiedName(`${request.schema}.${request.name}`));
	};
}

/**
 * The `sql` host function: `host.sql(statement, params?)` runs one statement and returns its
 * rows as objects (none for a write). A refusal, a statement that fails, or a result past
 * `maxRows` rejects inside the sandbox with the error's message.
 */
export function sqlHostFunction(db: Database, exposure: SqlExposure, options: SqlHostOptions = {}): HostFunction {
	const authorizer = exposureAuthorizer(exposure);
	const maxRows = options.maxRows ?? SQL_DEFAULTS.maxRows;
	return async ([statement, params], { signal }) => {
		if (typeof statement !== 'string') throw new TypeError('sql: the statement must be a string');
		assertOneStatement(statement);
		const stmt = db.prepare(statement, undefined, { authorizer });
		try {
			const rows: SandboxValue[] = [];
			for await (const row of stmt.all(sqlParams(params), { signal })) {
				if (rows.length >= maxRows) throw new Error(`sql: the statement returned more than ${maxRows} rows`);
				rows.push(row as { [column: string]: SqlValue & SandboxValue });
			}
			return rows;
		} finally {
			await stmt.finalize();
		}
	};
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
