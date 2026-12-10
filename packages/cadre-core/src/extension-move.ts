/**
 * Moving a party's control database extensions into another party of the same owner.
 *
 * An extension is a named, versioned set of tables one party installed for itself, stored as
 * Optimystic collections on THAT party's control network (docs/cadre/extensions.md). A collection
 * id is fixed by schema and table name, so party B's collections cannot be adopted into party A:
 * A is another control network and another storage scope, and adopting the blocks would put two
 * histories of one collection id on two networks. So an extension moves as ROWS, and the two ends
 * mirror `strand-move.ts`: {@link exportExtensionBundle} reads them from B's node while it still
 * runs, the embedder carries the bundle across the switch as data, and
 * {@link adoptExtensionBundle} installs each extension in A and writes its rows there.
 *
 * The extension pass runs AFTER the strand pass, because a row keyed by strand id — a reading
 * position, say — means nothing until A holds the strand
 * (docs/cadre/apps.md → "The app's extensions move as rows").
 *
 * The bundle is deliberately NOT part of `StrandBundle`. That one lives in the key store, which
 * holds the party's secrets and is sized for them; an extension's rows are neither (they were
 * already replicated in plaintext to every machine of the party and written to each one's control
 * store on disk). The edge node keeps this bundle in a node-local record of its own
 * (`edge-node/extension-move.ts`).
 *
 * Built over `CadreNode`'s public surface, so `cadre-node.ts` does not grow by the feature.
 */
import debug from 'debug';
import { quoteIdentifier } from '@quereus/quereus';
import type { ColumnSchema, Database, JsonSqlValue, SqlValue, TableSchema } from '@quereus/quereus';
import { isBlobRefColumn } from '@optimystic/quereus-plugin-optimystic';
import { toString as uint8ArrayToString, fromString as uint8ArrayFromString } from 'uint8arrays';
import type { CadreNode } from './cadre-node.js';
import { ExtensionsUnreadableError, type ExtensionDefinition, type OpenedExtension } from './extension-manager.js';
import { describeThrown } from './describe-thrown.js';

const log = debug('sereus:cadre:extension-move');

/**
 * Every row of every table of every extension one party can carry out of itself. JSON-safe, so an
 * embedder can keep it in an ordinary key-value record across a node switch.
 */
export interface ExtensionBundle {
	v: 1;
	/** The exporting party. */
	partyId: string;
	/** Epoch ms. */
	exportedAt: number;
	extensions: ExtensionBundleEntry[];
	/** Extensions the party has installed that this export could not carry, each with why. */
	leftBehind: ExtensionLeftBehind[];
}

/** One extension, as the adopting party installs and fills it. */
export interface ExtensionBundleEntry {
	/** The extension id, which is also its Quereus schema name. */
	id: string;
	/** The version {@link schema} declares; the adopting party records it on its own `Extension` row. */
	installedVersion: number;
	/** `declare schema <id> { … }`, the text the application opened the extension with. */
	schema: string;
	tables: ExtensionTableRows[];
}

/** One table's rows, as read from the exporting party. */
export interface ExtensionTableRows {
	/** The table name, as the extension's own catalog spells it. */
	name: string;
	/** The columns each row of {@link rows} carries, in order; generated columns are left out. */
	columns: string[];
	rows: EncodedCell[][];
}

/**
 * One stored value, JSON-safe. Text, a number, a boolean and null are carried as themselves; the
 * three values JSON has no form for are wrapped, so every object in an encoded row is one of the
 * three wrappers and nothing else.
 */
export type EncodedCell =
	| string
	| number
	| boolean
	| null
	/** An integer outside what a JSON number holds exactly: its decimal text. */
	| { $bigint: string }
	/** A blob: base64url of its bytes. */
	| { $bytes: string }
	/** A JSON column's object or array, as itself. */
	| { $json: JsonSqlValue };

/** Why one installed extension did not make it into the bundle. */
export interface ExtensionLeftBehind {
	id: string;
	/**
	 * `not-open`: no process on the exporting machine had it open, so nothing holds its schema text.
	 * `undeclarable`: one of its tables cannot be recreated and refilled elsewhere ({@link detail}).
	 * `unreadable`: reading its rows failed.
	 */
	reason: 'not-open' | 'undeclarable' | 'unreadable';
	/** The table and the rule, or the read's error. */
	detail: string;
}

