/**
 * extension-schema-version.ts — the control database extension's arm of `schema-version-guard.ts`:
 * where an extension records its schema version, and the two refusals a connect makes before it
 * applies anything.
 *
 * An extension records its version exactly where the control schema records its own: a table tag
 * in the declaration, which the apply persists to the store, so each machine's own catalog records
 * what that machine runs. Nothing replicated carries it — that is deliberate, and it is what lets
 * a machine on an older release keep working while a sibling updates
 * (docs/cadre/control-schema.md → "Mixed versions in one party").
 *
 * Which table carries it is the extension author's choice, not a configured name: exactly one of
 * the declared tables must carry {@link EXTENSION_SCHEMA_VERSION_TAG}, and its value must equal
 * the version the connect was given. That rule replaces making the author name a version table,
 * and it is checked at every connect because the declaration comes from the application.
 */

import type { Database } from '@quereus/quereus';
import {
	declaredVersionTables,
	refuseIncompatibleStore,
	type GuardedSchema,
	type StoreIncompatibility,
	type StoreIncompatibilityReport
} from './schema-version-guard.js';

/** The table tag an extension's declaration records its schema version on. */
export const EXTENSION_SCHEMA_VERSION_TAG = 'sereus.extensionSchemaVersion';

/**
 * The oldest extension schema version a store can be migrated from. Extensions have recorded a
 * version since the first one shipped, so there is no pre-migration generation to refuse: 1 is
 * both the first version an extension may declare and the baseline.
 */
export const EXTENSION_SCHEMA_BASELINE_VERSION = 1;

/** Why a declared extension schema cannot be trusted to say what version it is. */
export type ExtensionSchemaVersionFault =
	/** No declared table carries the version tag, so nothing would record the version in the store. */
	| 'untagged'
	/** More than one declared table carries it: two tables could disagree about what the store runs. */
	| 'ambiguous'
	/** The tag disagrees with the version the connect was given. */
	| 'mismatch';

/** A declared extension schema whose version tag is missing, duplicated, or not the version asked for. */
export class ExtensionSchemaVersionError extends Error {
	readonly fault: ExtensionSchemaVersionFault;
	readonly extensionId: string;
	/** The version the connect was given — what the declaration's tag has to equal. */
	readonly schemaVersion: number;
	/** The declared tables carrying the tag, lowercased, and the version each records. */
	readonly tagged: ReadonlyMap<string, number>;

	constructor(fault: ExtensionSchemaVersionFault, extensionId: string, schemaVersion: number, tagged: ReadonlyMap<string, number>) {
		super(versionFaultMessage(fault, extensionId, schemaVersion, tagged));
		this.name = 'ExtensionSchemaVersionError';
		this.fault = fault;
		this.extensionId = extensionId;
		this.schemaVersion = schemaVersion;
		this.tagged = tagged;
	}
}

/** The message for each {@link ExtensionSchemaVersionFault}; each names what the author has to change. */
function versionFaultMessage(
	fault: ExtensionSchemaVersionFault,
	extensionId: string,
	schemaVersion: number,
	tagged: ReadonlyMap<string, number>
): string {
	const schema = `The schema declared by extension ${JSON.stringify(extensionId)}`;
	const tag = `\`with tags ("${EXTENSION_SCHEMA_VERSION_TAG}" = ${schemaVersion})\``;
	switch (fault) {
		case 'untagged':
			return `${schema} records its version on no table. Put ${tag} on exactly one of its tables: the apply ` +
				'persists that tag, which is how each machine records the extension schema version it runs.';
		case 'ambiguous':
			return `${schema} records its version on ${tagged.size} tables (${[...tagged.keys()].join(', ')}). Exactly one ` +
				'table carries it, or two of them could disagree about what the store runs.';
		case 'mismatch':
			return `${schema} records version ${[...tagged.values()].join(', ')} on table ${[...tagged.keys()].join(', ')}, ` +
				`but the connect was given version ${schemaVersion}. Raise both together, or neither says what this build runs.`;
	}
}

