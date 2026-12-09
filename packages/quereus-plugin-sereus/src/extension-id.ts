/**
 * extension-id.ts — the check every seam that turns a control database **extension** id into a
 * name runs.
 *
 * An extension is a named, versioned set of tables one party has installed: its own Quereus
 * `Database`, with its tables stored as Optimystic collections on that party's control network, so
 * they reach exactly the machines the control database reaches and nobody else.
 *
 * WHY THE ID IS VALIDATED, AND AT EVERY SEAM. The id becomes three names at once:
 *  - the Quereus schema name the extension's tables are declared under, so an application writes
 *    `notes.Note`;
 *  - a path segment of every collection id those tables store under (`default/notes/Note`), which
 *    is what keeps an extension's collections clear of the control database's and of every other
 *    extension's;
 *  - part of the offline journal's label (`ext-<id>`), one key segment and a directory name under
 *    a file-backed key-value store.
 *
 * That is the same reason a strand id is validated at the seam that starts a strand
 * (`assertStrandScopeKey` in `storage-scope.ts`), and the rule is deliberately stricter here,
 * because an id has to be all three names at once rather than only a storage key.
 *
 * WHY `cadrecontrol` IS RESERVED. A collection id carries the schema name as a path segment, and
 * the control database declares schema `CadreControl` — whose collections are
 * `default/cadrecontrol/<Table>`. An extension named `cadrecontrol` would store under the party's
 * own control collection ids. The other reserved names are either Quereus's own schema names
 * (`main`, `temp`, `default`, `committed`), the two schema names this repo's own compositions
 * already declare (`strand`, `app`), or vocabulary an application must not be able to shadow
 * (`optimystic`, `sereus`, `ext`, the journal label's own prefix).
 */

/**
 * The id's shape: a lowercase letter, then 1 to 30 lowercase letters or digits.
 *
 * No `_`, `.` or `-`, unlike a strand scope key: the id goes into a journal label, whose charset
 * is `[a-z0-9_-]`, and `.`-free, `_`-free ids need none of the escaping `strandJournalLabel`
 * performs — so two extension ids can never share one label. Lowercase only, for the reason
 * `storage-scope.ts` gives at length: Windows and macOS compare file names without regard to case,
 * so two ids differing only in case would be two schemas and one directory. Leading digit excluded
 * so an id is always a bare SQL identifier.
 */
const EXTENSION_ID = /^[a-z][a-z0-9]{1,30}$/;

/**
 * Names an extension may not take. Written lowercase, which is all {@link EXTENSION_ID} admits.
 *
 * Why each is here is on the module comment. `cadrecontrol` is the load-bearing one: it is what
 * keeps an extension's collection ids clear of the control database's.
 */
const RESERVED_EXTENSION_IDS: ReadonlySet<string> = new Set([
	'cadrecontrol', 'strand', 'app', 'main', 'temp', 'default', 'committed', 'optimystic', 'sereus', 'ext',
]);

/**
 * Whether `id` is usable as an extension id — as a Quereus schema name, a collection id segment
 * and an offline journal label all at once.
 *
 * Valid means both of:
 * - within {@link EXTENSION_ID}: 2 to 31 characters, `[a-z][a-z0-9]*`;
 * - not one of {@link RESERVED_EXTENSION_IDS}.
 */
export function isValidExtensionId(id: string): boolean {
	return EXTENSION_ID.test(id) && !RESERVED_EXTENSION_IDS.has(id);
}

/**
 * Thrown when a string cannot be used as an extension id.
 *
 * NOT retryable: the id is a property of the extension being installed or opened, so every later
 * attempt on the same id fails identically.
 */
export class InvalidExtensionIdError extends Error {
	readonly extensionId: string;

	constructor(extensionId: string) {
		super(
			`Extension id ${JSON.stringify(extensionId)} cannot be used: an extension id must be 2-31 characters ` +
			'matching [a-z][a-z0-9]* (lowercase only, because Windows and macOS file names ignore case, and no ' +
			"separator, because the id becomes an offline journal label), and must not be one of " +
			`${[...RESERVED_EXTENSION_IDS].join(', ')}. The id becomes this extension's Quereus schema name, a ` +
			"segment of every collection id its tables store under, and part of its journal label."
		);
		this.name = 'InvalidExtensionIdError';
		this.extensionId = extensionId;
	}
}

/** {@link isValidExtensionId} as an assertion, throwing {@link InvalidExtensionIdError}. */
export function assertExtensionId(id: string): void {
	if (!isValidExtensionId(id)) {
		throw new InvalidExtensionIdError(id);
	}
}