/** What {@link adoptExtensionBundle} settled, one entry per extension the bundle carries. */
export interface ExtensionMoveReport {
	fromPartyId: string;
	extensions: AdoptedExtension[];
	/** Carried through from {@link ExtensionBundle.leftBehind}: never adopted, and never retried. */
	leftBehind: ExtensionLeftBehind[];
}

/**
 * How one extension's adoption settled, as `ExtensionMoveReport.extensions` lists it.
 *
 * `rowsMoved` counts a local commit, which is the acknowledgement an extension write makes
 * (docs/strands/writes.md → "What a local acknowledgement promises"): the rows are in this
 * machine's store and in its queue, and the party's other machines take them as the queue drains.
 * It does not say they have arrived there.
 */
export interface AdoptedExtension {
	id: string;
	/**
	 * `moved`: installed here, and every row either written or already held.
	 * `refused`: permanent — adopting the same bundle again will settle it the same way.
	 * `failed`: transient — adopt the same bundle again.
	 */
	state: 'moved' | 'refused' | 'failed';
	/** Rows written here, plus rows already held under the same key with the same content. */
	rowsMoved: number;
	/** Rows this party holds under the same key with different content; it keeps its own, for good. */
	rowsRefused: number;
	/** Rows no write landed for; `state` is then `failed`. */
	rowsFailed: number;
	/** Why, whenever `state` is not `moved`. */
	reason?: string;
}

/** {@link adoptExtensionBundle} refused before any write: the running node's owner key is not an owner of its party. */
export class ExtensionMoveNotOwnerError extends Error {
	constructor(readonly partyId: string) {
		super(`Cannot adopt extensions into party ${partyId}: this node's owner key is not one of its owners, and installing an extension is an owner's write`);
		this.name = 'ExtensionMoveNotOwnerError';
	}
}

/** {@link adoptExtensionBundle} refused before any write: the bundle was exported from the party the node runs. */
export class ExtensionMoveSamePartyError extends Error {
	constructor(readonly partyId: string) {
		super(`Cannot adopt extensions into party ${partyId}: the bundle was exported from that same party`);
		this.name = 'ExtensionMoveSamePartyError';
	}
}

/**
 * Read every row of every extension `node`'s party can carry: the extensions this node has OPEN,
 * because only an open one has its schema text here and the adopting party needs that text to
 * create the tables. An installed extension this process never opened is reported under
 * {@link ExtensionBundle.leftBehind} rather than reconstructed — a rebuilt declaration would be a
 * second source for the schema, and a wrong one would store its rows under different collection ids.
 *
 * @throws when the node is not started.
 */
export async function exportExtensionBundle(node: CadreNode): Promise<ExtensionBundle> {
	const open = new Map((await node.openedExtensions()).map((opened) => [opened.definition.id, opened]));
	const ids = [...new Set([...await installedExtensionIds(node), ...open.keys()])].sort();
	const extensions: ExtensionBundleEntry[] = [];
	const leftBehind: ExtensionLeftBehind[] = [];
	for (const id of ids) {
		const opened = open.get(id);
		if (opened === undefined) {
			leftBehind.push({ id, reason: 'not-open', detail: 'no process on this machine has it open, so nothing here holds its schema text' });
			continue;
		}
		const exported = await exportExtension(opened);
		if ('reason' in exported) {
			leftBehind.push({ id, ...exported });
		} else {
			extensions.push(exported);
		}
	}
	const bundle: ExtensionBundle = { v: 1, partyId: node.partyId, exportedAt: Date.now(), extensions, leftBehind };
	log('export(%s): %d extension(s) carried, %d left behind', node.partyId, extensions.length, leftBehind.length);
	return bundle;
}

/**
 * Every extension id `node`'s party has installed, or NONE when the party cannot answer the read at
 * all (logged rather than thrown).
 *
 * Reading an unanswerable list as none is only safe where the answer decides what must be KEPT,
 * which is what both callers do — the dissolve's two sides:
 *
 *  - on the party being LEFT it is also true. That party is this app's own founding, so every
 *    control block of it is in this device's store, and `ExtensionsUnreadableError` has one cause:
 *    a party holding no collection for the `Extension` table, which is a party where nothing was
 *    ever installed.
 *  - on the RUNNING party it is not necessarily true, but an empty answer makes the dissolve refuse
 *    rather than delete, which is the direction a doubtful answer has to fall.
 *
 * A caller that would act on "none installed" the other way — offering to install one, say — must
 * use `CadreNode.listExtensions` and answer its refusal.
 */