/** A warm control store this build cannot apply an extension's schema to. */
export class ExtensionStoreIncompatibleError extends Error {
	readonly reason: StoreIncompatibility;
	readonly extensionId: string;
	/** The version the store records: the one its last migrating connect declared. */
	readonly storeVersion: number;
	/** The version this build declares. */
	readonly buildVersion: number;
	/** The DDL the apply would have run, from `diff schema`; for diagnostics, not for parsing. */
	readonly pendingDdl: readonly string[];

	constructor(extensionId: string, { reason, storeVersion, buildVersion, pendingDdl }: StoreIncompatibilityReport) {
		super(refusalMessage(reason, extensionId, storeVersion, buildVersion));
		this.name = 'ExtensionStoreIncompatibleError';
		this.reason = reason;
		this.extensionId = extensionId;
		this.storeVersion = storeVersion;
		this.buildVersion = buildVersion;
		this.pendingDdl = pendingDdl;
	}
}

/**
 * The message for each {@link StoreIncompatibility} an extension store is refused with. None
 * advises uninstalling: an uninstall erases nothing, so a reinstall reaches the same store and is
 * refused the same way (docs/cadre/extensions.md → "Limits and accepted tradeoffs").
 */
function refusalMessage(reason: StoreIncompatibility, extensionId: string, storeVersion: number, buildVersion: number): string {
	const store = `The store of extension ${JSON.stringify(extensionId)}`;
	const versions = `it records extension schema version ${storeVersion}; this build declares ${buildVersion}`;
	const matchingBuild = 'Run a build whose extension schema matches the store; its rows are intact. Uninstalling and ' +
		'reinstalling the extension does not help, because an uninstall erases nothing.';
	switch (reason) {
		case 'newer-release':
			return `${store} was migrated by a newer build of it (${versions}). Update this machine's copy of the ` +
				'extension to that build or a later one; the store and its rows are intact.';
		case 'before-migrations':
			return `${store} records a version below ${EXTENSION_SCHEMA_BASELINE_VERSION} (${versions}), which no ` +
				`extension declares, so this build cannot upgrade it in place. ${matchingBuild}`;
		case 'not-migratable':
			return `${store} cannot be migrated to this build's schema for the extension (${versions}): applying it ` +
				`would rewrite or discard stored rows. ${matchingBuild}`;
	}
}

/**
 * Refuse a declared extension schema that does not say it is version `schemaVersion`, and a
 * hydrated store this build must not apply it to; return having run nothing otherwise, and the
 * apply then migrates the store.
 *
 * Needs `declare schema <extensionId>` to have run, and runs only `diff schema`, which executes
 * no DDL. Which stores are refused, and why each is: `refuseIncompatibleStore`.
 */
export async function refuseIncompatibleExtensionStore(db: Database, extensionId: string, schemaVersion: number): Promise<void> {
	const versionTable = soleVersionTable(db, extensionId, schemaVersion);
	await refuseIncompatibleStore(
		db,
		{
			schemaName: extensionId,
			versionTable,
			versionTag: EXTENSION_SCHEMA_VERSION_TAG,
			baselineVersion: EXTENSION_SCHEMA_BASELINE_VERSION,
		} satisfies GuardedSchema,
		(report) => new ExtensionStoreIncompatibleError(extensionId, report)
	);
}

/**
 * The one declared table carrying {@link EXTENSION_SCHEMA_VERSION_TAG}, whose value must be
 * `schemaVersion`. Throws {@link ExtensionSchemaVersionError} for each of the three ways a
 * declaration can fail to say what version it is.
 */
function soleVersionTable(db: Database, extensionId: string, schemaVersion: number): string {
	const tagged = declaredVersionTables(db, extensionId, EXTENSION_SCHEMA_VERSION_TAG);
	const fault = versionTagFaultOf(tagged, schemaVersion);
	if (fault !== undefined) {
		throw new ExtensionSchemaVersionError(fault, extensionId, schemaVersion, tagged);
	}
	return [...tagged.keys()][0];
}

/** The {@link ExtensionSchemaVersionFault} the declaration's tagged tables show, or undefined when they are right. */
function versionTagFaultOf(tagged: ReadonlyMap<string, number>, schemaVersion: number): ExtensionSchemaVersionFault | undefined {
	if (tagged.size === 0) {
		return 'untagged';
	}
	if (tagged.size > 1) {
		return 'ambiguous';
	}
	return [...tagged.values()][0] === schemaVersion ? undefined : 'mismatch';
}
