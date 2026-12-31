/**
 * Whether a prepared statement stays within what an app exposed, judged before it runs
 * (docs/design/cadre-task.md → "What the code can reach"). Built from what Quereus reports
 * about a prepared statement: its parsed form for the statement kind and the functions it names,
 * and its change and write scopes for the tables it reads and writes. Quereus offers no hook
 * asked as each name resolves (gotchoices/quereus#41), so the check has the gaps listed in the
 * package README → "Limits".
 */
import type { Statement, TableWatch, WriteScope } from '@quereus/quereus';
import type { Statement as AstStatement } from '@quereus/quereus/parser';

/** What the code may do to one exposed table. */
export type TableAction = 'read' | 'insert' | 'update' | 'delete';

/** The kinds of statement an exposure can allow. DDL, pragmas, transaction control and analysis never are. */
export type StatementKind = 'select' | 'values' | 'insert' | 'update' | 'delete';

export const TABLE_ACTIONS: readonly TableAction[] = ['read', 'insert', 'update', 'delete'];
export const STATEMENT_KINDS: readonly StatementKind[] = ['select', 'values', 'insert', 'update', 'delete'];

/** What a strand's database shows the code: the app chooses it, so nothing in it is fixed here. */
export interface SqlExposure {
	/**
	 * The tables the code may reach, as `schema.name` or `name` for one in `main`, each with what
	 * it may do there. A chit table a handler only adds to is `['read', 'insert']`. A view is
	 * judged by the tables it reads, so those are the ones to list.
	 */
	readonly tables: Readonly<Record<string, readonly TableAction[]>>;
	/** Functions allowed beyond {@link SAFE_FUNCTIONS}, such as a plugin's `digest` or `verify`. */
	readonly functions?: readonly string[];
	/** The kinds of statement allowed. Defaults to all of {@link STATEMENT_KINDS}. */
	readonly statements?: readonly StatementKind[];
}

/**
 * Functions any exposure allows: Quereus's built-ins that compute from their arguments. Left out
 * on purpose are those that read the catalog or run SQL of their own, such as `schema`,
 * `table_info`, `query_plan`, `execution_trace` and `row_trace`: what a function reaches inside
 * appears in no scope Quereus reports.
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

/** A statement the exposure does not allow; its message says what was refused. */
export class SqlRefusedError extends Error {
	constructor(message: string) {
		super(`Not allowed: ${message}`);
		this.name = 'SqlRefusedError';
	}
}

/** An exposure made ready to check statements against. */
export interface ExposureCheck {
	/**
	 * Throws {@link SqlRefusedError} unless `stmt`, parsed as `ast`, stays within the exposure.
	 * `params` are the values the statement will run with, which the scopes bind.
	 */
	check(ast: AstStatement, stmt: Statement, params?: Record<string, unknown> | unknown[]): void;
}

export function exposureCheck(exposure: SqlExposure): ExposureCheck {
	const statements = statementKinds(exposure.statements ?? STATEMENT_KINDS);
	const tables = tableActions(exposure.tables);
	const functions = new Set([...SAFE_FUNCTIONS, ...(exposure.functions ?? []).map((name) => name.toLowerCase())]);
	const allows = (table: { schema: string; table: string }, action: TableAction): boolean =>
		tables.get(qualifiedName(`${table.schema}.${table.table}`))?.has(action) ?? false;
	const require = (table: { schema: string; table: string }, action: TableAction): void => {
		if (!allows(table, action)) throw new SqlRefusedError(`${action} ${table.schema}.${table.table}`);
	};
	return {
		check(ast, stmt, params) {
			if (!statements.has(ast.type)) throw new SqlRefusedError(`a ${ast.type} statement`);
			for (const name of namedFunctions(ast)) {
				if (!functions.has(name)) throw new SqlRefusedError(`the function ${name}`);
			}
			const bound = params as Parameters<Statement['getChangeScope']>[0];
			for (const watch of stmt.getChangeScope(bound).watches) require(watch.table, 'read');
			checkWrites(stmt.getWriteScope(bound), readsByChoice(ast), require);
		},
	};
}

/**
 * Each write needs its own action on its table, and an insert that can replace or update an
 * existing row needs those actions too.
 *
 * A write's reads mix two kinds that its scope does not tell apart: what the statement chose
 * (a subquery, `insert … select`) and what the schema reads to check the row (a foreign key, a
 * check's subquery). The second needs nothing exposed, since the schema chose it. So a write
 * that reads nothing by its own choice passes whatever its reads; one that does needs `read` on
 * every table its write reads, the schema's included.
 */
function checkWrites(scope: WriteScope, ownReads: boolean, require: (table: TableWatch['table'], action: TableAction) => void): void {
	for (const write of scope.writes) {
		require(write.table, write.operation);
		if (write.disposition.kind === 'replace') {
			require(write.table, 'update');
			require(write.table, 'delete');
		}
		if (write.disposition.kind === 'upsert' && write.disposition.clauses.some((clause) => clause.action === 'update')) {
			require(write.table, 'update');
		}
		if (ownReads) for (const read of write.reads) require(read.table, 'read');
	}
}

/** Parsed forms that read a relation: any of them inside a statement means it reads by its own choice. */
const READ_FORMS: ReadonlySet<string> = new Set(['select', 'table', 'subquery', 'subquerySource', 'functionSource', 'exists', 'with', 'commonTableExpr']);

/** Whether the statement, below its own top node, reads any relation it names. */
function readsByChoice(ast: AstStatement): boolean {
	return someNode(Object.values(ast as unknown as Record<string, unknown>), (node) => typeof node.type === 'string' && READ_FORMS.has(node.type));
}

/**
 * Every function the statement names: a call, a window function or a table-valued function in
 * `from`. The walk visits every value in the parsed statement rather than the places a call is
 * known to appear, so syntax added to Quereus later is walked too.
 */
export function namedFunctions(ast: AstStatement): Set<string> {
	const names = new Set<string>();
	someNode([ast], (node) => {
		if (node.type === 'function' && typeof node.name === 'string') names.add(node.name.toLowerCase());
		if (node.type === 'functionSource') names.add(functionSourceName(node.name));
		return false;
	});
	return names;
}

/** Visits every object in a parsed statement, depth first, until `visit` returns true. */
function someNode(roots: readonly unknown[], visit: (node: Record<string, unknown>) => boolean): boolean {
	const pending: unknown[] = [...roots];
	while (pending.length > 0) {
		const node = pending.pop();
		if (Array.isArray(node)) {
			pending.push(...(node as unknown[]));
			continue;
		}
		if (node === null || typeof node !== 'object') continue;
		const record = node as Record<string, unknown>;
		if (visit(record)) return true;
		pending.push(...Object.values(record));
	}
	return false;
}

/** A table-valued function's name, from its identifier. Unknown shapes refuse rather than pass. */
function functionSourceName(identifier: unknown): string {
	const name = (identifier as { name?: unknown } | null)?.name;
	if (typeof name !== 'string') throw new SqlRefusedError('a table-valued function this check cannot name');
	return name.toLowerCase();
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

/** `name` alone means `main.name`; names compare without case, as SQL's do. */
function qualifiedName(name: string): string {
	const lower = name.toLowerCase();
	return lower.includes('.') ? lower : `main.${lower}`;
}