export async function installedExtensionIds(node: CadreNode): Promise<string[]> {
	try {
		return (await node.listExtensions()).map((extension) => extension.id);
	} catch (error) {
		if (!(error instanceof ExtensionsUnreadableError)) {
			throw error;
		}
		console.warn(`[cadre-core] party ${node.partyId} could not list its extensions; read as none installed, which it holds no collection for:`, error);
		return [];
	}
}

/** One extension's rows, or why it cannot be carried. */
async function exportExtension(opened: OpenedExtension): Promise<ExtensionBundleEntry | Omit<ExtensionLeftBehind, 'id'>> {
	const { definition, database } = opened;
	const declared = extensionTables(database, definition.id);
	for (const table of declared) {
		const refusal = tableMoveRefusal(table);
		if (refusal !== null) {
			log('export: extension %s cannot be moved: %s', definition.id, refusal);
			return { reason: 'undeclarable', detail: refusal };
		}
	}
	try {
		const tables: ExtensionTableRows[] = [];
		for (const table of declared) {
			tables.push(await exportTable(database, definition.id, table));
		}
		return { id: definition.id, installedVersion: definition.schemaVersion, schema: definition.schema, tables };
	} catch (error) {
		log('export: reading the rows of extension %s failed: %o', definition.id, error);
		return { reason: 'unreadable', detail: describeThrown(error) };
	}
}

/** The tables `extensionId` holds in `database`'s catalog, views excluded, in name order. */
function extensionTables(database: Database, extensionId: string): TableSchema[] {
	const schema = database.schemaManager.getSchema(extensionId);
	const tables = schema === undefined ? [] : [...schema.getAllTables()].filter((table) => !table.isView);
	return tables.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
}

/**
 * Why no table of this shape can be moved, or null. Each arm is a declaration the move cannot
 * honestly reproduce in the other party, and each is refused at export so the whole extension is
 * reported once rather than failing a row at a time in the adopting party for good
 * (docs/cadre/extensions.md → "Limits and accepted tradeoffs"):
 *
 *  - a `blobref` column references bytes held outside the rows, and the blobs are not carried, so
 *    a moved row would hold a reference to nothing;
 *  - a table with no primary key gives the adoption no key to decide "already here" by, so
 *    adopting the same bundle twice would double its rows;
 *  - a table declaring a mutation context is written under values its writer supplies, and
 *    nothing here can supply them.
 */
function tableMoveRefusal(table: TableSchema): string | null {
	const blobref = table.columns.find((column) => isBlobRefColumn(column));
	if (blobref !== undefined) {
		return `table ${table.name} declares the blobref column ${blobref.name}, and the blob its rows reference is stored outside them and is not carried`;
	}
	if (table.primaryKeyDefinition.length === 0) {
		return `table ${table.name} declares no primary key, so an adoption has no key to tell a row it already holds from a new one`;
	}
	if ((table.mutationContext ?? []).length > 0) {
		return `table ${table.name} declares a mutation context (${(table.mutationContext ?? []).map((variable) => variable.name).join(', ')}), whose values only the writing application has`;
	}
	return null;
}

/** Every row of one table, under the columns the adoption writes: the declared ones a write may set. */
async function exportTable(database: Database, extensionId: string, table: TableSchema): Promise<ExtensionTableRows> {
	const columns = movableColumns(table).map((column) => column.name);
	const rows: EncodedCell[][] = [];
	for await (const row of database.eval(selectSql(extensionId, table.name, columns))) {
		rows.push(columns.map((column) => encodeCell(row[column] ?? null)));
	}
	log('export: extension %s table %s: %d row(s)', extensionId, table.name, rows.length);
	return { name: table.name, columns, rows };
}

/**
 * The columns a move reads and writes: every declared column but a generated one, whose value is
 * the schema's to compute and which an insert may not set.
 */
function movableColumns(table: TableSchema): ColumnSchema[] {
	return table.columns.filter((column) => !column.generated);
}

function selectSql(extensionId: string, table: string, columns: readonly string[]): string {
	return `select ${columns.map(quoteIdentifier).join(', ')} from ${extensionId}.${quoteIdentifier(table)}`;
}

/**
 * Install every extension `bundle` carries in the running node's party and write its rows there.
 * Refuses before any write, with a typed error, when this node's owner key is not an owner of its
 * party ({@link ExtensionMoveNotOwnerError}) or the bundle came from this very party
 * ({@link ExtensionMoveSamePartyError}).
 *
 * `installExtension` is insert-if-absent against a live `Extension` row and refuses while a
 * control write could fork the party, so the move inherits both: an extension this party already
 * has is opened, and one that cannot be installed safely yet leaves the whole extension for the
 * next attempt rather than half-adopting it. Every row write is an ordinary extension write — the
 * party's own machines are the only readers, so no owner signature is involved and the extension's
 * always-on queue carries it like any other.
 *
 * Every write is insert-if-absent and the same bundle may be adopted again: a row already held
 * under the same key with the same content counts as moved, and one held with different content is
 * refused for good, the adopting party keeping its own. One extension's failure does not stop the
 * others.
 *
 * @throws when the node is not started, beside the two typed refusals.
 */
export async function adoptExtensionBundle(node: CadreNode, bundle: ExtensionBundle): Promise<ExtensionMoveReport> {
	if (bundle.partyId === node.partyId) {
		throw new ExtensionMoveSamePartyError(node.partyId);
	}
	if (!(await node.wireOwnKeyIfOwner())) {
		throw new ExtensionMoveNotOwnerError(node.partyId);
	}
	const extensions: AdoptedExtension[] = [];
	for (const entry of bundle.extensions) {
		extensions.push(await adoptExtension(node, entry));
	}
	log('adopt(%s ← %s): %o', node.partyId, bundle.partyId, extensions);
	return { fromPartyId: bundle.partyId, extensions, leftBehind: bundle.leftBehind };
}

/** The definition an adopting party installs `entry` under: exactly what the exporting node opened it with. */
export function extensionDefinitionOf(entry: ExtensionBundleEntry): ExtensionDefinition {
	return { id: entry.id, schemaVersion: entry.installedVersion, schema: entry.schema };
}

/** A table of a carried extension that this party can never adopt, however often the bundle is re-adopted. */
class UnmovableTableError extends Error {
	constructor(table: string, why: string) {
		super(`table ${table}: ${why}`);
		this.name = 'UnmovableTableError';
	}
}

/** Install one extension here and write its rows, each row insert-if-absent. */
async function adoptExtension(node: CadreNode, entry: ExtensionBundleEntry): Promise<AdoptedExtension> {
	const counts: RowCounts = { rowsMoved: 0, rowsRefused: 0, rowsFailed: 0 };
	let database: Database;
	try {
		database = (await node.installExtension(extensionDefinitionOf(entry))).database;
	} catch (error) {
		// Nothing was written. Transient in the case that matters — a control write that could fork
		// the party is refused until one of its machines is reachable — so the record is kept and
		// the next start adopts the same bundle.
		//
		// NOTE: every refusal here is read as transient, so one that is not is retried by every
		// start for good. The one that can be permanent: this party already has the extension open
		// at another version, which `installExtension` refuses. The move then never finishes and the
		// dissolve keeps refusing until the person discards the extension. If apps start shipping a
		// schema upgrade between founding a party and joining one, carry the refusal's permanence
		// out of `ExtensionManager` rather than guessing it from the error here.
		log('adopt: extension %s not installed this time; adopt the same bundle again: %o', entry.id, error);
		return { id: entry.id, state: 'failed', ...counts, reason: describeThrown(error) };
	}
	try {
		for (const table of entry.tables) {
			await adoptTable(database, entry.id, table, counts);
		}
	} catch (error) {
		const permanent = error instanceof UnmovableTableError;
		log('adopt: extension %s %s: %o', entry.id, permanent ? 'cannot be adopted here' : 'was not fully adopted this time', error);
		return { id: entry.id, state: permanent ? 'refused' : 'failed', ...counts, reason: describeThrown(error) };
	}
	return counts.rowsFailed > 0
		? { id: entry.id, state: 'failed', ...counts, reason: `${counts.rowsFailed} row(s) were not written; adopt the same bundle again` }
		: { id: entry.id, state: 'moved', ...counts };
}

/** Per-extension row tallies, added to as each table is adopted. */
interface RowCounts {
	rowsMoved: number;
	rowsRefused: number;
	rowsFailed: number;
}

/** One carried row, as the adoption compares and writes it. */
interface CarriedRow {
	/** Its primary key, as {@link rowComparable} spells one. */
	key: string;
	/** Every carried column, as {@link rowComparable} spells them: what "the same row" means here. */
	content: string;
	/** The key's values in key order, for the read that settles a row landing under this adoption. */
	keyValues: SqlValue[];
	/** Every carried column's value, in {@link ExtensionTableRows.columns} order. */
	values: SqlValue[];
}

/**
 * Write one table's carried rows, counting each into `counts`.
 *
 * The keys this party already holds are read ONCE rather than once per row: every row of an
 * extension's table is in this machine's own replica, so each read is local, but one statement per
 * carried row would still be one plan and one transaction each.
 *
 * NOTE: each row is written in its own transaction, so a table of N carried rows enters N entries
 * in the extension's write queue. Deliberate — a row refused on its key must not abort the rows
 * around it, and the move has to be resumable row by row. If a move of a large extension is ever
 * seen to be slow, or to flood the queue, write one table's new rows in one transaction and fall
 * back to a row at a time when that transaction is refused.
 *
 * @throws UnmovableTableError when nothing a later attempt does would change the outcome.
 */
async function adoptTable(database: Database, extensionId: string, table: ExtensionTableRows, counts: RowCounts): Promise<void> {
	const keyColumns = primaryKeyColumns(database, extensionId, table);
	const carried = table.rows.map((row) => describeCarriedRow(table, row, keyColumns));
	const live = await liveRows(database, extensionId, table, keyColumns);
	const insert = insertSql(extensionId, table.name, table.columns);
	for (const row of carried) {
		await adoptRow(database, extensionId, table, keyColumns, insert, row, live, counts);
	}
}

async function adoptRow(
	database: Database,
	extensionId: string,
	table: ExtensionTableRows,
	keyColumns: readonly string[],
	insert: string,
	row: CarriedRow,
	live: Map<string, string>,
	counts: RowCounts,
): Promise<void> {
	const held = live.get(row.key);
	if (held !== undefined) {
		settleAgainstHeldRow(extensionId, table, row, held, counts);
		return;
	}
	try {
		await database.exec(insert, row.values);
		live.set(row.key, row.content);
		counts.rowsMoved += 1;
	} catch (error) {
		// A row that landed between the read above and this insert — a sibling machine's write
		// reaching this party, or an earlier attempt of this move — is read back and settled like
		// any other; anything else is left for the next attempt.
		const landed = await heldRowContent(database, extensionId, table, keyColumns, row).catch(() => undefined);
		if (landed === undefined) {
			log('adopt: extension %s table %s: a row was not written this time: %o', extensionId, table.name, error);
			counts.rowsFailed += 1;
			return;
		}
		live.set(row.key, landed);
		settleAgainstHeldRow(extensionId, table, row, landed, counts);
	}
}

/** A row this party already holds under the carried row's key: moved when it is the same row, refused when it is not. */
function settleAgainstHeldRow(extensionId: string, table: ExtensionTableRows, row: CarriedRow, held: string, counts: RowCounts): void {
	if (held === row.content) {
		counts.rowsMoved += 1;
		return;
	}
	log('adopt: extension %s table %s: this party holds its own row under one of the carried keys; keeping it', extensionId, table.name);
	counts.rowsRefused += 1;
}

/**
 * The primary key columns of `table` as this party declares it, in key order.
 *
 * @throws UnmovableTableError when this party declares no such table, declares it with no primary
 *   key, or declares a key column the carried rows do not carry — a table whose shape this build
 *   and the exporting one do not agree on, which no retry reconciles.
 */
function primaryKeyColumns(database: Database, extensionId: string, table: ExtensionTableRows): string[] {
	const live = database.schemaManager.getTable(extensionId, table.name);
	if (live === undefined) {
		throw new UnmovableTableError(table.name, `this party's catalog holds no such table for extension ${extensionId}`);
	}
	const key = live.primaryKeyDefinition.map((column) => live.columns[column.index]?.name ?? '');
	if (key.length === 0) {
		throw new UnmovableTableError(table.name, 'this party declares it with no primary key, so an adoption has no key to tell a row it already holds from a new one');
	}
	const missing = key.filter((column) => !table.columns.includes(column));
	if (missing.length > 0) {
		throw new UnmovableTableError(table.name, `the carried rows do not carry its primary key here (missing ${missing.join(', ')})`);
	}
	return key;
}

/** Every row this party already holds in the table, as key → content. */
async function liveRows(
	database: Database,
	extensionId: string,
	table: ExtensionTableRows,
	keyColumns: readonly string[],
): Promise<Map<string, string>> {
	const live = new Map<string, string>();
	for await (const row of database.eval(selectSql(extensionId, table.name, table.columns))) {
		live.set(rowComparable(keyColumns, row), rowComparable(table.columns, row));
	}
	return live;
}

/** The content of the one row under `row`'s key, or undefined when this party holds none. */
async function heldRowContent(
	database: Database,
	extensionId: string,
	table: ExtensionTableRows,
	keyColumns: readonly string[],
	row: CarriedRow,
): Promise<string | undefined> {
	const where = keyColumns.map((column) => `${quoteIdentifier(column)} = ?`).join(' and ');
	for await (const held of database.eval(`${selectSql(extensionId, table.name, table.columns)} where ${where}`, row.keyValues)) {
		return rowComparable(table.columns, held);
	}
	return undefined;
}

/** @throws UnmovableTableError when the carried row does not fit the columns it was carried under. */
function describeCarriedRow(table: ExtensionTableRows, row: readonly EncodedCell[], keyColumns: readonly string[]): CarriedRow {
	if (row.length !== table.columns.length) {
		throw new UnmovableTableError(table.name, `a carried row holds ${row.length} value(s) for ${table.columns.length} column(s)`);
	}
	let values: SqlValue[];
	try {
		values = row.map(decodeCell);
	} catch (error) {
		throw new UnmovableTableError(table.name, describeThrown(error));
	}
	const byColumn: Record<string, SqlValue> = {};
	table.columns.forEach((column, index) => {
		byColumn[column] = values[index] ?? null;
	});
	return {
		key: rowComparable(keyColumns, byColumn),
		content: rowComparable(table.columns, byColumn),
		keyValues: keyColumns.map((column) => byColumn[column] ?? null),
		values,
	};
}

function insertSql(extensionId: string, table: string, columns: readonly string[]): string {
	const names = columns.map(quoteIdentifier).join(', ');
	return `insert into ${extensionId}.${quoteIdentifier(table)} (${names}) values (${columns.map(() => '?').join(', ')})`;
}

/**
 * `columns` of `row` as one string two parties can compare.
 *
 * Normalizing, where {@link encodeCell} is lossless: an integer compares as its decimal text
 * whether the engine handed it back as a number or a bigint, which it may do differently on the
 * two parties. Without that, an identical row would read as a different one and be refused.
 */
function rowComparable(columns: readonly string[], row: Record<string, SqlValue>): string {
	return JSON.stringify(columns.map((column) => cellComparable(row[column] ?? null)));
}

/**
 * NOTE: compares a text value byte for byte and an object key by key, so a table whose key column
 * declares `collate nocase` can read two differently-cased keys as two rows here and one row in
 * the store, and a JSON column whose two engines order their keys differently reads as a different
 * value. Both cost at most a refusal — the insert's own conflict fallback settles the first, and a
 * refused row leaves the adopting party's own row standing — never a wrong row. If an app's
 * extension is ever seen refusing rows it should have taken, compare through the table's declared
 * collation and a key-sorted encoding of a JSON value.
 */
function cellComparable(value: SqlValue): string {
	if (value === null) return 'n';
	if (typeof value === 'string') return `s${value}`;
	if (typeof value === 'boolean') return `b${String(value)}`;
	if (typeof value === 'bigint') return `i${value.toString()}`;
	if (typeof value === 'number') return Number.isInteger(value) ? `i${BigInt(value).toString()}` : `r${String(value)}`;
	if (value instanceof Uint8Array) return `x${uint8ArrayToString(value, 'base64url')}`;
	return `j${JSON.stringify(value)}`;
}

/** The largest integer a JSON number holds exactly; above it an integer is carried as decimal text. */
const SAFE_INTEGER_LIMIT = BigInt(Number.MAX_SAFE_INTEGER);

function encodeCell(value: SqlValue): EncodedCell {
	if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
	if (typeof value === 'number') return value;
	if (typeof value === 'bigint') {
		return value <= SAFE_INTEGER_LIMIT && value >= -SAFE_INTEGER_LIMIT ? Number(value) : { $bigint: value.toString() };
	}
	if (value instanceof Uint8Array) return { $bytes: uint8ArrayToString(value, 'base64url') };
	return { $json: value };
}

/** @throws when `cell` is not one {@link encodeCell} wrote: the record is not this build's. */
function decodeCell(cell: EncodedCell): SqlValue {
	if (cell === null || typeof cell === 'string' || typeof cell === 'number' || typeof cell === 'boolean') return cell;
	if (typeof cell !== 'object') throw new Error(`a carried value is a ${typeof cell}, which no export writes`);
	if ('$bigint' in cell) return BigInt(cell.$bigint);
	if ('$bytes' in cell) return uint8ArrayFromString(cell.$bytes, 'base64url');
	if ('$json' in cell) return cell.$json;
	throw new Error(`a carried value is an object with none of the keys an export writes (${Object.keys(cell).join(', ') || 'none'})`);
}
